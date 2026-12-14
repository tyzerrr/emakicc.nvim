// 複数のコーディングエージェント(Claude Code・Antigravity/ACP など)を同じ流れで扱うための共通の型と登録表。
// プロバイダごとの通信形式や状態取得の違いは host/providers/ 配下に閉じ込め、host/main.ts はここだけを見る。
import type { Command, ModelChoice } from "./commands";
import type { Conversation, Decision, Item, Task } from "./conversation";
import type { FileEdit } from "./diff";
import type { ImageAttachment } from "./images";
import type { Segment } from "./status";

export type ProviderId = string;

export type SessionSummary = {
  id: string;
  title: string;
  prompts: number;
  updatedAt: number;
  searchLines?: string[];
};

export type SubagentSummary = {
  id: string;
  title: string;
  subagentType?: string;
  agentId?: string;
  status: "running" | "done" | "error";
  toolCount: number;
};

export type McpServerStatusKind =
  | "connected"
  | "needs-auth"
  | "pending"
  | "failed"
  | "disabled"
  | "unknown";

export type McpServerInfo = {
  name: string;
  status: McpServerStatusKind;
  authStatus?: string;
  transport?: string;
  url?: string;
  scope?: string;
  toolsCount?: number;
  error?: string;
};

export type McpStatusResult = {
  servers: McpServerInfo[];
  pending?: boolean;
};

export type McpAuthResult = {
  authUrl?: string;
  requiresUserAction?: boolean;
  callbackExpected?: boolean;
};

export type StatusUpdate = {
  mode: string | null;
  effort: string | null;
  model: string | null;
  lines: Segment[][] | null;
};

export type ModeChoice = { id: string; name: string; description?: string };
export type EffortChoice = { value: string; name: string; description?: string };

export type CapabilitiesUpdate = {
  commands: Command[];
  models: ModelChoice[];
  modes?: ModeChoice[];
  efforts?: EffortChoice[];
};

// 会話の組み立てに使う、プロバイダに依存しないイベント
export type AgentEvent =
  | { type: "session_info"; sessionId?: string; model?: string; permissionMode?: string; version?: string; outputStyle?: string }
  | { type: "mode"; mode: string }
  | { type: "notice"; text: string }
  | { type: "user_replay"; text: string; blockId?: string }
  | { type: "history_prepend"; items: Item[]; edits?: Map<string, FileEdit>; tasks?: Task[] }
  | { type: "thinking" }
  | { type: "text_delta"; text: string; blockId?: string }
  | { type: "text_done"; blockId?: string }
  | { type: "text"; text: string }
  | { type: "tool_start"; id: string; name: string; input: any }
  | { type: "tool_input"; id: string; input: any }
  | { type: "tool_result"; id: string; result: string; isError: boolean; edit?: FileEdit | null }
  | { type: "subagent_tool_start"; parentId: string; id: string; name: string; input: any }
  | { type: "subagent_tool_done"; parentId: string; id: string; isError: boolean }
  | { type: "subagent_meta"; parentId: string; title?: string; subagentType?: string; agentId?: string; model?: string }
  | { type: "subagent_event"; parentId: string; event: AgentEvent }
  | { type: "tool_progress"; parentId: string; description?: string; toolUses?: number; seconds?: number }
  | { type: "permission_request"; id: string; tool: string; input: any; description?: string; alwaysLabel?: string; meta?: unknown }
  | { type: "permission_cancel"; id?: string }
  | { type: "tasks"; tasks: Task[] }
  | { type: "usage"; contextTokens?: number; contextWindow?: number; costUsd?: number }
  | { type: "effort"; effort: string }
  | { type: "model_label"; label: string }
  | { type: "turn_end"; isError: boolean; errorText?: string; interrupted?: boolean; ttftMs?: number; apiMs?: number }
  | { type: "files_changed" };

export type ChatConfig = {
  cwd: string;
  provider?: ProviderId;
  claude?: string;
  appendSystemPrompt?: string;
  prewarm?: boolean;
  permissionMode?: string;
  model?: string;
  effort?: string;
  providers?: Record<string, Record<string, unknown>>;
};

export type SessionSpec = {
  sessionId?: string;
  resume?: string;
  fork?: boolean;
  loadFrom?: string;
};

export type AgentSessionCallbacks = {
  onSpawn: () => void;
  onInit: () => void;
  onEvent: (event: AgentEvent, visual?: boolean) => void;
  onCapabilities: (caps: CapabilitiesUpdate) => void;
  onStatus: (status: StatusUpdate) => void;
  onMcpAuthCompleted?: (info: { name: string; success: boolean; error?: string }) => void;
  onError: (message: string) => void;
  onExit: (code: number | null, stderr: string) => void;
};

export interface AgentSession {
  readonly provider: ProviderId;
  start(): void;
  prompt(text: string, images?: ImageAttachment[]): void;
  interrupt(): void;
  respondPermission(requestId: string, decision: Decision, meta: unknown): void;
  changeMode(mode?: string): void;
  refreshStatus(): void;
  listMcpServers?(): Promise<McpStatusResult>;
  authenticateMcpServer?(name: string): Promise<McpAuthResult>;
  reconnectMcpServer?(name: string): Promise<void>;
  stop(): void;
}

export interface AgentProvider {
  readonly id: ProviderId;
  createSession(config: ChatConfig, spec: SessionSpec, conversation: Conversation, callbacks: AgentSessionCallbacks): AgentSession;
  loadConversation(config: ChatConfig, sessionId: string): Conversation | null;
  loadSubagentConversation?(config: ChatConfig, sessionId: string, agentId: string): Conversation | null;
  listSessions(config: ChatConfig): Promise<SessionSummary[]> | SessionSummary[];
  previewSession?(config: ChatConfig, sessionId: string): Promise<string[] | null> | string[] | null;
  dispose(): void;
}

export const DEFAULT_PROVIDER: ProviderId = "claude";

export class ProviderRegistry {
  private providers = new Map<ProviderId, AgentProvider>();

  register(provider: AgentProvider) {
    this.providers.set(provider.id, provider);
  }

  get(id: ProviderId): AgentProvider {
    const provider = this.providers.get(id);
    if (!provider) throw new Error(`不明なプロバイダです: ${id}`);
    return provider;
  }

  has(id: ProviderId): boolean {
    return this.providers.has(id);
  }

  ids(): ProviderId[] {
    return [...this.providers.keys()];
  }

  dispose() {
    for (const provider of this.providers.values()) provider.dispose();
  }
}
