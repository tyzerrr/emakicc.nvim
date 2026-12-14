// Claude Code がディスクに保存している会話の記録(~/.claude/projects/<場所>/<セッションID>.jsonl)を読む。
// 再開や引き継ぎのときに、それまでの会話を画面に出すために使う。
import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { addUser, apply, create, type Conversation } from "./conversation";
import { extractSearchLines } from "./preview";
import type { SessionSummary } from "./provider";

function parse(lines: string[]): any[] {
  const out: any[] = [];
  for (const l of lines) {
    if (!l.trim()) continue;
    try { out.push(JSON.parse(l)); } catch { /* 書き込み途中の行などは読み飛ばす */ }
  }
  return out;
}

// Claude Code は、応答を中断されたことを利用者の発言の形で記録に残す("[Request interrupted by user for tool use]" もある)
const INTERRUPTED = /^\[Request interrupted by user/;

function promptText(content: unknown): string | null {
  if (typeof content === "string") return content;
  if (!Array.isArray(content) || content.some((b) => b?.type === "tool_result")) return null;
  const text = content.map((b) => (b?.type === "text" ? b.text : "")).join("");
  return text && !INTERRUPTED.test(text) ? text : null;
}

const isOwnMessage = (e: any) => (e.type === "user" || e.type === "assistant") && !e.isSidechain && !e.isMeta;
const isSubagentMessage = (e: any) => (e.type === "user" || e.type === "assistant") && !e.isMeta;

function loadMessages(lines: string[], predicate: (e: any) => boolean): Conversation {
  const c = create();
  for (const e of parse(lines)) {
    if (!predicate(e)) continue;
    const text = e.type === "user" ? promptText(e.message?.content) : null;
    if (text !== null) addUser(c, text);
    // 記録では、stream-json の tool_use_result が toolUseResult という名前で残っている
    else apply(c, { type: e.type, parent_tool_use_id: null, message: e.message, tool_use_result: e.toolUseResult });
  }
  c.busy = false;
  c.pending = 0;
  c.activity = null;
  return c;
}

export function loadTranscript(lines: string[]): Conversation {
  return loadMessages(lines, isOwnMessage);
}

// サブエージェントの記録(agent-<agentId>.jsonl)は全行に isSidechain: true が付くため、それを許容して読み込む
export function loadSubagentTranscript(lines: string[]): Conversation {
  return loadMessages(lines, isSubagentMessage);
}

function assistantTexts(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  const out: string[] = [];
  for (const b of content) {
    if (b?.type === "text" && typeof b.text === "string" && b.text) out.push(b.text);
  }
  return out;
}

export function summarizeTranscript(lines: string[]): { title: string | null; prompts: number; searchLines: string[] } {
  let title: string | null = null, first: string | null = null, prompts = 0;
  const chunks: string[] = [];
  for (const e of parse(lines)) {
    if (e.type === "ai-title" && e.aiTitle) title = e.aiTitle;
    if (!isOwnMessage(e)) continue;
    if (e.type === "user") {
      const text = promptText(e.message?.content);
      if (text === null) continue;
      prompts++;
      first ??= text.split("\n")[0];
      chunks.push(text);
    } else if (e.type === "assistant") {
      for (const text of assistantTexts(e.message?.content)) chunks.push(text);
    }
  }
  return { title: title ?? first, prompts, searchLines: extractSearchLines(chunks) };
}

export function describeSession(lines: string[]): { title: string | null; prompts: number } {
  const { title, prompts } = summarizeTranscript(lines);
  return { title, prompts };
}

export function projectDirName(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, "-");
}

export function isSafeSessionId(sessionId: string): boolean {
  return sessionId.length > 0 && sessionId !== "." && sessionId !== ".." && !/[\\/\0]/.test(sessionId);
}

const claudeHome = () => process.env.HOME || homedir();

export const transcriptPath = (cwd: string, sessionId: string) => join(claudeHome(), ".claude", "projects", projectDirName(cwd), `${sessionId}.jsonl`);

export const subagentTranscriptPaths = (cwd: string, sessionId: string, agentId: string): string[] => {
  const dir = join(claudeHome(), ".claude", "projects", projectDirName(cwd));
  return [
    join(dir, sessionId, "subagents", `agent-${agentId}.jsonl`),
    join(dir, `agent-${agentId}.jsonl`),
  ];
};

export function readTranscript(cwd: string, sessionId: string): string[] {
  if (!isSafeSessionId(sessionId)) return [];
  try { return readFileSync(transcriptPath(cwd, sessionId), "utf8").split("\n"); } catch { return []; }
}

export function readSubagentTranscript(cwd: string, sessionId: string, agentId: string): string[] {
  if (!isSafeSessionId(sessionId) || !isSafeSessionId(agentId)) return [];
  for (const p of subagentTranscriptPaths(cwd, sessionId, agentId)) {
    try { return readFileSync(p, "utf8").split("\n"); } catch { /* 次の候補を試す */ }
  }
  return [];
}

// この作業ディレクトリの過去のセッションを、新しい順に返す
export function listSessions(cwd: string, limit = 30): SessionSummary[] {
  const dir = join(homedir(), ".claude", "projects", projectDirName(cwd));
  let files: { id: string; mtime: number }[] = [];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith(".jsonl")).map((f) => ({ id: f.slice(0, -6), mtime: statSync(join(dir, f)).mtimeMs }));
  } catch { return []; }
  const out: SessionSummary[] = [];
  for (const f of files.sort((a, b) => b.mtime - a.mtime)) {
    const d = summarizeTranscript(readTranscript(cwd, f.id));
    if (d.title === null) continue;
    out.push({ id: f.id, title: d.title, prompts: d.prompts, updatedAt: Math.round(f.mtime), searchLines: d.searchLines });
    if (out.length >= limit) break;
  }
  return out;
}
