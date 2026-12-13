// OpenAI Codex CLI (`codex app-server --stdio`) プロバイダ。
// JSON-RPC 2.0 (NDJSON over stdio) で Codex app-server と通信し、emakicc 共通の AgentEvent へ変換する。
import type { Command, ModelChoice } from "../commands";
import { applyEvents, create as createConversation, type Conversation, type Decision, type Task } from "../conversation";
import { diffFromTexts, diffFromUnified, type FileEdit } from "../diff";
import type { ImageAttachment } from "../images";
import { extractSearchLines, formatConversationPreview } from "../preview";
import type {
  AgentEvent, AgentProvider, AgentSession, AgentSessionCallbacks, ChatConfig,
  EffortChoice, McpAuthResult, McpServerInfo, McpServerStatusKind, McpStatusResult,
  ModeChoice, ProviderId, SessionSpec, SessionSummary,
} from "../provider";
import { AcpTransport } from "./acp";

type RpcId = number | string;

export type CodexTranslatedEvent = { event: AgentEvent; visual?: boolean };

export type CodexModeConfig = {
  id: string;
  name: string;
  description: string;
  approvalPolicy: "on-request" | "never";
  sandbox: "read-only" | "workspace-write" | "danger-full-access";
};

export const CODEX_MODES: CodexModeConfig[] = [
  { id: "default", name: "Default", description: "Ask before edits and commands in workspace.", approvalPolicy: "on-request", sandbox: "workspace-write" },
  { id: "auto", name: "Auto", description: "Approve workspace edits and commands automatically.", approvalPolicy: "never", sandbox: "workspace-write" },
  { id: "plan", name: "Plan", description: "Read-only sandbox for planning and analysis.", approvalPolicy: "on-request", sandbox: "read-only" },
  { id: "full-access", name: "Full access", description: "Full access without sandbox or approval prompts.", approvalPolicy: "never", sandbox: "danger-full-access" },
];

const CODEX_MODE_MAP = new Map<string, CodexModeConfig>(CODEX_MODES.map((m) => [m.id, m]));

export function sandboxToPolicy(sandbox: CodexModeConfig["sandbox"], cwd: string): Record<string, unknown> {
  if (sandbox === "read-only") return { type: "readOnly", networkAccess: false };
  if (sandbox === "danger-full-access") return { type: "dangerFullAccess" };
  return {
    type: "workspaceWrite",
    writableRoots: [cwd],
    networkAccess: false,
    excludeTmpdirEnvVar: false,
    excludeSlashTmp: false,
  };
}

export function inferCodexMode(approvalPolicy: unknown, sandbox: any): string {
  const sbType = typeof sandbox === "string" ? sandbox : sandbox?.type;
  if (sbType === "dangerFullAccess" || sbType === "danger-full-access") return "full-access";
  if (sbType === "readOnly" || sbType === "read-only") return "plan";
  if (approvalPolicy === "never") return "auto";
  return "default";
}

function resolveProviderSettings(config: ChatConfig): Record<string, unknown> {
  const entry = config.providers?.codex;
  return entry && typeof entry === "object" ? entry : {};
}

export function resolveCodexCommand(config: ChatConfig): { cmd: string; args: string[] } {
  const settings = resolveProviderSettings(config);
  const cmd = typeof settings.cmd === "string" && settings.cmd ? settings.cmd : "codex";
  const args = Array.isArray(settings.args)
    ? settings.args.filter((a): a is string => typeof a === "string")
    : ["app-server", "--stdio"];
  return { cmd, args };
}

function mapPlanStatus(status: unknown): string {
  if (status === "completed") return "completed";
  if (status === "inProgress" || status === "in_progress") return "in_progress";
  return "pending";
}

function extractUserText(content: any): string {
  if (!Array.isArray(content)) return "";
  return content
    .map((c: any) => {
      if (c?.type === "text" && typeof c.text === "string") return c.text;
      if (c?.type === "skill" && typeof c.name === "string" && c.name) return `/${c.name}`;
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function buildSingleFileChangeEdit(ch: any): FileEdit | null {
  if (typeof ch?.path !== "string" || typeof ch?.diff !== "string") return null;
  const kind = ch.kind?.type;
  // Codex の add / delete は unified diff ではなくファイル本文そのものが入る
  if (kind === "add") return ch.diff ? diffFromTexts(ch.path, null, ch.diff) : null;
  if (kind === "delete") return ch.diff ? diffFromTexts(ch.path, ch.diff, "") : null;
  return diffFromUnified(ch.path, ch.diff);
}

type FileChangeToolEntry = {
  id: string;
  name: string;
  input: Record<string, unknown>;
  result: string;
  edit: FileEdit | null;
};

// 1つの fileChange に複数ファイルが含まれる場合でも各ファイルの差分を失わないよう、ファイル単位のツール項目へ展開する
function fileChangeEntries(item: any): FileChangeToolEntry[] {
  const changes = Array.isArray(item?.changes) ? item.changes : [];
  if (changes.length === 0) {
    return [{ id: item.id, name: "Edit", input: {}, result: "", edit: null }];
  }
  return changes.map((ch: any, idx: number) => ({
    id: idx === 0 ? item.id : `${item.id}#${idx}`,
    name: ch?.kind?.type === "add" ? "Write" : "Edit",
    input: typeof ch?.path === "string" && ch.path ? { file_path: ch.path } : {},
    result: typeof ch?.path === "string" ? ch.path : "",
    edit: buildSingleFileChangeEdit(ch),
  }));
}

export type CodexSkillRecord = {
  commandName: string;
  name: string;
  path: string;
  description: string;
  aliases: string[];
};

export type CodexUserInput =
  | { type: "text"; text: string; text_elements: unknown[] }
  | { type: "skill"; name: string; path: string }
  | { type: "localImage"; path: string };

// プロバイダ組み込みコマンドおよび Neovim 側のローカルコマンド(/resume)と同名のスキルを区別する
const BUILTIN_COMMAND_NAMES = new Set(["model", "effort", "compact", "resume"]);

// skills/list の結果からスキル名とパスを保持し、組み込みコマンド(/model・/effort・/compact)と同名のスキルは skill: 接頭辞で区別する
export function registerCodexSkills(rawData: any): CodexSkillRecord[] {
  if (!Array.isArray(rawData)) return [];
  const usedCommands = new Set<string>();
  const seenSkillKeys = new Set<string>();
  const out: CodexSkillRecord[] = [];
  for (const entry of rawData) {
    for (const s of Array.isArray(entry?.skills) ? entry.skills : []) {
      if (typeof s?.name !== "string" || !s.name || typeof s?.path !== "string" || !s.path || s.enabled === false) continue;
      const key = `${s.name}\0${s.path}`;
      if (seenSkillKeys.has(key)) continue;
      seenSkillKeys.add(key);
      const collidesBuiltin = BUILTIN_COMMAND_NAMES.has(s.name);
      let commandName = collidesBuiltin || usedCommands.has(s.name) ? `skill:${s.name}` : s.name;
      if (usedCommands.has(commandName)) {
        let n = 2;
        while (usedCommands.has(`${commandName}-${n}`)) n++;
        commandName = `${commandName}-${n}`;
      }
      usedCommands.add(commandName);
      out.push({
        commandName,
        name: s.name,
        path: s.path,
        description: String(s.interface?.shortDescription || s.shortDescription || s.description || ""),
        aliases: collidesBuiltin ? [s.name] : [],
      });
    }
  }
  return out;
}

// 補完で選んだ `/<skill>` を Codex の skill UserInput へ変換し、添付画像があれば localImage を添える
export function buildCodexTurnInput(text: string, skills: CodexSkillRecord[], images?: ImageAttachment[]): CodexUserInput[] {
  const inputs: CodexUserInput[] = [];
  const m = text.trim().match(/^\/([^\s/]+)(?:\s+([\s\S]*))?$/);
  let handledSkill = false;
  if (m) {
    const cmd = m[1];
    const rest = (m[2] ?? "").trim();
    const skill = skills.find((s) => s.commandName === cmd)
      ?? (cmd.startsWith("skill:") ? skills.find((s) => s.name === cmd.slice("skill:".length)) : undefined);
    if (skill) {
      handledSkill = true;
      inputs.push({ type: "skill", name: skill.name, path: skill.path });
      if (rest) inputs.push({ type: "text", text: rest, text_elements: [] });
    }
  }
  if (!handledSkill && (text.trim() || !images || images.length === 0)) {
    inputs.push({ type: "text", text, text_elements: [] });
  }
  for (const img of images ?? []) {
    inputs.push({ type: "localImage", path: img.path });
  }
  return inputs;
}

function formatMcpResult(result: any, error: any): string {
  if (error) return typeof error.message === "string" ? error.message : JSON.stringify(error);
  if (!result) return "";
  if (Array.isArray(result.content)) {
    const texts = result.content
      .map((c: any) => (c?.type === "text" && typeof c.text === "string" ? c.text : ""))
      .filter(Boolean);
    if (texts.length > 0) return texts.join("\n");
  }
  if (typeof result.structuredContent === "string") return result.structuredContent;
  return "";
}

function toolStartFromItem(item: any): { id: string; name: string; input: Record<string, unknown> } | null {
  if (!item || typeof item !== "object" || typeof item.id !== "string") return null;
  switch (item.type) {
    case "commandExecution":
      return {
        id: item.id,
        name: "Bash",
        input: {
          ...(typeof item.command === "string" ? { command: item.command } : {}),
          ...(typeof item.cwd === "string" ? { cwd: item.cwd } : {}),
        },
      };
    case "mcpToolCall":
      return {
        id: item.id,
        name: item.server && item.tool ? `${item.server}:${item.tool}` : String(item.tool || item.server || "MCP"),
        input: item.arguments && typeof item.arguments === "object" && !Array.isArray(item.arguments) ? item.arguments : {},
      };
    case "webSearch":
      return {
        id: item.id,
        name: "WebSearch",
        input: typeof item.query === "string" ? { query: item.query } : {},
      };
    default:
      return null;
  }
}

function toolResultFromItem(item: any): { result: string; isError: boolean; edit: FileEdit | null } | null {
  if (!item || typeof item !== "object") return null;
  switch (item.type) {
    case "commandExecution": {
      const isError = item.status === "failed" || item.status === "declined" || (typeof item.exitCode === "number" && item.exitCode !== 0);
      return { result: typeof item.aggregatedOutput === "string" ? item.aggregatedOutput : "", isError, edit: null };
    }
    case "mcpToolCall": {
      const isError = item.status === "failed" || !!item.error;
      return { result: formatMcpResult(item.result, item.error), isError, edit: null };
    }
    case "webSearch":
      return { result: "", isError: false, edit: null };
    default:
      return null;
  }
}

export type FileChangeTarget = {
  paths: string[];
  incomplete: boolean;
};

// Codex app-server の通知をプロバイダ非依存の AgentEvent 列へ変換する
export function normalizeCodexMcpServer(raw: any): McpServerInfo {
  const runtime = typeof raw?.runtimeStatus === "string" ? raw.runtimeStatus : "";
  const auth = typeof raw?.authStatus === "string" ? raw.authStatus : "";
  let status: McpServerStatusKind = "unknown";
  if (runtime === "authenticationRequired") status = "needs-auth";
  else if (runtime === "connected") status = "connected";
  else if (runtime === "starting") status = "pending";
  else if (runtime === "disabled") status = "disabled";
  else if (runtime === "failed") status = "failed";
  else if (auth === "notLoggedIn") status = "needs-auth";
  else if (auth === "oAuth" || auth === "bearerToken") status = "connected";

  const url = typeof raw?.httpOrigin === "string" && raw.httpOrigin ? raw.httpOrigin : undefined;
  const toolsCount = raw?.tools && typeof raw.tools === "object" ? Object.keys(raw.tools).length : undefined;
  const error = typeof raw?.toolsError === "string" && raw.toolsError ? raw.toolsError : undefined;

  return {
    name: String(raw?.name ?? ""),
    status,
    ...(auth ? { authStatus: auth } : {}),
    ...(url ? { url, transport: "http" } : {}),
    ...(toolsCount !== undefined ? { toolsCount } : {}),
    ...(error ? { error } : {}),
  };
}

export class CodexEventTranslator {
  private streamedItems = new Set<string>();
  private seenTools = new Set<string>();
  // fileChange 承認時に itemId から全対象パスを引けるよう保持する
  private fileChangeTargets = new Map<string, FileChangeTarget>();
  private fileChangeSubIds = new Map<string, string[]>();
  private compactedTurns = new Set<string>();

  fileChangeTargetForItem(itemId: string): FileChangeTarget | undefined {
    return this.fileChangeTargets.get(itemId);
  }

  finishTurn(): CodexTranslatedEvent[] {
    const out: CodexTranslatedEvent[] = [];
    for (const blockId of this.streamedItems) {
      out.push({ event: { type: "text_done", blockId }, visual: false });
    }
    this.streamedItems.clear();
    this.seenTools.clear();
    this.fileChangeTargets.clear();
    this.fileChangeSubIds.clear();
    this.compactedTurns.clear();
    return out;
  }

  private emitCompactedNotice(turnId: unknown): CodexTranslatedEvent[] {
    const key = typeof turnId === "string" && turnId ? turnId : "__compact__";
    if (this.compactedTurns.has(key)) return [];
    this.compactedTurns.add(key);
    return [{ event: { type: "notice", text: "会話を要約して圧縮しました" } }];
  }

  translate(method: string, params: any, discarding = false): CodexTranslatedEvent[] {
    if (!params || typeof params !== "object") return [];
    if (method === "thread/tokenUsage/updated") {
      if (discarding) return [];
      const u = params.tokenUsage;
      if (!u) return [];
      return [{
        event: {
          type: "usage",
          contextTokens: typeof u.last?.totalTokens === "number" ? u.last.totalTokens : undefined,
          contextWindow: typeof u.modelContextWindow === "number" ? u.modelContextWindow : undefined,
        },
        visual: false,
      }];
    }
    if (discarding) {
      if (method === "item/completed") {
        const t = params.item?.type;
        if (t === "commandExecution" || t === "fileChange" || t === "mcpToolCall") {
          return [{ event: { type: "files_changed" }, visual: false }];
        }
      }
      return [];
    }

    switch (method) {
      case "item/reasoning/summaryTextDelta":
      case "item/reasoning/textDelta":
      case "item/reasoning/summaryPartAdded":
        return [{ event: { type: "thinking" }, visual: false }];

      case "item/agentMessage/delta": {
        const text = typeof params.delta === "string" ? params.delta : "";
        const itemId = typeof params.itemId === "string" ? params.itemId : undefined;
        if (!text) return [];
        if (itemId) this.streamedItems.add(itemId);
        return [{ event: { type: "text_delta", text, blockId: itemId } }];
      }

      case "item/started": {
        const item = params.item;
        if (!item || typeof item !== "object") return [];
        if (item.type === "reasoning") return [{ event: { type: "thinking" }, visual: false }];
        if (item.type === "fileChange" && typeof item.id === "string") {
          const changes = Array.isArray(item.changes) ? item.changes : [];
          if (changes.length > 0) {
            const paths: string[] = [];
            const seen = new Set<string>();
            let incomplete = false;
            for (const ch of changes) {
              if (typeof ch?.path === "string" && ch.path) {
                if (!seen.has(ch.path)) {
                  seen.add(ch.path);
                  paths.push(ch.path);
                }
              } else {
                incomplete = true;
              }
            }
            this.fileChangeTargets.set(item.id, { paths, incomplete });
          }
          const entries = fileChangeEntries(item);
          this.fileChangeSubIds.set(item.id, entries.map((e) => e.id));
          const out: CodexTranslatedEvent[] = [];
          for (const e of entries) {
            this.seenTools.add(e.id);
            out.push({ event: { type: "tool_start", id: e.id, name: e.name, input: e.input } });
          }
          return out;
        }
        const tool = toolStartFromItem(item);
        if (!tool) return [];
        this.seenTools.add(tool.id);
        return [{ event: { type: "tool_start", id: tool.id, name: tool.name, input: tool.input } }];
      }

      case "item/completed": {
        const item = params.item;
        if (!item || typeof item !== "object") return [];
        if (item.type === "agentMessage") {
          const itemId = typeof item.id === "string" ? item.id : undefined;
          if (itemId && this.streamedItems.has(itemId)) {
            this.streamedItems.delete(itemId);
            return [{ event: { type: "text_done", blockId: itemId }, visual: false }];
          }
          if (typeof item.text === "string" && item.text) {
            return [{ event: { type: "text", text: item.text } }];
          }
          return [];
        }
        if (item.type === "contextCompaction") {
          return this.emitCompactedNotice(params.turnId);
        }
        if (item.type === "fileChange" && typeof item.id === "string") {
          const isError = item.status === "failed" || item.status === "declined";
          const entries = fileChangeEntries(item);
          const completedIds = new Set<string>();
          const out: CodexTranslatedEvent[] = [];
          for (const e of entries) {
            completedIds.add(e.id);
            if (!this.seenTools.has(e.id)) {
              this.seenTools.add(e.id);
              out.push({ event: { type: "tool_start", id: e.id, name: e.name, input: e.input } });
            } else if (Object.keys(e.input).length > 0) {
              out.push({ event: { type: "tool_input", id: e.id, input: e.input }, visual: false });
            }
            out.push({ event: { type: "tool_result", id: e.id, result: e.result, isError, edit: e.edit } });
          }
          for (const prevId of this.fileChangeSubIds.get(item.id) ?? []) {
            if (!completedIds.has(prevId)) {
              out.push({ event: { type: "tool_result", id: prevId, result: "", isError, edit: null } });
            }
          }
          out.push({ event: { type: "files_changed" }, visual: false });
          this.fileChangeTargets.delete(item.id);
          this.fileChangeSubIds.delete(item.id);
          return out;
        }
        const tool = toolStartFromItem(item);
        const res = toolResultFromItem(item);
        if (!tool || !res) return [];
        const out: CodexTranslatedEvent[] = [];
        if (!this.seenTools.has(tool.id)) {
          this.seenTools.add(tool.id);
          out.push({ event: { type: "tool_start", id: tool.id, name: tool.name, input: tool.input } });
        } else if (Object.keys(tool.input).length > 0) {
          out.push({ event: { type: "tool_input", id: tool.id, input: tool.input }, visual: false });
        }
        out.push({ event: { type: "tool_result", id: tool.id, result: res.result, isError: res.isError, edit: res.edit } });
        out.push({ event: { type: "files_changed" }, visual: false });
        return out;
      }

      case "turn/plan/updated": {
        if (!Array.isArray(params.plan)) return [];
        const tasks: Task[] = params.plan.map((p: any, i: number) => ({
          id: String(i + 1),
          subject: String(p?.step ?? ""),
          status: mapPlanStatus(p?.status),
        }));
        return [{ event: { type: "tasks", tasks } }];
      }

      case "thread/compacted":
        return this.emitCompactedNotice(params.turnId);
    }
    return [];
  }
}

// thread/resume・thread/fork が返す過去の turns 配列を履歴再生用イベントへ変換する
export function translateCodexHistoryTurns(turns: any): AgentEvent[] {
  if (!Array.isArray(turns)) return [];
  const out: AgentEvent[] = [];
  for (const turn of turns) {
    if (!Array.isArray(turn?.items)) continue;
    for (const item of turn.items) {
      if (!item || typeof item !== "object") continue;
      if (item.type === "userMessage") {
        const text = extractUserText(item.content);
        if (text) out.push({ type: "user_replay", text });
      } else if (item.type === "agentMessage" && typeof item.text === "string" && item.text) {
        out.push({ type: "text", text: item.text });
      } else if (item.type === "fileChange" && typeof item.id === "string") {
        const isError = item.status === "failed" || item.status === "declined";
        for (const e of fileChangeEntries(item)) {
          out.push({ type: "tool_start", id: e.id, name: e.name, input: e.input });
          out.push({ type: "tool_result", id: e.id, result: e.result, isError, edit: e.edit });
        }
      } else {
        const tool = toolStartFromItem(item);
        const res = toolResultFromItem(item);
        if (tool && res) {
          out.push({ type: "tool_start", id: tool.id, name: tool.name, input: tool.input });
          out.push({ type: "tool_result", id: tool.id, result: res.result, isError: res.isError, edit: res.edit });
        }
      }
    }
  }
  return out;
}

type CodexModelRecord = {
  id: string;
  model: string;
  displayName: string;
  description: string;
  defaultEffort: string | null;
  efforts: EffortChoice[];
};

type CodexPermissionMeta = {
  rpcId: RpcId;
};

type ActiveTurnWaiter = {
  id: string | null;
  resolve: (turn: any) => void;
  reject: (err: Error) => void;
};

const FALLBACK_EFFORTS: EffortChoice[] = [
  { value: "low", name: "Low" },
  { value: "medium", name: "Medium" },
  { value: "high", name: "High" },
  { value: "xhigh", name: "XHigh" },
  { value: "max", name: "Max" },
];

export type CodexProviderOptions = {
  listTimeoutMs?: number;
  initTimeoutMs?: number;
  discoveryTimeoutMs?: number;
};

type CodexTimeouts = {
  initTimeoutMs: number;
  discoveryTimeoutMs: number;
};

class CodexAgentSession implements AgentSession {
  readonly provider: ProviderId = "codex";
  private transport: AcpTransport;
  private translator = new CodexEventTranslator();
  private readyPromise: Promise<void> | null = null;
  private ready = false;
  private promptQueue: Promise<void> = Promise.resolve();
  private modeQueue: Promise<void> = Promise.resolve();
  private threadId: string | null = null;
  private models: CodexModelRecord[] = [];
  private skills: CodexSkillRecord[] = [];
  private currentModel: string | null = null;
  private currentEffort: string | null = null;
  private currentMode = "default";
  // 明示的にモード指定・切替された場合のみ turn/start へ approvalPolicy/sandboxPolicy を渡す
  private modeDirty = false;
  private modelDirty = false;
  private effortDirty = false;
  private activeTurn: ActiveTurnWaiter | null = null;
  private completedTurns = new Map<string, any>();
  private interruptRequested = false;
  private pendingRpcPermissions = new Set<RpcId>();
  private initError: string | null = null;
  private promptSeq = 0;
  private nextPendingSeq = 1;
  private activePromptSeq: number | null = null;
  private cancelledSeqs = new Set<number>();
  private waitCancel: (() => void)[] = [];
  private cancelling = false;
  private closed = false;

  constructor(
    private config: ChatConfig,
    private spec: SessionSpec,
    private conversation: Conversation,
    private callbacks: AgentSessionCallbacks,
    private timeouts: CodexTimeouts = { initTimeoutMs: 15000, discoveryTimeoutMs: 5000 },
  ) {
    const { cmd, args } = resolveCodexCommand(config);
    this.transport = new AcpTransport(cmd, args, config.cwd);
    this.transport.onSpawn = () => this.callbacks.onSpawn();
    this.transport.onNotification = (method, params) => this.onNotification(method, params);
    this.transport.onRequest = (id, method, params) => this.onRequest(id, method, params);
    this.transport.onExit = (_code, stderr) => {
      if (this.closed) return;
      const reason = stderr || "codex が終了しました";
      if (!this.initError) this.initError = reason;
      this.threadId = null;
      if (this.activeTurn) {
        const w = this.activeTurn;
        this.activeTurn = null;
        w.reject(new Error(reason));
      }
    };
  }

  start() {
    if (!this.readyPromise) {
      this.readyPromise = this.initializeSession()
        .catch((e: any) => {
          if (this.closed) return;
          const msg = String(e?.message ?? e);
          this.initError = msg;
          this.transport.stop();
          this.callbacks.onError(msg);
        })
        .finally(() => {
          this.ready = true;
        });
    }
  }

  private async initializeSession() {
    this.transport.start();
    await this.transport.request("initialize", {
      clientInfo: { name: "emakicc.nvim", title: "emakicc.nvim", version: "0.1.0" },
      capabilities: null,
    }, this.timeouts.initTimeoutMs);
    if (this.closed) return;
    this.transport.notify("initialized");
    this.callbacks.onInit();

    // 候補一覧の取得が応答しなくても、タイムアウト後に候補なしでスレッド作成へ進む
    const [modelsRes, skillsRes] = await Promise.all([
      this.transport.request("model/list", { limit: 100 }, this.timeouts.discoveryTimeoutMs).catch(() => null),
      this.transport.request("skills/list", { cwds: [this.config.cwd] }, this.timeouts.discoveryTimeoutMs).catch(() => null),
    ]);
    if (this.closed) return;

    if (Array.isArray(modelsRes?.data)) {
      this.models = modelsRes.data
        .filter((m: any) => typeof m?.model === "string" && !m.hidden)
        .map((m: any) => ({
          id: String(m.id ?? m.model),
          model: m.model,
          displayName: String(m.displayName || m.model),
          description: String(m.description ?? ""),
          defaultEffort: typeof m.defaultReasoningEffort === "string" ? m.defaultReasoningEffort : null,
          efforts: Array.isArray(m.supportedReasoningEfforts)
            ? m.supportedReasoningEfforts
                .filter((e: any) => typeof e?.reasoningEffort === "string")
                .map((e: any) => ({ value: e.reasoningEffort, name: e.reasoningEffort, description: typeof e.description === "string" ? e.description : undefined }))
            : [],
        }));
    }

    if (Array.isArray(skillsRes?.data)) {
      this.skills = registerCodexSkills(skillsRes.data);
    }

    const providerCfg = resolveProviderSettings(this.config);
    const wantedModel = (typeof providerCfg.model === "string" && providerCfg.model ? providerCfg.model : undefined) ?? this.config.model;
    const wantedEffort = (typeof providerCfg.effort === "string" && providerCfg.effort ? providerCfg.effort : undefined) ?? this.config.effort;
    const rawMode = (typeof providerCfg.mode === "string" && providerCfg.mode ? providerCfg.mode : undefined)
      ?? (typeof this.config.permissionMode === "string" && CODEX_MODE_MAP.has(this.config.permissionMode) ? this.config.permissionMode : undefined);
    const modeCfg = rawMode ? CODEX_MODE_MAP.get(rawMode) : undefined;

    const baseParams: Record<string, unknown> = {
      cwd: this.config.cwd,
      ...(wantedModel ? { model: wantedModel } : {}),
      ...(modeCfg ? { approvalPolicy: modeCfg.approvalPolicy, sandbox: modeCfg.sandbox } : {}),
      ...(this.config.appendSystemPrompt ? { developerInstructions: this.config.appendSystemPrompt } : {}),
    };

    let res: any;
    if (this.spec.resume) {
      const method = this.spec.fork ? "thread/fork" : "thread/resume";
      res = await this.transport.request(method, { threadId: this.spec.resume, ...baseParams }, this.timeouts.initTimeoutMs);
    } else {
      res = await this.transport.request("thread/start", baseParams, this.timeouts.initTimeoutMs);
    }
    if (this.closed) return;

    this.threadId = typeof res?.thread?.id === "string" ? res.thread.id : (this.spec.resume ?? null);
    this.currentModel = typeof res?.model === "string" ? res.model : (wantedModel ?? null);
    this.currentEffort = wantedEffort ?? (typeof res?.reasoningEffort === "string" ? res.reasoningEffort : null);
    if (wantedEffort) this.effortDirty = true;
    if (modeCfg) {
      this.currentMode = modeCfg.id;
      this.modeDirty = true;
    } else {
      this.currentMode = inferCodexMode(res?.approvalPolicy, res?.sandbox);
    }

    if (this.spec.resume && Array.isArray(res?.thread?.turns) && res.thread.turns.length > 0) {
      const replay = translateCodexHistoryTurns(res.thread.turns);
      if (replay.length > 0) {
        const hist = createConversation();
        applyEvents(hist, replay);
        if (hist.items.length > 0) {
          this.callbacks.onEvent({ type: "history_prepend", items: hist.items, edits: hist.edits, tasks: hist.tasks }, false);
        }
      }
    }

    this.callbacks.onEvent({
      type: "session_info",
      sessionId: this.threadId ?? undefined,
      model: this.currentModel ?? undefined,
      permissionMode: this.currentMode,
    }, false);
    this.emitCapabilities();
    this.emitStatus();
  }

  private currentModelRecord(): CodexModelRecord | undefined {
    if (!this.currentModel) return this.models.find((m) => m.efforts.length > 0);
    return this.models.find((m) => m.model === this.currentModel || m.id === this.currentModel);
  }

  private currentModelLabel(): string | null {
    if (!this.currentModel) return null;
    return this.currentModelRecord()?.displayName ?? this.currentModel;
  }

  private currentEffortChoices(): EffortChoice[] {
    const rec = this.currentModelRecord();
    if (rec && rec.efforts.length > 0) return rec.efforts;
    return FALLBACK_EFFORTS;
  }

  private emitCapabilities() {
    if (this.closed) return;
    const models: ModelChoice[] = this.models.map((m) => ({
      value: m.model,
      displayName: m.displayName,
      description: m.description,
    }));
    const efforts = this.currentEffortChoices();
    const modes: ModeChoice[] = CODEX_MODES.map((m) => ({ id: m.id, name: m.name, description: m.description }));
    const commands: Command[] = [];
    if (models.length > 0) {
      commands.push({ name: "model", description: "モデルを切り替える", argumentHint: "<model>", aliases: [], builtin: true });
    }
    if (efforts.length > 0) {
      commands.push({ name: "effort", description: "思考の深さを切り替える", argumentHint: "<level>", aliases: [], builtin: true });
    }
    commands.push({ name: "compact", description: "会話を要約してコンテキストを圧縮する", argumentHint: "", aliases: [], builtin: true });
    for (const s of this.skills) {
      commands.push({
        name: s.commandName,
        description: s.description,
        argumentHint: "",
        aliases: s.aliases,
        builtin: false,
      });
    }
    this.callbacks.onCapabilities({ commands, models, modes, efforts });
  }

  private emitStatus() {
    if (this.closed) return;
    this.callbacks.onStatus({
      mode: this.currentMode,
      effort: this.currentEffort,
      model: this.currentModelLabel(),
      lines: null,
    });
  }

  private beginTurn(): Promise<any> {
    let resolveTurn!: (turn: any) => void;
    let rejectTurn!: (err: Error) => void;
    const turnDone = new Promise<any>((resolve, reject) => {
      resolveTurn = resolve;
      rejectTurn = reject;
    });
    // 開始 RPC の応答待ち中に stop()/onExit で reject されても未処理拒否にならないよう先に捕捉する
    turnDone.catch(() => {});
    this.activeTurn = { id: null, resolve: resolveTurn, reject: rejectTurn };
    return turnDone;
  }

  private bindTurnId(turnId: string | null) {
    if (!turnId || !this.activeTurn || this.activeTurn.id) return;
    if (this.completedTurns.has(turnId)) {
      const completed = this.completedTurns.get(turnId);
      this.completedTurns.delete(turnId);
      const w = this.activeTurn;
      this.activeTurn = null;
      w.resolve(completed);
      return;
    }
    this.activeTurn.id = turnId;
    if (this.interruptRequested && this.threadId) {
      this.transport.request("turn/interrupt", { threadId: this.threadId, turnId }).catch(() => {});
    }
  }

  private onNotification(method: string, params: any) {
    if (this.closed) return;
    if (typeof params?.threadId === "string" && this.threadId && params.threadId !== this.threadId) return;

    if (method === "turn/started") {
      const turnId = typeof params?.turn?.id === "string" ? params.turn.id : null;
      this.bindTurnId(turnId);
      return;
    }

    if (method === "turn/completed") {
      const turn = params?.turn;
      const turnId = typeof turn?.id === "string" ? turn.id : null;
      if (this.activeTurn && (!this.activeTurn.id || !turnId || this.activeTurn.id === turnId)) {
        const w = this.activeTurn;
        this.activeTurn = null;
        w.resolve(turn);
      } else if (turnId) {
        this.completedTurns.set(turnId, turn);
      }
      return;
    }

    if (method === "mcpServer/oauthLogin/completed" && typeof params?.name === "string") {
      this.callbacks.onMcpAuthCompleted?.({
        name: params.name,
        success: params.success === true,
        ...(typeof params.error === "string" && params.error ? { error: params.error } : {}),
      });
      return;
    }

    if (method === "error" && params?.willRetry === false && typeof params?.error?.message === "string") {
      this.callbacks.onError(params.error.message);
      return;
    }

    for (const item of this.translator.translate(method, params, this.conversation.discarding)) {
      this.callbacks.onEvent(item.event, item.visual);
    }
  }

  private onRequest(id: RpcId, method: string, params: any) {
    if (this.closed) return;
    if (method !== "item/commandExecution/requestApproval" && method !== "item/fileChange/requestApproval") {
      this.transport.respondError(id, -32601, `Method not found: ${method}`);
      return;
    }
    if (this.cancelling) {
      this.transport.respond(id, { decision: "cancel" });
      return;
    }
    const meta: CodexPermissionMeta = { rpcId: id };
    this.pendingRpcPermissions.add(id);

    if (method === "item/commandExecution/requestApproval") {
      const net = params?.networkApprovalContext;
      const isNetwork = Boolean(net && typeof net === "object" && (typeof net.host === "string" || typeof net.protocol === "string"));
      const input: Record<string, unknown> = {};
      if (isNetwork) {
        if (typeof net.protocol === "string" && net.protocol) input.protocol = net.protocol;
        if (typeof net.host === "string" && net.host) input.host = net.host;
      }
      if (typeof params?.command === "string" && params.command) input.command = params.command;
      if (typeof params?.cwd === "string" && params.cwd) input.cwd = params.cwd;
      if (typeof params?.reason === "string" && params.reason) input.reason = params.reason;
      this.callbacks.onEvent({
        type: "permission_request",
        id: String(id),
        tool: isNetwork ? "Network" : "Bash",
        input,
        description: typeof params?.reason === "string" ? params.reason : undefined,
        alwaysLabel: "セッション中ずっと許可",
        meta,
      });
      return;
    }

    const target = typeof params?.itemId === "string" ? this.translator.fileChangeTargetForItem(params.itemId) : undefined;
    const paths = target?.paths ?? [];
    const incomplete = target?.incomplete ?? false;
    const grantRoot = typeof params?.grantRoot === "string" && params.grantRoot ? params.grantRoot : undefined;
    const reason = typeof params?.reason === "string" && params.reason ? params.reason : undefined;
    const singleFile = paths.length === 1 && !incomplete && !grantRoot;
    const input: Record<string, unknown> = singleFile
      ? { file_path: paths[0], ...(reason ? { reason } : {}) }
      : {
          ...(paths.length > 0 ? { files: paths } : {}),
          ...(incomplete ? { incomplete: true } : {}),
          ...(grantRoot ? { grantRoot } : {}),
          ...(reason ? { reason } : {}),
        };
    this.callbacks.onEvent({
      type: "permission_request",
      id: String(id),
      tool: singleFile ? "Edit" : "FileChange",
      input,
      description: reason,
      alwaysLabel: "セッション中ずっと許可",
      meta,
    });
  }

  prompt(text: string, images?: ImageAttachment[]) {
    const seq = ++this.promptSeq;
    const priorMode = this.modeQueue;
    this.start();
    this.promptQueue = this.promptQueue.then(() => this.runPrompt(text, seq, priorMode, images));
  }

  private async runPrompt(text: string, seq: number, priorMode: Promise<void>, images?: ImageAttachment[]) {
    this.activePromptSeq = seq;
    try {
      if (this.closed) return;
      if (this.cancelledSeqs.has(seq)) {
        this.callbacks.onEvent({ type: "turn_end", isError: false, interrupted: true });
        return;
      }
      let modeDone = false;
      const modeWait = priorMode.finally(() => { modeDone = true; });
      while (!this.closed && !this.cancelledSeqs.has(seq) && ((!this.ready && this.readyPromise) || !modeDone)) {
        await Promise.race([
          Promise.all([this.readyPromise, modeWait]),
          new Promise<void>((resolve) => this.waitCancel.push(resolve)),
        ]);
      }
      if (this.closed) return;
      if (this.cancelledSeqs.has(seq)) {
        this.callbacks.onEvent({ type: "turn_end", isError: false, interrupted: true });
        return;
      }
      if (this.initError || !this.threadId) {
        this.callbacks.onEvent({ type: "turn_end", isError: true, errorText: this.initError ?? "セッションを開始できませんでした" });
        return;
      }
      this.cancelling = false;
      this.interruptRequested = false;

      const trimmed = text.trim();
      const modelCmd = trimmed.match(/^\/model\s+(.+)$/);
      if (modelCmd) {
        const ok = this.applyModelCommand(modelCmd[1].trim());
        this.callbacks.onEvent({ type: "turn_end", isError: !ok, errorText: ok ? undefined : `モデル '${modelCmd[1].trim()}' が見つかりません` });
        return;
      }
      const effortCmd = trimmed.match(/^\/effort\s+(.+)$/);
      if (effortCmd) {
        const ok = this.applyEffortCommand(effortCmd[1].trim());
        this.callbacks.onEvent({ type: "turn_end", isError: !ok, errorText: ok ? undefined : `effort '${effortCmd[1].trim()}' は選べません` });
        return;
      }
      if (trimmed === "/compact") {
        // thread/compact/start は受付応答の後に圧縮ターンが走るため、turn/completed まで待ってから次の質問へ進む
        const turnDone = this.beginTurn();
        try {
          await this.transport.request("thread/compact/start", { threadId: this.threadId });
          const turn = await turnDone;
          this.cancelling = false;
          this.interruptRequested = false;
          if (this.closed) return;
          for (const item of this.translator.finishTurn()) this.callbacks.onEvent(item.event, item.visual);
          const isError = turn?.status === "failed";
          const interrupted = turn?.status === "interrupted";
          this.callbacks.onEvent({
            type: "turn_end",
            isError,
            errorText: isError ? String(turn?.error?.message ?? "会話の圧縮に失敗しました") : undefined,
            interrupted,
          });
          this.emitStatus();
        } catch (e: any) {
          this.activeTurn = null;
          this.cancelling = false;
          this.interruptRequested = false;
          if (this.closed) return;
          for (const item of this.translator.finishTurn()) this.callbacks.onEvent(item.event, item.visual);
          this.callbacks.onEvent({ type: "turn_end", isError: true, errorText: String(e?.message ?? e) });
        }
        return;
      }

      const modeCfg = this.modeDirty ? CODEX_MODE_MAP.get(this.currentMode) : undefined;
      const turnDone = this.beginTurn();

      try {
        const startRes = await this.transport.request("turn/start", {
          threadId: this.threadId,
          input: buildCodexTurnInput(text, this.skills, images),
          ...(this.modelDirty && this.currentModel ? { model: this.currentModel } : {}),
          ...(this.effortDirty && this.currentEffort ? { effort: this.currentEffort } : {}),
          ...(modeCfg ? { approvalPolicy: modeCfg.approvalPolicy, sandboxPolicy: sandboxToPolicy(modeCfg.sandbox, this.config.cwd) } : {}),
        });
        const turnId = typeof startRes?.turn?.id === "string" ? startRes.turn.id : null;
        this.bindTurnId(turnId);

        const turn = await turnDone;
        this.cancelling = false;
        this.interruptRequested = false;
        if (this.closed) return;
        for (const item of this.translator.finishTurn()) this.callbacks.onEvent(item.event, item.visual);
        const isError = turn?.status === "failed";
        const interrupted = turn?.status === "interrupted";
        this.callbacks.onEvent({
          type: "turn_end",
          isError,
          errorText: isError ? String(turn?.error?.message ?? "Codex の応答が失敗しました") : undefined,
          interrupted,
        });
        this.emitStatus();
      } catch (e: any) {
        this.activeTurn = null;
        this.cancelling = false;
        this.interruptRequested = false;
        if (this.closed) return;
        for (const item of this.translator.finishTurn()) this.callbacks.onEvent(item.event, item.visual);
        this.callbacks.onEvent({
          type: "turn_end",
          isError: true,
          errorText: String(e?.message ?? e),
        });
      }
    } finally {
      this.activePromptSeq = null;
      this.nextPendingSeq = seq + 1;
      this.cancelledSeqs.delete(seq);
    }
  }

  private applyModelCommand(query: string): boolean {
    const lower = query.toLowerCase();
    const found = this.models.find(
      (m) => m.model.toLowerCase() === lower || m.id.toLowerCase() === lower || m.displayName.toLowerCase() === lower,
    );
    if (!found) {
      this.callbacks.onError(`モデル '${query}' は指定できません`);
      return false;
    }
    this.currentModel = found.model;
    this.modelDirty = true;
    if (found.efforts.length > 0 && this.currentEffort && !found.efforts.some((e) => e.value === this.currentEffort)) {
      this.currentEffort = found.defaultEffort ?? found.efforts[0].value;
      this.effortDirty = true;
    }
    this.callbacks.onEvent({ type: "session_info", model: found.model }, false);
    this.emitCapabilities();
    this.emitStatus();
    this.callbacks.onEvent({ type: "notice", text: `Model を ${found.displayName} に変更しました` });
    return true;
  }

  private applyEffortCommand(query: string): boolean {
    const lower = query.toLowerCase();
    const choices = this.currentEffortChoices();
    const found = choices.find((e) => e.value.toLowerCase() === lower || e.name.toLowerCase() === lower);
    if (!found) {
      this.callbacks.onError(`effort に '${query}' は指定できません`);
      return false;
    }
    this.currentEffort = found.value;
    this.effortDirty = true;
    this.callbacks.onEvent({ type: "effort", effort: found.value }, false);
    this.emitStatus();
    this.callbacks.onEvent({ type: "notice", text: `Effort を ${found.value} に変更しました` });
    return true;
  }

  changeMode(mode?: string) {
    this.start();
    this.modeQueue = this.modeQueue.then(async () => {
      await this.readyPromise;
      if (this.closed || !this.threadId) return;
      let next = mode;
      if (!next) {
        const ids = CODEX_MODES.map((m) => m.id);
        const idx = ids.indexOf(this.currentMode);
        next = ids[(idx + 1) % ids.length];
      }
      if (!CODEX_MODE_MAP.has(next)) {
        this.callbacks.onError(`モード '${next}' は指定できません`);
        return;
      }
      this.currentMode = next;
      this.modeDirty = true;
      this.callbacks.onEvent({ type: "mode", mode: next }, false);
      this.emitStatus();
    });
  }

  interrupt() {
    this.cancelling = true;
    this.interruptRequested = true;
    const targetSeq = this.activePromptSeq ?? (this.nextPendingSeq <= this.promptSeq ? this.nextPendingSeq : null);
    if (targetSeq !== null) this.cancelledSeqs.add(targetSeq);
    for (const wake of this.waitCancel.splice(0)) wake();
    if (this.pendingRpcPermissions.size > 0) {
      for (const rpcId of this.pendingRpcPermissions) {
        this.transport.respond(rpcId, { decision: "cancel" });
      }
      this.pendingRpcPermissions.clear();
      this.callbacks.onEvent({ type: "permission_cancel" });
    }
    if (this.threadId && this.activeTurn?.id) {
      this.transport.request("turn/interrupt", { threadId: this.threadId, turnId: this.activeTurn.id }).catch(() => {});
    }
  }

  respondPermission(_requestId: string, decision: Decision, meta: unknown) {
    const m = meta as CodexPermissionMeta | undefined;
    if (!m || !this.pendingRpcPermissions.has(m.rpcId)) return;
    this.pendingRpcPermissions.delete(m.rpcId);
    const value = decision === "deny" ? "decline" : decision === "always" ? "acceptForSession" : "accept";
    this.transport.respond(m.rpcId, { decision: value });
  }

  refreshStatus() {
    this.emitStatus();
  }

  private async ensureReady() {
    this.start();
    if (this.readyPromise) await this.readyPromise;
    if (this.closed) throw new Error("セッションは終了しています");
    if (this.initError) throw new Error(this.initError);
  }

  async listMcpServers(): Promise<McpStatusResult> {
    await this.ensureReady();
    const all: any[] = [];
    let cursor: string | undefined;
    const seen = new Set<string>();
    for (let page = 0; page < 10; page++) {
      const res = await this.transport.request("mcpServerStatus/list", {
        detail: "toolsAndAuthOnly",
        ...(this.threadId ? { threadId: this.threadId } : {}),
        ...(cursor ? { cursor } : {}),
      }, this.timeouts.initTimeoutMs);
      if (Array.isArray(res?.data)) all.push(...res.data);
      const next = typeof res?.nextCursor === "string" && res.nextCursor ? res.nextCursor : undefined;
      if (!next || seen.has(next)) break;
      seen.add(next);
      cursor = next;
    }
    const servers = all
      .filter((s: any) => typeof s?.name === "string" && s.name)
      .map(normalizeCodexMcpServer);
    return { servers, pending: false };
  }

  async authenticateMcpServer(name: string): Promise<McpAuthResult> {
    await this.ensureReady();
    const res = await this.transport.request("mcpServer/oauth/login", {
      name,
      ...(this.threadId ? { threadId: this.threadId } : {}),
    }, this.timeouts.initTimeoutMs);
    return {
      authUrl: typeof res?.authorizationUrl === "string" && res.authorizationUrl ? res.authorizationUrl : undefined,
      requiresUserAction: true,
      callbackExpected: true,
    };
  }

  async reconnectMcpServer(_name: string): Promise<void> {
    await this.ensureReady();
    await this.transport.request("config/mcpServer/reload", undefined, this.timeouts.initTimeoutMs);
  }

  stop() {
    this.closed = true;
    for (const wake of this.waitCancel.splice(0)) wake();
    for (const rpcId of this.pendingRpcPermissions) {
      this.transport.respond(rpcId, { decision: "cancel" });
    }
    this.pendingRpcPermissions.clear();
    if (this.activeTurn) {
      const w = this.activeTurn;
      this.activeTurn = null;
      w.reject(new Error("stopped"));
    }
    if (this.threadId) {
      const tid = this.threadId;
      this.threadId = null;
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        process.off("exit", finish);
        this.transport.stop();
      };
      const timer = setTimeout(finish, 500);
      timer.unref?.();
      process.once("exit", finish);
      this.transport.request("thread/unsubscribe", { threadId: tid }).catch(() => {}).finally(finish);
      return;
    }
    this.transport.stop();
  }
}

export class CodexProvider implements AgentProvider {
  readonly id: ProviderId = "codex";
  private listTransports = new Set<AcpTransport>();

  constructor(private opts: CodexProviderOptions = {}) {}

  createSession(config: ChatConfig, spec: SessionSpec, conversation: Conversation, callbacks: AgentSessionCallbacks): AgentSession {
    return new CodexAgentSession(config, spec, conversation, callbacks, {
      initTimeoutMs: this.opts.initTimeoutMs ?? 15000,
      discoveryTimeoutMs: this.opts.discoveryTimeoutMs ?? 5000,
    });
  }

  // Codex は thread/resume・thread/fork の応答に turns を含めて返すため、事前ファイル読み込みは行わない
  loadConversation(): Conversation | null {
    return null;
  }

  async listSessions(config: ChatConfig): Promise<SessionSummary[]> {
    const { cmd, args } = resolveCodexCommand(config);
    const transport = new AcpTransport(cmd, args, config.cwd);
    this.listTransports.add(transport);
    const deadline = Date.now() + (this.opts.listTimeoutMs ?? 10000);
    const remaining = (label: string) => {
      const ms = deadline - Date.now();
      if (ms <= 0) throw new Error(`${label} がタイムアウトしました`);
      return ms;
    };
    try {
      transport.start();
      await transport.request("initialize", {
        clientInfo: { name: "emakicc.nvim", title: "emakicc.nvim", version: "0.1.0" },
        capabilities: null,
      }, remaining("Codex initialize"));
      transport.notify("initialized");

      const items: any[] = [];
      let cursor: string | undefined;
      const seenCursors = new Set<string>();
      for (let page = 0; page < 10; page++) {
        const res = await transport.request("thread/list", {
          cwd: config.cwd,
          limit: 30,
          archived: false,
          sortKey: "updated_at",
          ...(cursor ? { cursor } : {}),
        }, remaining("Codex thread/list"));
        if (Array.isArray(res?.data)) items.push(...res.data);
        const next = typeof res?.nextCursor === "string" && res.nextCursor ? res.nextCursor : undefined;
        if (!next || seenCursors.has(next)) break;
        seenCursors.add(next);
        cursor = next;
      }

      const byId = new Map<string, { summary: SessionSummary; hasTurns: boolean; baseChunks: string[] }>();
      for (const t of items) {
        if (typeof t?.id !== "string") continue;
        // Codex の Thread.updatedAt は Unix 秒なのでミリ秒へ揃える
        const rawTime = typeof t.updatedAt === "number" ? t.updatedAt : (typeof t.createdAt === "number" ? t.createdAt : 0);
        const updatedAt = rawTime > 0 && rawTime < 1e12 ? rawTime * 1000 : (rawTime || Date.now());
        const baseChunks: string[] = [];
        if (typeof t.name === "string") baseChunks.push(t.name);
        if (typeof t.preview === "string") baseChunks.push(t.preview);
        const hasTurns = Array.isArray(t.turns) && t.turns.length > 0;
        if (hasTurns) {
          for (const ev of translateCodexHistoryTurns(t.turns)) {
            if ((ev.type === "user_replay" || ev.type === "text") && ev.text) baseChunks.push(ev.text);
          }
        }
        const searchLines = extractSearchLines(baseChunks);
        byId.set(t.id, {
          hasTurns,
          baseChunks,
          summary: {
            id: t.id,
            title: String(t.name || t.preview || t.id.slice(0, 8)),
            prompts: hasTurns ? t.turns.length : 1,
            updatedAt,
            ...(searchLines.length > 0 ? { searchLines } : {}),
          },
        });
      }

      const sorted = [...byId.values()]
        .sort((a, b) => b.summary.updatedAt - a.summary.updatedAt)
        .slice(0, 30);

      // 公式 Codex の thread/list は turns: [] を返すため、起動済みトランスポートをそのまま使って
      // 期限と件数の上限内で thread/read から会話本文の検索行を補う
      const MAX_ENRICH = 15;
      let enriched = 0;
      for (const entry of sorted) {
        if (entry.hasTurns || enriched >= MAX_ENRICH) continue;
        const left = deadline - Date.now();
        if (left < 400) break;
        enriched++;
        try {
          const readRes = await transport.request("thread/read", {
            threadId: entry.summary.id,
            includeTurns: true,
          }, Math.min(1500, left));
          const turns = readRes?.thread?.turns;
          if (Array.isArray(turns) && turns.length > 0) {
            const chunks = [...entry.baseChunks];
            for (const ev of translateCodexHistoryTurns(turns)) {
              if ((ev.type === "user_replay" || ev.type === "text") && ev.text) chunks.push(ev.text);
            }
            const lines = extractSearchLines(chunks);
            if (lines.length > 0) entry.summary.searchLines = lines;
            entry.summary.prompts = turns.length;
          }
        } catch {
          // 1件の履歴読み込み失敗で一覧全体を落とさない
        }
      }

      return sorted.map((e) => e.summary);
    } finally {
      this.listTransports.delete(transport);
      transport.stop();
    }
  }

  async previewSession(config: ChatConfig, sessionId: string): Promise<string[] | null> {
    const { cmd, args } = resolveCodexCommand(config);
    const transport = new AcpTransport(cmd, args, config.cwd);
    this.listTransports.add(transport);
    const deadline = Date.now() + (this.opts.listTimeoutMs ?? 10000);
    const remaining = (label: string) => {
      const ms = deadline - Date.now();
      if (ms <= 0) throw new Error(`${label} がタイムアウトしました`);
      return ms;
    };
    try {
      transport.start();
      await transport.request("initialize", {
        clientInfo: { name: "emakicc.nvim", title: "emakicc.nvim", version: "0.1.0" },
        capabilities: null,
      }, remaining("Codex initialize"));
      transport.notify("initialized");

      const res = await transport.request("thread/read", {
        threadId: sessionId,
        includeTurns: true,
      }, remaining("Codex thread/read"));
      const turns = res?.thread?.turns;
      if (Array.isArray(turns) && turns.length > 0) {
        const conv = createConversation();
        applyEvents(conv, translateCodexHistoryTurns(turns));
        return formatConversationPreview(conv);
      }
      if (typeof res?.thread?.preview === "string" && res.thread.preview.trim()) {
        return ["## You", "", ...res.thread.preview.replace(/\r\n/g, "\n").split("\n")];
      }
      return [];
    } finally {
      this.listTransports.delete(transport);
      transport.stop();
    }
  }

  dispose() {
    for (const t of this.listTransports) t.stop();
    this.listTransports.clear();
  }
}
