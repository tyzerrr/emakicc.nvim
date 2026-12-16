// Neovimから起動されるホスト。標準入出力で1行1メッセージのJSONをやり取りする。
// 画像の本体は一時ファイルに書き、Neovimへはその場所だけを知らせる(端末へ書くのはNeovimだけにするため)。
import { writeFileSync, existsSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CdpHost, type Frame } from "./cdp";
import { addUser, applyEvent, create, ensureSubagent, fail, interrupt, listSubagents, pendingPermissions, permissionSummary, resolvePermission, type Conversation, type Decision } from "./conversation";
import { formatUnifiedPatch } from "./diff";
import { loadImageAttachments } from "./images";
import { markShown, summarize, type Turn, type Update } from "./metrics";
import { DEFAULT_PROVIDER, ProviderRegistry, type AgentEvent, type AgentSession, type ChatConfig, type ProviderId, type SessionSummary } from "./provider";
import { ClaudeProvider } from "./providers/claude";
import { AcpProvider } from "./providers/acp";
import { AntigravityProvider } from "./providers/antigravity";
import { CodexProvider } from "./providers/codex";

const send = (msg: any) => process.stdout.write(JSON.stringify(msg) + "\n");
const now = () => performance.now();
const host = new CdpHost();
const dir = tmpdir();
const registry = new ProviderRegistry();
registry.register(new ClaudeProvider());
registry.register(new AcpProvider({ id: "acp", defaultCmd: "acp", defaultArgs: [] }));
registry.register(new AntigravityProvider());
registry.register(new CodexProvider());

// ---- 計測 ----
type TurnRecord = Turn & { label?: string; frames: number; frameBytes: number; loopLagMaxMs: number };
const startup: Record<string, number> = {};
const turns: TurnRecord[] = [];
let turn: TurnRecord | null = null;

// ホストの処理が詰まるとエージェントの出力を読むのも遅れる。詰まっていないことを確かめるために測る。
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

// ページからの知らせ(拡大ビューアの開閉など)はNeovimへそのまま渡す。許可の確認・サブエージェント開閉はここで処理する。
host.onNotify = (message) => {
  if (message.event === "permission") answerPermission(sessions.get(message.tab), message.id, message.decision);
  else if (message.event === "subagent_open") dispatch({ type: "subagent.open", tab: message.tab, tool: message.tool });
  else if (message.event === "subagent_close") dispatch({ type: "subagent.close", tab: message.tab });
  else send({ type: "page", ...message });
};
host.onSpawn = (pid, profile) => send({ type: "chrome", pid, profile });
// Chromeがなければ何も描けない。自動再接続でも復旧できなかったときだけ、理由を知らせて終了する(Neovim側が会話画面を閉じる)。
function fatal(message: string) {
  send({ type: "fatal", message });
  shutdown(1);
}
host.onExit = (reason) => fatal(`${reason}。もう一度開いてください。`);
// ページ再読込や Chrome 再起動で画面が作り直されたとき、配色と全タブの会話をそのまま復元する
host.onRestore = async (evalRaw) => {
  await evalRaw("window.emakicc && emakicc.ready", true);
  if (currentZoom !== 1) {
    await evalRaw(`window.emakicc?.setZoom?.(${JSON.stringify(currentZoom)})`).catch(() => {});
  }
  if (currentTheme) {
    await evalRaw(`window.emakicc?.theme?.(${JSON.stringify(currentTheme)})`).catch(() => {});
  }
  if (currentTheme || currentZoom !== 1) {
    await evalRaw("window.emakicc?.painted?.()", true).catch(() => {});
  }
  for (const s of sessions.values()) {
    if (s.closed) continue;
    const c = s.conversation;
    // 復元中に届いた新しい差分を取りこぼさないよう、送る前のスナップショットを取ってから dirty を空にする
    const items = [...c.items];
    const tasks = c.tasks;
    const tasksVersion = c.tasksVersion;
    const busy = c.busy;
    const activity = c.activity;
    s.dirty.clear();
    s.shown = items.length;
    s.lastTasks = tasksVersion;
    s.lastBusy = busy;
    s.lastActivity = activity;
    const tab = JSON.stringify(s.tab);
    const calls = items.map((item, i) => `emakicc.set(${tab}, ${i}, ${JSON.stringify(item)})`);
    if (tasks.length) calls.push(`emakicc.tasks(${tab}, ${JSON.stringify(tasks)})`);
    calls.push(`emakicc.status(${tab}, ${JSON.stringify({ busy, activity })})`);
    if (calls.length) await evalRaw(calls.join(";") + ";0");
    // ページ復元と Neovim への応答状態通知は別に管理し、再接続中に届いた turn_end の通知を落とさない
    if (s.reportedBusy !== busy) {
      s.reportedBusy = busy;
      send({ type: "state", tab: s.tab, busy, sessionId: c.sessionId, model: c.model });
    }
    if (s.openSubagent) {
      const sub = c.subagents.get(s.openSubagent);
      if (sub) {
        const vid = subViewId(s.tab, s.openSubagent);
        const subItems = [...sub.conversation.items];
        c.subagentDirty.get(s.openSubagent)?.clear();
        s.subagentShown.set(s.openSubagent, subItems.length);
        const meta = subagentBarMeta(s, s.openSubagent);
        s.lastSubagentMeta = meta ? JSON.stringify(meta) : "";
        const subCalls = subItems.map((item, i) => `emakicc.set(${JSON.stringify(vid)}, ${i}, ${JSON.stringify(item)})`);
        subCalls.push(`emakicc.status(${JSON.stringify(vid)}, ${JSON.stringify({ busy: sub.conversation.busy, activity: sub.conversation.activity })})`);
        await evalRaw(subCalls.join(";") + ";0");
      } else {
        s.openSubagent = null;
      }
    }
  }
  if (active && sessions.has(active)) {
    const cur = sessions.get(active)!;
    if (cur.openSubagent) {
      const meta = subagentBarMeta(cur, cur.openSubagent);
      await evalRaw(`emakicc.openSubagent(${JSON.stringify(subViewId(cur.tab, cur.openSubagent))}, ${JSON.stringify(meta)})`);
    } else {
      await evalRaw(`emakicc.show(${JSON.stringify(active)})`);
    }
  }
  // 作り直したページは拡大ビューアが閉じた状態で始まるため、Neovim 側の状態も揃える
  send({ type: "page", event: "viewer", open: false });
};

// 想定していない失敗でホストが黙って落ちると、会話画面が固まったまま理由が分からない。知らせて動き続ける。
process.on("uncaughtException", (e) => send({ type: "error", message: String(e?.stack ?? e) }));
process.on("unhandledRejection", (e: any) => send({ type: "error", message: String(e?.stack ?? e) }));
// どんな終わり方でもChromeを残さない
process.on("exit", () => host.killNow());

// ---- 会話(タブごとに1つ) ----
type Session = {
  tab: string;
  provider: ProviderId;
  conversation: Conversation;
  agent: AgentSession;
  dirty: Set<number>;
  flushing: boolean;
  lastBusy: boolean;
  // Neovim に最後に通知した busy 状態(ページ側の復元状態 lastBusy と分けて管理する)
  reportedBusy: boolean;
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
  lastStatus: string;
  // 閉じた後にも、止めたエージェントの最後の出力が届くことがある。それを画面に出すと、消した会話の表示が復活してしまう。
  closed: boolean;
  // 現在ドリルダウン表示しているサブエージェントの親ツールID
  openSubagent: string | null;
  subagentShown: Map<string, number>;
  lastSubagentMeta: string;
  lastSubagentStatus: string;
};
const sessions = new Map<string, Session>();
let chat: ChatConfig | null = null;
let currentTheme: unknown = null;
let currentZoom = 1;
let openedResolve: (() => void) | null = null;
const opened = new Promise<void>((r) => { openedResolve = r; });
let active: string | null = null;
let reportedSubagentKey = "";
const DEFAULT_TAB = "1";

function reportSubagentState(open: boolean, tab: string, tool?: string, title?: string) {
  const key = open ? `${tab}:${tool ?? ""}` : "";
  if (key === reportedSubagentKey) return;
  reportedSubagentKey = key;
  send({ type: "page", event: "subagent", open, tab, ...(open ? { tool, title } : {}) });
}

const subViewId = (tab: string, toolId: string) => `sub:${tab}:${toolId}`;

function subagentBarMeta(s: Session, toolId: string) {
  const item = s.conversation.items.find((it) => it.kind === "tool" && it.id === toolId) as Extract<import("./conversation").Item, { kind: "tool" }> | undefined;
  const sub = s.conversation.subagents.get(toolId);
  if (!item || !sub) return null;
  const toolCount = Math.max(
    item.progress?.toolUses ?? 0,
    item.children?.length ?? 0,
    sub.conversation.items.filter((x) => x.kind === "tool").length,
  );
  return {
    tab: s.tab,
    tool: toolId,
    title: sub.title,
    subagentType: sub.subagentType ?? null,
    status: item.status,
    toolCount,
  };
}

function hasPendingSubagentUpdate(s: Session): boolean {
  if (!s.openSubagent) return false;
  const sub = s.conversation.subagents.get(s.openSubagent);
  if (!sub) return false;
  const dirty = s.conversation.subagentDirty.get(s.openSubagent);
  if (dirty && dirty.size > 0) return true;
  const shown = s.subagentShown.get(s.openSubagent) ?? 0;
  if (shown !== sub.conversation.items.length) return true;
  const meta = subagentBarMeta(s, s.openSubagent);
  if ((meta ? JSON.stringify(meta) : "") !== s.lastSubagentMeta) return true;
  const statusKey = JSON.stringify({ busy: sub.conversation.busy, activity: sub.conversation.activity });
  return statusKey !== s.lastSubagentStatus;
}

// 文章は数msおきに届く。届くたびにページを更新すると描画が追いつかないので、変わった発言をまとめて送る。
async function flush(s: Session) {
  if (s.flushing) return;
  s.flushing = true;
  const c = s.conversation;
  while (!s.closed && (s.dirty.size || s.lastBusy !== c.busy || s.reportedBusy !== c.busy || s.lastActivity !== c.activity || s.lastPermissions !== pendingPermissions(c).join() || s.lastTasks !== c.tasksVersion || s.shown > c.items.length || hasPendingSubagentUpdate(s))) {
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
      s.lastBusy = c.busy;
      s.lastActivity = c.activity;
      calls.push(`emakicc.status(${tab}, ${JSON.stringify({ busy: s.lastBusy, activity: s.lastActivity })})`);
    }
    if (s.openSubagent) {
      const subId = s.openSubagent;
      const sub = c.subagents.get(subId);
      if (sub) {
        const sc = sub.conversation;
        const vid = JSON.stringify(subViewId(s.tab, subId));
        const dirtySet = c.subagentDirty.get(subId);
        const subShown = s.subagentShown.get(subId) ?? 0;
        const subIndexes = new Set<number>();
        if (dirtySet) {
          for (const idx of dirtySet) if (idx < sc.items.length) subIndexes.add(idx);
          dirtySet.clear();
        }
        for (let idx = subShown; idx < sc.items.length; idx++) subIndexes.add(idx);
        for (const idx of [...subIndexes].sort((a, b) => a - b)) {
          calls.push(`emakicc.set(${vid}, ${idx}, ${JSON.stringify(sc.items[idx])})`);
        }
        if (subShown > sc.items.length) calls.push(`emakicc.trim(${vid}, ${sc.items.length})`);
        s.subagentShown.set(subId, sc.items.length);
        const statusObj = { busy: sc.busy, activity: sc.activity };
        const statusKey = JSON.stringify(statusObj);
        if (statusKey !== s.lastSubagentStatus) {
          s.lastSubagentStatus = statusKey;
          calls.push(`emakicc.status(${vid}, ${statusKey})`);
        }
        const meta = subagentBarMeta(s, subId);
        const metaKey = meta ? JSON.stringify(meta) : "";
        if (metaKey !== s.lastSubagentMeta) {
          s.lastSubagentMeta = metaKey;
          if (meta && s.tab === active) calls.push(`emakicc.updateSubagentBar(${metaKey})`);
        }
      }
    }
    if (s.reportedBusy !== c.busy) {
      s.reportedBusy = c.busy;
      send({ type: "state", tab: s.tab, busy: s.reportedBusy, sessionId: c.sessionId, model: c.model });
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
    if (calls.length) {
      await host.eval(calls.join(";") + ";0", false, { retryOnDisconnect: true, skipAfterReload: true }).catch((e) => send({ type: "error", message: String(e) }));
    }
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

function onAgentEvent(s: Session, event: AgentEvent, visual = true) {
  if (s.closed) return;
  const t = now();
  const currentTurn = s.turn;
  if (currentTurn && !currentTurn.resultAt && event.type !== "history_prepend") {
    currentTurn.firstEventAt ??= t;
    if (event.type === "text_delta" && event.text) currentTurn.firstTextAt ??= t;
    if (event.type === "turn_end") {
      currentTurn.resultAt = t;
      currentTurn.reported = { ttftMs: event.ttftMs, apiMs: event.apiMs };
    }
  }
  if (event.type === "files_changed") {
    send({ type: "files", tab: s.tab });
    return;
  }
  mark(s, applyEvent(s.conversation, event), visual);
}

// msg.loadFrom: それまでの会話を画面に出すために読み込むセッション(再開・引き継ぎのとき)
function newSession(msg: { tab: string; provider?: ProviderId; sessionId?: string; resume?: string; fork?: boolean; loadFrom?: string }) {
  if (!chat || sessions.has(msg.tab)) return;
  const providerId = msg.provider ?? chat.provider ?? DEFAULT_PROVIDER;
  const provider = registry.get(providerId);
  const conversation = (msg.loadFrom && provider.loadConversation(chat, msg.loadFrom)) || create();
  if (!conversation.sessionId && (msg.loadFrom || msg.resume || msg.sessionId)) {
    conversation.sessionId = msg.loadFrom ?? msg.resume ?? msg.sessionId;
  }
  const s: Session = {
    tab: msg.tab, provider: provider.id, conversation, agent: null as any,
    dirty: new Set(), flushing: false, lastBusy: false, reportedBusy: false, lastActivity: null, lastPermissions: "",
    lastTasks: 0, shown: 0, lastStatus: "", pendingVisual: false, turn: null, closed: false,
    openSubagent: null, subagentShown: new Map(), lastSubagentMeta: "", lastSubagentStatus: "",
  };
  s.agent = provider.createSession(chat, msg, conversation, {
    onSpawn: () => { startup.claudeSpawnAt ??= now(); },
    onInit: () => { startup.claudeInitMs ??= Math.round(now() - startup.claudeSpawnAt); },
    onEvent: (event, visual) => onAgentEvent(s, event, visual),
    onCapabilities: (caps) => {
      if (!s.closed) {
        send({
          type: "commands", tab: s.tab, commands: caps.commands, models: caps.models,
          ...(caps.modes ? { modes: caps.modes } : {}),
          ...(caps.efforts ? { efforts: caps.efforts } : {}),
        });
      }
    },
    onStatus: (status) => {
      if (s.closed) return;
      const out = { type: "status", tab: s.tab, ...status };
      const key = JSON.stringify(out);
      if (key !== s.lastStatus) { s.lastStatus = key; send(out); }
    },
    onMcpAuthCompleted: (info) => {
      if (!s.closed) send({ type: "mcp.auth_completed", tab: s.tab, ...info });
    },
    onError: (message) => {
      if (!s.closed) send({ type: "error", message });
    },
    onExit: (_code, message) => {
      if (!conversation.busy) return;
      // 応答の途中でプロセスが落ちたら、待ち続けないように理由を出して終わらせる
      if (s.turn && !s.turn.resultAt) s.turn.resultAt = now();
      mark(s, fail(conversation, message));
    },
  });
  sessions.set(msg.tab, s);
  // 起動(設定の読み込みやフックの実行)に数秒かかるので、最初の質問を待たずに始めておく
  if (chat.prewarm !== false) s.agent.start();
  return s;
}

// statusLine には時刻など、イベントがなくても変わるものがある
setInterval(() => { const s = active ? sessions.get(active) : undefined; if (s) s.agent.refreshStatus(); }, 10000).unref();

function hydrateSubagent(s: Session, toolId: string) {
  const found = ensureSubagent(s.conversation, toolId);
  if (!found) return null;
  const { item, sub } = found;
  const sc = sub.conversation;
  // ディスク上の記録(agent-<agentId>.jsonl)があれば読み込み、再開後やバックグラウンド実行のサブエージェントも全履歴を見せる
  if (sub.agentId && s.conversation.sessionId && chat) {
    const provider = registry.get(s.provider);
    const disk = provider.loadSubagentConversation?.(chat, s.conversation.sessionId, sub.agentId);
    if (disk && disk.items.length > 0 && (sc.items.length === 0 || (item.status !== "running" && disk.items.length >= sc.items.length))) {
      sc.items = disk.items;
      sc.edits = disk.edits;
      sc.busy = item.status === "running";
      sc.activity = null;
      s.conversation.subagentDirty.set(toolId, new Set(sc.items.map((_, i) => i)));
      s.subagentShown.set(toolId, 0);
    }
  }
  // ライブ記録もディスク記録も空のときは、親ツールの prompt と result をフォールバック表示する
  if (sc.items.length === 0) {
    const prompt = typeof item.input?.prompt === "string" ? item.input.prompt.trim() : "";
    if (prompt) sc.items.push({ kind: "user", text: prompt });
    const res = typeof item.result === "string" ? item.result.trim() : "";
    if (res) sc.items.push({ kind: "text", text: res, streaming: false });
    if (sc.items.length > 0) {
      s.conversation.subagentDirty.set(toolId, new Set(sc.items.map((_, i) => i)));
      s.subagentShown.set(toolId, 0);
    }
  }
  return found;
}

async function openSubagentView(s: Session | undefined, toolId: string): Promise<boolean> {
  if (!s || s.closed || !toolId) return false;
  const found = hydrateSubagent(s, toolId);
  if (!found) return false;
  s.openSubagent = toolId;
  s.lastSubagentMeta = "";
  s.lastSubagentStatus = "";
  const vid = subViewId(s.tab, toolId);
  const sc = found.sub.conversation;
  const dirty = s.conversation.subagentDirty.get(toolId);
  const shown = s.subagentShown.get(toolId) ?? 0;
  const indexes = new Set<number>();
  if (dirty) {
    for (const idx of dirty) if (idx < sc.items.length) indexes.add(idx);
    dirty.clear();
  }
  for (let idx = shown; idx < sc.items.length; idx++) indexes.add(idx);
  const calls = [...indexes].sort((a, b) => a - b).map((idx) => `emakicc.set(${JSON.stringify(vid)}, ${idx}, ${JSON.stringify(sc.items[idx])})`);
  if (shown > sc.items.length) calls.push(`emakicc.trim(${JSON.stringify(vid)}, ${sc.items.length})`);
  s.subagentShown.set(toolId, sc.items.length);
  const statusObj = { busy: sc.busy, activity: sc.activity };
  s.lastSubagentStatus = JSON.stringify(statusObj);
  calls.push(`emakicc.status(${JSON.stringify(vid)}, ${s.lastSubagentStatus})`);
  const meta = subagentBarMeta(s, toolId);
  s.lastSubagentMeta = meta ? JSON.stringify(meta) : "";
  if (s.tab === active) {
    calls.push(`emakicc.openSubagent(${JSON.stringify(vid)}, ${JSON.stringify(meta)})`);
  }
  await host.eval(calls.join(";") + ";0", false, { retryOnDisconnect: true }).catch((e) => send({ type: "error", message: String(e) }));
  if (s.tab === active) reportSubagentState(true, s.tab, toolId, found.sub.title);
  return true;
}

async function closeSubagentView(s: Session | undefined): Promise<boolean> {
  if (!s || s.closed || !s.openSubagent) return false;
  s.openSubagent = null;
  s.lastSubagentMeta = "";
  s.lastSubagentStatus = "";
  if (s.tab === active) {
    await host.eval(`emakicc.closeSubagent(${JSON.stringify(s.tab)})`, false, { retryOnDisconnect: true }).catch(() => {});
    reportSubagentState(false, s.tab);
  }
  return true;
}

async function selectSession(tab: string) {
  const s = sessions.get(tab);
  if (!s) return;
  active = tab;
  if (s.openSubagent) {
    const meta = subagentBarMeta(s, s.openSubagent);
    await host.eval(`emakicc.openSubagent(${JSON.stringify(subViewId(tab, s.openSubagent))}, ${JSON.stringify(meta)})`, false, { retryOnDisconnect: true }).catch(() => {});
    reportSubagentState(true, tab, s.openSubagent, meta?.title);
  } else {
    await host.eval(`emakicc.closeSubagent(${JSON.stringify(tab)})`, false, { retryOnDisconnect: true }).catch(() => {});
    reportSubagentState(false, tab);
  }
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
  const queued = queuedPrompts.get(tab);
  if (queued) {
    for (const q of queued) q.cancelled = true;
    queuedPrompts.delete(tab);
  }
  s.agent.stop();
  sessions.delete(tab);
  const wasActiveSubagent = active === tab && s.openSubagent !== null;
  if (active === tab) active = null;
  await host.eval(`emakicc.drop(${JSON.stringify(tab)})`, false, { retryOnDisconnect: true }).catch(() => {});
  if (wasActiveSubagent) {
    await host.eval(`emakicc.updateSubagentBar(null)`, false, { retryOnDisconnect: true }).catch(() => {});
  }
}

// 許可の確認に答える。id を省くと、いちばん古い答え待ちの確認に答える(キー操作はこちら)。
function answerPermission(s: Session | undefined, id: string | undefined, decision: Decision) {
  if (!s || s.closed || !["allow", "always", "deny"].includes(decision)) return;
  const requestId = id ?? pendingPermissions(s.conversation)[0] ?? "";
  const resolved = resolvePermission(s.conversation, requestId, decision);
  if (!resolved) return;
  s.agent.respondPermission(requestId, resolved.effectiveDecision, resolved.meta);
  mark(s, resolved.changed);
}

// 配色を受け付けないページ(計測用のダミー画面など)でも止まらないようにする
const setTheme = (theme: unknown) => {
  currentTheme = theme;
  return host.eval(`window.emakicc?.theme?.(${JSON.stringify(theme)})`, false, { retryOnDisconnect: true }).catch((e) => send({ type: "error", message: String(e) }));
};

const setZoom = (zoom: number) => {
  currentZoom = zoom;
  return host.eval(`window.emakicc?.setZoom?.(${JSON.stringify(zoom)})`, false, { retryOnDisconnect: true }).catch((e) => send({ type: "error", message: String(e) }));
};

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
        try {
          await host.start({ url: msg.url, width: msg.width, height: msg.height, dpr: msg.dpr });
        } catch (e: any) {
          fatal(String(e?.message ?? e));
          break;
        }
        await host.eval("window.emakicc && emakicc.ready", true);
        currentZoom = typeof msg.zoom === "number" && Number.isFinite(msg.zoom) && msg.zoom > 0 ? msg.zoom : 1;
        if (currentZoom !== 1) {
          await setZoom(currentZoom);
        }
        // 画面を送り始める前に色を合わせる(既定の色の画面が一瞬見えるのを避ける)
        if (msg.theme) {
          await setTheme(msg.theme);
        }
        if (msg.theme || currentZoom !== 1) {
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
      } finally {
        openedResolve?.();
        openedResolve = null;
      }
      break;
    }
    case "theme":
      await setTheme(msg.theme);
      if (msg.id) send({ type: "result", id: msg.id, value: true });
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
      // Neovim の差分表示で開く、編集の前後の中身(全文がない編集はハンクを unified diff として渡す)
      const s = sessions.get(msg.tab);
      const edit = s?.conversation.edits.get(msg.tool)
        ?? (s?.openSubagent ? s.conversation.subagents.get(s.openSubagent)?.conversation.edits.get(msg.tool) : undefined);
      const patch = edit && (edit.before == null || edit.after == null) && edit.hunks.length > 0 ? formatUnifiedPatch(edit) : null;
      send({
        type: "result",
        id: msg.id,
        value: edit ? { path: edit.path, before: edit.before ?? null, after: edit.after ?? null, patch } : null,
      });
      break;
    }
    case "subagents.list": {
      const s = target(msg);
      const value = s ? listSubagents(s.conversation) : [];
      send({ type: "result", id: msg.id, value });
      break;
    }
    case "subagent.open": {
      const ok = await openSubagentView(target(msg), typeof msg.tool === "string" ? msg.tool : "");
      if (msg.id) send({ type: "result", id: msg.id, value: ok });
      break;
    }
    case "subagent.close": {
      const ok = await closeSubagentView(target(msg));
      if (msg.id) send({ type: "result", id: msg.id, value: ok });
      break;
    }
    case "sessions.list": {
      // open 完了だけ待ち、外部 CLI を呼ぶ一覧取得が他タブの操作(session.close 等)を止めないよう ORDERED には入れない
      await opened;
      const providerId = msg.provider ?? chat?.provider ?? DEFAULT_PROVIDER;
      let value: SessionSummary[] = [];
      let error: string | undefined;
      if (chat) {
        try {
          value = await registry.get(providerId).listSessions(chat);
        } catch (e: any) {
          error = String(e?.message ?? e);
          send({ type: "error", message: error });
        }
      }
      send({ type: "result", id: msg.id, value, ...(error ? { error } : {}) });
      break;
    }
    case "sessions.preview": {
      await opened;
      const providerId = msg.provider ?? chat?.provider ?? DEFAULT_PROVIDER;
      let value: string[] | null = null;
      let error: string | undefined;
      if (chat && typeof msg.sessionId === "string" && msg.sessionId) {
        try {
          const provider = registry.get(providerId);
          value = provider.previewSession ? await provider.previewSession(chat, msg.sessionId) : null;
        } catch (e: any) {
          error = String(e?.message ?? e);
        }
      }
      send({ type: "result", id: msg.id, value, ...(error ? { error } : {}) });
      break;
    }
    case "mcp.list": {
      await opened;
      const s = target(msg);
      if (!s) {
        send({ type: "result", id: msg.id, value: null, error: "アクティブな会話がありません" });
        break;
      }
      if (!s.agent.listMcpServers) {
        send({ type: "result", id: msg.id, value: null, error: `${s.provider} プロバイダは /mcp に対応していません` });
        break;
      }
      try {
        const value = await s.agent.listMcpServers();
        send({ type: "result", id: msg.id, value });
      } catch (e: any) {
        send({ type: "result", id: msg.id, value: null, error: String(e?.message ?? e) });
      }
      break;
    }
    case "mcp.auth": {
      await opened;
      const s = target(msg);
      const name = typeof msg.name === "string" ? msg.name : "";
      if (!s || !name) {
        send({ type: "result", id: msg.id, value: null, error: "対象の MCP サーバーが指定されていません" });
        break;
      }
      if (!s.agent.authenticateMcpServer) {
        send({ type: "result", id: msg.id, value: null, error: `${s.provider} プロバイダは MCP 認証に対応していません` });
        break;
      }
      try {
        const value = await s.agent.authenticateMcpServer(name);
        send({ type: "result", id: msg.id, value });
      } catch (e: any) {
        send({ type: "result", id: msg.id, value: null, error: String(e?.message ?? e) });
      }
      break;
    }
    case "mcp.reconnect": {
      await opened;
      const s = target(msg);
      const name = typeof msg.name === "string" ? msg.name : "";
      if (!s || !name) {
        send({ type: "result", id: msg.id, value: false, error: "対象の MCP サーバーが指定されていません" });
        break;
      }
      if (!s.agent.reconnectMcpServer) {
        send({ type: "result", id: msg.id, value: false });
        break;
      }
      try {
        await s.agent.reconnectMcpServer(name);
        send({ type: "result", id: msg.id, value: true });
      } catch (e: any) {
        send({ type: "result", id: msg.id, value: false, error: String(e?.message ?? e) });
      }
      break;
    }
    case "prompt": {
      if (msg._queued) {
        const qList = queuedPrompts.get(msg._queued.tab);
        if (qList) {
          const idx = qList.indexOf(msg._queued);
          if (idx >= 0) qList.splice(idx, 1);
          if (qList.length === 0) queuedPrompts.delete(msg._queued.tab);
        }
        if (msg._queued.cancelled) break;
      }
      const s = target(msg);
      if (!s) break;
      const text = typeof msg.text === "string" ? msg.text : "";
      const extraContext = typeof msg.context === "string" && msg.context.trim() ? msg.context.trim() : "";
      const explicitImages: string[] = Array.isArray(msg.images)
        ? msg.images.map((im: any) => (typeof im === "string" ? im : typeof im?.path === "string" ? im.path : "")).filter(Boolean)
        : [];
      const loaded = loadImageAttachments(chat?.cwd ?? process.cwd(), explicitImages, text);
      for (const w of loaded.warnings) send({ type: "error", message: w });
      if (!text.trim() && !extraContext && loaded.attachments.length === 0) {
        send({ type: "state", tab: s.tab, busy: s.conversation.busy, sessionId: s.conversation.sessionId, model: s.conversation.model });
        break;
      }
      if (s.openSubagent) await closeSubagentView(s);
      const agentText = extraContext ? (text.trim() ? `${text}\n\n${extraContext}` : extraContext) : text;
      turn = { label: msg.label, promptAt: now(), updates: [], frames: 0, frameBytes: 0, loopLagMaxMs: 0 };
      s.turn = turn;
      turns.push(turn);
      // 会話欄の吹き出しには元の短い質問だけを見せ、展開した大きなコンテキスト(@diff 等)はエージェント送信分にだけ添える
      mark(s, addUser(s.conversation, text, loaded.refs));
      s.agent.prompt(agentText, loaded.attachments.length > 0 ? loaded.attachments : undefined);
      break;
    }
    case "mode": {
      const s = target(msg);
      if (s) s.agent.changeMode(typeof msg.mode === "string" ? msg.mode : undefined);
      break;
    }
    case "interrupt": {
      const tabId = msg.tab ?? active ?? DEFAULT_TAB;
      const s = target(msg);
      if (!s) break;
      // ORDERED キュー(resize や open の後ろ)に詰まってまだエージェントへ送られていない質問があれば、
      // 先にキューから取り消して、中断の後に質問が遅延送信されるのを防ぐ。
      const qList = queuedPrompts.get(tabId);
      if (!s.conversation.busy && qList && qList.length > 0) {
        const entry = qList.shift()!;
        entry.cancelled = true;
        if (qList.length === 0) queuedPrompts.delete(tabId);
        if (msg.restore === true && typeof entry.msg.text === "string" && entry.msg.text) {
          send({ type: "restore", tab: tabId, text: entry.msg.text, removed: true });
        }
        if (qList.length === 0) {
          send({ type: "state", tab: tabId, busy: false, sessionId: s.conversation.sessionId, model: s.conversation.model });
        }
        break;
      }
      // msg.restore: 質問を入力欄に戻す(入力欄が空のときだけ Neovim が頼む)。removed は会話から質問を消したかどうか。
      const restored = interrupt(s.conversation, msg.restore === true);
      s.agent.interrupt();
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
      // 会話画面を表示し直したとき、画面が変わっていなくても最新のコマを送り直す。接続確認も兼ねる。
      // 直前のコマが受領待ち(awaitingAck)の最中でも取りこぼさないよう latest に積んでおく。
      if (lastFrame) {
        if (awaitingAck) latest = lastFrame;
        else emit(lastFrame);
      }
      host.checkHealth().catch(() => {});
      break;
    case "wakeup":
      // スリープ復帰や端末のフォーカス復帰時は、直近の受信時刻にかかわらず必ず応答を確かめる
      await host.checkHealth({ forcePing: true });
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
      if (typeof msg.zoom === "number" && Number.isFinite(msg.zoom) && msg.zoom > 0 && msg.zoom !== currentZoom) {
        await setZoom(msg.zoom);
      }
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
type QueuedPrompt = { tab: string; msg: any; cancelled: boolean };
const queuedPrompts = new Map<string, QueuedPrompt[]>();
const ORDERED = new Set(["open", "theme", "resize", "session.new", "session.select", "session.close", "subagent.open", "subagent.close", "prompt"]);
let chain: Promise<void> = Promise.resolve();
function dispatch(msg: any) {
  if (msg.type === "prompt") {
    const tab = msg.tab ?? active ?? DEFAULT_TAB;
    const entry: QueuedPrompt = { tab, msg, cancelled: false };
    msg._queued = entry;
    let list = queuedPrompts.get(tab);
    if (!list) { list = []; queuedPrompts.set(tab, list); }
    list.push(entry);
  }
  const run = () => handle(msg).catch((e) => { send({ type: "error", message: String(e?.stack ?? e) }); });
  if (ORDERED.has(msg.type)) chain = chain.then(run);
  else run();
}

let shuttingDown = false;
async function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const s of sessions.values()) s.agent.stop();
  registry.dispose();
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
