#!/usr/bin/env bun
// テスト用の偽 ACP サーバー(実機 agy acp と同じ JSON-RPC 2.0 / stdio 形式で応答する)。
import { appendFileSync } from "node:fs";

const logPath = process.env.FAKE_ACP_LOG;
const log = (entry: Record<string, unknown>) => {
  if (logPath) appendFileSync(logPath, JSON.stringify({ pid: process.pid, ...entry }) + "\n");
};

const send = (msg: unknown) => process.stdout.write(JSON.stringify(msg) + "\n");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let currentMode = "default";
let currentModel = "gemini-4-neon";
let currentEffort = "high";
let rpcSeq = 100;
const pendingClientRequests = new Map<number, (result: any) => void>();
const cancelled = new Set<string>();
const cancelWaiters = new Map<string, () => void>();
const sessions = new Map<string, { id: string; title: string; history: { role: "user" | "agent"; text: string }[]; updatedAt: number }>();

const MODELS = [
  { value: "gemini-4-neon", name: "Gemini 4 Neon" },
  { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
];
const EFFORTS = [
  { value: "low", name: "Low" },
  { value: "medium", name: "Medium" },
  { value: "high", name: "High" },
  { value: "xhigh", name: "Extra" },
];
const MODES = [
  { id: "default", name: "Default", description: "Ask before edits and commands." },
  { id: "accept-edits", name: "Accept edits", description: "Approve file edits automatically." },
  { id: "auto", name: "Auto", description: "Approve safe actions automatically." },
  { id: "plan", name: "Plan", description: "Plan before editing." },
];

function configOptions() {
  return [
    { id: "model", name: "Model", category: "model", type: "select", currentValue: currentModel, options: MODELS },
    { id: "thought_level", name: "Thinking Level", category: "thought_level", type: "select", currentValue: currentEffort, options: EFFORTS },
    { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: currentMode, options: MODES.map((m) => ({ value: m.id, name: m.name, description: m.description })) },
  ];
}

function update(sessionId: string, body: Record<string, unknown>) {
  send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: body } });
}

function askClient(method: string, params: unknown): Promise<any> {
  const id = ++rpcSeq;
  return new Promise((resolve) => {
    pendingClientRequests.set(id, resolve);
    send({ jsonrpc: "2.0", id, method, params });
  });
}

log({ event: "start", argv: process.argv.slice(2), cwd: process.cwd() });

async function handlePrompt(id: number | string, params: any) {
  const sessionId = String(params?.sessionId ?? "s1");
  const text = (params?.prompt ?? []).map((p: any) => (p?.type === "text" ? p.text : "")).join("");
  log({ event: "prompt", sessionId, text });
  cancelled.delete(sessionId);

  const rec = sessions.get(sessionId);
  if (rec) {
    if (!rec.title) rec.title = text.slice(0, 30);
    rec.history.push({ role: "user", text });
    rec.updatedAt = Date.now();
  }

  if (text === "scenario:error") {
    send({ jsonrpc: "2.0", id, error: { code: -32000, message: "simulated acp error" } });
    return;
  }

  if (text === "scenario:tool") {
    // 実機 agy acp と同じく name + パス入り title + locations の形式で送る
    update(sessionId, {
      sessionUpdate: "tool_call", toolCallId: "tc-edit", name: "edit_file", title: "File src/app.ts", kind: "edit",
      locations: [{ path: "src/app.ts" }], rawInput: { Path: "src/app.ts" }, status: "in_progress",
    });
    await sleep(20);
    update(sessionId, {
      sessionUpdate: "tool_call_update", toolCallId: "tc-edit", name: "edit_file", title: "File src/app.ts", kind: "edit", status: "completed",
      content: [
        { type: "diff", path: "src/app.ts", oldText: "line1\nline2\n", newText: "line1\nLINE2\n" },
        { type: "content", content: { type: "text", text: "edited src/app.ts" } },
      ],
    });
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "変更しました。" } });
    send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
    return;
  }

  if (text === "scenario:permission") {
    const res = await askClient("session/request_permission", {
      sessionId,
      toolCall: { toolCallId: "tc-bash", title: "Bash", kind: "execute", rawInput: { command: "rm -rf /tmp/demo" } },
      options: [
        { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
        { optionId: "allow_always", name: "Always allow", kind: "allow_always" },
        { optionId: "reject_once", name: "Deny", kind: "reject_once" },
      ],
    });
    const chosen = res?.outcome?.optionId ?? res?.outcome?.outcome ?? "unknown";
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `許可結果: ${chosen}` } });
    send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
    return;
  }

  if (text === "scenario:plan") {
    update(sessionId, {
      sessionUpdate: "plan",
      entries: [
        { content: "コードを読む", status: "completed" },
        { content: "実装する", status: "in_progress" },
        { content: "テストする", status: "pending" },
      ],
    });
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "計画を立てました。" } });
    send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
    return;
  }

  if (text === "scenario:slow") {
    update(sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "考え中" } });
    for (let i = 1; i <= 50; i++) {
      if (cancelled.has(sessionId)) {
        send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
        return;
      }
      update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `ゆっくり${i} ` } });
      await sleep(80);
    }
    send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
    return;
  }

  if (text === "scenario:late") {
    // 固定の sleep に頼らず、session/cancel の到着を待ってから遅れたチャンクとキャンセル応答を返す
    if (!cancelled.has(sessionId)) {
      await new Promise<void>((resolve) => { cancelWaiters.set(sessionId, resolve); });
    }
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "遅れて届いた文" } });
    send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
    return;
  }

  update(sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "..." } });
  await sleep(10);
  const reply = `acpこたえ: ${text}`;
  update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply.slice(0, 6) } });
  await sleep(10);
  update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply.slice(6) } });
  update(sessionId, { sessionUpdate: "usage_update", used: 1200, size: 1048576 });
  if (rec) rec.history.push({ role: "agent", text: reply });
  send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    let msg: any;
    try { msg = JSON.parse(line); } catch { continue; }

    // こちらから送った request_permission への返事
    if (msg.id !== undefined && msg.method === undefined) {
      const resolve = pendingClientRequests.get(msg.id);
      if (resolve) {
        pendingClientRequests.delete(msg.id);
        resolve(msg.result);
      }
      continue;
    }

    const { id, method, params } = msg;
    if (method === "initialize") {
      send({
        jsonrpc: "2.0", id,
        result: {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            sessionCapabilities: { resume: {}, close: {}, load: {}, list: {} },
            _meta: { antigravity: { systemPrompt: { append: true } } },
          },
          agentInfo: { name: "Fake ACP Server", version: "1.0.0" },
        },
      });
    } else if (method === "session/new") {
      const sessionId = crypto.randomUUID();
      log({ event: "session.new", sessionId, cwd: params?.cwd, meta: params?._meta });
      sessions.set(sessionId, { id: sessionId, title: "", history: [], updatedAt: Date.now() });
      send({
        jsonrpc: "2.0", id,
        result: {
          sessionId,
          modes: { currentModeId: currentMode, availableModes: MODES },
          configOptions: configOptions(),
        },
      });
      update(sessionId, {
        sessionUpdate: "available_commands_update",
        availableCommands: [
          { name: "plan", description: "Plan carefully before executing a task." },
          { name: "compact", description: "Compact the conversation now." },
        ],
      });
    } else if (method === "session/load") {
      const sessionId = String(params?.sessionId ?? "loaded-1");
      log({ event: "session.load", sessionId });
      update(sessionId, { sessionUpdate: "user_message_chunk", content: { type: "text", text: "再開前の質問" } });
      update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "再開前の答え" } });
      send({
        jsonrpc: "2.0", id,
        result: {
          sessionId,
          modes: { currentModeId: currentMode, availableModes: MODES },
          configOptions: configOptions(),
        },
      });
    } else if (method === "session/list") {
      const preset: any[] = process.env.FAKE_ACP_SESSIONS ? JSON.parse(process.env.FAKE_ACP_SESSIONS) : [];
      const pageSize = Number(process.env.FAKE_ACP_PAGE_SIZE || 0);
      if (pageSize > 0) {
        const offset = Number(params?.cursor || 0);
        const slice = preset.slice(offset, offset + pageSize);
        const nextCursor = offset + pageSize < preset.length ? String(offset + pageSize) : undefined;
        send({ jsonrpc: "2.0", id, result: { sessions: slice, ...(nextCursor ? { nextCursor } : {}) } });
      } else {
        send({ jsonrpc: "2.0", id, result: { sessions: preset } });
      }
    } else if (method === "session/set_mode") {
      const modeId = params?.modeId;
      if (!MODES.some((m) => m.id === modeId)) {
        send({ jsonrpc: "2.0", id, error: { code: -32602, message: `Unknown mode: ${modeId}` } });
        continue;
      }
      currentMode = modeId;
      send({ jsonrpc: "2.0", id, result: {} });
      update(params.sessionId, { sessionUpdate: "current_mode_update", currentModeId: currentMode });
      update(params.sessionId, { sessionUpdate: "config_option_update", configOptions: configOptions() });
    } else if (method === "session/set_config_option") {
      if (params?.configId === "model") currentModel = params.value;
      else if (params?.configId === "thought_level") currentEffort = params.value;
      else if (params?.configId === "mode") currentMode = params.value;
      send({ jsonrpc: "2.0", id, result: { configOptions: configOptions() } });
      update(params.sessionId, { sessionUpdate: "config_option_update", configOptions: configOptions() });
    } else if (method === "session/prompt") {
      handlePrompt(id, params);
    } else if (method === "session/cancel") {
      const sid = String(params?.sessionId ?? "");
      cancelled.add(sid);
      cancelWaiters.get(sid)?.();
      cancelWaiters.delete(sid);
      log({ event: "cancel", sessionId: params?.sessionId });
    } else if (method === "session/close") {
      log({ event: "close", sessionId: params?.sessionId });
      if (id !== undefined) send({ jsonrpc: "2.0", id, result: {} });
    }
  }
});
