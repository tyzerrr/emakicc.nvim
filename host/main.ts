// Neovimから起動されるホスト。標準入出力で1行1メッセージのJSONをやり取りする。
// 画像の本体は一時ファイルに書き、Neovimへはその場所だけを知らせる(端末へ書くのはNeovimだけにするため)。
import { writeFileSync, existsSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CdpHost, type Frame } from "./cdp";
import { ClaudeSession } from "./claude";
import { addUser, apply, create } from "./conversation";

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
  lastFrame = f;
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

const conversation = create();
let claude: ClaudeSession | null = null;
let lastFrame: Frame | null = null;
const dirty = new Set<number>();
let flushing = false;
let lastBusy = false;

// 文章は数msおきに届く。届くたびにページを更新すると描画が追いつかないので、変わった発言をまとめて送る。
async function flush() {
  if (flushing) return;
  flushing = true;
  while (dirty.size || lastBusy !== conversation.busy) {
    const indexes = [...dirty].sort((a, b) => a - b);
    dirty.clear();
    const calls = indexes.map((i) => `wp.set(${i}, ${JSON.stringify(conversation.items[i])})`);
    if (lastBusy !== conversation.busy) {
      lastBusy = conversation.busy;
      calls.push(`wp.status(${JSON.stringify({ busy: lastBusy })})`);
      send({ type: "state", busy: lastBusy, sessionId: conversation.sessionId, model: conversation.model });
    }
    await host.eval(calls.join(";") + ";0").catch((e) => send({ type: "error", message: String(e) }));
  }
  flushing = false;
}

function mark(indexes: number[]) {
  for (const i of indexes) dirty.add(i);
  flush();
}

function startClaude(msg: any) {
  claude = new ClaudeSession({ cwd: msg.cwd, bin: msg.claude, resume: msg.resume, appendSystemPrompt: msg.appendSystemPrompt });
  claude.onEvent = (event) => mark(apply(conversation, event));
  claude.onExit = (code, stderr) => {
    if (!conversation.busy) return;
    // 応答の途中でプロセスが落ちたら、待ち続けないように理由を出して終わらせる
    mark(apply(conversation, { type: "result", is_error: true, result: `claude が終了しました (code ${code})\n${stderr}`.trim() }));
  };
}

async function handle(msg: any) {
  switch (msg.type) {
    case "open":
      await host.start({ url: msg.url, width: msg.width, height: msg.height, dpr: msg.dpr });
      await host.startScreencast("png");
      await host.eval("window.wp && wp.ready", true);
      if (msg.chat) startClaude(msg.chat);
      send({ type: "ready" });
      break;
    case "prompt":
      if (!claude) break;
      mark(addUser(conversation, msg.text));
      claude.prompt(msg.text);
      break;
    case "interrupt":
      claude?.interrupt();
      break;
    case "snapshot":
      // 端末に送った最新のコマをそのまま保存する(見た目を後から確かめるため)
      if (lastFrame) writeFileSync(msg.path, lastFrame.data);
      send({ type: "result", id: msg.id, value: !!lastFrame });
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
  claude?.stop();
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
