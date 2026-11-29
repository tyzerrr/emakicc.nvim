// Claude Code が流してくるイベント(stream-json)を、画面に出す発言の一覧に組み立てる。
// 画面にもプロセスにも依存しない純粋なロジックだけを置く。

export type Item =
  | { kind: "user"; text: string }
  | { kind: "text"; text: string; streaming: boolean }
  | { kind: "tool"; id: string; name: string; input: any; status: "running" | "done" | "error"; result?: string }
  | { kind: "error"; text: string };

export type Conversation = {
  items: Item[];
  busy: boolean;
  // まだ答えが返っていない質問の数。応答を待たずに続けて質問されることがある。
  pending: number;
  // 待っている間に見せる状態。waiting: 次の出力待ち / thinking: 考え中 / writing: 出力中 / tool:<名前>: ツール実行中
  activity: string | null;
  sessionId?: string;
  model?: string;
  // ブロック番号は応答メッセージごとに0から振り直されるので、今のメッセージの分だけを覚える
  blocks: Map<number, { item: number; json: string }>;
  streamedMessages: Set<string>;
};

export function create(): Conversation {
  return { items: [], busy: false, pending: 0, activity: null, blocks: new Map(), streamedMessages: new Set() };
}

export function addUser(c: Conversation, text: string): number[] {
  c.items.push({ kind: "user", text });
  c.pending++;
  c.busy = true;
  c.activity = "waiting";
  return [c.items.length - 1];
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

// Claude Code が落ちたとき。待っている質問にはもう答えが返らないので、まとめて打ち切る。
export function fail(c: Conversation, text: string): number[] {
  c.pending = 1;
  return apply(c, { type: "result", is_error: true, result: text });
}

export function apply(c: Conversation, msg: any): number[] {
  if (msg.type === "system" && msg.subtype === "init") {
    c.sessionId = msg.session_id;
    c.model = msg.model;
    return [];
  }
  if (msg.type === "result") {
    const changed: number[] = [];
    c.pending = Math.max(0, c.pending - 1);
    c.busy = c.pending > 0;
    c.activity = c.busy ? "waiting" : null;
    c.items.forEach((item, i) => {
      if (item.kind === "text" && item.streaming) { item.streaming = false; changed.push(i); }
    });
    if (msg.is_error) {
      c.items.push({ kind: "error", text: String(msg.result ?? msg.subtype ?? "error") });
      changed.push(c.items.length - 1);
    }
    return changed;
  }
  if (msg.parent_tool_use_id) return [];
  if (msg.type === "stream_event") return onStream(c, msg.event);
  if (msg.type === "assistant") {
    if (c.streamedMessages.has(msg.message.id)) return [];
    const changed: number[] = [];
    for (const block of msg.message.content ?? []) {
      if (block.type === "text" && block.text) c.items.push({ kind: "text", text: block.text, streaming: false });
      else if (block.type === "tool_use") c.items.push({ kind: "tool", id: block.id, name: block.name, input: block.input ?? {}, status: "running" });
      else continue;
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
      changed.push(i);
    }
    return changed;
  }
  return [];
}
