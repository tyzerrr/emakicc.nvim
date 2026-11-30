// Claude Code がファイルを書き換えたときの結果(tool_use_result)から、会話に出す差分と、Neovim で比べる前後の中身を作る

// Claude Code の structuredPatch の1かたまり。lines は " 文脈" "-消した行" "+足した行" の形。
export type Hunk = { oldStart: number; oldLines: number; newStart: number; newLines: number; lines: string[] };
// before / after は、元の中身が結果に入っていないときは持たない
export type FileEdit = { path: string; before?: string; after?: string; hunks: Hunk[] };
export type DiffRow = { sign: "+" | "-" | " "; text: string; line: number } | { sign: "gap" };
export type DiffView = { rows: DiffRow[]; added: number; removed: number; hidden: number };

const EDIT_TOOLS = new Set(["Edit", "MultiEdit", "Write"]);
// 「末尾に改行がない」という印で、ファイルの行ではない
const isMarker = (line: string) => line.startsWith("\\");

function splitLines(text: string): { lines: string[]; eol: boolean } {
  const lines = text.split("\n");
  const eol = lines.at(-1) === "";
  if (eol) lines.pop();
  return { lines, eol };
}

export function applyPatch(original: string, hunks: Hunk[]): string {
  const { lines, eol } = splitLines(original);
  const out: string[] = [];
  let at = 0;
  for (const h of hunks) {
    // oldStart は1から数える。何も消さずに足すだけのときは、その行の後ろに入る
    const start = h.oldLines === 0 ? h.oldStart : h.oldStart - 1;
    while (at < start && at < lines.length) out.push(lines[at++]);
    for (const l of h.lines) {
      if (isMarker(l)) continue;
      if (l[0] === "+") out.push(l.slice(1));
      else if (l[0] === "-") at++;
      else out.push(lines[at++] ?? l.slice(1));
    }
  }
  while (at < lines.length) out.push(lines[at++]);
  return out.join("\n") + (eol ? "\n" : "");
}

export function fileEdit(tool: string, input: any, result: any): FileEdit | null {
  if (!EDIT_TOOLS.has(tool) || !result || typeof result !== "object") return null;
  const path = typeof result.filePath === "string" ? result.filePath : input?.file_path;
  if (typeof path !== "string") return null;
  if (result.type === "create" && typeof result.content === "string") {
    const { lines } = splitLines(result.content);
    return { path, before: "", after: result.content, hunks: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: lines.length, lines: lines.map((l) => "+" + l) }] };
  }
  if (!Array.isArray(result.structuredPatch)) return null;
  const hunks: Hunk[] = result.structuredPatch;
  if (typeof result.originalFile !== "string") return { path, hunks };
  const after = typeof result.content === "string" ? result.content : applyPatch(result.originalFile, hunks);
  return { path, before: result.originalFile, after, hunks };
}

// 会話の流れを埋めないよう、行は max 行までにする(足した・消した行数は全体で数える)
export function diffView(hunks: Hunk[], max: number): DiffView {
  const rows: DiffRow[] = [];
  let added = 0, removed = 0, hidden = 0;
  const push = (row: DiffRow) => {
    if (rows.length < max) rows.push(row);
    else if (row.sign !== "gap") hidden++;
  };
  hunks.forEach((h, i) => {
    if (i > 0) push({ sign: "gap" });
    let oldLine = h.oldStart, newLine = h.newStart;
    for (const l of h.lines) {
      if (isMarker(l)) continue;
      const text = l.slice(1);
      if (l[0] === "+") { added++; push({ sign: "+", text, line: newLine++ }); }
      else if (l[0] === "-") { removed++; push({ sign: "-", text, line: oldLine++ }); }
      else { push({ sign: " ", text, line: newLine++ }); oldLine++; }
    }
  });
  return { rows, added, removed, hidden };
}
