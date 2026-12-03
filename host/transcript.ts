// Claude Code がディスクに保存している会話の記録(~/.claude/projects/<場所>/<セッションID>.jsonl)を読む。
// 再開や引き継ぎのときに、それまでの会話を画面に出すために使う。
import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { addUser, apply, create, type Conversation } from "./conversation";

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

export function loadTranscript(lines: string[]): Conversation {
  const c = create();
  for (const e of parse(lines)) {
    if (!isOwnMessage(e)) continue;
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

export function describeSession(lines: string[]): { title: string | null; prompts: number } {
  let title: string | null = null, first: string | null = null, prompts = 0;
  for (const e of parse(lines)) {
    if (e.type === "ai-title" && e.aiTitle) title = e.aiTitle;
    if (e.type !== "user" || !isOwnMessage(e)) continue;
    const text = promptText(e.message?.content);
    if (text === null) continue;
    prompts++;
    first ??= text.split("\n")[0];
  }
  return { title: title ?? first, prompts };
}

export function projectDirName(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, "-");
}

export const transcriptPath = (cwd: string, sessionId: string) => join(homedir(), ".claude", "projects", projectDirName(cwd), `${sessionId}.jsonl`);

export function readTranscript(cwd: string, sessionId: string): string[] {
  try { return readFileSync(transcriptPath(cwd, sessionId), "utf8").split("\n"); } catch { return []; }
}

// この作業ディレクトリの過去のセッションを、新しい順に返す
export function listSessions(cwd: string, limit = 30): { id: string; title: string; prompts: number; updatedAt: number }[] {
  const dir = join(homedir(), ".claude", "projects", projectDirName(cwd));
  let files: { id: string; mtime: number }[] = [];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith(".jsonl")).map((f) => ({ id: f.slice(0, -6), mtime: statSync(join(dir, f)).mtimeMs }));
  } catch { return []; }
  const out = [];
  for (const f of files.sort((a, b) => b.mtime - a.mtime)) {
    const d = describeSession(readTranscript(cwd, f.id));
    if (d.title === null) continue;
    out.push({ id: f.id, title: d.title, prompts: d.prompts, updatedAt: Math.round(f.mtime) });
    if (out.length >= limit) break;
  }
  return out;
}
