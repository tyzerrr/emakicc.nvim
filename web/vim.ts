// 会話画面の Vim リードオンリー操作(行番号・モーション・ビジュアル選択・ヤンク)の純粋なロジック。
// DOM に依存しない計算だけをここに置き、単体テストで検証できるようにする。

export type VimMode = "normal" | "visual-line" | "visual-char";
export type VimPos = { line: number; col: number };
export type VirtualLineData = {
  text: string;
  blockId: number;
  kind: "text" | "code" | "diff" | "diagram" | "tool" | "user" | "other";
};

// ハイブリッド行番号(Neovim の number + relativenumber):
// 現在行は 1 始まりの絶対行番号、それ以外は現在行からの相対距離を返す。
export function gutterLabel(index: number, cursor: number): string {
  return index === cursor ? String(index + 1) : String(Math.abs(index - cursor));
}

// highlight.js が生成した HTML を改行ごとに分割する。
// 複数行にまたがる <span class="hljs-comment"> 等は行末で閉じて次行の先頭で開き直す。
export function splitCodeHtmlLines(html: string): string[] {
  const raw = html.endsWith("\n") ? html.slice(0, -1) : html;
  const parts = raw.split("\n");
  const openStack: string[] = [];
  const out: string[] = [];
  const tagRe = /<(\/?)span\b([^>]*)>/gi;

  for (const part of parts) {
    const prefix = openStack.join("");
    let m: RegExpExecArray | null;
    tagRe.lastIndex = 0;
    while ((m = tagRe.exec(part)) !== null) {
      if (m[1] === "/") {
        openStack.pop();
      } else {
        openStack.push(`<span${m[2]}>`);
      }
    }
    const suffix = "</span>".repeat(openStack.length);
    out.push(prefix + part + suffix);
  }
  return out;
}

// コードポイント単位で文字種を分類する(0: 空白, 1: ASCII単語, 2: 日本語/CJK文字, 3: 記号)
function charClass(ch: string): number {
  if (/^\s$/.test(ch)) return 0;
  if (/^[A-Za-z0-9_]$/.test(ch)) return 1;
  if (/^[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]$/.test(ch)) return 2;
  return 3;
}

export function charsOf(text: string): string[] {
  return Array.from(text);
}

export function clampCol(text: string, col: number): number {
  const len = charsOf(text).length;
  if (len === 0) return 0;
  return Math.max(0, Math.min(len - 1, col));
}

export function firstNonBlank(text: string): number {
  const cs = charsOf(text);
  for (let i = 0; i < cs.length; i++) {
    if (charClass(cs[i]) !== 0) return i;
  }
  return 0;
}

export function wordForward(text: string, col: number): number {
  const cs = charsOf(text);
  if (cs.length === 0) return 0;
  let i = Math.max(0, Math.min(cs.length - 1, col));
  const startCls = charClass(cs[i]);
  if (startCls !== 0) {
    while (i < cs.length && charClass(cs[i]) === startCls) i++;
  }
  while (i < cs.length && charClass(cs[i]) === 0) i++;
  return Math.min(i, cs.length - 1);
}

export function wordBackward(text: string, col: number): number {
  const cs = charsOf(text);
  if (cs.length === 0) return 0;
  let i = Math.max(0, Math.min(cs.length - 1, col));
  if (i === 0) return 0;
  i--;
  while (i > 0 && charClass(cs[i]) === 0) i--;
  const cls = charClass(cs[i]);
  while (i > 0 && charClass(cs[i - 1]) === cls) i--;
  return i;
}

export function wordEnd(text: string, col: number): number {
  const cs = charsOf(text);
  if (cs.length === 0) return 0;
  let i = Math.max(0, Math.min(cs.length - 1, col));
  if (i >= cs.length - 1) return cs.length - 1;
  i++;
  while (i < cs.length - 1 && charClass(cs[i]) === 0) i++;
  const cls = charClass(cs[i]);
  while (i < cs.length - 1 && charClass(cs[i + 1]) === cls) i++;
  return i;
}

// ブロック/発言単位の移動({ / })。count 回ぶん次の異なる blockId の先頭へ移る。
export function jumpBlock(lines: { blockId: number }[], cursor: number, dir: 1 | -1, count = 1): number {
  if (lines.length === 0) return 0;
  let idx = Math.max(0, Math.min(lines.length - 1, cursor));
  for (let step = 0; step < Math.max(1, count); step++) {
    const curBlock = lines[idx].blockId;
    if (dir > 0) {
      let next = idx + 1;
      while (next < lines.length && lines[next].blockId === curBlock) next++;
      if (next >= lines.length) { idx = lines.length - 1; break; }
      idx = next;
    } else {
      // ブロックの途中にいればそのブロックの先頭へ、すでに先頭なら前のブロックの先頭へ
      let prev = idx;
      while (prev > 0 && lines[prev - 1].blockId === curBlock) prev--;
      if (prev < idx) {
        idx = prev;
      } else if (idx > 0) {
        const targetBlock = lines[idx - 1].blockId;
        let head = idx - 1;
        while (head > 0 && lines[head - 1].blockId === targetBlock) head--;
        idx = head;
      } else {
        break;
      }
    }
  }
  return idx;
}

export function comparePos(a: VimPos, b: VimPos): number {
  return a.line !== b.line ? a.line - b.line : a.col - b.col;
}

export function orderedRange(a: VimPos, b: VimPos): { start: VimPos; end: VimPos } {
  return comparePos(a, b) <= 0 ? { start: a, end: b } : { start: b, end: a };
}

export function extractYankedText(
  lines: VirtualLineData[],
  mode: VimMode,
  anchor: VimPos,
  cursor: VimPos,
): { text: string; charwise: boolean; lineCount: number } | null {
  if (lines.length === 0) return null;
  const clampLine = (l: number) => Math.max(0, Math.min(lines.length - 1, l));
  const a: VimPos = { line: clampLine(anchor.line), col: Math.max(0, anchor.col) };
  const b: VimPos = { line: clampLine(cursor.line), col: Math.max(0, cursor.col) };
  const { start, end } = orderedRange(a, b);

  if (mode === "visual-char") {
    if (start.line === end.line) {
      const cs = charsOf(lines[start.line].text);
      const text = cs.slice(start.col, end.col + 1).join("");
      return { text, charwise: true, lineCount: 1 };
    }
    const parts: string[] = [];
    parts.push(charsOf(lines[start.line].text).slice(start.col).join(""));
    for (let i = start.line + 1; i < end.line; i++) parts.push(lines[i].text);
    parts.push(charsOf(lines[end.line].text).slice(0, end.col + 1).join(""));
    return { text: parts.join("\n"), charwise: true, lineCount: end.line - start.line + 1 };
  }

  const out: string[] = [];
  for (let i = start.line; i <= end.line; i++) out.push(lines[i].text);
  const text = out.join("\n");
  return { text, charwise: false, lineCount: text.split("\n").length };
}

// コードポイント位置を JS 文字列の UTF-16 インデックスへ変換する(DOM Range のオフセット用)
export function cpToUtf16(text: string, cpIndex: number): number {
  let utf16 = 0;
  let cp = 0;
  for (const ch of text) {
    if (cp >= cpIndex) break;
    utf16 += ch.length;
    cp++;
  }
  return utf16;
}
