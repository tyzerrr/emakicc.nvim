// Neovimから起動されるホスト。標準入出力で1行1メッセージのJSONをやり取りする。
// 画像の本体は一時ファイルに書き、Neovimへはその場所だけを知らせる(端末へ書くのはNeovimだけにするため)。
import { writeFileSync, existsSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CdpHost, type Frame } from "./cdp";
import { ClaudeSession } from "./claude";
import { addUser, apply, create } from "./conversation";
import { markShown, summarize, type Turn, type Update } from "./metrics";

const send = (msg: any) => process.stdout.write(JSON.stringify(msg) + "\n");
const now = () => performance.now();
const host = new CdpHost();
const dir = tmpdir();

// ---- 計測 ----
type TurnRecord = Turn & { label?: string; frames: number; frameBytes: number; loopLagMaxMs: number };
const startup: Record<string, number> = {};
const turns: TurnRecord[] = [];
let turn: TurnRecord | null = null;
let pendingRecvAt: number | undefined;
let pendingVisual = false;

// ホストの処理が詰まるとClaudeの出力を読むのも遅れる。詰まっていないことを確かめるために測る。
let lastTick = now();
setInterval(() => {
  const t = now();
  if (turn && !turn.resultAt) turn.loopLagMaxMs = Math.max(turn.loopLagMaxMs, t - lastTick - 5);
  lastTick = t;
}, 5);

// ---- 画像の送り出し ----
let seq = 0;
let awaitingAck = false;
let latest: Frame | null = null;
let lastFrame: Frame | null = null;
let appliedKey = 0;
const written = new Map<number, { path: string; receivedAt: number; writtenAt: number }>();
// 端末が読むのを待つ時間。端末の処理が遅れているときに、読まれる前のファイルを消してしまうと画像が出なくなる。
const UNREAD_GRACE_MS = 5000;

function emit(f: Frame) {
  awaitingAck = true;
  const n = ++seq;
  // 端末が「読んだら消してよい一時ファイル」と認めるのは、名前にこの文字列を含むものだけ
  const path = join(dir, `tty-graphics-protocol-wp-${process.pid}-${n}.png`);
  writeFileSync(path, f.data);
  written.set(n, { path, receivedAt: f.receivedAt, writtenAt: now() });
  send({ type: "frame", seq: n, path, key: appliedKey, hostMs: +(now() - f.receivedAt).toFixed(2) });
}

// 表示が追いつかないときは途中のコマを捨て、最新の1枚だけを次に出す
host.onFrame = (f) => {
  lastFrame = f;
  if (turn) { turn.frames++; turn.frameBytes += f.data.length; }
  if (awaitingAck) latest = f;
  else emit(f);
};

function onShown(n: number) {
  awaitingAck = false;
  const shown = written.get(n);
  if (shown) for (const t of turns.slice(-2)) markShown(t.updates, shown.receivedAt, now());
  // 端末が読み終えたファイルは端末自身が消す。十分待っても残っていたら読まれなかったので片付ける。
  for (const [k, w] of written) {
    if (k >= n || now() - w.writtenAt < UNREAD_GRACE_MS) continue;
    written.delete(k);
    if (existsSync(w.path)) { unlinkSync(w.path); send({ type: "unconsumed", seq: k }); }
  }
  if (latest) { const f = latest; latest = null; emit(f); }
}

// ページからの知らせ(拡大ビューアの開閉など)はNeovimへそのまま渡す
host.onNotify = (message) => send({ type: "page", ...message });

// ---- 会話 ----
const conversation = create();
let claude: ClaudeSession | null = null;
const dirty = new Set<number>();
let flushing = false;
let lastBusy = false;
let lastActivity: string | null = null;

// 文章は数msおきに届く。届くたびにページを更新すると描画が追いつかないので、変わった発言をまとめて送る。
async function flush() {
  if (flushing) return;
  flushing = true;
  while (dirty.size || lastBusy !== conversation.busy || lastActivity !== conversation.activity) {
    const indexes = [...dirty].sort((a, b) => a - b);
    dirty.clear();
    let update: Update | null = null;
    if (indexes.length && turn && pendingRecvAt !== undefined) {
      update = { recvAt: pendingRecvAt, visual: pendingVisual };
      turn.updates.push(update);
    }
    pendingRecvAt = undefined;
    pendingVisual = false;
    const calls = indexes.map((i) => `wp.set(${i}, ${JSON.stringify(conversation.items[i])})`);
    if (lastBusy !== conversation.busy || lastActivity !== conversation.activity) {
      const busyChanged = lastBusy !== conversation.busy;
      lastBusy = conversation.busy;
      lastActivity = conversation.activity;
      calls.push(`wp.status(${JSON.stringify({ busy: lastBusy, activity: lastActivity })})`);
      if (busyChanged) send({ type: "state", busy: lastBusy, sessionId: conversation.sessionId, model: conversation.model });
    }
    await host.eval(calls.join(";") + ";0").catch((e) => send({ type: "error", message: String(e) }));
    if (update) update.evalAt = now();
  }
  flushing = false;
}

function mark(indexes: number[], visual = true) {
  if (indexes.length) { pendingRecvAt ??= now(); pendingVisual ||= visual; }
  for (const i of indexes) dirty.add(i);
  flush();
}

function onClaudeEvent(event: any) {
  const t = now();
  if (event.type === "system" && event.subtype === "init") startup.claudeInitMs ??= Math.round(t - startup.claudeSpawnAt);
  if (turn && !turn.resultAt) {
    turn.firstEventAt ??= t;
    if (event.type === "stream_event" && event.event?.delta?.type === "text_delta" && event.event.delta.text) turn.firstTextAt ??= t;
    if (event.type === "result") {
      turn.resultAt = t;
      turn.reported = { ttftMs: event.ttft_ms, apiMs: event.duration_api_ms };
    }
  }
  // ブロックの終わりの合図は、たいてい見た目を変えない(書きかけの印が外れるだけ)
  mark(apply(conversation, event), !(event.type === "stream_event" && event.event?.type === "content_block_stop"));
}

function startClaude(msg: any) {
  claude = new ClaudeSession({ cwd: msg.cwd, bin: msg.claude, resume: msg.resume, appendSystemPrompt: msg.appendSystemPrompt });
  claude.onSpawn = () => { startup.claudeSpawnAt = now(); };
  claude.onEvent = onClaudeEvent;
  claude.onExit = (code, stderr) => {
    if (!conversation.busy) return;
    // 応答の途中でプロセスが落ちたら、待ち続けないように理由を出して終わらせる
    onClaudeEvent({ type: "result", is_error: true, result: `claude が終了しました (code ${code})\n${stderr}`.trim() });
  };
  // 起動(設定の読み込みやフックの実行)に数秒かかるので、最初の質問を待たずに始めておく
  if (msg.prewarm !== false) claude.start();
}

async function metrics() {
  const page = await host.eval("JSON.stringify(wp.metrics ?? null)").then(JSON.parse).catch(() => null);
  return {
    startup,
    page,
    turns: turns.map((t) => ({
      label: t.label,
      ...summarize(t),
      frames: t.frames,
      avgFrameKB: t.frames ? Math.round(t.frameBytes / t.frames / 1024) : 0,
      hostLoopLagMaxMs: Math.round(t.loopLagMaxMs * 10) / 10,
    })),
  };
}

async function handle(msg: any) {
  switch (msg.type) {
    case "open": {
      const t0 = now();
      await host.start({ url: msg.url, width: msg.width, height: msg.height, dpr: msg.dpr });
      await host.startScreencast("png");
      await host.eval("window.wp && wp.ready", true);
      startup.chromeAndPageMs = Math.round(now() - t0);
      if (msg.chat) startClaude(msg.chat);
      send({ type: "ready" });
      break;
    }
    case "prompt":
      if (!claude) break;
      turn = { label: msg.label, promptAt: now(), updates: [], frames: 0, frameBytes: 0, loopLagMaxMs: 0 };
      turns.push(turn);
      mark(addUser(conversation, msg.text));
      claude.prompt(msg.text);
      break;
    case "interrupt":
      claude?.interrupt();
      break;
    case "metrics":
      send({ type: "result", id: msg.id, value: await metrics() });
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
    case "wheel":
      await host.eval(`wp.wheel(${Number(msg.dx)}, ${Number(msg.dy)}, ${Number(msg.x) / host.scale}, ${Number(msg.y) / host.scale}, ${msg.ctrl === true})`);
      appliedKey = msg.key ?? appliedKey;
      break;
    case "mouse":
      await host.mouse(msg.action, Number(msg.x), Number(msg.y), msg.count ?? 1);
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
  for (const w of written.values()) if (existsSync(w.path)) unlinkSync(w.path);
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
