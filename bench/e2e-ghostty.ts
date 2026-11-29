// Neovim を除いた通し計測: 操作 → Chromium が描く → 画像を一時ファイルへ → Ghostty が読み終える、までの時間。
// 使い方: Ghostty の中で `bun bench/e2e-ghostty.ts <結果の JSON パス>`（EMAKICC_SCALE=2 で Retina 相当の画素数にする）
import { writeFileSync, mkdirSync, existsSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { CdpHost, type Frame } from "../host/cdp";
import { measure } from "./measure";
import { gfx, b64, placeholderGrid, TtyReader, stats, ESC } from "./kitty";

const out = process.argv[2] ?? "bench/results/e2e.json";
const result: any = { method: "cdp+tempfile", format: process.env.EMAKICC_FORMAT ?? "png" };
const save = () => { mkdirSync(dirname(out), { recursive: true }); writeFileSync(out, JSON.stringify(result, null, 2)); };

async function main() {
  const tty = new TtyReader();
  const w = (s: string) => process.stdout.write(s);
  w(`${ESC}[2J${ESC}[H${ESC}[?25l${ESC}[14t`);
  const m = await tty.wait(/\x1b\[4;(\d+);(\d+)t/);
  if (!m) throw new Error("no pixel size response");
  const cols = process.stdout.columns, rows = process.stdout.rows;
  const cellW = +m[2] / cols, cellH = +m[1] / rows;
  const pc = Math.floor(cols / 2), pr = rows - 1;
  const dpr = Number(process.env.EMAKICC_SCALE ?? 1);
  const cssW = Math.round(pc * cellW), cssH = Math.round(pr * cellH);
  result.geometry = { paneCols: pc, paneRows: pr, cellW, cellH, pixelsW: cssW * dpr, pixelsH: cssH * dpr, megapixels: +((cssW * dpr * cssH * dpr) / 1e6).toFixed(2) };

  const host = new CdpHost();
  await host.start({ url: "file://" + join(import.meta.dir, "page/index.html"), width: cssW, height: cssH, dpr });
  w(placeholderGrid(1, 1, 1, pc, pr));

  const dir = tmpdir();
  let seq = 0, busy = false, latest: Frame | null = null, dropped = 0;
  const ghostty: number[] = [], write: number[] = [];
  let shown: (n: number) => void = () => {};
  const show = async (f: Frame) => {
    busy = true;
    const a = performance.now();
    const p = join(dir, `tty-graphics-protocol-emakicc-${process.pid}-${seq++}.png`);
    writeFileSync(p, f.data);
    const b = performance.now();
    w(gfx({ a: "T", U: 1, i: 1, c: pc, r: pr, f: 100, t: "t", q: 2 }, b64(p)) + `${ESC}[5n`);
    const ok = await tty.wait(/\x1b\[0n/, 3000);
    const c = performance.now();
    if (existsSync(p)) { result.fileNotConsumed = (result.fileNotConsumed ?? 0) + 1; unlinkSync(p); }
    if (ok) { write.push(b - a); ghostty.push(c - b); shown(f.data.length); }
    busy = false;
    if (latest) { const n = latest; latest = null; show(n); }
  };
  // 表示が追いつかないときは古いコマを捨てて最新だけを出す
  host.onFrame = (f) => { if (busy) { if (latest) dropped++; latest = f; } else show(f); };
  await host.startScreencast("png");

  result.measure = await measure({ eval: (e, a) => host.eval(e, a), onFrame: (cb) => (shown = cb) });
  result.fileWriteMs = stats(write);
  result.ghosttyLoadMs = stats(ghostty);
  result.droppedFrames = dropped;
  save();
  await host.stop();
  w(gfx({ a: "d", d: "A", q: 2 }) + `${ESC}[?25h${ESC}[2J${ESC}[H`);
  tty.close();
  process.exit(0);
}
main().catch((e) => { result.error = String(e?.stack ?? e); save(); process.exit(1); });
