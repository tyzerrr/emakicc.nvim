// Neovimから起動されるホスト。標準入出力で1行1メッセージのJSONをやり取りする。
// 画像の本体は一時ファイルに書き、Neovimへはその場所だけを知らせる(端末へ書くのはNeovimだけにするため)。
import { writeFileSync, existsSync, unlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { CdpHost, type Frame } from "./cdp";
import { ClaudeSession } from "./claude";
import { commandList, modelChoices } from "./commands";
import { addUser, apply, create, fail, interrupt, pendingPermissions, permissionSummary, resolvePermission, type Conversation, type Decision } from "./conversation";
import { listSessions, loadTranscript, readTranscript, transcriptPath } from "./transcript";
import { autoModeAvailable, nextMode } from "./modes";
import { effortQuery, initialModel, modelFromLabel, modelName, parseAnsi, parseEffortStatus, rateLimits, readSettings, statusInput, type RateLimits } from "./status";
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
// e2eテストは、この待ち時間だけを環境変数で短くして同じ流れを確かめる。
const UNREAD_GRACE_MS = Number(process.env.EMAKICC_UNREAD_GRACE_MS) || 5000;

function emit(f: Frame) {
  awaitingAck = true;
  const n = ++seq;
  // 端末が「読んだら消してよい一時ファイル」と認めるのは、名前にこの文字列を含むものだけ
  const path = join(dir, `tty-graphics-protocol-emakicc-${process.pid}-${n}.png`);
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

// ページからの知らせ(拡大ビューアの開閉など)はNeovimへそのまま渡す。許可の確認への答えだけはここで処理する。
host.onNotify = (message) => {
  if (message.event === "permission") answerPermission(sessions.get(message.tab), message.id, message.decision);
  else send({ type: "page", ...message });
};
host.onSpawn = (pid, profile) => send({ type: "chrome", pid, profile });
// Chromeがなければ何も描けない。壊れた画面を残さないよう、理由を知らせて終了する(Neovim側が会話画面を閉じる)。
function fatal(message: string) {
  send({ type: "fatal", message });
  shutdown(1);
}
host.onExit = (reason) => fatal(`${reason}。もう一度開いてください。`);

// 想定していない失敗でホストが黙って落ちると、会話画面が固まったまま理由が分からない。知らせて動き続ける。
process.on("uncaughtException", (e) => send({ type: "error", message: String(e?.stack ?? e) }));
process.on("unhandledRejection", (e: any) => send({ type: "error", message: String(e?.stack ?? e) }));
// どんな終わり方でもChromeを残さない
process.on("exit", () => host.killNow());

// ---- 会話(タブごとに1つ) ----
type Session = {
  tab: string;
  conversation: Conversation;
  claude: ClaudeSession;
  dirty: Set<number>;
  flushing: boolean;
  lastBusy: boolean;
  lastActivity: string | null;
  // Neovimに知らせた、答え待ちの確認(要求IDを連ねたもの)
  lastPermissions: string;
  // ページに送った、やることリストの版
  lastTasks: number;
  // ページに出ている発言の数。質問を取り戻して会話が短くなったら、余った分をページから消す。
  shown: number;
  pendingRecvAt?: number;
  pendingVisual: boolean;
  turn: TurnRecord | null;
  // initialize で受け取ったモデルの一覧(表示名を引く)と、Neovimに最後に送った状態
  models?: any[];
  // init が届くまでの許可のモード(initialize で分かる)
  initialMode?: string;
  // 別のプロセスに聞いた今の effort と、それを聞いたときの条件(モデルなど)
  baseEffort?: string | null;
  effortKey?: string;
  lastStatus: string;
  statusTimer?: ReturnType<typeof setTimeout>;
  statusRunning: boolean;
  statusAgain: boolean;
  // モードを変える命令の ID と、変える前のモード(断られたら戻す)
  modeRequests?: Map<string, string>;
  // 閉じた後にも、止めたClaudeの最後の出力が届くことがある。それを画面に出すと、消した会話の表示が復活してしまう。
  closed: boolean;
};
const sessions = new Map<string, Session>();
let chat: { cwd: string; claude?: string; appendSystemPrompt?: string; prewarm?: boolean; permissionMode?: string; model?: string; effort?: string } | null = null;
// 上限の使用率はアカウント全体のもので、どの会話の応答にも同じものが届く
let limits: RateLimits = {};
let active: string | null = null;
const DEFAULT_TAB = "1";

// 文章は数msおきに届く。届くたびにページを更新すると描画が追いつかないので、変わった発言をまとめて送る。
async function flush(s: Session) {
  if (s.flushing) return;
  s.flushing = true;
  const c = s.conversation;
  while (!s.closed && (s.dirty.size || s.lastBusy !== c.busy || s.lastActivity !== c.activity || s.lastPermissions !== pendingPermissions(c).join() || s.lastTasks !== c.tasksVersion || s.shown > c.items.length)) {
    // 取り戻した質問は、送る前に会話から外れていることがある
    const indexes = [...s.dirty].filter((i) => i < c.items.length).sort((a, b) => a - b);
    s.dirty.clear();
    let update: Update | null = null;
    if (indexes.length && s.turn && s.pendingRecvAt !== undefined) {
      update = { recvAt: s.pendingRecvAt, visual: s.pendingVisual };
      s.turn.updates.push(update);
    }
    s.pendingRecvAt = undefined;
    s.pendingVisual = false;
    const tab = JSON.stringify(s.tab);
    const calls = indexes.map((i) => `emakicc.set(${tab}, ${i}, ${JSON.stringify(c.items[i])})`);
    if (s.shown > c.items.length) calls.unshift(`emakicc.trim(${tab}, ${c.items.length})`);
    s.shown = c.items.length;
    if (s.lastTasks !== c.tasksVersion) {
      s.lastTasks = c.tasksVersion;
      calls.push(`emakicc.tasks(${tab}, ${JSON.stringify(c.tasks)})`);
    }
    if (s.lastBusy !== c.busy || s.lastActivity !== c.activity) {
      const busyChanged = s.lastBusy !== c.busy;
      s.lastBusy = c.busy;
      s.lastActivity = c.activity;
      calls.push(`emakicc.status(${tab}, ${JSON.stringify({ busy: s.lastBusy, activity: s.lastActivity })})`);
      if (busyChanged) send({ type: "state", tab: s.tab, busy: s.lastBusy, sessionId: c.sessionId, model: c.model });
    }
    const waiting = pendingPermissions(c);
    if (s.lastPermissions !== waiting.join()) {
      s.lastPermissions = waiting.join();
      const first = c.requests.get(waiting[0]);
      send({
        type: "permission", tab: s.tab, count: waiting.length,
        tool: first ? (c.items[first.item] as any).tool : undefined, summary: waiting.length ? permissionSummary(c, waiting[0]) : undefined,
      });
    }
    await host.eval(calls.join(";") + ";0").catch((e) => send({ type: "error", message: String(e) }));
    if (update) update.evalAt = now();
  }
  s.flushing = false;
}

function mark(s: Session, indexes: number[], visual = true) {
  if (s.closed) return;
  if (indexes.length) { s.pendingRecvAt ??= now(); s.pendingVisual ||= visual; }
  for (const i of indexes) s.dirty.add(i);
  flush(s);
}

function onClaudeEvent(s: Session, event: any) {
  const t = now();
  if (event.type === "system" && event.subtype === "init") startup.claudeInitMs ??= Math.round(t - startup.claudeSpawnAt);
  const turn = s.turn;
  if (turn && !turn.resultAt) {
    turn.firstEventAt ??= t;
    if (event.type === "stream_event" && event.event?.delta?.type === "text_delta" && event.event.delta.text) turn.firstTextAt ??= t;
    if (event.type === "result") {
      turn.resultAt = t;
      turn.reported = { ttftMs: event.ttft_ms, apiMs: event.duration_api_ms };
    }
  }
  const pendingMode = event.type === "control_response" ? s.modeRequests?.get(event.response?.request_id) : undefined;
  if (pendingMode !== undefined) {
    s.modeRequests!.delete(event.response.request_id);
    if (event.response.subtype === "error") {
      s.conversation.permissionMode = pendingMode;
      send({ type: "error", message: `モードを変えられませんでした: ${event.response.error ?? "unknown error"}` });
      scheduleStatus(s);
    }
    return;
  }
  // ブロックの終わりの合図は、たいてい見た目を変えない(書きかけの印が外れるだけ)
  mark(s, apply(s.conversation, event), !(event.type === "stream_event" && event.event?.type === "content_block_stop"));
  if (event.type === "rate_limit_event") {
    limits = rateLimits(limits, event);
    for (const other of sessions.values()) scheduleStatus(other);
  } else if ((event.type === "system" && (event.subtype === "init" || event.subtype === "status")) || event.type === "result") scheduleStatus(s);
  // ツールが終わった後は、ディスク上のファイルが変わっているかもしれない。Bash でも書き換えられるので、ツールの種類では絞らない。
  if (!s.closed && event.type === "user" && Array.isArray(event.message?.content) && event.message.content.some((b: any) => b?.type === "tool_result")) {
    send({ type: "files", tab: s.tab });
  }
}

// msg.loadFrom: それまでの会話を画面に出すために読み込むセッション(再開・引き継ぎのとき)
function newSession(msg: { tab: string; sessionId?: string; resume?: string; fork?: boolean; loadFrom?: string }) {
  if (!chat || sessions.has(msg.tab)) return;
  const conversation = msg.loadFrom ? loadTranscript(readTranscript(chat.cwd, msg.loadFrom)) : create();
  const claude = new ClaudeSession({ cwd: chat.cwd, bin: chat.claude, sessionId: msg.sessionId, resume: msg.resume, fork: msg.fork, appendSystemPrompt: chat.appendSystemPrompt, permissionMode: chat.permissionMode, model: chat.model, effort: chat.effort });
  const s: Session = { tab: msg.tab, conversation, claude, dirty: new Set(), flushing: false, lastBusy: false, lastActivity: null, lastPermissions: "", lastTasks: 0, shown: 0, lastStatus: "", statusRunning: false, statusAgain: false, pendingVisual: false, turn: null, closed: false };
  sessions.set(msg.tab, s);
  claude.onSpawn = () => { startup.claudeSpawnAt ??= now(); };
  claude.onEvent = (event) => onClaudeEvent(s, event);
  claude.onInitialize = (response) => {
    if (s.closed) return;
    send({ type: "commands", tab: s.tab, commands: commandList(response), models: modelChoices(response) });
    s.models = response?.models;
    if (typeof response?.current_permission_mode === "string") s.initialMode = response.current_permission_mode;
    scheduleStatus(s);
  };
  claude.onExit = (code, stderr) => {
    if (!conversation.busy) return;
    // 応答の途中でプロセスが落ちたら、待ち続けないように理由を出して終わらせる
    if (s.turn && !s.turn.resultAt) s.turn.resultAt = now();
    mark(s, fail(conversation, (code === null ? stderr : `claude が終了しました (code ${code})\n${stderr}`).trim()));
  };
  // 起動(設定の読み込みやフックの実行)に数秒かかるので、最初の質問を待たずに始めておく
  if (chat.prewarm !== false) claude.start();
  return s;
}

// ---- 状態表示(入力欄の上のモード・effort・モデルと、下の statusLine) ----
// 続けて届くイベントごとに statusLine のコマンドを動かさないよう、少し待ってまとめる
function scheduleStatus(s: Session) {
  if (s.closed) return;
  clearTimeout(s.statusTimer);
  s.statusTimer = setTimeout(() => updateStatus(s), 150);
}

// statusLine のコマンドを、Claude Code と同じく標準入力に情報を渡して動かし、標準出力を受け取る
function runStatusLine(command: string, input: string, cwd: string): Promise<string | null> {
  return new Promise((resolve) => {
    const proc = spawn("sh", ["-c", command], { cwd, stdio: ["pipe", "pipe", "ignore"] });
    let out = "";
    // 固まったスクリプトのせいで表示が止まらないよう、待つのは少しだけにする
    const timer = setTimeout(() => { proc.kill("SIGKILL"); resolve(null); }, 3000);
    proc.stdout!.on("data", (d) => { out += d.toString(); });
    proc.once("error", () => { clearTimeout(timer); resolve(null); });
    proc.once("close", () => { clearTimeout(timer); resolve(out.trim() ? out : null); });
    proc.stdin!.on("error", () => {});
    proc.stdin!.end(input);
  });
}

// 今の effort は別のプロセスに聞く(数秒かかる)。同じ条件の問い合わせは、タブが違ってもまとめる。
const effortAnswers = new Map<string, { at: number; answer: Promise<string | null> }>();
const effortProcs = new Set<ChildProcess>();
// 設定を書き換えたときに古い答えを使い続けないよう、しばらくしたら聞き直す
const EFFORT_TTL_MS = 5 * 60 * 1000;

function askEffort(bin: string, args: string[], cwd: string): Promise<string | null> {
  return new Promise((resolve) => {
    const proc = spawn(bin, args, { cwd, stdio: ["ignore", "pipe", "ignore"] });
    effortProcs.add(proc);
    let out = "";
    const timer = setTimeout(() => proc.kill("SIGKILL"), 20000);
    proc.stdout!.on("data", (d) => { out += d.toString(); });
    const done = (value: string | null) => { clearTimeout(timer); effortProcs.delete(proc); resolve(value); };
    proc.once("error", () => done(null));
    proc.once("close", () => {
      try { done(parseEffortStatus(JSON.parse(out).result)); } catch { done(null); }
    });
  });
}

function refreshEffort(s: Session, model: string) {
  if (!chat) return;
  // /effort auto の後は、起動時に渡した値も使わずモデルの既定に戻る
  const flag = s.conversation.effort === "auto" ? undefined : chat.effort;
  const key = JSON.stringify([chat.cwd, model, flag ?? null]);
  let entry = effortAnswers.get(key);
  const fresh = !!entry && now() - entry.at <= EFFORT_TTL_MS;
  if (s.effortKey === key && fresh) return;
  // モデルが変わったら、前のモデルの値は出さない
  if (s.effortKey !== key) s.baseEffort = undefined;
  s.effortKey = key;
  if (!entry || !fresh) {
    entry = { at: now(), answer: askEffort(chat.claude ?? "claude", effortQuery(model, flag), chat.cwd) };
    effortAnswers.set(key, entry);
  }
  entry.answer.then((effort) => {
    if (s.effortKey !== key) return;
    s.baseEffort = effort;
    scheduleStatus(s);
  });
}

// /model で選んだ直後は、まだ前のモデルの init しか届いていない
function currentModelId(s: Session, settingsModel: string | null): string | null {
  const c = s.conversation;
  // 起動時に渡したモデル(--model)は、設定ファイルのモデルより優先される
  return c.modelLabel ? modelFromLabel(s.models, c.modelLabel) : c.model ?? initialModel(s.models, chat?.model ?? settingsModel);
}

// mode を省くと、Shift+Tab と同じく次のモードにする。表示は Claude Code の知らせを待たずに変える。
function changeMode(s: Session, mode: unknown) {
  if (!chat) return;
  const c = s.conversation;
  const current = c.permissionMode ?? s.initialMode ?? "default";
  const next = typeof mode === "string" ? mode : nextMode(current, {
    // 起動時に許していなければ、Claude Code が断る
    bypass: chat.permissionMode === "bypassPermissions" || s.initialMode === "bypassPermissions",
    auto: autoModeAvailable(s.models, currentModelId(s, readSettings(chat.cwd, homedir()).model)),
  });
  (s.modeRequests ??= new Map()).set(s.claude.setPermissionMode(next), current);
  c.permissionMode = next;
  scheduleStatus(s);
}

async function updateStatus(s: Session) {
  if (s.closed || !chat) return;
  if (s.statusRunning) { s.statusAgain = true; return; }
  s.statusRunning = true;
  try {
    const c = s.conversation;
    const settings = readSettings(chat.cwd, homedir());
    const modelId = currentModelId(s, settings.model);
    const model = modelId ? modelName(s.models, modelId) : c.modelLabel ?? null;
    if (modelId) refreshEffort(s, modelId);
    // どのモデルか引けなかったら(opusplan など)、前のモデルの effort は出さない
    else { s.effortKey = undefined; s.baseEffort = undefined; }
    let lines = null;
    if (settings.statusLine) {
      const input = statusInput({
        sessionId: c.sessionId, transcriptPath: c.sessionId ? transcriptPath(chat.cwd, c.sessionId) : undefined, cwd: chat.cwd,
        model: modelId ?? undefined, modelName: model ?? undefined, version: c.version, outputStyle: c.outputStyle,
        costUsd: c.costUsd, contextTokens: c.contextTokens, contextWindow: c.contextWindow, rateLimits: limits,
      });
      const out = await runStatusLine(settings.statusLine, JSON.stringify(input), chat.cwd);
      lines = out === null ? null : parseAnsi(out);
    }
    // /effort で選んだ値を優先し、なければ別のプロセスに聞いた値。聞けなかったときは、起動時に渡した値や設定の値で補う。
    const chosen = c.effort && c.effort !== "auto" ? c.effort : null;
    const fallback = c.effort === "auto" ? null : chat.effort ?? settings.effort ?? null;
    const effort = chosen ?? (s.baseEffort === undefined || s.baseEffort === null ? fallback : s.baseEffort);
    const msg = { type: "status", tab: s.tab, mode: c.permissionMode ?? s.initialMode ?? null, effort, model, lines };
    const key = JSON.stringify(msg);
    if (!s.closed && key !== s.lastStatus) { s.lastStatus = key; send(msg); }
  } finally {
    s.statusRunning = false;
    if (s.statusAgain) { s.statusAgain = false; scheduleStatus(s); }
  }
}

// statusLine には時刻など、イベントがなくても変わるものがある
setInterval(() => { const s = active ? sessions.get(active) : undefined; if (s) scheduleStatus(s); }, 10000).unref();

async function selectSession(tab: string) {
  if (!sessions.has(tab)) return;
  active = tab;
  await host.eval(`emakicc.show(${JSON.stringify(tab)})`).catch(() => {});
}

async function openSession(msg: any) {
  const s = newSession(msg);
  if (!s) return;
  await selectSession(s.tab);
  // 読み込んだ過去の会話をまとめて画面に出す
  mark(s, s.conversation.items.map((_, i) => i), false);
}

async function closeSession(tab: string) {
  const s = sessions.get(tab);
  if (!s) return;
  s.closed = true;
  clearTimeout(s.statusTimer);
  s.claude.stop();
  sessions.delete(tab);
  if (active === tab) active = null;
  await host.eval(`emakicc.drop(${JSON.stringify(tab)})`).catch(() => {});
}

// 許可の確認に答える。id を省くと、いちばん古い答え待ちの確認に答える(キー操作はこちら)。
function answerPermission(s: Session | undefined, id: string | undefined, decision: Decision) {
  if (!s || s.closed || !["allow", "always", "deny"].includes(decision)) return;
  const requestId = id ?? pendingPermissions(s.conversation)[0] ?? "";
  const resolved = resolvePermission(s.conversation, requestId, decision);
  if (!resolved) return;
  s.claude.respond(requestId, resolved.response);
  mark(s, resolved.changed);
}

// 配色を受け付けないページ(計測用のダミー画面など)でも止まらないようにする
const setTheme = (theme: unknown) => host.eval(`window.emakicc?.theme?.(${JSON.stringify(theme)})`).catch((e) => send({ type: "error", message: String(e) }));

const target = (msg: any) => sessions.get(msg.tab ?? active ?? DEFAULT_TAB);

async function metrics() {
  const page = await host.eval("JSON.stringify(emakicc.metrics ?? null)").then(JSON.parse).catch(() => null);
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
      try {
        await host.start({ url: msg.url, width: msg.width, height: msg.height, dpr: msg.dpr });
      } catch (e: any) {
        fatal(String(e?.message ?? e));
        break;
      }
      await host.eval("window.emakicc && emakicc.ready", true);
      // 画面を送り始める前に色を合わせる(既定の色の画面が一瞬見えるのを避ける)
      if (msg.theme) {
        await setTheme(msg.theme);
        // 配色に対応していないページ(計測用のダミー画面など)には、待つ手段がない
        await host.eval("window.emakicc?.painted?.()", true).catch(() => {});
      }
      await host.startScreencast("png");
      startup.chromeAndPageMs = Math.round(now() - t0);
      if (msg.chat) {
        chat = msg.chat;
        // タブを指定しない呼び出し(計測用のスクリプトなど)のために、最初の会話を1つ用意する
        if (msg.chat.session !== false) await openSession({ tab: DEFAULT_TAB, ...(msg.chat.session ?? {}) });
      }
      send({ type: "ready" });
      break;
    }
    case "theme":
      await setTheme(msg.theme);
      break;
    case "session.new":
      await openSession(msg);
      break;
    case "session.select":
      await selectSession(msg.tab);
      break;
    case "session.close":
      await closeSession(msg.tab);
      break;
    case "diff": {
      // Neovim の差分表示で開く、編集の前後の中身
      const edit = sessions.get(msg.tab)?.conversation.edits.get(msg.tool);
      send({ type: "result", id: msg.id, value: edit ? { path: edit.path, before: edit.before ?? null, after: edit.after ?? null } : null });
      break;
    }
    case "sessions.list":
      send({ type: "result", id: msg.id, value: chat ? listSessions(chat.cwd) : [] });
      break;
    case "prompt": {
      const s = target(msg);
      if (!s) break;
      turn = { label: msg.label, promptAt: now(), updates: [], frames: 0, frameBytes: 0, loopLagMaxMs: 0 };
      s.turn = turn;
      turns.push(turn);
      mark(s, addUser(s.conversation, msg.text));
      s.claude.prompt(msg.text);
      break;
    }
    case "mode": {
      const s = target(msg);
      if (s) changeMode(s, msg.mode);
      break;
    }
    case "interrupt": {
      const s = target(msg);
      if (!s) break;
      // msg.restore: 質問を入力欄に戻す(入力欄が空のときだけ Neovim が頼む)。removed は会話から質問を消したかどうか。
      const restored = interrupt(s.conversation, msg.restore === true);
      s.claude.interrupt();
      if (restored) {
        send({ type: "restore", tab: s.tab, text: restored.text, removed: restored.removed });
        mark(s, []);
      }
      break;
    }
    case "permission":
      answerPermission(target(msg), msg.id, msg.decision);
      break;
    case "refresh":
      // 会話画面を表示し直したとき、画面が変わっていなくても最新のコマを送り直す
      if (lastFrame && !awaitingAck) emit(lastFrame);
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
      await host.eval(`emakicc.scrollBy(${Number(msg.dy)})`);
      appliedKey = msg.key ?? appliedKey;
      break;
    case "wheel":
      await host.eval(`emakicc.wheel(${Number(msg.dx)}, ${Number(msg.dy)}, ${Number(msg.x) / host.scale}, ${Number(msg.y) / host.scale}, ${msg.ctrl === true})`);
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

// 会話の作成や切り替えは、前のものが終わってから順に行う(ページの準備ができる前に次が走ると表示が食い違う)。
// 大きさの変更も順に行う。起動の途中で届いたものをすぐ処理すると、起動時の大きさで上書きされて失われる。
// スクロールや受領の返事は待たせると体感が悪くなるので、届いたらすぐ処理する。
const ORDERED = new Set(["open", "theme", "resize", "session.new", "session.select", "session.close", "sessions.list", "prompt"]);
let chain: Promise<void> = Promise.resolve();
function dispatch(msg: any) {
  const run = () => handle(msg).catch((e) => { send({ type: "error", message: String(e?.stack ?? e) }); });
  if (ORDERED.has(msg.type)) chain = chain.then(run);
  else run();
}

let shuttingDown = false;
async function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const s of sessions.values()) s.claude.stop();
  for (const p of effortProcs) p.kill("SIGKILL");
  await host.stop().catch(() => {});
  for (const w of written.values()) if (existsSync(w.path)) unlinkSync(w.path);
  process.exit(code);
}

let buf = "";
// 長い行は読み込みの境目で1文字の途中で切れることがある。かたまりごとに文字へ直すと、そこが化ける。
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    let msg: any;
    try { msg = JSON.parse(line); } catch { send({ type: "error", message: `読めないメッセージを受け取りました: ${line.slice(0, 80)}` }); continue; }
    dispatch(msg);
  }
});
// Neovimが落ちたときにChromeを残さない
process.stdin.on("end", () => shutdown());
process.on("SIGTERM", () => shutdown());
