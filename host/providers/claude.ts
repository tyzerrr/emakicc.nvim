// Claude Code プロバイダ。Claude の stream-json イベント・statusLine・effort 問い合わせ・会話記録を共通の枠組みへ橋渡しする。
import { spawn, type ChildProcess } from "node:child_process";
import { homedir } from "node:os";
import { ClaudeSession } from "../claude";
import { commandList, modelChoices } from "../commands";
import { alwaysLabel, type Conversation, type Decision, type Task } from "../conversation";
import { fileEdit } from "../diff";
import type { ImageAttachment } from "../images";
import { autoModeAvailable, nextMode } from "../modes";
import type { AgentEvent, AgentProvider, AgentSession, AgentSessionCallbacks, ChatConfig, McpAuthResult, McpServerInfo, McpServerStatusKind, McpStatusResult, SessionSpec, SessionSummary } from "../provider";
import { effortQuery, initialModel, modelFromLabel, modelName, parseAnsi, parseEffortStatus, rateLimits, readSettings, statusInput, type RateLimits } from "../status";
import { formatConversationPreview } from "../preview";
import { isSafeSessionId, listSessions, loadSubagentTranscript, loadTranscript, readSubagentTranscript, readTranscript, transcriptPath } from "../transcript";

const now = () => performance.now();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function normalizeClaudeMcpServer(raw: any): McpServerInfo {
  const statusRaw = typeof raw?.status === "string" ? raw.status.toLowerCase() : "";
  let status: McpServerStatusKind = "unknown";
  if (statusRaw === "connected") status = "connected";
  else if (statusRaw === "needs-auth" || statusRaw === "needs_auth" || statusRaw === "unauthorized" || statusRaw === "authenticationrequired") status = "needs-auth";
  else if (statusRaw === "pending" || statusRaw === "connecting" || statusRaw === "starting") status = "pending";
  else if (statusRaw === "disabled") status = "disabled";
  else if (statusRaw === "failed" || statusRaw === "error") status = "failed";

  const transport = typeof raw?.transport === "string" && raw.transport
    ? raw.transport
    : (typeof raw?.config?.type === "string" && raw.config.type ? raw.config.type : undefined);
  const url = typeof raw?.config?.url === "string" && raw.config.url ? raw.config.url : undefined;
  const scope = typeof raw?.scope === "string" && raw.scope
    ? raw.scope
    : (typeof raw?.source === "string" && raw.source ? raw.source : undefined);
  const toolsCount = Array.isArray(raw?.tools) ? raw.tools.length : undefined;
  const error = typeof raw?.error === "string" && raw.error ? raw.error : undefined;

  return {
    name: String(raw?.name ?? ""),
    status,
    ...(transport ? { transport } : {}),
    ...(url ? { url } : {}),
    ...(scope ? { scope } : {}),
    ...(toolsCount !== undefined ? { toolsCount } : {}),
    ...(error ? { error } : {}),
  };
}

// 設定を書き換えたときに古い答えを使い続けないよう、しばらくしたら聞き直す
const EFFORT_TTL_MS = 5 * 60 * 1000;

export type TranslatedEvent = { event: AgentEvent; visual?: boolean };

function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((b) => (b?.type === "text" ? b.text : "")).join("");
  return "";
}

function userPromptText(content: unknown): string | null {
  if (typeof content === "string") return content.trim() ? content : null;
  if (!Array.isArray(content) || content.some((b) => b?.type === "tool_result")) return null;
  const text = content.map((b) => (b?.type === "text" ? b.text : "")).join("");
  return text.trim() ? text : null;
}

// Claude Code の 1 行イベント(stream-json)を、プロバイダ非依存の AgentEvent 列へ変換する。
export class ClaudeEventTranslator {
  private blocks = new Map<number, { kind: "text" | "tool"; id?: string; blockId?: string; hasText: boolean; json: string }>();
  private blockSeq = 0;
  private streamedMessages = new Set<string>();
  private tools = new Map<string, { name: string; input: any }>();
  private subTranslators = new Map<string, ClaudeEventTranslator>();
  private tasks: Task[];
  private model: string | undefined;

  constructor(initialTasks: Task[] = [], initialModelId?: string) {
    this.tasks = initialTasks.map((t) => ({ ...t }));
    this.model = initialModelId;
  }

  private applyTaskTool(tool: { name: string; input: any }, result: string): boolean {
    const input = tool.input ?? {};
    if (tool.name === "TaskCreate") {
      const id = result.match(/Task #(\w+) created/)?.[1];
      if (!id) return false;
      this.tasks.push({ id, subject: String(input.subject ?? ""), status: "pending" });
    } else if (tool.name === "TaskUpdate") {
      const i = this.tasks.findIndex((t) => t.id === String(input.taskId));
      if (i < 0) return false;
      if (input.status === "deleted") this.tasks.splice(i, 1);
      else {
        if (typeof input.status === "string") this.tasks[i].status = input.status;
        if (typeof input.subject === "string") this.tasks[i].subject = input.subject;
      }
    } else if (tool.name === "TodoWrite" && Array.isArray(input.todos)) {
      this.tasks = input.todos.map((t: any, i: number) => ({
        id: String(i + 1), subject: String(t?.content ?? ""), status: String(t?.status ?? "pending"),
      }));
    } else {
      return false;
    }
    return true;
  }

  private onStream(ev: any): TranslatedEvent[] {
    switch (ev?.type) {
      case "message_start":
        this.blocks.clear();
        if (typeof ev.message?.id === "string") this.streamedMessages.add(ev.message.id);
        return [];
      case "content_block_start": {
        const block = ev.content_block;
        if (block?.type === "thinking") return [{ event: { type: "thinking" } }];
        if (block?.type === "text") {
          this.blocks.set(ev.index, { kind: "text", blockId: `b${++this.blockSeq}`, hasText: false, json: "" });
          return [];
        }
        if (block?.type === "tool_use") {
          this.blocks.set(ev.index, { kind: "tool", id: block.id, hasText: false, json: "" });
          this.tools.set(block.id, { name: block.name, input: {} });
          return [{ event: { type: "tool_start", id: block.id, name: block.name, input: {} } }];
        }
        return [];
      }
      case "content_block_delta": {
        const delta = ev.delta;
        if (delta?.type === "text_delta") {
          if (!delta.text) return [];
          let b = this.blocks.get(ev.index);
          if (!b) {
            b = { kind: "text", blockId: `b${++this.blockSeq}`, hasText: false, json: "" };
            this.blocks.set(ev.index, b);
          }
          b.hasText = true;
          return [{ event: { type: "text_delta", text: delta.text, blockId: b.blockId } }];
        }
        if (delta?.type === "input_json_delta") {
          const b = this.blocks.get(ev.index);
          if (b) b.json += delta.partial_json;
        }
        return [];
      }
      case "content_block_stop": {
        const b = this.blocks.get(ev.index);
        if (!b) return [];
        // ブロックの終わりの合図は、たいてい見た目を変えない(書きかけの印が外れるだけ)
        if (b.kind === "text" && b.hasText) return [{ event: { type: "text_done", blockId: b.blockId }, visual: false }];
        if (b.kind === "tool" && b.id && b.json) {
          try {
            const input = JSON.parse(b.json);
            const tool = this.tools.get(b.id);
            if (tool) tool.input = input;
            return [{ event: { type: "tool_input", id: b.id, input }, visual: false }];
          } catch {
            // 途中で打ち切られた引数は空のままにする
          }
        }
        return [];
      }
    }
    return [];
  }

  translate(msg: any, discarding = false): TranslatedEvent[] {
    const out: TranslatedEvent[] = [];
    // ツールが終わった後は、ディスク上のファイルが変わっているかもしれない。サブエージェント内のツールも含めて知らせる。
    const hasToolResult = msg.type === "user" && Array.isArray(msg.message?.content) && msg.message.content.some((b: any) => b?.type === "tool_result");
    // 取り戻した質問への遅れた応答では、本文・使用量・タスク一覧のいずれも更新しない(result で解除される)
    if (discarding && (msg.type === "stream_event" || msg.type === "assistant" || msg.type === "user")) {
      return hasToolResult ? [{ event: { type: "files_changed" }, visual: false }] : [];
    }

    if (msg.type === "system" && msg.subtype === "init") {
      this.model = msg.model ?? this.model;
      out.push({
        event: {
          type: "session_info",
          sessionId: typeof msg.session_id === "string" ? msg.session_id : undefined,
          model: typeof msg.model === "string" ? msg.model : undefined,
          permissionMode: typeof msg.permissionMode === "string" ? msg.permissionMode : undefined,
          version: typeof msg.claude_code_version === "string" ? msg.claude_code_version : undefined,
          outputStyle: typeof msg.output_style === "string" ? msg.output_style : undefined,
        },
      });
      return out;
    }
    if (msg.type === "system" && msg.subtype === "status") {
      if (typeof msg.permissionMode === "string") out.push({ event: { type: "mode", mode: msg.permissionMode } });
      return out;
    }
    if (msg.type === "conversation_reset") {
      out.push({ event: { type: "notice", text: "ここから新しい会話です(それまでの内容は Claude に引き継がれません)" } });
      return out;
    }
    if (msg.type === "system" && msg.subtype === "compact_boundary") {
      out.push({ event: { type: "notice", text: "ここまでの会話を要約しました" } });
      return out;
    }
    if (msg.type === "control_request") {
      const r = msg.request;
      if (r?.subtype === "can_use_tool") {
        const input = r.input ?? {};
        const suggestions = r.permission_suggestions ?? [];
        out.push({
          event: {
            type: "permission_request",
            id: msg.request_id,
            tool: r.display_name ?? r.tool_name,
            input,
            description: r.description,
            alwaysLabel: alwaysLabel(suggestions),
            meta: { input, suggestions },
          },
        });
      }
      return out;
    }
    if (msg.type === "control_cancel_request") {
      out.push({ event: { type: "permission_cancel", id: msg.request_id } });
      return out;
    }
    if (msg.type === "result") {
      const contextWindow = this.model ? msg.modelUsage?.[this.model]?.contextWindow : undefined;
      if (typeof msg.total_cost_usd === "number" || typeof contextWindow === "number") {
        out.push({
          event: {
            type: "usage",
            costUsd: typeof msg.total_cost_usd === "number" ? msg.total_cost_usd : undefined,
            contextWindow: typeof contextWindow === "number" ? contextWindow : undefined,
          },
        });
      }
      const effortMatch = typeof msg.result === "string" ? msg.result.match(/^(?:Set effort level to|Effort level set to) (\w+)/) : null;
      if (effortMatch) out.push({ event: { type: "effort", effort: effortMatch[1] } });
      const modelMatch = typeof msg.result === "string" ? msg.result.match(/^Set model to `(.+)`/) : null;
      if (modelMatch) out.push({ event: { type: "model_label", label: modelMatch[1] } });
      out.push({
        event: {
          type: "turn_end",
          isError: msg.is_error === true,
          errorText: msg.is_error ? String(msg.result ?? msg.subtype ?? "error") : undefined,
          interrupted: /^aborted/.test(String(msg.terminal_reason ?? "")),
          ttftMs: typeof msg.ttft_ms === "number" ? msg.ttft_ms : undefined,
          apiMs: typeof msg.duration_api_ms === "number" ? msg.duration_api_ms : undefined,
        },
      });
      return out;
    }
    if (msg.type === "system" && msg.subtype === "task_started") {
      if (typeof msg.tool_use_id === "string" && msg.tool_use_id) {
        const subagentType = typeof msg.subagent_type === "string" && msg.subagent_type
          ? msg.subagent_type
          : (typeof msg.task_type === "string" && msg.task_type ? msg.task_type : undefined);
        out.push({
          event: {
            type: "subagent_meta",
            parentId: msg.tool_use_id,
            title: typeof msg.description === "string" && msg.description ? msg.description : undefined,
            subagentType,
          },
        });
      }
      return out;
    }
    if (msg.type === "system" && msg.subtype === "task_progress") {
      out.push({
        event: {
          type: "tool_progress",
          parentId: msg.tool_use_id,
          description: msg.description,
          toolUses: msg.usage?.tool_uses,
          seconds: msg.usage?.duration_ms === undefined ? undefined : Math.floor(msg.usage.duration_ms / 1000),
        },
      });
      return out;
    }
    if (msg.type === "tool_progress" && msg.parent_tool_use_id) {
      out.push({
        event: { type: "tool_progress", parentId: msg.parent_tool_use_id, seconds: msg.elapsed_time_seconds },
      });
      return out;
    }
    if (msg.parent_tool_use_id) {
      const parentId = String(msg.parent_tool_use_id);
      if (msg.type === "assistant" || msg.type === "user") {
        for (const block of Array.isArray(msg.message?.content) ? msg.message.content : []) {
          if (msg.type === "assistant" && block.type === "tool_use") {
            out.push({ event: { type: "subagent_tool_start", parentId, id: block.id, name: block.name, input: block.input ?? {} } });
          } else if (msg.type === "user" && block.type === "tool_result") {
            out.push({ event: { type: "subagent_tool_done", parentId, id: block.tool_use_id, isError: block.is_error === true } });
          }
        }
      }
      // サブエージェント内の発言・ツール・差分も専用の会話へ記録する(親画面には出さない)
      if (msg.type === "user") {
        const prompt = userPromptText(msg.message?.content);
        if (prompt !== null) {
          out.push({ event: { type: "subagent_event", parentId, event: { type: "user_replay", text: prompt } }, visual: false });
        }
      }
      if (msg.type === "stream_event" || msg.type === "assistant" || (msg.type === "user" && hasToolResult)) {
        let subTr = this.subTranslators.get(parentId);
        if (!subTr) {
          subTr = new ClaudeEventTranslator();
          this.subTranslators.set(parentId, subTr);
        }
        for (const inner of subTr.translate({ ...msg, parent_tool_use_id: null }, false)) {
          if (inner.event.type === "usage" || inner.event.type === "tasks" || inner.event.type === "session_info" || inner.event.type === "files_changed") continue;
          out.push({ event: { type: "subagent_event", parentId, event: inner.event }, visual: false });
        }
      }
      if (hasToolResult) out.push({ event: { type: "files_changed" }, visual: false });
      return out;
    }
    // 次の質問で送り直す量(入力とキャッシュ)と、この応答の出力の合計が、コンテキストに載っている量
    const u = msg.type === "assistant" ? msg.message?.usage : undefined;
    if (u && msg.message?.model !== "<synthetic>") {
      const contextTokens = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.output_tokens ?? 0);
      out.push({ event: { type: "usage", contextTokens } });
    }
    if (msg.type === "stream_event") return this.onStream(msg.event);
    if (msg.type === "assistant") {
      if (!this.streamedMessages.has(msg.message?.id)) {
        for (const block of msg.message?.content ?? []) {
          if (block.type === "text" && block.text) out.push({ event: { type: "text", text: block.text } });
          else if (block.type === "tool_use") {
            this.tools.set(block.id, { name: block.name, input: block.input ?? {} });
            out.push({ event: { type: "tool_start", id: block.id, name: block.name, input: block.input ?? {} } });
          }
        }
      }
      return out;
    }
    if (msg.type === "user") {
      for (const block of Array.isArray(msg.message?.content) ? msg.message.content : []) {
        if (block.type !== "tool_result") continue;
        const tool = this.tools.get(block.tool_use_id);
        const result = resultText(block.content);
        const isError = block.is_error === true;
        const edit = !isError && tool ? fileEdit(tool.name, tool.input, msg.tool_use_result) : null;
        const tur = msg.tool_use_result;
        if (tur && typeof tur === "object" && typeof tur.agentId === "string" && tur.agentId) {
          out.push({
            event: {
              type: "subagent_meta",
              parentId: block.tool_use_id,
              agentId: tur.agentId,
              title: typeof tur.description === "string" && tur.description ? tur.description : undefined,
              subagentType: typeof tur.agentType === "string" && tur.agentType ? tur.agentType : undefined,
              model: typeof tur.resolvedModel === "string" && tur.resolvedModel ? tur.resolvedModel : undefined,
            },
          });
          if (typeof tur.totalToolUseCount === "number") {
            out.push({ event: { type: "tool_progress", parentId: block.tool_use_id, toolUses: tur.totalToolUseCount } });
          }
        }
        this.subTranslators.delete(block.tool_use_id);
        out.push({ event: { type: "tool_result", id: block.tool_use_id, result, isError, edit } });
        if (!isError && tool && this.applyTaskTool(tool, result)) {
          out.push({ event: { type: "tasks", tasks: this.tasks.map((t) => ({ ...t })) } });
        }
      }
      if (hasToolResult) out.push({ event: { type: "files_changed" }, visual: false });
      return out;
    }
    return out;
  }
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

class ClaudeAgentSession implements AgentSession {
  readonly provider = "claude";
  private claude: ClaudeSession;
  private translator: ClaudeEventTranslator;
  private models?: any[];
  private initialMode?: string;
  private baseEffort?: string | null;
  private effortKey?: string;
  private statusTimer?: ReturnType<typeof setTimeout>;
  private statusRunning = false;
  private statusAgain = false;
  private modeRequests = new Map<string, string>();
  private closed = false;

  private claudeConfig(): { bin?: string; model?: string; effort?: string; permissionMode?: string } {
    const entry = this.config.providers?.claude;
    const cfg = entry && typeof entry === "object" ? entry : {};
    const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
    return {
      bin: str(cfg.cmd) ?? this.config.claude,
      model: str(cfg.model) ?? this.config.model,
      effort: str(cfg.effort) ?? this.config.effort,
      permissionMode: str(cfg.permissionMode) ?? str(cfg.permission_mode) ?? str(cfg.mode) ?? this.config.permissionMode,
    };
  }

  constructor(
    private owner: ClaudeProvider,
    private config: ChatConfig,
    spec: SessionSpec,
    private conversation: Conversation,
    private callbacks: AgentSessionCallbacks,
  ) {
    const cc = this.claudeConfig();
    this.translator = new ClaudeEventTranslator(conversation.tasks, conversation.model);
    this.claude = new ClaudeSession({
      cwd: config.cwd,
      bin: cc.bin,
      sessionId: spec.sessionId,
      resume: spec.resume,
      fork: spec.fork,
      appendSystemPrompt: config.appendSystemPrompt,
      permissionMode: cc.permissionMode,
      model: cc.model,
      effort: cc.effort,
    });
    this.claude.onSpawn = () => this.callbacks.onSpawn();
    this.claude.onInitialize = (response) => {
      if (this.closed) return;
      this.models = response?.models;
      if (typeof response?.current_permission_mode === "string") this.initialMode = response.current_permission_mode;
      this.callbacks.onCapabilities({ commands: commandList(response), models: modelChoices(response) });
      this.scheduleStatus();
    };
    this.claude.onEvent = (event) => this.onRawEvent(event);
    this.claude.onExit = (code, stderr) => {
      this.callbacks.onExit(code, (code === null ? stderr : `claude が終了しました (code ${code})\n${stderr}`).trim());
    };
  }

  start() {
    this.claude.start();
  }

  prompt(text: string, images?: ImageAttachment[]) {
    this.claude.prompt(text, images);
  }

  interrupt() {
    this.claude.interrupt();
  }

  respondPermission(requestId: string, decision: Decision, meta: unknown) {
    const m = (meta ?? {}) as { input?: any; suggestions?: any[] };
    const response = decision === "deny"
      ? { behavior: "deny", message: "The user denied this tool use." }
      : {
          behavior: "allow",
          updatedInput: m.input ?? {},
          ...(decision === "always" && (m.suggestions?.length ?? 0) > 0 ? { updatedPermissions: m.suggestions } : {}),
        };
    this.claude.respond(requestId, response);
  }

  // mode を省くと、Shift+Tab と同じく次のモードにする。表示は Claude Code の知らせを待たずに変える。
  changeMode(mode?: string) {
    const current = this.conversation.permissionMode ?? this.initialMode ?? "default";
    const next = typeof mode === "string" ? mode : nextMode(current, {
      // 起動時に許していなければ、Claude Code が断る
      bypass: this.claudeConfig().permissionMode === "bypassPermissions" || this.initialMode === "bypassPermissions",
      auto: autoModeAvailable(this.models, this.currentModelId(readSettings(this.config.cwd, homedir()).model)),
    });
    this.modeRequests.set(this.claude.setPermissionMode(next), current);
    this.callbacks.onEvent({ type: "mode", mode: next });
    this.scheduleStatus();
  }

  refreshStatus() {
    this.scheduleStatus();
  }

  async listMcpServers(): Promise<McpStatusResult> {
    if (this.closed) return { servers: [] };
    // 起動直後は claude.ai コネクタ等の読み込みがまだ終わっていないことがあるため、短時間だけ待つ
    const deadline = Date.now() + 5000;
    let res = await this.claude.controlRequest({ subtype: "mcp_status" }, 15000);
    while (!this.closed && res?.connectorsPending === true && (!Array.isArray(res?.mcpServers) || res.mcpServers.length === 0) && Date.now() < deadline) {
      await sleep(300);
      if (this.closed) return { servers: [] };
      res = await this.claude.controlRequest({ subtype: "mcp_status" }, 15000);
    }
    const rawList = Array.isArray(res?.mcpServers) ? res.mcpServers : [];
    const servers = rawList
      .filter((s: any) => typeof s?.name === "string" && s.name)
      .map(normalizeClaudeMcpServer);
    return { servers, pending: res?.connectorsPending === true };
  }

  async authenticateMcpServer(name: string): Promise<McpAuthResult> {
    if (this.closed) throw new Error("セッションは終了しています");
    const res = await this.claude.controlRequest({ subtype: "mcp_authenticate", serverName: name }, 30000);
    return {
      authUrl: typeof res?.authUrl === "string" && res.authUrl ? res.authUrl : undefined,
      requiresUserAction: res?.requiresUserAction === true,
      callbackExpected: res?.callbackExpected === true,
    };
  }

  async reconnectMcpServer(name: string): Promise<void> {
    if (this.closed) return;
    await this.claude.controlRequest({ subtype: "mcp_reconnect", serverName: name }, 20000);
  }

  stop() {
    this.closed = true;
    clearTimeout(this.statusTimer);
    this.claude.stop();
    this.owner.untrack(this);
  }

  private onRawEvent(event: any) {
    if (this.closed) return;
    if (event.type === "system" && event.subtype === "init") this.callbacks.onInit();
    const pendingMode = event.type === "control_response" ? this.modeRequests.get(event.response?.request_id) : undefined;
    if (pendingMode !== undefined) {
      this.modeRequests.delete(event.response.request_id);
      if (event.response.subtype === "error") {
        this.callbacks.onEvent({ type: "mode", mode: pendingMode });
        this.callbacks.onError(`モードを変えられませんでした: ${event.response.error ?? "unknown error"}`);
        this.scheduleStatus();
      }
      return;
    }
    for (const item of this.translator.translate(event, this.conversation.discarding)) {
      this.callbacks.onEvent(item.event, item.visual);
    }
    if (event.type === "rate_limit_event") {
      this.owner.onRateLimit(event);
    } else if ((event.type === "system" && (event.subtype === "init" || event.subtype === "status")) || event.type === "result") {
      this.scheduleStatus();
    }
  }

  // 続けて届くイベントごとに statusLine のコマンドを動かさないよう、少し待ってまとめる
  scheduleStatus() {
    if (this.closed) return;
    clearTimeout(this.statusTimer);
    this.statusTimer = setTimeout(() => this.updateStatus(), 150);
  }

  // /model で選んだ直後は、まだ前のモデルの init しか届いていない
  private currentModelId(settingsModel: string | null): string | null {
    const c = this.conversation;
    // 起動時に渡したモデル(--model)は、設定ファイルのモデルより優先される
    return c.modelLabel ? modelFromLabel(this.models, c.modelLabel) : c.model ?? initialModel(this.models, this.claudeConfig().model ?? settingsModel);
  }

  private refreshEffort(model: string) {
    // /effort auto の後は、起動時に渡した値も使わずモデルの既定に戻る
    const cc = this.claudeConfig();
    const flag = this.conversation.effort === "auto" ? undefined : cc.effort;
    const key = JSON.stringify([this.config.cwd, model, flag ?? null]);
    const fresh = this.owner.effortFresh(key);
    if (this.effortKey === key && fresh) return;
    // モデルが変わったら、前のモデルの値は出さない
    if (this.effortKey !== key) this.baseEffort = undefined;
    this.effortKey = key;
    this.owner.queryEffort(key, cc.bin ?? "claude", effortQuery(model, flag), this.config.cwd).then((effort) => {
      if (this.closed || this.effortKey !== key) return;
      this.baseEffort = effort;
      this.scheduleStatus();
    });
  }

  private async updateStatus() {
    if (this.closed) return;
    if (this.statusRunning) { this.statusAgain = true; return; }
    this.statusRunning = true;
    try {
      const c = this.conversation;
      const settings = readSettings(this.config.cwd, homedir());
      const modelId = this.currentModelId(settings.model);
      const model = modelId ? modelName(this.models, modelId) : c.modelLabel ?? null;
      if (modelId) this.refreshEffort(modelId);
      // どのモデルか引けなかったら(opusplan など)、前のモデルの effort は出さない
      else { this.effortKey = undefined; this.baseEffort = undefined; }
      let lines = null;
      if (settings.statusLine) {
        const input = statusInput({
          sessionId: c.sessionId,
          transcriptPath: c.sessionId ? transcriptPath(this.config.cwd, c.sessionId) : undefined,
          cwd: this.config.cwd,
          model: modelId ?? undefined,
          modelName: model ?? undefined,
          version: c.version,
          outputStyle: c.outputStyle,
          costUsd: c.costUsd,
          contextTokens: c.contextTokens,
          contextWindow: c.contextWindow,
          rateLimits: this.owner.limits,
        });
        const out = await runStatusLine(settings.statusLine, JSON.stringify(input), this.config.cwd);
        lines = out === null ? null : parseAnsi(out);
      }
      // /effort で選んだ値を優先し、なければ別のプロセスに聞いた値。聞けなかったときは、起動時に渡した値や設定の値で補う。
      const chosen = c.effort && c.effort !== "auto" ? c.effort : null;
      const fallback = c.effort === "auto" ? null : this.claudeConfig().effort ?? settings.effort ?? null;
      const effort = chosen ?? (this.baseEffort === undefined || this.baseEffort === null ? fallback : this.baseEffort);
      if (!this.closed) {
        this.callbacks.onStatus({ mode: c.permissionMode ?? this.initialMode ?? null, effort, model, lines });
      }
    } finally {
      this.statusRunning = false;
      if (this.statusAgain) { this.statusAgain = false; this.scheduleStatus(); }
    }
  }
}

export class ClaudeProvider implements AgentProvider {
  readonly id = "claude";
  // 上限の使用率はアカウント全体のもので、どの会話の応答にも同じものが届く
  limits: RateLimits = {};
  private sessions = new Set<ClaudeAgentSession>();
  // 今の effort は別のプロセスに聞く(数秒かかる)。同じ条件の問い合わせは、タブが違ってもまとめる。
  private effortAnswers = new Map<string, { at: number; answer: Promise<string | null> }>();
  private effortProcs = new Set<ChildProcess>();

  createSession(config: ChatConfig, spec: SessionSpec, conversation: Conversation, callbacks: AgentSessionCallbacks): AgentSession {
    const session = new ClaudeAgentSession(this, config, spec, conversation, callbacks);
    this.sessions.add(session);
    return session;
  }

  loadConversation(config: ChatConfig, sessionId: string): Conversation {
    return loadTranscript(readTranscript(config.cwd, sessionId));
  }

  loadSubagentConversation(config: ChatConfig, sessionId: string, agentId: string): Conversation | null {
    const lines = readSubagentTranscript(config.cwd, sessionId, agentId);
    if (lines.length === 0) return null;
    return loadSubagentTranscript(lines);
  }

  listSessions(config: ChatConfig): SessionSummary[] {
    return listSessions(config.cwd);
  }

  previewSession(config: ChatConfig, sessionId: string): string[] | null {
    if (!isSafeSessionId(sessionId)) return null;
    const lines = readTranscript(config.cwd, sessionId);
    if (lines.length === 0) return null;
    return formatConversationPreview(loadTranscript(lines));
  }

  untrack(session: ClaudeAgentSession) {
    this.sessions.delete(session);
  }

  onRateLimit(event: any) {
    this.limits = rateLimits(this.limits, event);
    for (const s of this.sessions) s.scheduleStatus();
  }

  effortFresh(key: string): boolean {
    const entry = this.effortAnswers.get(key);
    return !!entry && now() - entry.at <= EFFORT_TTL_MS;
  }

  queryEffort(key: string, bin: string, args: string[], cwd: string): Promise<string | null> {
    let entry = this.effortAnswers.get(key);
    if (!entry || now() - entry.at > EFFORT_TTL_MS) {
      entry = { at: now(), answer: this.askEffort(bin, args, cwd) };
      this.effortAnswers.set(key, entry);
    }
    return entry.answer;
  }

  private askEffort(bin: string, args: string[], cwd: string): Promise<string | null> {
    return new Promise((resolve) => {
      const proc = spawn(bin, args, { cwd, stdio: ["ignore", "pipe", "ignore"] });
      this.effortProcs.add(proc);
      let out = "";
      const timer = setTimeout(() => proc.kill("SIGKILL"), 20000);
      proc.stdout!.on("data", (d) => { out += d.toString(); });
      const done = (value: string | null) => { clearTimeout(timer); this.effortProcs.delete(proc); resolve(value); };
      proc.once("error", () => done(null));
      proc.once("close", () => {
        try { done(parseEffortStatus(JSON.parse(out).result)); } catch { done(null); }
      });
    });
  }

  dispose() {
    for (const proc of this.effortProcs) proc.kill("SIGKILL");
    this.effortProcs.clear();
  }
}
