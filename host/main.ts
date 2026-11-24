// Neovimから起動されるホスト。標準入出力で1行1メッセージのJSONをやり取りする。
// 画像の本体は一時ファイルに書き、Neovimへはその場所だけを知らせる(端末へ書くのはNeovimだけにするため)。
import { writeFileSync, existsSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CdpHost, type Frame } from "./cdp";

const send = (msg: any) => process.stdout.write(JSON.stringify(msg) + "\n");
const host = new CdpHost();
const dir = tmpdir();

let seq = 0;
let awaitingAck = false;
let latest: Frame | null = null;
let appliedKey = 0;
const written = new Map<number, string>();

function emit(f: Frame) {
  awaitingAck = true;
  const n = ++seq;
  // 端末が「読んだら消してよい一時ファイル」と認めるのは、名前にこの文字列を含むものだけ
  const path = join(dir, `tty-graphics-protocol-wp-${process.pid}-${n}.png`);
  writeFileSync(path, f.data);
  written.set(n, path);
  send({ type: "frame", seq: n, path, key: appliedKey, hostMs: +(performance.now() - f.receivedAt).toFixed(2) });
}

// 表示が追いつかないときは途中のコマを捨て、最新の1枚だけを次に出す
host.onFrame = (f) => {
  if (awaitingAck) latest = f;
  else emit(f);
};

function onShown(n: number) {
  awaitingAck = false;
  // 端末が読み終えたファイルは端末自身が消す。数コマ前のものが残っていたら読まれなかったので片付ける。
  for (const [k, p] of written) {
    if (k > n - 3) continue;
    written.delete(k);
    if (existsSync(p)) { unlinkSync(p); send({ type: "unconsumed", seq: k }); }
  }
  if (latest) { const f = latest; latest = null; emit(f); }
}

async function handle(msg: any) {
  switch (msg.type) {
    case "open":
      await host.start({ url: msg.url, width: msg.width, height: msg.height, dpr: msg.dpr });
      await host.startScreencast("png");
      await host.eval("window.wp && wp.ready", true);
      send({ type: "ready" });
      break;
    case "resize":
      await host.resize(msg.width, msg.height, msg.dpr);
      break;
    case "scroll":
      await host.eval(`wp.scrollBy(${Number(msg.dy)})`);
      appliedKey = msg.key ?? appliedKey;
      break;
    case "eval": {
      const value = await host.eval(msg.expr, true).catch((e) => ({ error: String(e) }));
      if (msg.id) send({ type: "result", id: msg.id, value });
      break;
    }
    case "shown":
      onShown(msg.seq);
      break;
    case "quit":
      await shutdown();
      break;
  }
}

async function shutdown() {
  await host.stop().catch(() => {});
  for (const p of written.values()) if (existsSync(p)) unlinkSync(p);
  process.exit(0);
}

let buf = "";
process.stdin.on("data", (d) => {
  buf += d.toString();
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (line.trim()) handle(JSON.parse(line)).catch((e) => send({ type: "error", message: String(e?.stack ?? e) }));
  }
});
// Neovimが落ちたときにChromeを残さない
process.stdin.on("end", shutdown);
process.on("SIGTERM", shutdown);
