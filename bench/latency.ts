// 「Claude Code の出力」と「emakicc の描画」のどちらに時間がかかっているかを、質問の種類ごとに測る。
// Neovimと端末は介さず、コマを受け取ったら少し待って受領を返す(NeovimとGhosttyの処理時間の代わり)。
// 使い方: bun bench/latency.ts <結果の JSON パス> [prewarm|cold] [質問の名前...]
import { spawn } from "node:child_process";
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

const out = process.argv[2] ?? "bench/results/latency.json";
const prewarm = (process.argv[3] ?? "prewarm") !== "cold";
const only = process.argv.slice(4);
const ACK_DELAY_MS = 4;

const CASES: Record<string, string> = {
  short: "1+1は？数字だけ答えて。",
  longText: "HTTPとHTTPSの違いを、見出しと箇条書きを使って800字程度で説明して。図は不要。ファイルは読まなくていい。",
  sequence: "OAuthの認可コードフローをシーケンス図で説明して。ファイルは読まなくていい。",
  mixed: "JWT認証について、シーケンス図・フローチャート・TypeScriptのコード例・比較表をすべて含めて説明して。ファイルは読まなくていい。",
  tool: "このディレクトリの README.md を読んで、3行で要約して。",
};
const names = only.length ? only : Object.keys(CASES);

const root = join(import.meta.dir, "..");
const host = spawn("bun", [join(root, "host/main.ts")], { stdio: ["pipe", "pipe", "inherit"] });
const send = (m: any) => host.stdin.write(JSON.stringify(m) + "\n");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let id = 0;
const results = new Map<number, (v: any) => void>();
let onState: (busy: boolean) => void = () => {};
let onReady: () => void = () => {};

let buf = "";
host.stdout.on("data", (d) => {
  buf += d.toString();
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const msg = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (msg.type === "frame") setTimeout(() => send({ type: "shown", seq: msg.seq }), ACK_DELAY_MS);
    else if (msg.type === "ready") onReady();
    else if (msg.type === "state") onState(msg.busy);
    else if (msg.type === "result") { results.get(msg.id)?.(msg.value); results.delete(msg.id); }
    else if (msg.type === "error") console.error("host error:", msg.message);
  }
});

const t0 = performance.now();
const ready = new Promise<void>((r) => (onReady = r));
send({
  type: "open", url: "file://" + join(root, "web/index.html"), width: 760, height: 1000, dpr: 1,
  chat: { cwd: root, prewarm, appendSystemPrompt: "図(シーケンス図、フローチャート、構成図など)を示すときは、必ず mermaid のコードブロックで書く。文字で描いた図は使わない。" },
});
await ready;
const readyMs = Math.round(performance.now() - t0);
// 起動を先に済ませる設定のときは、起動が終わるまで待ってから質問する(実際の使い方でも、開いてから打ち込むまで数秒ある)
if (prewarm) await sleep(6000);

for (const name of names) {
  const done = new Promise<void>((resolve) => {
    let sawBusy = false;
    onState = (busy) => { if (busy) sawBusy = true; else if (sawBusy) resolve(); };
  });
  send({ type: "prompt", text: CASES[name], label: name });
  await done;
  // 図の描画など、応答が終わった後に遅れて出る更新を待つ
  await sleep(2500);
}

const metrics: any = await new Promise((r) => { results.set(++id, r); send({ type: "metrics", id }); });
metrics.readyMs = readyMs;
metrics.prewarm = prewarm;
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify(metrics, null, 2));
console.log(JSON.stringify(metrics));
send({ type: "quit" });
host.on("exit", () => process.exit(0));
