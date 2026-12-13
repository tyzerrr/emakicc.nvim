// セッション一覧の履歴検索用テキスト抽出と、プレビュー表示用の Markdown 整形。
// 画面にもプロセスにも依存しない純粋な関数だけを置く。
import type { Conversation, Item } from "./conversation";

const DEFAULT_MAX_SEARCH_LINES = 80;
const DEFAULT_MAX_LINE_LEN = 200;
const DEFAULT_MAX_SEARCH_CHARS = 8000;
const DEFAULT_MAX_PREVIEW_LINES = 400;

export type SearchLineLimits = {
  maxLines?: number;
  maxLineLen?: number;
  maxChars?: number;
};

// サロゲートペアの途中で切らない安全な短縮。
// 孤立サロゲートが JSON に入ると Neovim の vim.json.decode が応答全体を拒否するため。
function sliceSafe(s: string, maxUnits: number): string {
  if (s.length <= maxUnits) return s;
  let end = maxUnits;
  if (end > 0) {
    const code = s.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end--;
  }
  return s.slice(0, end);
}

// 会話本文のかたまりから、Neovim の matchfuzzypos にそのまま渡せる短い検索行一覧を作る。
// 1行を短く保つのは、Vim の fuzzy_match の最大長(1024文字)を超えて位置情報が壊れるのを防ぐため。
export function extractSearchLines(texts: string[], limits: SearchLineLimits = {}): string[] {
  const maxLines = limits.maxLines ?? DEFAULT_MAX_SEARCH_LINES;
  const maxLineLen = limits.maxLineLen ?? DEFAULT_MAX_LINE_LEN;
  const maxChars = limits.maxChars ?? DEFAULT_MAX_SEARCH_CHARS;
  const out: string[] = [];
  const seen = new Set<string>();
  let totalChars = 0;

  for (const chunk of texts) {
    if (!chunk) continue;
    for (const raw of chunk.split(/\r?\n/)) {
      const cleaned = raw.replace(/\s+/g, " ").trim();
      if (!cleaned) continue;
      const line = sliceSafe(cleaned, maxLineLen);
      if (!line || seen.has(line)) continue;
      if (out.length >= maxLines || totalChars + line.length > maxChars) return out;
      seen.add(line);
      out.push(line);
      totalChars += line.length;
    }
  }
  return out;
}

function shorten(s: string, max = 120): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > max ? sliceSafe(one, Math.max(0, max - 1)) + "…" : one;
}

function summarizeTool(name: string, input: any): string {
  if (!input || typeof input !== "object") return "";
  const candidate =
    input.command
    ?? input.file_path
    ?? input.path
    ?? input.pattern
    ?? input.query
    ?? input.url
    ?? input.description
    ?? input.prompt;
  if (typeof candidate === "string" && candidate.trim()) return shorten(candidate);
  if (name === "TodoWrite" && Array.isArray(input.todos)) return `${input.todos.length}件`;
  return "";
}

function pushTextLines(out: string[], text: string) {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  for (const l of lines) out.push(l);
}

function appendItem(out: string[], item: Item, lastRole: "user" | "assistant" | null): "user" | "assistant" | null {
  switch (item.kind) {
    case "user": {
      if (out.length > 0) out.push("");
      out.push("## You", "");
      if (item.images && item.images.length > 0) {
        out.push(`[画像: ${item.images.map((img) => img.name).join(", ")}]`);
        if (item.text) out.push("");
      }
      if (item.text) pushTextLines(out, item.text);
      return "user";
    }
    case "text": {
      if (!item.text.trim()) return lastRole;
      if (out.length > 0) out.push("");
      if (lastRole !== "assistant") out.push("## Assistant", "");
      pushTextLines(out, item.text);
      return "assistant";
    }
    case "tool": {
      if (out.length > 0) out.push("");
      if (lastRole !== "assistant") out.push("## Assistant", "");
      const prefix = item.status === "error" ? "✗ " : "";
      const detail = summarizeTool(item.name, item.input);
      out.push(detail ? `- ${prefix}\`${item.name}\` ${detail}` : `- ${prefix}\`${item.name}\``);
      return "assistant";
    }
    case "notice": {
      if (out.length > 0) out.push("");
      out.push(`> ${shorten(item.text, 200)}`);
      return null;
    }
    case "error": {
      if (out.length > 0) out.push("");
      out.push(`> Error: ${shorten(item.text, 200)}`);
      return null;
    }
    case "permission":
      return lastRole;
  }
}

// 過去の会話を Neovim の Markdown プレビュー用の行配列に整形する
export function formatConversationPreview(c: Conversation, maxLines = DEFAULT_MAX_PREVIEW_LINES): string[] {
  const out: string[] = [];
  let lastRole: "user" | "assistant" | null = null;
  for (const item of c.items) {
    lastRole = appendItem(out, item, lastRole);
    if (out.length > maxLines) {
      out.length = maxLines;
      out.push("", "… (以下省略)");
      break;
    }
  }
  return out;
}
