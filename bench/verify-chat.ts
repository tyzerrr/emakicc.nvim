// 本物のClaude Codeに質問し、端末へ送られるコマを画像として保存する(Neovimと端末は介さない)。
// 使い方: bun bench/verify-chat.ts <保存先ディレクトリ> <質問>
import { spawn } from "node:child_process";
import { join } from "node:path";

const outDir = process.argv[2];
const question = process.argv[3] ?? "ユーザーがログインするときの認証の流れを、シーケンス図で説明して。図の前後に短い説明も付けて。";
const root = join(import.meta.dir, "..");
const host = spawn("bun", [join(root, "host/main.ts")], { stdio: ["pipe", "pipe", "inherit"] });
const send = (m: any) => host.stdin.write(JSON.stringify(m) + "\n");

let frames = 0, id = 0, sawBusy = false, midTaken = false;
const waiters = new Map<number, () => void>();
const snapshot = (name: string) => new Promise<void>((r) => { waiters.set(++id, r); send({ type: "snapshot", id, path: join(outDir, name) }); });
const t0 = performance.now();

let buf = "";
host.stdout.on("data", async (d) => {
  buf += d.toString();
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const msg = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (msg.type === "frame") {
      frames++;
      send({ type: "shown", seq: msg.seq });
      // 図を受信している途中の見た目も残す
      if (sawBusy && !midTaken && frames > 25) { midTaken = true; snapshot("chat-mid.png"); }
    } else if (msg.type === "ready") {
      send({ type: "prompt", text: question });
    } else if (msg.type === "result") {
      waiters.get(msg.id)?.(); waiters.delete(msg.id);
    } else if (msg.type === "state") {
      if (msg.busy) sawBusy = true;
      else if (sawBusy) {
        await new Promise((r) => setTimeout(r, 1500));
        await snapshot("chat-end.png");
        send({ type: "eval", expr: "wp.scrollTo(0)" });
        await new Promise((r) => setTimeout(r, 500));
        await snapshot("chat-top.png");
        console.log(JSON.stringify({ frames, seconds: +((performance.now() - t0) / 1000).toFixed(1), model: msg.model }));
        send({ type: "quit" });
      }
    } else if (msg.type === "error") console.error("host error:", msg.message);
  }
});
host.on("exit", () => process.exit(0));
send({
  type: "open", url: "file://" + join(root, "web/index.html"), width: 760, height: 1000, dpr: 1,
  chat: { cwd: process.cwd(), appendSystemPrompt: "図(シーケンス図、フローチャート、構成図など)を示すときは、必ず mermaid のコードブロックで書く。文字で描いた図は使わない。" },
});
