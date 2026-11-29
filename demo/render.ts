// 記録した素材(demo/out/)から、デモ動画を作る。
// 画面なしの Chrome で1コマずつ描いて画像にし、ffmpeg で mp4 と GIF にまとめる。
// 使い方: bun demo/render.ts   (出力は docs/demo.mp4 と docs/demo.gif)
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CdpHost } from "../host/cdp";

const ROOT = join(import.meta.dir, "..");
const OUT = join(ROOT, "demo/out");
const FPS = 20;
// 最後のコマを少し長く見せてから繰り返す
const HOLD_LAST_MS = 1500;

const lines = (path: string) => readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const meta = JSON.parse(readFileSync(join(OUT, "meta.json"), "utf8"));
const entries = lines(join(OUT, "screen.jsonl"));
const begin = entries.find((e) => e.mark === "begin").t, end = entries.find((e) => e.mark === "end").t;
const screens = entries.filter((e) => e.screen);
const captions = entries.filter((e) => "caption" in e);
// 端末が受け取った命令。a=T は画像の表示、a=d は消去。
const commands = lines(join(OUT, "term.jsonl")).map((c) => ({ ...c, t: c.at * 1000 }));

const latest = <T extends { t: number }>(list: T[], t: number): T | undefined => {
  let found: T | undefined;
  for (const item of list) { if (item.t <= t) found = item; else break; }
  return found;
};

const host = new CdpHost();
await host.start({ url: "file://" + join(ROOT, "demo/render.html"), width: meta.cols * meta.cell_w, height: meta.rows * meta.cell_h, dpr: 1 });
await host.eval("window.ready", true);

const pngDir = join(OUT, "video");
rmSync(pngDir, { recursive: true, force: true });
mkdirSync(pngDir);

const total = Math.ceil(((end - begin) + HOLD_LAST_MS) / 1000 * FPS);
let lastKey = "", lastPng: Buffer | null = null, drawn = 0;
for (let i = 0; i < total; i++) {
  const t = Math.min(begin + (i * 1000) / FPS, end);
  const screen = latest(screens, t) ?? screens[0];
  const command = latest(commands, t);
  const image = command?.a === "T" && existsSync(join(OUT, "frames", `${command.n}.png`)) ? `file://${join(OUT, "frames", `${command.n}.png`)}` : null;
  const caption = latest(captions, t)?.caption ?? null;
  const key = `${screen.t}|${image}|${caption}`;
  if (key !== lastKey) {
    await host.eval(`draw(${JSON.stringify({ screen: screen.screen, image, caption, cellW: meta.cell_w, cellH: meta.cell_h })})`, true);
    const shot = await host.send("Page.captureScreenshot", { format: "png" });
    lastPng = Buffer.from(shot.data, "base64");
    lastKey = key;
    drawn++;
  }
  writeFileSync(join(pngDir, `${String(i).padStart(5, "0")}.png`), lastPng!);
}
await host.stop();
console.log(`${total} コマ (うち描き直したのは ${drawn} コマ、${(total / FPS).toFixed(1)} 秒)`);

const ffmpeg = (args: string[]) => {
  const r = spawnSync("ffmpeg", ["-y", "-loglevel", "error", ...args], { stdio: "inherit" });
  if (r.status !== 0) throw new Error("ffmpeg に失敗しました");
};
const input = ["-framerate", String(FPS), "-i", join(pngDir, "%05d.png")];
mkdirSync(join(ROOT, "docs"), { recursive: true });
// 縦横は偶数でないと、広く再生できる形式(yuv420p)にできない
ffmpeg([...input, "-vf", "scale=1560:-2:flags=lanczos", "-c:v", "libx264", "-preset", "slow", "-crf", "24", "-pix_fmt", "yuv420p", "-movflags", "+faststart", join(ROOT, "docs/demo.mp4")]);
// GIF は README にそのまま表示される。大きくなりすぎないよう、幅・コマ数・色数を抑える。
const palette = join(OUT, "palette.png");
const filters = "fps=10,scale=1040:-1:flags=lanczos";
ffmpeg([...input, "-vf", `${filters},palettegen=max_colors=160:stats_mode=diff`, palette]);
ffmpeg([...input, "-i", palette, "-lavfi", `${filters}[x];[x][1:v]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle`, join(ROOT, "docs/demo.gif")]);
for (const name of ["demo.mp4", "demo.gif"]) console.log(name, (readFileSync(join(ROOT, "docs", name)).length / 1024 / 1024).toFixed(2), "MB");
