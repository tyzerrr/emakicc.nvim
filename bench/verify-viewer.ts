// 拡大ビューアを、Neovimと同じ経路(ホストへのマウス・ホイールのメッセージ)で操作し、各段階の画面を保存する。
// Claudeは呼ばず、複雑な図を含む発言を直接流し込む。
// 使い方: bun bench/verify-viewer.ts <保存先ディレクトリ> [倍率]
import { spawn } from "node:child_process";
import { join } from "node:path";

const outDir = process.argv[2];
const dpr = Number(process.argv[3] ?? 1);
const root = join(import.meta.dir, "..");
const host = spawn("bun", [join(root, "host/main.ts")], { stdio: ["pipe", "pipe", "inherit"] });
const send = (m: any) => host.stdin.write(JSON.stringify(m) + "\n");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let id = 0;
const waiters = new Map<number, (v: any) => void>();
const call = <T = any>(msg: any) => new Promise<T>((r) => { waiters.set(++id, r); send({ ...msg, id }); });
const evaluate = <T = any>(expr: string) => call<T>({ type: "eval", expr });
const snapshot = (name: string) => call({ type: "snapshot", path: join(outDir, name) });
const notes: any[] = [];
let onReady = () => {};

let buf = "";
host.stdout.on("data", (d) => {
  buf += d.toString();
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const msg = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (msg.type === "frame") send({ type: "shown", seq: msg.seq });
    else if (msg.type === "ready") onReady();
    else if (msg.type === "result") { waiters.get(msg.id)?.(msg.value); waiters.delete(msg.id); }
    else if (msg.type === "page") notes.push(msg);
    else if (msg.type === "error") console.error("host error:", msg.message);
  }
});

const actors = ["ブラウザ", "CDN", "API Gateway", "認証", "注文", "在庫", "決済", "配送", "通知"];
const seq = ["sequenceDiagram", "  autonumber", ...actors.map((a, i) => `  participant P${i} as ${a}`)];
for (let i = 0; i < 26; i++) {
  const from = i % (actors.length - 1), to = (from + 1 + (i % 3)) % actors.length;
  seq.push(`  P${from}${i % 4 === 3 ? "-->>" : "->>"}P${to}: ${actors[to]}へ依頼 ${i + 1}`);
  if (i % 7 === 3) seq.push(`  Note over P${from},P${to}: ここで再試行することがある`);
}
const text = "## 注文の流れ\n\n```mermaid\n" + seq.join("\n") + "\n```\n\n在庫の確保に失敗したときは、決済の前に打ち切ります。";

const ready = new Promise<void>((r) => (onReady = r));
const W = 700, H = 760;
send({ type: "open", url: "file://" + join(root, "web/index.html"), width: W, height: H, dpr });
await ready;
await evaluate(`emakicc.set(0, ${JSON.stringify({ kind: "text", text, streaming: false })})`);
await sleep(1500);
await snapshot("viewer-0-chat.png");

// 拡大ボタンの位置を調べ、Neovimが送るのと同じ「画像の画素での位置」でクリックする
const b = await evaluate<{ x: number; y: number }>(`(() => { const r = document.querySelector(".expand").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
const click = async (x: number, y: number) => {
  send({ type: "mouse", action: "mousePressed", x: x * dpr, y: y * dpr, count: 1 });
  send({ type: "mouse", action: "mouseReleased", x: x * dpr, y: y * dpr, count: 1 });
  await sleep(400);
};
await click(b.x, b.y);
const opened = await evaluate("emakicc.viewerState()");
await snapshot("viewer-1-open.png");

// 図の中ほどにあるメッセージの文字を中心に、Ctrl+スクロールで拡大
const target = await evaluate<{ x: number; y: number }>(`(() => { const t = [...document.querySelectorAll("#viewer .messageText")]; const r = t[Math.floor(t.length / 2)].getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
// Neovimは1イベントを 0.03 として送る。トラックパッドのひと振り(40イベント)ぶん。
for (let i = 0; i < 40; i++) send({ type: "wheel", dx: 0, dy: -0.03, x: target.x * dpr, y: target.y * dpr, ctrl: true });
await sleep(500);
const zoomed = await evaluate("emakicc.viewerState()");
await snapshot("viewer-2-zoomed.png");

// ドラッグで左上へ引っ張る(図の右下の方を見る)
send({ type: "mouse", action: "mousePressed", x: 500 * dpr, y: 500 * dpr, count: 1 });
for (let i = 1; i <= 10; i++) send({ type: "mouse", action: "mouseMoved", x: (500 - i * 30) * dpr, y: (500 - i * 20) * dpr });
send({ type: "mouse", action: "mouseReleased", x: 200 * dpr, y: 300 * dpr, count: 1 });
await sleep(500);
const dragged = await evaluate("emakicc.viewerState()");
await snapshot("viewer-3-dragged.png");

// 全体図(左下)の右下寄りをクリックして、そこへ飛ぶ
const mini = await evaluate<{ x: number; y: number; w: number; h: number }>(`(() => { const r = document.querySelector("#viewer .map").getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; })()`);
await click(mini.x + mini.w * 0.8, mini.y + mini.h * 0.8);
const jumped = await evaluate("emakicc.viewerState()");
await snapshot("viewer-4-jumped.png");

// 2本指スクロール(移動)と、ツールバーの「全体」「✕」
send({ type: "wheel", dx: 120, dy: 60, x: 300 * dpr, y: 300 * dpr, ctrl: false });
await sleep(300);
const scrolled = await evaluate("emakicc.viewerState()");
const bar = await evaluate<Record<string, { x: number; y: number }>>(`Object.fromEntries([...document.querySelectorAll("#viewer .bar button")].map((b) => { const r = b.getBoundingClientRect(); return [b.dataset.act, { x: r.left + r.width / 2, y: r.top + r.height / 2 }]; }))`);
await click(bar.fit.x, bar.fit.y);
const fitted = await evaluate("emakicc.viewerState()");
await click(bar.close.x, bar.close.y);
const closed = await evaluate("emakicc.viewerState()");

const brief = (s: any) => ({ open: s.open, scale: +s.scale.toFixed(3), x: Math.round(s.x), y: Math.round(s.y) });
console.log(JSON.stringify({ dpr, opened: brief(opened), zoomed: brief(zoomed), dragged: brief(dragged), jumped: { ...brief(jumped), centerFractionX: +((jumped.stage.w / 2 - jumped.x) / (jumped.content.w * jumped.scale)).toFixed(2), centerFractionY: +((jumped.stage.h / 2 - jumped.y) / (jumped.content.h * jumped.scale)).toFixed(2) }, scrolled: brief(scrolled), fitted: brief(fitted), closed: closed.open, content: opened.content, stage: opened.stage, notes }, null, 1));
send({ type: "quit" });
host.on("exit", () => process.exit(0));
