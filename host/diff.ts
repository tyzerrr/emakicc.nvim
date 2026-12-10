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

// 編集前後の全文から unified 形式の Hunk[] を組み立てる(ACP の diff など structuredPatch が無いプロバイダ用)
export function diffFromTexts(path: string, before: string | null | undefined, after: string): FileEdit | null {
  const prev = before ?? "";
  if (before === null || before === undefined) {
    const { lines } = splitLines(after);
    if (lines.length === 0) return null;
    return {
      path, before: "", after,
      hunks: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: lines.length, lines: lines.map((l) => "+" + l) }],
    };
  }
  if (prev === after) return null;
  const splitA = splitLines(prev);
  const splitB = splitLines(after);
  const a = splitA.lines;
  const b = splitB.lines;
  // 行の中身は同じで末尾改行の有無だけが変わった場合も、編集として保持する
  if (a.length === b.length && a.every((l, i) => l === b[i]) && splitA.eol !== splitB.eol && a.length > 0) {
    const last = a.length;
    const line = a[last - 1];
    const lines = splitA.eol
      ? ["-" + line, "+" + line, "\\ No newline at end of file"]
      : ["-" + line, "\\ No newline at end of file", "+" + line];
    return { path, before: prev, after, hunks: [{ oldStart: last, oldLines: 1, newStart: last, newLines: 1, lines }] };
  }
  // 行数が大きすぎると LCS 表(O(N*M))が重くなるので、前後の一致行を先に削る
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;

  const aMid = a.slice(head, a.length - tail);
  const bMid = b.slice(head, b.length - tail);
  type Op = { kind: " " | "-" | "+"; text: string; oldLine: number; newLine: number };
  const ops: Op[] = [];
  for (let i = 0; i < head; i++) ops.push({ kind: " ", text: a[i], oldLine: i + 1, newLine: i + 1 });

  const MAX_LCS = 1500;
  if (aMid.length * bMid.length <= MAX_LCS * MAX_LCS) {
    const m = aMid.length, n = bMid.length;
    const dp: Int32Array[] = Array.from({ length: m + 1 }, () => new Int32Array(n + 1));
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        dp[i][j] = aMid[i] === bMid[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    let i = 0, j = 0;
    while (i < m && j < n) {
      if (aMid[i] === bMid[j]) {
        ops.push({ kind: " ", text: aMid[i], oldLine: head + i + 1, newLine: head + j + 1 });
        i++; j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        ops.push({ kind: "-", text: aMid[i], oldLine: head + i + 1, newLine: head + j + 1 });
        i++;
      } else {
        ops.push({ kind: "+", text: bMid[j], oldLine: head + i + 1, newLine: head + j + 1 });
        j++;
      }
    }
    while (i < m) { ops.push({ kind: "-", text: aMid[i], oldLine: head + i + 1, newLine: head + j + 1 }); i++; }
    while (j < n) { ops.push({ kind: "+", text: bMid[j], oldLine: head + i + 1, newLine: head + j + 1 }); j++; }
  } else {
    for (let i = 0; i < aMid.length; i++) ops.push({ kind: "-", text: aMid[i], oldLine: head + i + 1, newLine: head + 1 });
    for (let j = 0; j < bMid.length; j++) ops.push({ kind: "+", text: bMid[j], oldLine: head + aMid.length + 1, newLine: head + j + 1 });
  }
  for (let k = 0; k < tail; k++) {
    ops.push({ kind: " ", text: a[a.length - tail + k], oldLine: a.length - tail + k + 1, newLine: b.length - tail + k + 1 });
  }

  // 変更箇所の前後 3 行だけを文脈として残し、Hunk にまとめる
  const CONTEXT = 3;
  const changedIdx: number[] = [];
  ops.forEach((op, idx) => { if (op.kind !== " ") changedIdx.push(idx); });
  if (changedIdx.length === 0) return null;

  const ranges: [number, number][] = [];
  for (const idx of changedIdx) {
    const start = Math.max(0, idx - CONTEXT);
    const end = Math.min(ops.length - 1, idx + CONTEXT);
    const prevRange = ranges.at(-1);
    if (prevRange && start <= prevRange[1] + 1) prevRange[1] = Math.max(prevRange[1], end);
    else ranges.push([start, end]);
  }

  const hunks: Hunk[] = ranges.map(([start, end]) => {
    const slice = ops.slice(start, end + 1);
    const oldLines = slice.filter((o) => o.kind !== "+").length;
    const newLines = slice.filter((o) => o.kind !== "-").length;
    const oldStart = oldLines === 0 ? Math.max(0, slice[0].oldLine - 1) : slice[0].oldLine;
    const newStart = newLines === 0 ? Math.max(0, slice[0].newLine - 1) : slice[0].newLine;
    return { oldStart, oldLines, newStart, newLines, lines: slice.map((o) => o.kind + o.text) };
  });
  return { path, before: prev, after, hunks };
}

// unified diff 文字列(Codex の fileChange 等)から Hunk[] を組み立てる
export function diffFromUnified(path: string, unified: string): FileEdit | null {
  if (!unified) return null;
  const hunks: Hunk[] = [];
  let cur: Hunk | null = null;
  for (const rawLine of unified.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const m = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
    if (m) {
      cur = {
        oldStart: Number(m[1]),
        oldLines: m[2] !== undefined ? Number(m[2]) : 1,
        newStart: Number(m[3]),
        newLines: m[4] !== undefined ? Number(m[4]) : 1,
        lines: [],
      };
      hunks.push(cur);
      continue;
    }
    if (!cur) continue;
    if (line.startsWith("+") || line.startsWith("-") || line.startsWith(" ") || isMarker(line)) {
      cur.lines.push(line);
    }
  }
  const nonEmpty = hunks.filter((h) => h.lines.length > 0);
  return nonEmpty.length > 0 ? { path, hunks: nonEmpty } : null;
}

// 前後の全文がない編集(Codex の fileChange 等)を Neovim で開けるよう、Hunk[] を unified diff 文字列へ戻す
export function formatUnifiedPatch(edit: FileEdit): string {
  if (edit.hunks.length === 0) return "";
  const out = [`--- a/${edit.path}`, `+++ b/${edit.path}`];
  for (const h of edit.hunks) {
    out.push(`@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`);
    for (const l of h.lines) out.push(l);
  }
  return out.join("\n") + "\n";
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
