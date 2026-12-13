// 汎用 ACP (Agent Client Protocol) プロバイダ。
// JSON-RPC 2.0 (NDJSON over stdio) で ACP サーバーと通信し、emakicc 共通の AgentEvent へ変換する。
import { spawn, type ChildProcess } from "node:child_process";
import type { Command, ModelChoice } from "../commands";
import { applyEvents, create as createConversation, type Conversation, type Decision, type Task } from "../conversation";
import { diffFromTexts, type FileEdit } from "../diff";
import type { ImageAttachment } from "../images";
import { extractSearchLines } from "../preview";
import type {
  AgentEvent, AgentProvider, AgentSession, AgentSessionCallbacks, ChatConfig,
  EffortChoice, ModeChoice, ProviderId, SessionSpec, SessionSummary,
} from "../provider";

type RpcId = number | string;

type PendingRpc = { resolve: (value: any) => void; reject: (err: Error) => void };

export class AcpTransport {
  private proc: ChildProcess | null = null;
  private nextId = 1;
  private pending = new Map<RpcId, PendingRpc>();
  private buf = "";
  private stderr = "";
  private stopped = false;
  onNotification: (method: string, params: any) => void = () => {};
  onRequest: (id: RpcId, method: string, params: any) => void = () => {};
  onExit: (code: number | null, stderr: string) => void = () => {};
  onSpawn: () => void = () => {};

  constructor(private bin: string, private args: string[], private cwd: string, private env?: Record<string, string>) {}

  start() {
    if (this.proc) return;
    this.stopped = false;
    const proc = spawn(this.bin, this.args, {
      cwd: this.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: this.env ? { ...process.env, ...this.env } : process.env,
    });
    this.proc = proc;
    proc.once("error", (e) => {
      if (this.proc === proc) this.proc = null;
      const msg = `${this.bin} を起動できません: ${e.message}`;
      this.failPending(new Error(msg));
      if (!this.stopped) this.onExit(null, msg);
    });
    proc.stdin!.on("error", (e) => {
      this.failPending(new Error(`${this.bin} への書込みに失敗しました: ${e.message}`));
      this.stop();
    });
    proc.stderr!.setEncoding("utf8");
    proc.stderr!.on("data", (d) => { this.stderr = (this.stderr + d).slice(-4000); });
    proc.stdout!.setEncoding("utf8");
    proc.stdout!.on("data", (d) => {
      this.buf += d;
      let i;
      while ((i = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, i);
        this.buf = this.buf.slice(i + 1);
        if (!line.trim()) continue;
        let msg: any;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg === null || typeof msg !== "object") continue;
        this.handleMessage(msg);
      }
    });
    proc.on("exit", (code) => {
      if (this.proc === proc) this.proc = null;
      const reason = code === null ? this.stderr : `${this.bin} が終了しました (code ${code})\n${this.stderr}`;
      this.failPending(new Error(reason.trim() || `${this.bin} が終了しました`));
      if (!this.stopped) this.onExit(code, reason.trim());
    });
    this.onSpawn();
  }

  private handleMessage(msg: any) {
    if (typeof msg.method === "string") {
      if (msg.id !== undefined) this.onRequest(msg.id, msg.method, msg.params);
      else this.onNotification(msg.method, msg.params);
      return;
    }
    if (msg.id !== undefined) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new Error(String(msg.error.message ?? JSON.stringify(msg.error))));
      else p.resolve(msg.result);
    }
  }

  private failPending(err: Error) {
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
  }

  private write(msg: unknown) {
    if (this.proc?.stdin?.writable) this.proc.stdin.write(JSON.stringify(msg) + "\n");
  }

  request(method: string, params?: unknown, timeoutMs?: number): Promise<any> {
    if (!this.proc?.stdin?.writable) return Promise.reject(new Error(`${this.bin} とつながっていません`));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = (fn: () => void) => {
        if (timer) clearTimeout(timer);
        fn();
      };
      this.pending.set(id, {
        resolve: (v) => done(() => resolve(v)),
        reject: (e) => done(() => reject(e)),
      });
      if (timeoutMs !== undefined && timeoutMs > 0) {
        timer = setTimeout(() => {
          if (!this.pending.delete(id)) return;
          reject(new Error(`${method} がタイムアウトしました`));
        }, timeoutMs);
        timer.unref?.();
      }
      this.write({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) });
    });
  }

  notify(method: string, params?: unknown) {
    this.write({ jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) });
  }

  respond(id: RpcId, result: unknown) {
    this.write({ jsonrpc: "2.0", id, result });
  }

  respondError(id: RpcId, code: number, message: string) {
    this.write({ jsonrpc: "2.0", id, error: { code, message } });
  }

  stop() {
    this.stopped = true;
    this.failPending(new Error("stopped"));
    this.proc?.kill();
    this.proc = null;
  }
}

export type AcpTranslatedEvent = { event: AgentEvent; visual?: boolean };

const TOOL_NAMES = new Map<string, string>([
  ["read_file", "Read"],
  ["edit_file", "Edit"],
  ["write_file", "Write"],
  ["run_command", "Bash"],
  ["grep_search", "Grep"],
  ["find_by_name", "Glob"],
  ["search_web", "WebSearch"],
  ["read_url_content", "WebFetch"],
  ["view_file", "Read"],
  ["replace_file_content", "Edit"],
  ["multi_replace_file_content", "Edit"],
  ["write_to_file", "Write"],
]);

const KIND_NAMES = new Map<string, string>([
  ["read", "Read"],
  ["edit", "Edit"],
  ["delete", "Delete"],
  ["move", "Move"],
  ["search", "Search"],
  ["execute", "Bash"],
  ["fetch", "Fetch"],
  ["think", "Think"],
]);

// agy acp などは title に "File ../../../path" のように対象パスを含めるため、
// name や kind から短いツール名を取り出して summary 側のパス表示と重複しないようにする。
export function formatToolName(name?: unknown, kind?: unknown, title?: unknown): string {
  if (typeof name === "string" && name) return TOOL_NAMES.get(name) ?? name;
  if (typeof title === "string" && title && !/[\s/\\]/.test(title)) return title;
  if (typeof kind === "string" && KIND_NAMES.has(kind)) return KIND_NAMES.get(kind)!;
  if (typeof title === "string" && title) return title;
  if (typeof kind === "string" && kind) return kind;
  return "Tool";
}

function normalizeToolInput(rawInput: any, locations: any, title?: string, toolName?: string): Record<string, unknown> {
  const input: Record<string, unknown> = rawInput && typeof rawInput === "object" && !Array.isArray(rawInput) ? { ...rawInput } : {};
  if (input.command === undefined && typeof input.CommandLine === "string") input.command = input.CommandLine;
  if (input.file_path === undefined) {
    if (typeof input.Path === "string") input.file_path = input.Path;
    else if (typeof input.TargetFile === "string") input.file_path = input.TargetFile;
    else if (typeof input.path === "string") input.file_path = input.path;
    else if (Array.isArray(locations) && typeof locations[0]?.path === "string") input.file_path = locations[0].path;
  }
  if (typeof title === "string" && title && title !== toolName && input.description === undefined) {
    // 専用の要約フィールド(command / file_path / pattern / url)がない場合や Bash に command がない場合は title を残す
    const hasCommand = typeof input.command === "string" && input.command !== "";
    const hasSummary =
      hasCommand
      || (typeof input.file_path === "string" && input.file_path !== "")
      || (typeof input.pattern === "string" && input.pattern !== "")
      || (typeof input.url === "string" && input.url !== "");
    if (!hasSummary || (toolName === "Bash" && !hasCommand)) input.description = title;
  }
  return input;
}

function extractToolText(content: any, rawOutput: any): string {
  const parts: string[] = [];
  if (Array.isArray(content)) {
    for (const c of content) {
      if (c?.type === "content" && c.content?.type === "text" && typeof c.content.text === "string") parts.push(c.content.text);
      else if (c?.type === "text" && typeof c.text === "string") parts.push(c.text);
    }
  }
  if (parts.length > 0) return parts.join("\n");
  if (typeof rawOutput === "string") return rawOutput;
  if (rawOutput && typeof rawOutput === "object") {
    if (typeof rawOutput.output === "string") return rawOutput.output;
    if (typeof rawOutput.stdout === "string") return rawOutput.stdout;
  }
  return "";
}

function extractToolEdit(content: any): FileEdit | null {
  if (!Array.isArray(content)) return null;
  for (const c of content) {
    if (c?.type === "diff" && typeof c.path === "string" && typeof c.newText === "string") {
      return diffFromTexts(c.path, c.oldText, c.newText);
    }
  }
  return null;
}

type ToolCallState = {
  name?: string;
  kind?: string;
  title?: string;
  rawInput?: any;
  rawOutput?: any;
  locations?: any;
  content?: any;
  edit?: FileEdit | null;
};

// ACP の session/update 通知をプロバイダ非依存の AgentEvent 列へ変換する
export class AcpEventTranslator {
  private blockSeq = 0;
  private activeTextBlock: string | null = null;
  private activeUserBlock: string | null = null;
  private seenTools = new Set<string>();
  private toolStates = new Map<string, ToolCallState>();

  private closeText(out: AcpTranslatedEvent[]) {
    if (this.activeTextBlock) {
      out.push({ event: { type: "text_done", blockId: this.activeTextBlock }, visual: false });
      this.activeTextBlock = null;
    }
  }

  finishTurn(): AcpTranslatedEvent[] {
    const out: AcpTranslatedEvent[] = [];
    this.closeText(out);
    this.activeUserBlock = null;
    this.toolStates.clear();
    return out;
  }

  translate(update: any, discarding = false): AcpTranslatedEvent[] {
    if (!update || typeof update !== "object") return [];
    const kind = update.sessionUpdate;
    const out: AcpTranslatedEvent[] = [];

    if (kind === "current_mode_update") {
      if (typeof update.currentModeId === "string") out.push({ event: { type: "mode", mode: update.currentModeId } });
      return out;
    }
    if (kind === "usage_update") {
      if (!discarding) {
        out.push({
          event: {
            type: "usage",
            contextTokens: typeof update.used === "number" ? update.used : undefined,
            contextWindow: typeof update.size === "number" ? update.size : undefined,
          },
          visual: false,
        });
      }
      return out;
    }
    if (discarding) {
      if (kind === "tool_call_update" && (update.status === "completed" || update.status === "failed")) {
        return [{ event: { type: "files_changed" }, visual: false }];
      }
      return [];
    }

    switch (kind) {
      case "user_message_chunk": {
        this.closeText(out);
        const text = update.content?.type === "text" ? update.content.text : "";
        if (text) {
          this.activeUserBlock ??= `u${++this.blockSeq}`;
          out.push({ event: { type: "user_replay", text, blockId: this.activeUserBlock } });
        }
        return out;
      }
      case "agent_thought_chunk":
        this.activeUserBlock = null;
        return [{ event: { type: "thinking" }, visual: false }];
      case "agent_message_chunk": {
        this.activeUserBlock = null;
        const text = update.content?.type === "text" ? update.content.text : "";
        if (!text) return [];
        this.activeTextBlock ??= `a${++this.blockSeq}`;
        out.push({ event: { type: "text_delta", text, blockId: this.activeTextBlock } });
        return out;
      }
      case "tool_call": {
        this.activeUserBlock = null;
        this.closeText(out);
        const id = String(update.toolCallId ?? "");
        if (!id) return out;
        const name = formatToolName(update.name, update.kind, update.title);
        const state: ToolCallState = {
          name: typeof update.name === "string" ? update.name : undefined,
          kind: typeof update.kind === "string" ? update.kind : undefined,
          title: typeof update.title === "string" ? update.title : undefined,
          rawInput: update.rawInput,
          rawOutput: update.rawOutput,
          locations: update.locations,
          content: update.content,
          edit: extractToolEdit(update.content),
        };
        this.toolStates.set(id, state);
        const input = normalizeToolInput(state.rawInput, state.locations, state.title, name);
        this.seenTools.add(id);
        out.push({ event: { type: "tool_start", id, name, input } });
        if (update.status === "completed" || update.status === "failed") {
          const result = extractToolText(state.content, state.rawOutput);
          out.push({ event: { type: "tool_result", id, result, isError: update.status === "failed", edit: state.edit ?? null } });
          this.toolStates.delete(id);
          out.push({ event: { type: "files_changed" }, visual: false });
        }
        return out;
      }
      case "tool_call_update": {
        this.activeUserBlock = null;
        const id = String(update.toolCallId ?? "");
        if (!id) return out;
        // ACP v1 では更新で省略されたフィールドは前回値を保持し、配列(content/locations)は指定時に全体置換する
        const prev = this.toolStates.get(id) ?? {};
        const state: ToolCallState = {
          name: update.name !== undefined ? (typeof update.name === "string" ? update.name : undefined) : prev.name,
          kind: update.kind !== undefined ? (typeof update.kind === "string" ? update.kind : undefined) : prev.kind,
          title: update.title !== undefined ? (typeof update.title === "string" ? update.title : undefined) : prev.title,
          rawInput: update.rawInput !== undefined ? update.rawInput : prev.rawInput,
          rawOutput: update.rawOutput !== undefined ? update.rawOutput : prev.rawOutput,
          locations: update.locations !== undefined ? update.locations : prev.locations,
          content: update.content !== undefined ? update.content : prev.content,
          edit: update.content !== undefined ? extractToolEdit(update.content) : prev.edit,
        };
        this.toolStates.set(id, state);
        const toolName = formatToolName(state.name, state.kind, state.title);
        if (!this.seenTools.has(id)) {
          this.closeText(out);
          this.seenTools.add(id);
          out.push({ event: { type: "tool_start", id, name: toolName, input: normalizeToolInput(state.rawInput, state.locations, state.title, toolName) } });
        } else if (update.rawInput !== undefined || update.locations !== undefined || update.title !== undefined) {
          out.push({ event: { type: "tool_input", id, input: normalizeToolInput(state.rawInput, state.locations, state.title, toolName) }, visual: false });
        }
        if (update.status === "completed" || update.status === "failed") {
          const result = extractToolText(state.content, state.rawOutput);
          out.push({ event: { type: "tool_result", id, result, isError: update.status === "failed", edit: state.edit ?? null } });
          this.toolStates.delete(id);
          out.push({ event: { type: "files_changed" }, visual: false });
        }
        return out;
      }
      case "plan": {
        if (!Array.isArray(update.entries)) return [];
        const tasks: Task[] = update.entries.map((e: any, idx: number) => ({
          id: String(idx + 1),
          subject: String(e?.content ?? ""),
          status: String(e?.status ?? "pending"),
        }));
        out.push({ event: { type: "tasks", tasks } });
        return out;
      }
    }
    return out;
  }
}

type AcpConfigOption = {
  id: string;
  name?: string;
  category?: string;
  currentValue?: string;
  options?: { value: string; name?: string; description?: string }[];
};

type AcpPermissionMeta = {
  rpcId: RpcId;
  options: { allow?: string; always?: string; deny?: string };
};

export type AcpProviderOptions = {
  id: ProviderId;
  defaultCmd: string;
  defaultArgs?: string[];
  listTimeoutMs?: number;
  // session/new の params に渡すプロバイダ固有の _meta(例: Antigravity の追加システム指示)
  sessionMeta?: (config: ChatConfig, capabilities: any) => Record<string, unknown> | undefined;
};

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} がタイムアウトしました`)), ms);
    timer.unref?.();
    promise.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); },
    );
  });
}

function resolveProviderSettings(config: ChatConfig, id: ProviderId): Record<string, unknown> {
  const entry = config.providers?.[id];
  return entry && typeof entry === "object" ? entry : {};
}

export function resolveAcpCommand(config: ChatConfig, opts: AcpProviderOptions): { cmd: string; args: string[] } {
  const settings = resolveProviderSettings(config, opts.id);
  const cmd = typeof settings.cmd === "string" && settings.cmd ? settings.cmd : opts.defaultCmd;
  const args = Array.isArray(settings.args)
    ? settings.args.filter((a): a is string => typeof a === "string")
    : [...(opts.defaultArgs ?? [])];
  return { cmd, args };
}

function flattenOptions(raw: any): { value: string; name: string; description?: string }[] {
  if (!Array.isArray(raw)) return [];
  const out: { value: string; name: string; description?: string }[] = [];
  for (const item of raw) {
    if (Array.isArray(item?.options)) {
      for (const sub of item.options) {
        if (typeof sub?.value === "string") out.push({ value: sub.value, name: String(sub.name ?? sub.value), description: typeof sub.description === "string" ? sub.description : undefined });
      }
    } else if (typeof item?.value === "string") {
      out.push({ value: item.value, name: String(item.name ?? item.value), description: typeof item.description === "string" ? item.description : undefined });
    }
  }
  return out;
}

class AcpAgentSession implements AgentSession {
  readonly provider: ProviderId;
  private transport: AcpTransport;
  private translator = new AcpEventTranslator();
  private readyPromise: Promise<void> | null = null;
  private ready = false;
  private promptQueue: Promise<void> = Promise.resolve();
  private modeQueue: Promise<void> = Promise.resolve();
  private sessionId: string | null = null;
  private agentCapabilities: any = {};
  private availableModes: ModeChoice[] = [];
  private currentMode: string | null = null;
  private configOptions: AcpConfigOption[] = [];
  private availableCommands: Command[] = [];
  private fallbackModel: string | null = null;
  private fallbackModels: ModelChoice[] = [];
  private pendingRpcPermissions = new Set<RpcId>();
  private initError: string | null = null;
  private promptSeq = 0;
  private nextPendingSeq = 1;
  private activePromptSeq: number | null = null;
  private cancelledSeqs = new Set<number>();
  private waitCancel: (() => void)[] = [];
  private loadingHistory = false;
  private historyBuffer: AgentEvent[] = [];
  private cancelling = false;
  private closed = false;

  constructor(
    private opts: AcpProviderOptions,
    private config: ChatConfig,
    private spec: SessionSpec,
    private conversation: Conversation,
    private callbacks: AgentSessionCallbacks,
  ) {
    this.provider = opts.id;
    const { cmd, args } = resolveAcpCommand(config, opts);
    this.transport = new AcpTransport(cmd, args, config.cwd);
    this.transport.onSpawn = () => this.callbacks.onSpawn();
    this.transport.onNotification = (method, params) => this.onNotification(method, params);
    this.transport.onRequest = (id, method, params) => this.onRequest(id, method, params);
    this.transport.onExit = (_code, stderr) => {
      if (this.closed) return;
      if (!this.initError && stderr) this.initError = stderr;
      this.sessionId = null;
    };
  }

  start() {
    if (!this.readyPromise) {
      this.readyPromise = this.initializeSession()
        .catch((e: any) => {
          this.initError = String(e?.message ?? e);
          this.transport.stop();
        })
        .finally(() => {
          this.ready = true;
        });
    }
  }

  private async initializeSession() {
    this.transport.start();
    const initRes = await this.transport.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "emakicc.nvim", version: "0.1.0" },
    });
    if (this.closed) return;
    this.agentCapabilities = initRes?.agentCapabilities ?? {};
    this.callbacks.onInit();

    const meta = this.opts.sessionMeta?.(this.config, this.agentCapabilities);
    let sessionRes: any;
    const caps = this.agentCapabilities?.sessionCapabilities ?? this.agentCapabilities?.session_capabilities ?? {};
    const canLoad = this.agentCapabilities?.loadSession === true || this.agentCapabilities?.load_session === true || !!caps.load;
    if (this.spec.resume) {
      if (this.spec.fork) {
        if (!caps.fork) throw new Error("このプロバイダはセッションの分岐(fork)に対応していません");
        sessionRes = await this.transport.request("session/fork", {
          sessionId: this.spec.resume,
          cwd: this.config.cwd,
          mcpServers: [],
        });
        this.sessionId = sessionRes?.sessionId ?? null;
      } else if (canLoad) {
        this.loadingHistory = true;
        this.historyBuffer = [];
        try {
          sessionRes = await this.transport.request("session/load", {
            sessionId: this.spec.resume,
            cwd: this.config.cwd,
            mcpServers: [],
          });
        } finally {
          this.loadingHistory = false;
        }
        this.sessionId = sessionRes?.sessionId ?? this.spec.resume;
        // 再生した履歴は、prewarm: false 等で先に届いた新規質問より前へまとめて差し込む
        const replay = [...this.historyBuffer, ...this.translator.finishTurn().map((t) => t.event)];
        this.historyBuffer = [];
        if (!this.closed && replay.length > 0) {
          const hist = createConversation();
          applyEvents(hist, replay);
          if (hist.items.length > 0 || hist.tasks.length > 0) {
            this.callbacks.onEvent({ type: "history_prepend", items: hist.items, edits: hist.edits, tasks: hist.tasks }, false);
          }
        }
      } else if (caps.resume) {
        sessionRes = await this.transport.request("session/resume", {
          sessionId: this.spec.resume,
          cwd: this.config.cwd,
          mcpServers: [],
        });
        this.sessionId = sessionRes?.sessionId ?? this.spec.resume;
      } else {
        throw new Error("このプロバイダはセッションの再開に対応していません");
      }
    } else {
      sessionRes = await this.transport.request("session/new", {
        cwd: this.config.cwd,
        mcpServers: [],
        ...(meta ? { _meta: meta } : {}),
      });
      this.sessionId = sessionRes?.sessionId ?? null;
    }
    if (this.closed) return;

    this.applySessionState(sessionRes);
    const providerCfg = resolveProviderSettings(this.config, this.provider);
    const wantedMode = (typeof providerCfg.mode === "string" ? providerCfg.mode : undefined) ?? this.config.permissionMode;
    const wantedModel = (typeof providerCfg.model === "string" ? providerCfg.model : undefined) ?? this.config.model;
    const wantedEffort = (typeof providerCfg.effort === "string" ? providerCfg.effort : undefined) ?? this.config.effort;

    const curMode = this.currentMode ?? this.currentConfigValue("mode");
    if (wantedMode && wantedMode !== curMode && this.sessionId) {
      await this.applyMode(wantedMode, true);
    }
    if (wantedModel && this.sessionId) {
      await this.applyConfigByCategory("model", wantedModel, true);
    }
    if (wantedEffort && this.sessionId) {
      await this.applyConfigByCategory("thought_level", wantedEffort, true);
    }
    this.emitCapabilities();
    this.emitStatus();
  }

  private applySessionState(res: any) {
    if (!res || typeof res !== "object") return;
    if (Array.isArray(res.modes?.availableModes)) {
      this.availableModes = res.modes.availableModes
        .filter((m: any) => typeof m?.id === "string")
        .map((m: any) => ({ id: m.id, name: String(m.name ?? m.id), description: typeof m.description === "string" ? m.description : undefined }));
    }
    if (typeof res.modes?.currentModeId === "string") this.currentMode = res.modes.currentModeId;
    if (Array.isArray(res.models?.availableModels)) {
      this.fallbackModels = res.models.availableModels
        .filter((m: any) => typeof m?.modelId === "string")
        .map((m: any) => ({ value: m.modelId, displayName: String(m.name ?? m.modelId), description: String(m.description ?? "") }));
    }
    if (typeof res.models?.currentModelId === "string") this.fallbackModel = res.models.currentModelId;
    if (Array.isArray(res.configOptions)) this.configOptions = res.configOptions;

    const modelVal = this.currentConfigValue("model") ?? this.fallbackModel ?? undefined;
    const modeVal = this.currentMode ?? this.currentConfigValue("mode") ?? undefined;
    if (this.sessionId || modelVal || modeVal) {
      this.callbacks.onEvent({ type: "session_info", sessionId: this.sessionId ?? undefined, model: modelVal, permissionMode: modeVal }, false);
    }
  }

  private findConfig(category: string): AcpConfigOption | undefined {
    return this.configOptions.find((o) => o.category === category || o.id === category);
  }

  private currentConfigValue(category: string): string | null {
    const cfg = this.findConfig(category);
    return typeof cfg?.currentValue === "string" ? cfg.currentValue : null;
  }

  private currentModelLabel(): string | null {
    const cfg = this.findConfig("model");
    if (cfg && typeof cfg.currentValue === "string") {
      const found = flattenOptions(cfg.options).find((o) => o.value === cfg.currentValue);
      return found ? found.name : cfg.currentValue;
    }
    if (this.fallbackModel) {
      const found = this.fallbackModels.find((m) => m.value === this.fallbackModel);
      return found ? found.displayName : this.fallbackModel;
    }
    return null;
  }

  private emitCapabilities() {
    if (this.closed) return;
    const modelCfg = this.findConfig("model");
    const effortCfg = this.findConfig("thought_level");
    const modeCfg = this.findConfig("mode");

    // 切り替え手段(configOptions)があるモデルだけを補完候補・/model として公開する
    const models: ModelChoice[] = modelCfg
      ? flattenOptions(modelCfg.options).map((o) => ({ value: o.value, displayName: o.name, description: o.description ?? "" }))
      : [];
    const efforts: EffortChoice[] = effortCfg ? flattenOptions(effortCfg.options) : [];
    const modes: ModeChoice[] | undefined = this.availableModes.length > 0
      ? this.availableModes
      : modeCfg
        ? flattenOptions(modeCfg.options).map((o) => ({ id: o.value, name: o.name, description: o.description }))
        : undefined;

    const commands = [...this.availableCommands];
    const hasCmd = (name: string) => commands.some((c) => c.name === name);
    if (models.length > 0 && !hasCmd("model")) {
      commands.push({ name: "model", description: "モデルを切り替える", argumentHint: "<model>", aliases: [], builtin: true });
    }
    if (efforts && efforts.length > 0 && !hasCmd("effort")) {
      commands.push({ name: "effort", description: "思考の深さを切り替える", argumentHint: "<level>", aliases: [], builtin: true });
    }
    this.callbacks.onCapabilities({ commands, models, modes, efforts });
  }

  private emitStatus() {
    if (this.closed) return;
    const mode = this.currentMode ?? this.currentConfigValue("mode") ?? null;
    const effort = this.currentConfigValue("thought_level");
    const model = this.currentModelLabel();
    this.callbacks.onStatus({ mode, effort, model, lines: null });
  }

  private applyConfigOptions(options: AcpConfigOption[]) {
    this.configOptions = options;
    const syncedMode = this.currentConfigValue("mode");
    if (syncedMode && syncedMode !== this.currentMode) {
      this.currentMode = syncedMode;
      this.callbacks.onEvent({ type: "mode", mode: syncedMode }, false);
    }
  }

  private onNotification(method: string, params: any) {
    if (this.closed || method !== "session/update") return;
    const update = params?.update;
    if (!update) return;
    if (update.sessionUpdate === "available_commands_update") {
      if (Array.isArray(update.availableCommands)) {
        this.availableCommands = update.availableCommands
          .filter((c: any) => typeof c?.name === "string" && c.name)
          .map((c: any) => ({
            name: c.name,
            description: typeof c.description === "string" ? c.description : "",
            argumentHint: typeof c.input?.hint === "string" ? c.input.hint : "",
            aliases: [],
            builtin: false,
          }));
        this.emitCapabilities();
      }
      return;
    }
    if (update.sessionUpdate === "config_option_update") {
      if (Array.isArray(update.configOptions)) {
        this.applyConfigOptions(update.configOptions);
        this.emitCapabilities();
        this.emitStatus();
      }
      return;
    }
    if (update.sessionUpdate === "current_mode_update" && typeof update.currentModeId === "string") {
      this.currentMode = update.currentModeId;
      this.callbacks.onEvent({ type: "mode", mode: update.currentModeId }, false);
      this.emitStatus();
      return;
    }
    if (this.loadingHistory) {
      for (const item of this.translator.translate(update, false)) {
        if (item.event.type !== "files_changed") this.historyBuffer.push(item.event);
      }
      return;
    }
    for (const item of this.translator.translate(update, this.conversation.discarding)) {
      this.callbacks.onEvent(item.event, item.visual);
    }
  }

  private onRequest(id: RpcId, method: string, params: any) {
    if (this.closed) return;
    if (method !== "session/request_permission") {
      this.transport.respondError(id, -32601, `Method not found: ${method}`);
      return;
    }
    if (this.cancelling) {
      this.transport.respond(id, { outcome: { outcome: "cancelled" } });
      return;
    }
    const tc = params?.toolCall ?? {};
    const options: any[] = Array.isArray(params?.options) ? params.options : [];
    // 1回だけの許可(allow_once)に永続許可(allow_always)をフォールバックしない
    const allow = options.find((o) => o?.kind === "allow_once");
    const always = options.find((o) => o?.kind === "allow_always");
    const deny = options.find((o) => o?.kind === "reject_once") ?? options.find((o) => o?.kind === "reject_always");
    const meta: AcpPermissionMeta = {
      rpcId: id,
      options: { allow: allow?.optionId, always: always?.optionId, deny: deny?.optionId },
    };
    this.pendingRpcPermissions.add(id);
    const tool = formatToolName(tc.name, tc.kind, tc.title);
    const input = normalizeToolInput(tc.rawInput, tc.locations, tc.title);
    // 短縮ツール名へ正規化した許可要求で専用フィールドがないときは、title に書かれた操作内容がカードから消えないよう残す
    const hasDedicated =
      (tool === "Bash" && typeof input.command === "string" && input.command !== "")
      || (tool === "Edit" && (typeof input.old_string === "string" || typeof input.new_string === "string"))
      || (tool === "Write" && typeof input.content === "string");
    if (!hasDedicated && typeof tc.title === "string" && tc.title && tc.title !== tool && input.description === undefined) {
      input.description = tc.title;
    }
    this.callbacks.onEvent({
      type: "permission_request",
      id: String(id),
      tool,
      input,
      description: typeof tc.title === "string" ? tc.title : undefined,
      alwaysLabel: always ? String(always.name || "今後も許可") : undefined,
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
      if (this.initError || !this.sessionId) {
        this.callbacks.onEvent({ type: "turn_end", isError: true, errorText: this.initError ?? "セッションを開始できませんでした" });
        return;
      }
      this.cancelling = false;

      // ACP では /model や /effort はセッション設定 RPC として適用する
      const trimmed = text.trim();
      const modelCmd = trimmed.match(/^\/model\s+(.+)$/);
      if (modelCmd && this.findConfig("model")) {
        const ok = await this.applyConfigByCategory("model", modelCmd[1].trim(), false);
        this.callbacks.onEvent({ type: "turn_end", isError: !ok, errorText: ok ? undefined : `モデル '${modelCmd[1].trim()}' が見つかりません` });
        return;
      }
      const effortCmd = trimmed.match(/^\/effort\s+(.+)$/);
      if (effortCmd && this.findConfig("thought_level")) {
        const ok = await this.applyConfigByCategory("thought_level", effortCmd[1].trim(), false);
        this.callbacks.onEvent({ type: "turn_end", isError: !ok, errorText: ok ? undefined : `effort '${effortCmd[1].trim()}' は選べません` });
        return;
      }

      try {
        const promptBlocks: any[] = [];
        const supportsImage = this.agentCapabilities?.promptCapabilities?.image === true;
        if (images && images.length > 0 && supportsImage) {
          for (const img of images) {
            promptBlocks.push({ type: "image", mimeType: img.mediaType, data: img.data });
          }
        }
        const fallbackPaths = images && images.length > 0 && !supportsImage
          ? images.map((img) => `@${img.path}`).join(" ")
          : "";
        const finalText = fallbackPaths
          ? (text.trim() ? `${text}\n${fallbackPaths}` : fallbackPaths)
          : text;
        if (finalText || promptBlocks.length === 0) {
          promptBlocks.push({ type: "text", text: finalText });
        }
        const res = await this.transport.request("session/prompt", {
          sessionId: this.sessionId,
          prompt: promptBlocks,
        });
        this.cancelling = false;
        if (this.closed) return;
        for (const item of this.translator.finishTurn()) this.callbacks.onEvent(item.event, item.visual);
        this.callbacks.onEvent({
          type: "turn_end",
          isError: false,
          interrupted: res?.stopReason === "cancelled",
        });
        this.emitStatus();
      } catch (e: any) {
        this.cancelling = false;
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

  private async applyConfigByCategory(category: string, query: string, silent: boolean): Promise<boolean> {
    const cfg = this.findConfig(category);
    if (!cfg || !this.sessionId) return false;
    const opts = flattenOptions(cfg.options);
    const lower = query.toLowerCase();
    const found = opts.find((o) => o.value.toLowerCase() === lower || o.name.toLowerCase() === lower);
    if (!found) {
      if (!silent) this.callbacks.onError(`${cfg.name ?? category} に '${query}' は指定できません`);
      return false;
    }
    try {
      const res = await this.transport.request("session/set_config_option", {
        sessionId: this.sessionId,
        configId: cfg.id,
        value: found.value,
      });
      if (Array.isArray(res?.configOptions)) this.applyConfigOptions(res.configOptions);
      else cfg.currentValue = found.value;
      if (category === "model") this.callbacks.onEvent({ type: "session_info", model: found.value }, false);
      if (category === "thought_level") this.callbacks.onEvent({ type: "effort", effort: found.value }, false);
      this.emitCapabilities();
      this.emitStatus();
      if (!silent) this.callbacks.onEvent({ type: "notice", text: `${cfg.name ?? category} を ${found.name} に変更しました` });
      return true;
    } catch (e: any) {
      if (!silent) this.callbacks.onError(`設定を変えられませんでした: ${e?.message ?? e}`);
      return false;
    }
  }

  private effectiveModes(): ModeChoice[] {
    if (this.availableModes.length > 0) return this.availableModes;
    const modeCfg = this.findConfig("mode");
    return modeCfg ? flattenOptions(modeCfg.options).map((o) => ({ id: o.value, name: o.name, description: o.description })) : [];
  }

  private async applyMode(next: string, silent: boolean) {
    if (!this.sessionId) return;
    const prev = this.currentMode ?? this.currentConfigValue("mode");
    this.currentMode = next;
    this.callbacks.onEvent({ type: "mode", mode: next }, false);
    this.emitStatus();
    try {
      const modeCfg = this.availableModes.length === 0 ? this.findConfig("mode") : undefined;
      if (modeCfg) {
        const res = await this.transport.request("session/set_config_option", { sessionId: this.sessionId, configId: modeCfg.id, value: next });
        if (Array.isArray(res?.configOptions)) this.applyConfigOptions(res.configOptions);
        else modeCfg.currentValue = next;
        this.emitCapabilities();
        this.emitStatus();
      } else {
        await this.transport.request("session/set_mode", { sessionId: this.sessionId, modeId: next });
      }
    } catch (e: any) {
      this.currentMode = prev;
      if (prev) this.callbacks.onEvent({ type: "mode", mode: prev }, false);
      this.emitStatus();
      if (!silent) this.callbacks.onError(`モードを変えられませんでした: ${e?.message ?? e}`);
    }
  }

  changeMode(mode?: string) {
    this.start();
    // 連続したモード変更が交錯して未確定の値を prev として保存しないよう直列化する
    this.modeQueue = this.modeQueue.then(async () => {
      await this.readyPromise;
      if (this.closed || !this.sessionId) return;
      let next = mode;
      if (!next) {
        const ids = this.effectiveModes().map((m) => m.id);
        if (ids.length === 0) return;
        const cur = this.currentMode ?? this.currentConfigValue("mode");
        const idx = cur ? ids.indexOf(cur) : -1;
        next = ids[(idx + 1) % ids.length];
      }
      await this.applyMode(next, false);
    });
  }

  interrupt() {
    this.cancelling = true;
    // 現在実行中または先頭の待機質問だけを取消対象にし、後続に追加された質問は残す
    const targetSeq = this.activePromptSeq ?? (this.nextPendingSeq <= this.promptSeq ? this.nextPendingSeq : null);
    if (targetSeq !== null) this.cancelledSeqs.add(targetSeq);
    for (const wake of this.waitCancel.splice(0)) wake();
    // 許可応答を待っているエージェントが session/prompt を終えられるよう、保留中の許可 RPC へ cancelled を返す
    if (this.pendingRpcPermissions.size > 0) {
      for (const rpcId of this.pendingRpcPermissions) {
        this.transport.respond(rpcId, { outcome: { outcome: "cancelled" } });
      }
      this.pendingRpcPermissions.clear();
      this.callbacks.onEvent({ type: "permission_cancel" });
    }
    if (this.sessionId) this.transport.notify("session/cancel", { sessionId: this.sessionId });
  }

  respondPermission(_requestId: string, decision: Decision, meta: unknown) {
    const m = meta as AcpPermissionMeta | undefined;
    if (!m || !this.pendingRpcPermissions.has(m.rpcId)) return;
    this.pendingRpcPermissions.delete(m.rpcId);
    const optionId = decision === "deny"
      ? m.options.deny
      : decision === "always"
        ? (m.options.always ?? m.options.allow)
        : m.options.allow;
    this.transport.respond(m.rpcId, optionId
      ? { outcome: { outcome: "selected", optionId } }
      : { outcome: { outcome: "cancelled" } });
  }

  refreshStatus() {
    this.emitStatus();
  }

  stop() {
    this.closed = true;
    for (const wake of this.waitCancel.splice(0)) wake();
    for (const rpcId of this.pendingRpcPermissions) {
      this.transport.respond(rpcId, { outcome: { outcome: "cancelled" } });
    }
    this.pendingRpcPermissions.clear();
    if (this.sessionId && this.agentCapabilities?.sessionCapabilities?.close !== undefined) {
      const sid = this.sessionId;
      this.sessionId = null;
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
      this.transport.request("session/close", { sessionId: sid }).catch(() => {}).finally(finish);
      return;
    }
    this.transport.stop();
  }
}

export class AcpProvider implements AgentProvider {
  readonly id: ProviderId;
  private listTransports = new Set<AcpTransport>();

  constructor(private opts: AcpProviderOptions) {
    this.id = opts.id;
  }

  createSession(config: ChatConfig, spec: SessionSpec, conversation: Conversation, callbacks: AgentSessionCallbacks): AgentSession {
    return new AcpAgentSession(this.opts, config, spec, conversation, callbacks);
  }

  // ACP は session/load 時に session/update 通知で過去の会話を再生するため、事前ファイル読み込みは行わない
  loadConversation(): Conversation | null {
    return null;
  }

  async listSessions(config: ChatConfig): Promise<SessionSummary[]> {
    const { cmd, args } = resolveAcpCommand(config, this.opts);
    const transport = new AcpTransport(cmd, args, config.cwd);
    this.listTransports.add(transport);
    const deadline = Date.now() + (this.opts.listTimeoutMs ?? 10000);
    const remaining = () => Math.max(1, deadline - Date.now());
    try {
      transport.start();
      const initRes = await withTimeout(
        transport.request("initialize", {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: "emakicc.nvim", version: "0.1.0" },
        }),
        remaining(),
        "ACP initialize",
      );
      const caps = initRes?.agentCapabilities?.sessionCapabilities ?? initRes?.agentCapabilities?.session_capabilities;
      if (!caps?.list) return [];

      const items: any[] = [];
      let cursor: string | undefined;
      const seenCursors = new Set<string>();
      for (let page = 0; page < 10; page++) {
        const res = await withTimeout(
          transport.request("session/list", { cwd: config.cwd, ...(cursor ? { cursor } : {}) }),
          remaining(),
          "ACP session/list",
        );
        if (Array.isArray(res?.sessions)) items.push(...res.sessions);
        const next = typeof res?.nextCursor === "string" && res.nextCursor ? res.nextCursor : undefined;
        if (!next || seenCursors.has(next)) break;
        seenCursors.add(next);
        cursor = next;
      }

      const byId = new Map<string, SessionSummary>();
      for (const s of items) {
        if (typeof s?.sessionId !== "string") continue;
        const chunks: string[] = [];
        for (const field of [s.title, s.description, s.summary, s.preview]) {
          if (typeof field === "string" && field) chunks.push(field);
        }
        const searchLines = extractSearchLines(chunks);
        byId.set(s.sessionId, {
          id: s.sessionId,
          title: String(s.title || s.sessionId.slice(0, 8)),
          prompts: typeof s.prompts === "number" ? s.prompts : 1,
          updatedAt: typeof s.updatedAt === "string" ? Date.parse(s.updatedAt) || Date.now() : (typeof s.updatedAt === "number" ? s.updatedAt : Date.now()),
          ...(searchLines.length > 0 ? { searchLines } : {}),
        });
      }
      return [...byId.values()]
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, 30);
    } catch {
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
