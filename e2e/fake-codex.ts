#!/usr/bin/env bun
// テスト用の偽 Codex app-server (実機 codex app-server --stdio と同じ JSON-RPC 2.0 / stdio 形式で応答する)。
import { appendFileSync } from "node:fs";

const logPath = process.env.FAKE_CODEX_LOG;
const log = (entry: Record<string, unknown>) => {
  if (logPath) appendFileSync(logPath, JSON.stringify({ pid: process.pid, ...entry }) + "\n");
};

const send = (msg: unknown) => process.stdout.write(JSON.stringify(msg) + "\n");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let rpcSeq = 100;
let turnSeq = 0;
const pendingClientRequests = new Map<number, (result: any) => void>();
const interruptedTurns = new Set<string>();
const cancelWaiters = new Map<string, () => void>();

const MODELS = [
  {
    id: "gpt-6-luna",
    model: "gpt-6-luna",
    displayName: "GPT-6-Luna",
    description: "Flagship Codex model",
    hidden: false,
    isDefault: true,
    defaultReasoningEffort: "high",
    supportedReasoningEfforts: [
      { reasoningEffort: "low", description: "Fast responses" },
      { reasoningEffort: "medium", description: "Balanced reasoning" },
      { reasoningEffort: "high", description: "Deep reasoning" },
      { reasoningEffort: "xhigh", description: "Extra deep reasoning" },
    ],
  },
  {
    id: "gpt-5.6-luna",
    model: "gpt-5.6-luna",
    displayName: "GPT-5.6-Luna",
    description: "Fast Codex model",
    hidden: false,
    isDefault: false,
    defaultReasoningEffort: "medium",
    supportedReasoningEfforts: [
      { reasoningEffort: "low", description: "Fast" },
      { reasoningEffort: "medium", description: "Balanced" },
    ],
  },
];

function notify(method: string, params: Record<string, unknown>) {
  send({ method, params });
}

function askClient(method: string, params: unknown): Promise<any> {
  const id = ++rpcSeq;
  return new Promise((resolve) => {
    pendingClientRequests.set(id, resolve);
    send({ id, method, params });
  });
}

log({ event: "start", argv: process.argv.slice(2), cwd: process.cwd() });

async function runTurn(threadId: string, turnId: string, params: any) {
  const text = (params?.input ?? [])
    .map((p: any) => (p?.type === "text" ? p.text : p?.type === "skill" ? `skill:${p.name}` : ""))
    .filter(Boolean)
    .join(" ");
  log({
    event: "turn.start", threadId, turnId, text,
    input: params?.input,
    model: params?.model, effort: params?.effort,
    approvalPolicy: params?.approvalPolicy, sandboxPolicy: params?.sandboxPolicy,
  });

  if (text === "scenario:error") {
    notify("turn/completed", {
      threadId,
      turn: { id: turnId, items: [], status: "failed", error: { message: "simulated codex error" } },
    });
    return;
  }

  if (text === "scenario:tool") {
    notify("item/started", {
      threadId, turnId, startedAtMs: Date.now(),
      item: { type: "commandExecution", id: "cmd-1", command: "ls -la", cwd: process.cwd(), status: "inProgress" },
    });
    await sleep(15);
    notify("item/completed", {
      threadId, turnId, completedAtMs: Date.now(),
      item: { type: "commandExecution", id: "cmd-1", command: "ls -la", cwd: process.cwd(), status: "completed", exitCode: 0, aggregatedOutput: "src/app.ts\n" },
    });
    notify("item/started", {
      threadId, turnId, startedAtMs: Date.now(),
      item: {
        type: "fileChange", id: "fc-1", status: "inProgress",
        changes: [
          { path: "src/app.ts", kind: { type: "update", move_path: null }, diff: "" },
          { path: "src/util.ts", kind: { type: "update", move_path: null }, diff: "" },
        ],
      },
    });
    await sleep(15);
    notify("item/completed", {
      threadId, turnId, completedAtMs: Date.now(),
      item: {
        type: "fileChange", id: "fc-1", status: "completed",
        changes: [
          { path: "src/app.ts", kind: { type: "update", move_path: null }, diff: "@@ -1,2 +1,2 @@\n line1\n-line2\n+LINE2" },
          { path: "src/util.ts", kind: { type: "update", move_path: null }, diff: "@@ -1,2 +1,2 @@\n old\n-a\n+b" },
        ],
      },
    });
    notify("item/agentMessage/delta", { threadId, turnId, itemId: "m-tool", delta: "編集しました。" });
    notify("item/completed", { threadId, turnId, completedAtMs: Date.now(), item: { type: "agentMessage", id: "m-tool", text: "編集しました。" } });
    notify("turn/completed", { threadId, turn: { id: turnId, items: [], status: "completed", error: null } });
    return;
  }

  if (text === "scenario:permission") {
    const res = await askClient("item/commandExecution/requestApproval", {
      threadId, turnId, itemId: "cmd-perm", command: "rm -rf /tmp/demo", cwd: process.cwd(), reason: "Cleanup temp directory",
    });
    const decision = res?.decision ?? "unknown";
    const msg = `許可結果: ${decision}`;
    notify("item/agentMessage/delta", { threadId, turnId, itemId: "m-perm", delta: msg });
    notify("item/completed", { threadId, turnId, completedAtMs: Date.now(), item: { type: "agentMessage", id: "m-perm", text: msg } });
    notify("turn/completed", { threadId, turn: { id: turnId, items: [], status: "completed", error: null } });
    return;
  }

  if (text === "scenario:network-permission") {
    const res = await askClient("item/commandExecution/requestApproval", {
      threadId, turnId, itemId: "cmd-net",
      command: "curl https://api.example.com/health",
      cwd: process.cwd(),
      networkApprovalContext: { host: "api.example.com", protocol: "https" },
    });
    const decision = res?.decision ?? "unknown";
    const msg = `ネットワーク許可: ${decision}`;
    notify("item/agentMessage/delta", { threadId, turnId, itemId: "m-net", delta: msg });
    notify("item/completed", { threadId, turnId, completedAtMs: Date.now(), item: { type: "agentMessage", id: "m-net", text: msg } });
    notify("turn/completed", { threadId, turn: { id: turnId, items: [], status: "completed", error: null } });
    return;
  }

  if (text === "scenario:file-permission") {
    notify("item/started", {
      threadId, turnId, startedAtMs: Date.now(),
      item: { type: "fileChange", id: "fc-perm", status: "inProgress", changes: [{ path: "src/secret.ts", kind: { type: "update", move_path: null }, diff: "" }] },
    });
    const res = await askClient("item/fileChange/requestApproval", {
      threadId, turnId, itemId: "fc-perm", startedAtMs: Date.now(), reason: "Write outside workspace",
    });
    const decision = res?.decision ?? "unknown";
    const msg = `ファイル許可: ${decision}`;
    notify("item/agentMessage/delta", { threadId, turnId, itemId: "m-fperm", delta: msg });
    notify("item/completed", { threadId, turnId, completedAtMs: Date.now(), item: { type: "agentMessage", id: "m-fperm", text: msg } });
    notify("turn/completed", { threadId, turn: { id: turnId, items: [], status: "completed", error: null } });
    return;
  }

  if (text === "scenario:multi-file-permission") {
    notify("item/started", {
      threadId, turnId, startedAtMs: Date.now(),
      item: {
        type: "fileChange", id: "fc-mperm", status: "inProgress",
        changes: [
          { path: "src/first.ts", kind: { type: "update", move_path: null }, diff: "" },
          { path: "src/second.ts", kind: { type: "update", move_path: null }, diff: "" },
        ],
      },
    });
    const res = await askClient("item/fileChange/requestApproval", {
      threadId, turnId, itemId: "fc-mperm", startedAtMs: Date.now(), reason: "Apply multi-file patch",
    });
    const decision = res?.decision ?? "unknown";
    const msg = `複数ファイル許可: ${decision}`;
    notify("item/agentMessage/delta", { threadId, turnId, itemId: "m-mfperm", delta: msg });
    notify("item/completed", { threadId, turnId, completedAtMs: Date.now(), item: { type: "agentMessage", id: "m-mfperm", text: msg } });
    notify("turn/completed", { threadId, turn: { id: turnId, items: [], status: "completed", error: null } });
    return;
  }

  if (text === "scenario:plan") {
    notify("turn/plan/updated", {
      threadId, turnId, explanation: null,
      plan: [
        { step: "コードを読む", status: "completed" },
        { step: "実装する", status: "inProgress" },
        { step: "テストする", status: "pending" },
      ],
    });
    notify("item/agentMessage/delta", { threadId, turnId, itemId: "m-plan", delta: "計画を立てました。" });
    notify("item/completed", { threadId, turnId, completedAtMs: Date.now(), item: { type: "agentMessage", id: "m-plan", text: "計画を立てました。" } });
    notify("turn/completed", { threadId, turn: { id: turnId, items: [], status: "completed", error: null } });
    return;
  }

  if (text === "scenario:late") {
    // 固定の sleep ではなく turn/interrupt の到着を待ってから遅れたチャンクと中断完了を返す
    if (!interruptedTurns.has(turnId)) {
      await new Promise<void>((resolve) => { cancelWaiters.set(turnId, resolve); });
    }
    notify("item/agentMessage/delta", { threadId, turnId, itemId: "m-late", delta: "遅れて届いた文" });
    notify("turn/completed", { threadId, turn: { id: turnId, items: [], status: "interrupted", error: null } });
    return;
  }

  notify("item/reasoning/summaryTextDelta", { threadId, turnId, itemId: "r1", delta: "..." });
  await sleep(10);
  const reply = `codexこたえ: ${text}`;
  const itemId = `m-${turnId}`;
  notify("item/agentMessage/delta", { threadId, turnId, itemId, delta: reply.slice(0, 8) });
  await sleep(10);
  notify("item/agentMessage/delta", { threadId, turnId, itemId, delta: reply.slice(8) });
  notify("item/completed", { threadId, turnId, completedAtMs: Date.now(), item: { type: "agentMessage", id: itemId, text: reply } });
  notify("thread/tokenUsage/updated", { threadId, turnId, tokenUsage: { last: { totalTokens: 1500 }, modelContextWindow: 200000 } });
  notify("turn/completed", { threadId, turn: { id: turnId, items: [], status: "completed", error: null } });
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
    if (!msg || typeof msg !== "object") continue;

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
      send({ id, result: { userAgent: "fake-codex/0.167.0" } });
    } else if (method === "initialized") {
      // notification only
    } else if (method === "model/list") {
      send({ id, result: { data: MODELS, nextCursor: null } });
    } else if (method === "skills/list") {
      if (process.env.FAKE_CODEX_HANG_SKILLS === "1") continue;
      send({
        id,
        result: {
          data: [{
            cwd: process.cwd(),
            skills: [
              { name: "review-pr", path: "/skills/review-pr/SKILL.md", description: "Review the current pull request", enabled: true },
              { name: "compact", path: "/skills/compact/SKILL.md", description: "Compact helper skill", enabled: true },
            ],
          }],
        },
      });
    } else if (method === "thread/start") {
      if (process.env.FAKE_CODEX_HANG_THREAD_START === "1") continue;
      const threadId = crypto.randomUUID();
      log({ event: "thread.start", threadId, cwd: params?.cwd, developerInstructions: params?.developerInstructions, model: params?.model, approvalPolicy: params?.approvalPolicy, sandbox: params?.sandbox });
      send({
        id,
        result: {
          thread: { id: threadId, turns: [] },
          model: params?.model || "gpt-6-luna",
          reasoningEffort: "high",
          approvalPolicy: params?.approvalPolicy || "on-request",
          sandbox: params?.sandbox === "read-only" ? { type: "readOnly", networkAccess: false } : { type: "workspaceWrite", writableRoots: [params?.cwd ?? process.cwd()] },
        },
      });
    } else if (method === "thread/resume" || method === "thread/fork") {
      const isFork = method === "thread/fork";
      const threadId = isFork ? `fork-${crypto.randomUUID().slice(0, 8)}` : String(params?.threadId ?? "codex-s1");
      log({ event: method === "thread/fork" ? "thread.fork" : "thread.resume", source: params?.threadId, threadId });
      send({
        id,
        result: {
          thread: {
            id: threadId,
            turns: [{
              id: "prev-turn-1",
              items: [
                { type: "userMessage", id: "pu1", content: [{ type: "text", text: isFork ? "分岐元の質問" : "再開前の質問", text_elements: [] }] },
                { type: "agentMessage", id: "pa1", text: isFork ? "分岐元の答え" : "再開前の答え" },
              ],
            }],
          },
          model: "gpt-6-luna",
          reasoningEffort: "high",
          approvalPolicy: "on-request",
          sandbox: { type: "workspaceWrite", writableRoots: [params?.cwd ?? process.cwd()] },
        },
      });
    } else if (method === "thread/list") {
      log({ event: "thread.list", sortKey: params?.sortKey ?? null, cursor: params?.cursor ?? null });
      if (process.env.FAKE_CODEX_FAIL_LIST === "1") {
        send({ id, error: { code: -32000, message: "simulated thread/list failure" } });
        continue;
      }
      const preset: any[] = process.env.FAKE_CODEX_SESSIONS ? JSON.parse(process.env.FAKE_CODEX_SESSIONS) : [];
      const pageSize = Number(process.env.FAKE_CODEX_PAGE_SIZE || 0);
      if (pageSize > 0) {
        const offset = Number(params?.cursor || 0);
        const slice = preset.slice(offset, offset + pageSize);
        const nextCursor = offset + pageSize < preset.length ? String(offset + pageSize) : null;
        send({ id, result: { data: slice, nextCursor } });
      } else {
        send({ id, result: { data: preset, nextCursor: null } });
      }
    } else if (method === "thread/read") {
      log({ event: "thread.read", threadId: params?.threadId, includeTurns: params?.includeTurns === true });
      const preset: any[] = process.env.FAKE_CODEX_SESSIONS ? JSON.parse(process.env.FAKE_CODEX_SESSIONS) : [];
      const found = preset.find((t) => t?.id === params?.threadId);
      if (found) {
        send({
          id,
          result: {
            thread: {
              ...found,
              turns: Array.isArray(found.turns) && found.turns.length > 0 ? found.turns : [{
                id: "read-turn-1",
                items: [
                  { type: "userMessage", id: "ru1", content: [{ type: "text", text: String(found.preview || found.name || "質問"), text_elements: [] }] },
                  { type: "agentMessage", id: "ra1", text: `プレビュー応答: ${found.name || found.id}` },
                ],
              }],
            },
          },
        });
      } else {
        send({ id, error: { code: -32000, message: `thread not found: ${params?.threadId}` } });
      }
    } else if (method === "thread/compact/start") {
      const threadId = String(params?.threadId ?? "");
      const turnId = `compact-${++turnSeq}`;
      log({ event: "compact.start", threadId, turnId });
      send({ id, result: {} });
      notify("turn/started", { threadId, turn: { id: turnId, items: [], status: "inProgress", error: null } });
      setTimeout(() => {
        notify("item/completed", { threadId, turnId, completedAtMs: Date.now(), item: { type: "contextCompaction", id: `cc-${turnId}` } });
        notify("thread/compacted", { threadId, turnId });
        log({ event: "compact.done", threadId, turnId });
        notify("turn/completed", { threadId, turn: { id: turnId, items: [], status: "completed", error: null } });
      }, 60);
    } else if (method === "mcpServerStatus/list") {
      log({ event: "mcp.list", threadId: params?.threadId ?? null });
      const preset: any[] = process.env.FAKE_CODEX_MCP_SERVERS
        ? JSON.parse(process.env.FAKE_CODEX_MCP_SERVERS)
        : [
            { name: "codex-docs", runtimeStatus: "connected", authStatus: "oAuth", httpOrigin: "https://docs.example.com", tools: { search: {} }, toolsError: null },
            { name: "codex-github", runtimeStatus: "authenticationRequired", authStatus: "notLoggedIn", httpOrigin: "https://github.example.com", tools: {}, toolsError: null },
          ];
      send({ id, result: { data: preset, nextCursor: null } });
    } else if (method === "mcpServer/oauth/login") {
      const name = String(params?.name ?? "");
      log({ event: "mcp.oauth", name, threadId: params?.threadId ?? null });
      send({ id, result: { authorizationUrl: `https://codex-auth.example.com/${encodeURIComponent(name)}`, loginId: "login-1" } });
    } else if (method === "config/mcpServer/reload") {
      log({ event: "mcp.reload" });
      send({ id, result: {} });
    } else if (method === "thread/unsubscribe") {
      log({ event: "unsubscribe", threadId: params?.threadId });
      send({ id, result: {} });
    } else if (method === "turn/start") {
      if (process.env.FAKE_CODEX_HANG_TURN_START === "1") {
        log({ event: "turn.start.hanging", threadId: params?.threadId });
        continue;
      }
      const turnId = `turn-${++turnSeq}`;
      send({ id, result: { turn: { id: turnId, items: [], status: "inProgress", error: null } } });
      runTurn(String(params?.threadId ?? ""), turnId, params);
    } else if (method === "turn/interrupt") {
      const turnId = String(params?.turnId ?? "");
      interruptedTurns.add(turnId);
      cancelWaiters.get(turnId)?.();
      cancelWaiters.delete(turnId);
      log({ event: "interrupt", threadId: params?.threadId, turnId });
      send({ id, result: {} });
    }
  }
});
