// 入力欄の下に出す、Claude Code の statusLine と、その材料
import { readFileSync } from "node:fs";
import { join } from "node:path";

// 16色・256色は番号のまま渡し、実際の色は Neovim の端末の配色(terminal_color_N)に合わせてもらう
export type Color = string | { ansi: number };
export type Segment = { text: string; fg?: Color; bg?: Color; bold?: boolean; italic?: boolean; underline?: boolean; dim?: boolean };

const hex = (r: number, g: number, b: number) => "#" + [r, g, b].map((n) => Math.max(0, Math.min(255, n)).toString(16).padStart(2, "0")).join("");

function applySgr(style: Omit<Segment, "text">, params: number[]) {
  if (params.length === 0) params = [0];
  for (let i = 0; i < params.length; i++) {
    const p = params[i];
    if (p === 0) { for (const k of Object.keys(style)) delete (style as any)[k]; }
    else if (p === 1) style.bold = true;
    else if (p === 2) style.dim = true;
    else if (p === 3) style.italic = true;
    else if (p === 4) style.underline = true;
    else if (p === 22) { delete style.bold; delete style.dim; }
    else if (p === 23) delete style.italic;
    else if (p === 24) delete style.underline;
    else if (p >= 30 && p <= 37) style.fg = { ansi: p - 30 };
    else if (p >= 90 && p <= 97) style.fg = { ansi: p - 90 + 8 };
    else if (p >= 40 && p <= 47) style.bg = { ansi: p - 40 };
    else if (p >= 100 && p <= 107) style.bg = { ansi: p - 100 + 8 };
    else if (p === 39) delete style.fg;
    else if (p === 49) delete style.bg;
    else if (p === 38 || p === 48) {
      const key = p === 38 ? "fg" : "bg";
      if (params[i + 1] === 5 && params[i + 2] !== undefined) { style[key] = { ansi: params[i + 2] }; i += 2; }
      else if (params[i + 1] === 2 && params[i + 4] !== undefined) { style[key] = hex(params[i + 2], params[i + 3], params[i + 4]); i += 4; }
    }
  }
}

export function parseAnsi(text: string): Segment[][] {
  const lines = text.replace(/\r/g, "").split("\n");
  while (lines.length && lines.at(-1) === "") lines.pop();
  return lines.map((line) => {
    const out: Segment[] = [];
    const style: Omit<Segment, "text"> = {};
    // 色(SGR)以外の制御(行の消去など)は、表示には関係しないので捨てる
    const re = /\x1b\[([0-9;]*)([A-Za-z])|\x1b\][^\x07]*(?:\x07|\x1b\\)/g;
    let last = 0, m: RegExpExecArray | null;
    const push = (s: string) => {
      if (!s) return;
      const prev = out.at(-1);
      if (prev && JSON.stringify({ ...prev, text: "" }) === JSON.stringify({ ...style, text: "" })) prev.text += s;
      else out.push({ text: s, ...structuredClone(style) });
    };
    while ((m = re.exec(line))) {
      push(line.slice(last, m.index));
      last = re.lastIndex;
      if (m[2] === "m") applySgr(style, m[1] === "" ? [] : m[1].split(";").map(Number));
    }
    push(line.slice(last));
    return out;
  });
}

function readJson(path: string): any {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
}

// Claude Code と同じく、ユーザー・プロジェクト・ローカルの順に読み、後のものが勝つ
export function readSettings(cwd: string, home: string): { statusLine: string | null; effort: string | null; model: string | null } {
  let statusLine: string | null = null, effort: string | null = null, model: string | null = null;
  for (const path of [join(home, ".claude", "settings.json"), join(cwd, ".claude", "settings.json"), join(cwd, ".claude", "settings.local.json")]) {
    const s = readJson(path);
    if (!s || typeof s !== "object") continue;
    if (s.statusLine !== undefined) statusLine = s.statusLine?.type === "command" && typeof s.statusLine.command === "string" ? s.statusLine.command : null;
    if (typeof s.effortLevel === "string") effort = s.effortLevel;
    if (typeof s.model === "string") model = s.model;
  }
  return { statusLine, effort, model };
}

// initialize の models には「既定」という項目も同じモデルを指して並ぶので、それ以外の名前を選ぶ
export function modelName(models: any[] | undefined, id: string): string {
  const list = Array.isArray(models) ? models : [];
  const found = list.find((m) => m?.value !== "default" && (m?.resolvedModel === id || m?.value === id));
  return typeof found?.displayName === "string" ? found.displayName : id;
}

// /model の答えには ID ではなく表示名が入る。新しいモデルの init は次の質問まで届かないので、表示名から引いておく。
export function modelFromLabel(models: any[] | undefined, label: string): string | null {
  const list = Array.isArray(models) ? models : [];
  const name = label.replace(/ \(default\)$/, "");
  const found = list.find((m) => m?.value !== "default" && m?.displayName === name);
  if (!found) return null;
  return typeof found.resolvedModel === "string" ? found.resolvedModel : found.value;
}

// -p では init が最初の質問の後にしか届かないので、それまでは起動時に使われるはずのモデルを出しておく
export function initialModel(models: any[] | undefined, settingsModel: string | null): string | null {
  const list = Array.isArray(models) ? models : [];
  const found = list.find((m) => m?.value === (settingsModel ?? "default"));
  if (found) return typeof found.resolvedModel === "string" ? found.resolvedModel : found.value;
  return settingsModel;
}

// Claude Code は今の effort を知らせないが、/effort status には答える。
// 会話の中で聞くと記録に残って Claude にも見えるので、別のプロセスで聞く(料金はかからない)。
export function effortQuery(model: string, effort: string | undefined): string[] {
  const args = ["-p", "--no-session-persistence", "--settings", JSON.stringify({ disableAllHooks: true }), "--output-format", "json", "--model", model];
  if (effort) args.push("--effort", effort);
  return [...args, "/effort status"];
}

// 答えは "Effort level: auto (currently medium)" や "Current effort level: high (説明)" の形
export function parseEffortStatus(text: unknown): string | null {
  if (typeof text !== "string") return null;
  const current = text.match(/\(currently (\w+)\)/);
  if (current) return current[1];
  const level = text.match(/^(?:Current )?effort level: (\w+)/i)?.[1];
  return level && level !== "auto" ? level : null;
}

export type RateLimits = Record<string, { used_percentage: number; resets_at: number }>;

export function rateLimits(prev: RateLimits, event: any): RateLimits {
  const next = { ...prev };
  for (const [name, w] of Object.entries<any>(event?.rate_limit_info?.unifiedWindows ?? {})) {
    if (typeof w?.utilization === "number") next[name] = { used_percentage: Math.round(w.utilization * 100), resets_at: w.resetsAt };
  }
  return next;
}

export type StatusFacts = {
  sessionId?: string; transcriptPath?: string; cwd: string; model?: string; modelName?: string; version?: string; outputStyle?: string;
  costUsd?: number; contextTokens?: number; contextWindow?: number; rateLimits?: RateLimits;
};

// statusLine のコマンドに標準入力で渡す情報。分からない値は入れない(スクリプトが既定値で扱えるように)。
export function statusInput(f: StatusFacts): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (f.sessionId) out.session_id = f.sessionId;
  if (f.transcriptPath) out.transcript_path = f.transcriptPath;
  out.cwd = f.cwd;
  if (f.model) out.model = { id: f.model, display_name: f.modelName ?? f.model };
  out.workspace = { current_dir: f.cwd, project_dir: f.cwd };
  if (f.version) out.version = f.version;
  if (f.outputStyle) out.output_style = { name: f.outputStyle };
  if (f.costUsd !== undefined) out.cost = { total_cost_usd: f.costUsd };
  if (f.contextTokens !== undefined && f.contextWindow) {
    out.context_window = { context_window_size: f.contextWindow, used_percentage: Math.round((f.contextTokens / f.contextWindow) * 100), total_input_tokens: f.contextTokens };
    out.exceeds_200k_tokens = f.contextTokens > 200000;
  }
  out.rate_limits = f.rateLimits ?? {};
  return out;
}
