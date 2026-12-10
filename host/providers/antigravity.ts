// Google Antigravity CLI (`agy acp`) プロバイダ。
// 汎用 ACP アダプタを既定コマンド `agy acp` と Antigravity 固有の _meta(追加システム指示) で包む。
import type { ChatConfig } from "../provider";
import { AcpProvider } from "./acp";

export function antigravitySessionMeta(config: ChatConfig, capabilities: any): Record<string, unknown> | undefined {
  const append = config.appendSystemPrompt;
  if (!append) return undefined;
  if (capabilities?._meta?.antigravity?.systemPrompt?.append !== true) return undefined;
  return { antigravity: { systemPrompt: { append } } };
}

export class AntigravityProvider extends AcpProvider {
  constructor() {
    super({
      id: "antigravity",
      defaultCmd: "agy",
      defaultArgs: ["acp"],
      sessionMeta: antigravitySessionMeta,
    });
  }
}
