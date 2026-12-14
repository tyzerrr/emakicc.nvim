// 会話のイベントを、画面に出す発言の一覧に組み立てる。
// 画面にもプロセスにも依存しない純粋なロジックだけを置く。
import { diffView, fileEdit, type DiffView, type FileEdit } from "./diff";
import type { ImageRef } from "./images";
import type { AgentEvent, SubagentSummary } from "./provider";

export type SubagentInfo = {
  title?: string;
  subagentType?: string;
  agentId?: string;
};

export type Item =
  | { kind: "user"; text: string; images?: ImageRef[] }
  | { kind: "text"; text: string; streaming: boolean }
  // children / progress: サブエージェント(Agent / Task)の中で動いたツールと、進み具合
  // subagent: サブエージェントのセッションを別画面で開くためのメタ情報
  // diff: ファイルを書き換えたツールの、会話に出す差分
  | { kind: "tool"; id: string; name: string; input: any; status: "running" | "done" | "error"; result?: string; children?: Child[]; progress?: Progress; subagent?: SubagentInfo; diff?: DiffView }
  | { kind: "permission"; id: string; tool: string; input: any; description?: string; status: PermissionStatus; always?: string }
  | { kind: "error"; text: string }
  // 会話の流れの区切り(/clear や要約)
  | { kind: "notice"; text: string };

export type Child = { id: string; name: string; input: any; status: "running" | "done" | "error" };
export type Progress = { description?: string; toolUses?: number; seconds?: number };

export type SubagentRecord = {
  id: string;
  title: string;
  subagentType?: string;
  agentId?: string;
  model?: string;
  conversation: Conversation;
};

// pending: 答えを待っている / allowed・always: 許可した / denied: 拒否した / cancelled: 答える前に取り下げられた
export type PermissionStatus = "pending" | "allowed" | "always" | "denied" | "cancelled";
export type Decision = "allow" | "always" | "deny";

// Claude のやることリスト(TaskCreate / TaskUpdate、古い版では TodoWrite)の今の中身
export type Task = { id: string; subject: string; status: string };

export type Conversation = {
  items: Item[];
  tasks: Task[];
  // tasks が変わるたびに増やす(画面へ送り直す合図)
  tasksVersion: number;
  busy: boolean;
  // まだ答えが返っていない質問の数。応答を待たずに続けて質問されることがある。
  pending: number;
  // 待っている間に見せる状態。waiting: 次の出力待ち / thinking: 考え中 / writing: 出力中 / tool:<名前>: ツール実行中
  activity: string | null;
  sessionId?: string;
  model?: string;
  // /model で選んだモデルの表示名。新しいモデルの init が届くまでの間だけ持つ。
  modelLabel?: string;
  // 入力欄の上下に出す状態(statusLine の材料を含む)
  permissionMode?: string;
  version?: string;
  outputStyle?: string;
  effort?: string;
  costUsd?: number;
  contextTokens?: number;
  contextWindow?: number;
  // ブロック番号は応答メッセージごとに0から振り直されるので、今のメッセージの分だけを覚える
  blocks: Map<number, { item: number; json: string }>;
  // 正規化イベント(text_delta / text_done)のブロック識別子 → 発言の位置
  textBlocks: Map<string, number>;
  streamedMessages: Set<string>;
  // 許可の確認(要求のID → 発言の位置と、答えるのに必要な元の情報)
  requests: Map<string, { item: number; input: any; suggestions: any[]; hasAlways?: boolean; meta?: unknown }>;
  // 書き換えの前後の中身(ツールのID → 編集)。ファイル全体を持つので、ページには送らない。
  edits: Map<string, FileEdit>;
  // サブエージェントごとの会話本体(親ツールのID → 会話)。親会話のアイテムには載せない。
  subagents: Map<string, SubagentRecord>;
  // サブエージェント表示中に差分だけページへ送るための変更位置記録
  subagentDirty: Map<string, Set<number>>;
  // 今のターンに中断を頼んだ。Claude Code は中断を「実行中の失敗」として知らせてくるので、失敗と見分けるために覚える。
  interrupted: boolean;
  // 質問を取り戻した。そのターンが終わるまでに届く応答は、もう画面に出さない。
  discarding: boolean;
};

// 会話の中に出す差分の行数。これより長いものは Neovim の差分表示で見てもらう。
const DIFF_ROWS = 20;

export function create(): Conversation {
  return { items: [], tasks: [], tasksVersion: 0, busy: false, pending: 0, activity: null, blocks: new Map(), textBlocks: new Map(), streamedMessages: new Set(), requests: new Map(), edits: new Map(), subagents: new Map(), subagentDirty: new Map(), interrupted: false, discarding: false };
}

export function addUser(c: Conversation, text: string, images?: ImageRef[]): number[] {
  c.items.push(images && images.length > 0 ? { kind: "user", text, images } : { kind: "user", text });
  c.pending++;
  c.busy = true;
  c.activity = "waiting";
  return [c.items.length - 1];
}

// 応答の中断を頼んだことを覚える。restore が真なら、答えている途中の質問の本文を返す(入力欄に戻して直せるようにする)。
// 応答がまだ何も出ていなければ、その質問を会話からも外す(removed)。出ていれば(ツールを使い始めた後など)、
// 起きたことが分かるよう会話は残したまま本文だけ返す。返さなかったときは null。
export function interrupt(c: Conversation, restore: boolean): { text: string; removed: boolean } | null {
  if (!c.busy) return null;
  c.interrupted = true;
  // 続けて質問しているときに止まるのは先の質問で、最後の質問はこの後に答えられる
  if (!restore || c.pending !== 1) return null;
  const last = c.items.at(-1);
  if (last?.kind === "user") {
    c.items.pop();
    c.discarding = true;
    return { text: last.text, removed: true };
  }
  for (let i = c.items.length - 1; i >= 0; i--) {
    const item = c.items[i];
    if (item.kind === "user") return { text: item.text, removed: false };
  }
  return null;
}

function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((b) => (b?.type === "text" ? b.text : "")).join("");
  return "";
}

function onStream(c: Conversation, ev: any): number[] {
  switch (ev.type) {
    case "message_start":
      c.blocks.clear();
      c.streamedMessages.add(ev.message.id);
      return [];
    case "content_block_start": {
      if (ev.content_block.type === "thinking") c.activity = "thinking";
      if (ev.content_block.type !== "tool_use") return [];
      c.activity = "tool:" + ev.content_block.name;
      c.items.push({ kind: "tool", id: ev.content_block.id, name: ev.content_block.name, input: {}, status: "running" });
      c.blocks.set(ev.index, { item: c.items.length - 1, json: "" });
      return [c.items.length - 1];
    }
    case "content_block_delta": {
      const delta = ev.delta;
      if (delta.type === "text_delta") {
        if (!delta.text) return [];
        c.activity = "writing";
        let block = c.blocks.get(ev.index);
        if (!block) {
          // 中身が届くまで発言を作らない(空の吹き出しを出さないため)
          c.items.push({ kind: "text", text: "", streaming: true });
          block = { item: c.items.length - 1, json: "" };
          c.blocks.set(ev.index, block);
        }
        (c.items[block.item] as any).text += delta.text;
        return [block.item];
      }
      if (delta.type === "input_json_delta") {
        const block = c.blocks.get(ev.index);
        if (block) block.json += delta.partial_json;
      }
      return [];
    }
    case "content_block_stop": {
      const block = c.blocks.get(ev.index);
      if (!block) return [];
      const item = c.items[block.item];
      if (item.kind === "text") item.streaming = false;
      if (item.kind === "tool" && block.json) {
        try { item.input = JSON.parse(block.json); } catch { /* 途中で打ち切られた引数は空のままにする */ }
      }
      return [block.item];
    }
  }
  return [];
}

// Claude Code が「今後も許可」の候補として示してくる規則を、選ぶ人に分かる言葉にする
export function alwaysLabel(suggestions: any[] | undefined): string | undefined {
  const s = suggestions?.[0];
  if (!s) return undefined;
  if (s.type === "setMode") return s.mode === "acceptEdits" ? "このセッションの編集をすべて許可" : `モードを ${s.mode} にする`;
  if (s.type === "addRules") {
    const rules = (s.rules ?? []).map((r: any) => (r.ruleContent ? `${r.toolName}(${r.ruleContent})` : r.toolName)).join(", ");
    return s.destination === "session" ? `${rules} を許可(このセッションのみ)` : `${rules} を許可して設定に保存`;
  }
  return "今後も許可";
}

// 答えを待っている確認の要求IDを、届いた順に返す
export function pendingPermissions(c: Conversation): string[] {
  return [...c.requests].filter(([, r]) => (c.items[r.item] as any).status === "pending").map(([id]) => id);
}

// 状態表示に出す、何の許可を求めているかの短い説明
export function permissionSummary(c: Conversation, id: string): string {
  const r = c.requests.get(id);
  if (!r) return "";
  const item = c.items[r.item] as Extract<Item, { kind: "permission" }>;
  const text = String(item.input?.command ?? item.input?.file_path ?? item.description ?? "").split("\n")[0];
  return text.length > 60 ? text.slice(0, 59) + "…" : text;
}

// 確認に答える。有効な判断(effectiveDecision)と元の付帯情報(meta)・変わった発言の位置を返す。答え済み・不明な確認なら null。
export function resolvePermission(c: Conversation, id: string, decision: Decision): { response: any; effectiveDecision: Decision; meta: unknown; changed: number[] } | null {
  const request = c.requests.get(id);
  if (!request) return null;
  const item = c.items[request.item] as Extract<Item, { kind: "permission" }>;
  if (item.status !== "pending") return null;
  let response: any;
  let effectiveDecision: Decision;
  if (decision === "deny") {
    item.status = "denied";
    effectiveDecision = "deny";
    // この文面は Claude に届き、拒否された理由として読まれる。Claude が読むので英語にしている。
    response = { behavior: "deny", message: "The user denied this tool use." };
  } else {
    const hasAlways = request.hasAlways ?? request.suggestions.length > 0;
    const persist = decision === "always" && hasAlways;
    item.status = persist ? "always" : "allowed";
    effectiveDecision = persist ? "always" : "allow";
    response = { behavior: "allow", updatedInput: request.input };
    if (persist) response.updatedPermissions = request.suggestions;
  }
  c.activity = pendingPermissions(c).length ? "permission" : "tool:" + item.tool;
  return { response, effectiveDecision, meta: request.meta, changed: [request.item] };
}

// 答えを待っている確認をすべて取り下げる(応答が終わった・落ちた・中断されたとき)
function cancelPermissions(c: Conversation, only?: string): number[] {
  const changed: number[] = [];
  for (const [id, r] of c.requests) {
    const item = c.items[r.item] as Extract<Item, { kind: "permission" }>;
    if (item.status !== "pending" || (only && id !== only)) continue;
    item.status = "cancelled";
    changed.push(r.item);
  }
  return changed;
}

function onControlRequest(c: Conversation, msg: any): number[] {
  const r = msg.request;
  if (r?.subtype !== "can_use_tool") return [];
  c.items.push({
    kind: "permission", id: msg.request_id, tool: r.display_name ?? r.tool_name, input: r.input ?? {}, description: r.description,
    status: "pending", always: alwaysLabel(r.permission_suggestions),
  });
  c.requests.set(msg.request_id, { item: c.items.length - 1, input: r.input ?? {}, suggestions: r.permission_suggestions ?? [] });
  c.activity = "permission";
  return [c.items.length - 1];
}

// エージェントが落ちたとき。待っている質問にはもう答えが返らないので、まとめて打ち切る。
export function fail(c: Conversation, text: string): number[] {
  c.pending = 1;
  c.interrupted = false;
  return applyEvent(c, { type: "turn_end", isError: true, errorText: text });
}

function parentTool(c: Conversation, id: unknown): number {
  return c.items.findIndex((item) => item.kind === "tool" && item.id === id);
}

export function isSubagentToolName(name: string): boolean {
  return name === "Agent" || name === "Task";
}

function defaultSubagentTitle(item: Extract<Item, { kind: "tool" }>): string {
  const raw = item.input?.description ?? item.input?.prompt ?? "";
  const first = typeof raw === "string" ? raw.trim().split("\n")[0].trim() : "";
  if (first) return first.length > 80 ? first.slice(0, 79) + "…" : first;
  return item.name;
}

function markSubagentDirty(c: Conversation, parentId: string, indexes: number[]) {
  if (indexes.length === 0) return;
  let set = c.subagentDirty.get(parentId);
  if (!set) {
    set = new Set();
    c.subagentDirty.set(parentId, set);
  }
  for (const i of indexes) set.add(i);
}

function syncSubagentInfo(item: Extract<Item, { kind: "tool" }>, sub: SubagentRecord) {
  item.subagent = {
    title: sub.title,
    ...(sub.subagentType ? { subagentType: sub.subagentType } : {}),
    ...(sub.agentId ? { agentId: sub.agentId } : {}),
  };
}

export function ensureSubagent(c: Conversation, parentId: string): { index: number; item: Extract<Item, { kind: "tool" }>; sub: SubagentRecord } | null {
  const index = parentTool(c, parentId);
  if (index < 0) return null;
  const item = c.items[index] as Extract<Item, { kind: "tool" }>;
  let sub = c.subagents.get(parentId);
  const inputType = typeof item.input?.subagent_type === "string" && item.input.subagent_type ? item.input.subagent_type : undefined;
  if (!sub) {
    const conv = create();
    conv.busy = item.status === "running";
    sub = {
      id: parentId,
      title: defaultSubagentTitle(item),
      ...(inputType ? { subagentType: inputType } : {}),
      conversation: conv,
    };
    c.subagents.set(parentId, sub);
  } else {
    if (sub.title === item.name) {
      const nextTitle = defaultSubagentTitle(item);
      if (nextTitle !== item.name) sub.title = nextTitle;
    }
    if (!sub.subagentType && inputType) sub.subagentType = inputType;
  }
  syncSubagentInfo(item, sub);
  return { index, item, sub };
}

function finalizeSubagent(c: Conversation, item: Extract<Item, { kind: "tool" }>) {
  const sub = c.subagents.get(item.id);
  if (!sub) return;
  const sc = sub.conversation;
  sc.busy = false;
  sc.activity = null;
  const changed: number[] = [];
  sc.items.forEach((it, idx) => {
    if (it.kind === "text" && it.streaming) {
      it.streaming = false;
      changed.push(idx);
    }
  });
  sc.textBlocks.clear();
  // ライブ実行で親の tool_result に最終応答だけが届いた場合も、サブエージェント会話の末尾に補う
  const res = typeof item.result === "string" ? item.result.trim() : "";
  if (res) {
    const last = sc.items.at(-1);
    const alreadyEndedWithSame = last?.kind === "text" && last.text.trim() === res;
    if (!alreadyEndedWithSame && last?.kind !== "text") {
      if (sc.items.length === 0 && typeof item.input?.prompt === "string" && item.input.prompt.trim()) {
        sc.items.push({ kind: "user", text: item.input.prompt.trim() });
        changed.push(sc.items.length - 1);
      }
      sc.items.push({ kind: "text", text: res, streaming: false });
      changed.push(sc.items.length - 1);
    }
  }
  markSubagentDirty(c, item.id, changed);
}

export function listSubagents(c: Conversation): SubagentSummary[] {
  const out: SubagentSummary[] = [];
  for (const item of c.items) {
    if (item.kind !== "tool") continue;
    const sub = c.subagents.get(item.id);
    if (!sub && !isSubagentToolName(item.name)) continue;
    const toolCount = Math.max(
      item.progress?.toolUses ?? 0,
      item.children?.length ?? 0,
      sub ? sub.conversation.items.filter((x) => x.kind === "tool").length : 0,
    );
    out.push({
      id: item.id,
      title: sub?.title ?? item.subagent?.title ?? defaultSubagentTitle(item),
      ...(sub?.subagentType ?? item.subagent?.subagentType ? { subagentType: sub?.subagentType ?? item.subagent?.subagentType } : {}),
      ...(sub?.agentId ?? item.subagent?.agentId ? { agentId: sub?.agentId ?? item.subagent?.agentId } : {}),
      status: item.status,
      toolCount,
    });
  }
  return out;
}

function updateProgress(c: Conversation, toolUseId: unknown, next: Progress): number[] {
  const i = parentTool(c, toolUseId);
  if (i < 0) return [];
  const item = c.items[i] as Extract<Item, { kind: "tool" }>;
  const merged: Progress = { ...item.progress };
  for (const [k, v] of Object.entries(next)) if (v !== undefined && v !== null) (merged as any)[k] = v;
  item.progress = merged;
  return [i];
}

// サブエージェントの文章は親の結果にまとめて返ってくるので、ここでは中で動いたツールだけを拾う
function onSubagent(c: Conversation, msg: any): number[] {
  if (msg.type !== "assistant" && msg.type !== "user") return [];
  const i = parentTool(c, msg.parent_tool_use_id);
  if (i < 0) return [];
  const item = c.items[i] as Extract<Item, { kind: "tool" }>;
  let changed = false;
  for (const block of Array.isArray(msg.message?.content) ? msg.message.content : []) {
    if (msg.type === "assistant" && block.type === "tool_use") {
      (item.children ??= []).push({ id: block.id, name: block.name, input: block.input ?? {}, status: "running" });
      changed = true;
    } else if (msg.type === "user" && block.type === "tool_result") {
      const child = item.children?.find((ch) => ch.id === block.tool_use_id);
      if (child) { child.status = block.is_error ? "error" : "done"; changed = true; }
    }
  }
  return changed ? [i] : [];
}

// リストの中身はツールの引数と結果からしか分からない(番号は TaskCreate の結果の文に入っている)
function applyTaskTool(c: Conversation, item: Extract<Item, { kind: "tool" }>, result: string) {
  const input = item.input ?? {};
  if (item.name === "TaskCreate") {
    const id = result.match(/Task #(\w+) created/)?.[1];
    if (!id) return;
    c.tasks.push({ id, subject: String(input.subject ?? ""), status: "pending" });
  } else if (item.name === "TaskUpdate") {
    const i = c.tasks.findIndex((t) => t.id === String(input.taskId));
    if (i < 0) return;
    if (input.status === "deleted") c.tasks.splice(i, 1);
    else {
      if (typeof input.status === "string") c.tasks[i].status = input.status;
      if (typeof input.subject === "string") c.tasks[i].subject = input.subject;
    }
  } else if (item.name === "TodoWrite" && Array.isArray(input.todos)) {
    c.tasks = input.todos.map((t: any, i: number) => ({ id: String(i + 1), subject: String(t?.content ?? ""), status: String(t?.status ?? "pending") }));
  } else return;
  c.tasksVersion++;
}

function notice(c: Conversation, text: string): number[] {
  c.items.push({ kind: "notice", text });
  return [c.items.length - 1];
}

// 取り戻した質問への遅れた応答は無視する(turn_end で解除)
const DISCARDABLE = new Set([
  "thinking", "text_delta", "text_done", "text",
  "tool_start", "tool_input", "tool_result",
  "subagent_tool_start", "subagent_tool_done", "subagent_meta", "subagent_event", "tool_progress",
  "tasks",
]);

// プロバイダに依存しない正規化イベントを会話へ反映する
export function applyEvent(c: Conversation, event: AgentEvent): number[] {
  if (c.discarding && DISCARDABLE.has(event.type)) return [];
  switch (event.type) {
    case "session_info":
      if (event.sessionId !== undefined) c.sessionId = event.sessionId;
      if (event.model !== undefined) { c.model = event.model; c.modelLabel = undefined; }
      if (event.permissionMode !== undefined) c.permissionMode = event.permissionMode;
      if (event.version !== undefined) c.version = event.version;
      if (event.outputStyle !== undefined) c.outputStyle = event.outputStyle;
      return [];
    case "mode":
      c.permissionMode = event.mode;
      return [];
    case "notice":
      return notice(c, event.text);
    case "user_replay": {
      if (!event.text) return [];
      // 過去の会話の再生(ACP の session/load 等)。送信中(busy)にはしない。
      if (event.blockId !== undefined) {
        const idx = c.textBlocks.get(event.blockId);
        if (idx !== undefined && c.items[idx]?.kind === "user") {
          (c.items[idx] as Extract<Item, { kind: "user" }>).text += event.text;
          return [idx];
        }
        c.items.push({ kind: "user", text: event.text });
        c.textBlocks.set(event.blockId, c.items.length - 1);
        return [c.items.length - 1];
      }
      c.items.push({ kind: "user", text: event.text });
      return [c.items.length - 1];
    }
    case "history_prepend": {
      // session/load の履歴再生は、prewarm: false 等で先に追加された新規質問より前に差し込む
      const n = event.items.length;
      if (n > 0) {
        c.items.unshift(...event.items);
        for (const b of c.blocks.values()) b.item += n;
        for (const [k, idx] of c.textBlocks) c.textBlocks.set(k, idx + n);
        for (const r of c.requests.values()) r.item += n;
      }
      if (event.edits) {
        for (const [k, v] of event.edits) if (!c.edits.has(k)) c.edits.set(k, v);
      }
      if (event.tasks && event.tasks.length > 0 && c.tasks.length === 0) {
        c.tasks = event.tasks;
        c.tasksVersion++;
      }
      return n > 0 ? Array.from({ length: c.items.length }, (_, i) => i) : [];
    }
    case "thinking":
      c.activity = "thinking";
      return [];
    case "text_delta": {
      if (!event.text) return [];
      c.activity = "writing";
      if (event.blockId !== undefined) {
        const idx = c.textBlocks.get(event.blockId);
        if (idx !== undefined && c.items[idx]?.kind === "text") {
          (c.items[idx] as Extract<Item, { kind: "text" }>).text += event.text;
          return [idx];
        }
        c.items.push({ kind: "text", text: event.text, streaming: true });
        c.textBlocks.set(event.blockId, c.items.length - 1);
        return [c.items.length - 1];
      }
      const last = c.items.at(-1);
      if (last?.kind === "text" && last.streaming) {
        last.text += event.text;
        return [c.items.length - 1];
      }
      c.items.push({ kind: "text", text: event.text, streaming: true });
      return [c.items.length - 1];
    }
    case "text_done": {
      if (event.blockId !== undefined) {
        const idx = c.textBlocks.get(event.blockId);
        c.textBlocks.delete(event.blockId);
        if (idx !== undefined && c.items[idx]?.kind === "text") {
          (c.items[idx] as Extract<Item, { kind: "text" }>).streaming = false;
          return [idx];
        }
        return [];
      }
      for (let i = c.items.length - 1; i >= 0; i--) {
        const item = c.items[i];
        if (item.kind === "text" && item.streaming) {
          item.streaming = false;
          return [i];
        }
      }
      return [];
    }
    case "text":
      if (!event.text) return [];
      c.items.push({ kind: "text", text: event.text, streaming: false });
      return [c.items.length - 1];
    case "tool_start": {
      c.activity = "tool:" + event.name;
      c.items.push({ kind: "tool", id: event.id, name: event.name, input: event.input ?? {}, status: "running" });
      if (isSubagentToolName(event.name)) ensureSubagent(c, event.id);
      return [c.items.length - 1];
    }
    case "tool_input": {
      const i = parentTool(c, event.id);
      if (i < 0) return [];
      const item = c.items[i] as Extract<Item, { kind: "tool" }>;
      item.input = event.input;
      if (isSubagentToolName(item.name) || c.subagents.has(item.id)) ensureSubagent(c, item.id);
      return [i];
    }
    case "tool_result": {
      const i = parentTool(c, event.id);
      if (i < 0) return [];
      const item = c.items[i] as Extract<Item, { kind: "tool" }>;
      c.activity = "waiting";
      item.status = event.isError ? "error" : "done";
      item.result = event.result;
      if (event.edit) {
        c.edits.set(item.id, event.edit);
        item.diff = diffView(event.edit.hunks, DIFF_ROWS);
      }
      if (c.subagents.has(item.id)) finalizeSubagent(c, item);
      return [i];
    }
    case "subagent_tool_start": {
      const found = ensureSubagent(c, event.parentId);
      if (!found) return [];
      (found.item.children ??= []).push({ id: event.id, name: event.name, input: event.input ?? {}, status: "running" });
      return [found.index];
    }
    case "subagent_tool_done": {
      const i = parentTool(c, event.parentId);
      if (i < 0) return [];
      const item = c.items[i] as Extract<Item, { kind: "tool" }>;
      const child = item.children?.find((ch) => ch.id === event.id);
      if (!child) return [];
      child.status = event.isError ? "error" : "done";
      return [i];
    }
    case "subagent_meta": {
      const found = ensureSubagent(c, event.parentId);
      if (!found) return [];
      const { index, item, sub } = found;
      if (event.title) sub.title = event.title;
      if (event.subagentType) sub.subagentType = event.subagentType;
      if (event.agentId) sub.agentId = event.agentId;
      if (event.model) sub.model = event.model;
      syncSubagentInfo(item, sub);
      return [index];
    }
    case "subagent_event": {
      const found = ensureSubagent(c, event.parentId);
      if (!found) return [];
      const { item, sub } = found;
      const changed = applyEvent(sub.conversation, event.event);
      sub.conversation.busy = item.status === "running";
      if (!sub.conversation.busy) sub.conversation.activity = null;
      markSubagentDirty(c, event.parentId, changed);
      return [];
    }
    case "tool_progress":
      return updateProgress(c, event.parentId, { description: event.description, toolUses: event.toolUses, seconds: event.seconds });
    case "permission_request":
      c.items.push({
        kind: "permission", id: event.id, tool: event.tool, input: event.input ?? {}, description: event.description,
        status: "pending", always: event.alwaysLabel,
      });
      c.requests.set(event.id, { item: c.items.length - 1, input: event.input ?? {}, suggestions: [], hasAlways: event.alwaysLabel !== undefined, meta: event.meta });
      c.activity = "permission";
      return [c.items.length - 1];
    case "permission_cancel":
      return cancelPermissions(c, event.id);
    case "tasks":
      c.tasks = event.tasks;
      c.tasksVersion++;
      return [];
    case "usage":
      if (event.contextTokens !== undefined) c.contextTokens = event.contextTokens;
      if (event.contextWindow !== undefined) c.contextWindow = event.contextWindow;
      if (event.costUsd !== undefined) c.costUsd = event.costUsd;
      return [];
    case "effort":
      c.effort = event.effort;
      return [];
    case "model_label":
      c.modelLabel = event.label;
      return [];
    case "turn_end": {
      const changed: number[] = cancelPermissions(c);
      c.pending = Math.max(0, c.pending - 1);
      c.busy = c.pending > 0;
      c.activity = c.busy ? "waiting" : null;
      c.items.forEach((item, i) => {
        if (item.kind === "text" && item.streaming) { item.streaming = false; changed.push(i); }
      });
      c.textBlocks.clear();
      const interrupted = c.interrupted || event.interrupted === true;
      c.interrupted = false;
      c.discarding = false;
      if (event.isError && !interrupted) {
        c.items.push({ kind: "error", text: event.errorText ?? "error" });
        changed.push(c.items.length - 1);
      }
      return changed;
    }
    case "files_changed":
      return [];
  }
}

export function applyEvents(c: Conversation, events: AgentEvent[]): number[] {
  const seen = new Set<number>();
  for (const event of events) for (const i of applyEvent(c, event)) seen.add(i);
  return [...seen];
}

export function apply(c: Conversation, msg: any): number[] {
  if (msg.type === "system" && msg.subtype === "init") {
    c.sessionId = msg.session_id;
    c.model = msg.model;
    c.modelLabel = undefined;
    if (typeof msg.permissionMode === "string") c.permissionMode = msg.permissionMode;
    if (typeof msg.claude_code_version === "string") c.version = msg.claude_code_version;
    if (typeof msg.output_style === "string") c.outputStyle = msg.output_style;
    return [];
  }
  // Shift+Tab などで会話の途中にモードを変えると、次の質問の init を待たずに知らせが届く
  if (msg.type === "system" && msg.subtype === "status") {
    if (typeof msg.permissionMode === "string") c.permissionMode = msg.permissionMode;
    return [];
  }
  if (msg.type === "conversation_reset") return notice(c, "ここから新しい会話です(それまでの内容は Claude に引き継がれません)");
  if (msg.type === "system" && msg.subtype === "compact_boundary") return notice(c, "ここまでの会話を要約しました");
  if (msg.type === "control_request") return onControlRequest(c, msg);
  if (msg.type === "control_cancel_request") return cancelPermissions(c, msg.request_id);
  if (msg.type === "result") {
    if (typeof msg.total_cost_usd === "number") c.costUsd = msg.total_cost_usd;
    const window = c.model ? msg.modelUsage?.[c.model]?.contextWindow : undefined;
    if (typeof window === "number") c.contextWindow = window;
    // effort は今の値を知らせてくれないので、/effort の結果の文から拾う
    // "auto" はモデルの既定に戻すという意味で、具体的な値は別に聞く
    const m = typeof msg.result === "string" ? msg.result.match(/^(?:Set effort level to|Effort level set to) (\w+)/) : null;
    if (m) c.effort = m[1];
    const chosen = typeof msg.result === "string" ? msg.result.match(/^Set model to `(.+)`/) : null;
    if (chosen) c.modelLabel = chosen[1];
    const changed: number[] = cancelPermissions(c);
    c.pending = Math.max(0, c.pending - 1);
    c.busy = c.pending > 0;
    c.activity = c.busy ? "waiting" : null;
    c.items.forEach((item, i) => {
      if (item.kind === "text" && item.streaming) { item.streaming = false; changed.push(i); }
    });
    // こちらから頼んでいなくても、Claude Code が中断で終わったと知らせてくることがある(terminal_reason)
    const interrupted = c.interrupted || /^aborted/.test(String(msg.terminal_reason ?? ""));
    c.interrupted = false;
    c.discarding = false;
    if (msg.is_error && !interrupted) {
      c.items.push({ kind: "error", text: String(msg.result ?? msg.subtype ?? "error") });
      changed.push(c.items.length - 1);
    }
    return changed;
  }
  if (c.discarding && (msg.type === "stream_event" || msg.type === "assistant" || msg.type === "user")) return [];
  if (msg.type === "system" && msg.subtype === "task_progress") {
    return updateProgress(c, msg.tool_use_id, { description: msg.description, toolUses: msg.usage?.tool_uses, seconds: msg.usage?.duration_ms === undefined ? undefined : Math.floor(msg.usage.duration_ms / 1000) });
  }
  if (msg.type === "tool_progress" && msg.parent_tool_use_id) return updateProgress(c, msg.parent_tool_use_id, { seconds: msg.elapsed_time_seconds });
  if (msg.parent_tool_use_id) return onSubagent(c, msg);
  // 次の質問で送り直す量(入力とキャッシュ)と、この応答の出力の合計が、コンテキストに載っている量
  const u = msg.type === "assistant" ? msg.message?.usage : undefined;
  if (u && msg.message?.model !== "<synthetic>") {
    c.contextTokens = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.output_tokens ?? 0);
  }
  if (msg.type === "stream_event") return onStream(c, msg.event);
  if (msg.type === "assistant") {
    if (c.streamedMessages.has(msg.message.id)) return [];
    const changed: number[] = [];
    for (const block of msg.message.content ?? []) {
      if (block.type === "text" && block.text) c.items.push({ kind: "text", text: block.text, streaming: false });
      else if (block.type === "tool_use") {
        c.items.push({ kind: "tool", id: block.id, name: block.name, input: block.input ?? {}, status: "running" });
        if (isSubagentToolName(block.name)) ensureSubagent(c, block.id);
      } else continue;
      changed.push(c.items.length - 1);
    }
    return changed;
  }
  if (msg.type === "user") {
    const changed: number[] = [];
    for (const block of Array.isArray(msg.message?.content) ? msg.message.content : []) {
      if (block.type !== "tool_result") continue;
      const i = c.items.findIndex((item) => item.kind === "tool" && item.id === block.tool_use_id);
      if (i < 0) continue;
      const item = c.items[i] as Extract<Item, { kind: "tool" }>;
      c.activity = "waiting";
      item.status = block.is_error ? "error" : "done";
      item.result = resultText(block.content);
      if (!block.is_error) applyTaskTool(c, item, item.result);
      const edit = block.is_error ? null : fileEdit(item.name, item.input, msg.tool_use_result);
      if (edit) {
        c.edits.set(item.id, edit);
        item.diff = diffView(edit.hunks, DIFF_ROWS);
      }
      const tur = msg.tool_use_result;
      if (tur && typeof tur === "object" && typeof tur.agentId === "string" && tur.agentId) {
        const found = ensureSubagent(c, item.id);
        if (found) {
          found.sub.agentId = tur.agentId;
          if (typeof tur.agentType === "string" && tur.agentType) found.sub.subagentType = tur.agentType;
          if (typeof tur.description === "string" && tur.description) found.sub.title = tur.description;
          if (typeof tur.resolvedModel === "string" && tur.resolvedModel) found.sub.model = tur.resolvedModel;
          if (typeof tur.totalToolUseCount === "number") {
            item.progress = { ...item.progress, toolUses: tur.totalToolUseCount };
          }
          syncSubagentInfo(item, found.sub);
        }
      }
      if (c.subagents.has(item.id)) finalizeSubagent(c, item);
      changed.push(i);
    }
    return changed;
  }
  return [];
}
