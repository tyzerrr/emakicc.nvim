// 会話画面の Vim リードオンリー操作 UI(ハイブリッド行番号ガター・カーソル/ビジュアル強調・図選択＆PNG化)。
import {
  charsOf,
  clampCol,
  cpToUtf16,
  extractYankedText,
  firstNonBlank,
  gutterLabel,
  jumpBlock,
  orderedRange,
  wordBackward,
  wordEnd,
  wordForward,
  type VirtualLineData,
  type VimMode,
  type VimPos,
} from "./vim";
import { codeText } from "./copy";
import type { Palette } from "./theme";

export type DomLine = VirtualLineData & {
  el: HTMLElement;
  diagramEl?: HTMLElement;
};

type TabVim = {
  cursor: VimPos;
  anchor: VimPos;
  mode: VimMode;
  pinned: boolean;
  showCharCursor: boolean;
  selectedDiagram: number | null;
};

const DIAG_HINT_KEYS = "asdfghjklqwertyuiopzxcvbnm";

export type VimUiDeps = {
  chat: HTMLElement;
  getTabRoot: () => HTMLElement;
  getActiveTabId: () => string;
  isViewerOpen: () => boolean;
  getPalette: () => Palette;
  ensureHintLayer: () => HTMLElement;
  clearHints: () => void;
  notify: (msg: unknown) => void;
};

function cleanBlockText(el: HTMLElement, excludeNestedLists = false): string {
  const clone = el.cloneNode(true) as HTMLElement;
  clone.querySelectorAll("svg, .copy, .expand, .subagent-open").forEach((n) => n.remove());
  if (excludeNestedLists) clone.querySelectorAll("ul, ol").forEach((n) => n.remove());
  return (clone.textContent ?? "").replace(/\r/g, "").replace(/\n+$/, "");
}

function collectTextNodes(el: HTMLElement): Text[] {
  const nodes: Text[] = [];
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => (n.parentElement?.closest("svg, .copy, .expand, .subagent-open") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  for (let n = walker.nextNode(); n; n = walker.nextNode()) nodes.push(n as Text);
  return nodes;
}

function rangeForCpSlice(el: HTMLElement, startCp: number, endCpExclusive: number): Range | null {
  const nodes = collectTextNodes(el);
  if (nodes.length === 0) return null;
  const full = nodes.map((n) => n.data).join("");
  const startUtf16 = cpToUtf16(full, Math.max(0, startCp));
  const endUtf16 = cpToUtf16(full, Math.max(startCp, endCpExclusive));
  if (endUtf16 <= startUtf16) return null;

  let acc = 0;
  let sNode: Text | null = null, sOff = 0;
  let eNode: Text | null = null, eOff = 0;
  for (const node of nodes) {
    const len = node.data.length;
    if (!sNode && acc + len >= startUtf16) {
      sNode = node;
      sOff = Math.max(0, startUtf16 - acc);
    }
    if (acc + len >= endUtf16) {
      eNode = node;
      eOff = Math.max(0, endUtf16 - acc);
      break;
    }
    acc += len;
  }
  if (!sNode) return null;
  if (!eNode) {
    eNode = nodes[nodes.length - 1];
    eOff = eNode.data.length;
  }
  const r = document.createRange();
  r.setStart(sNode, sOff);
  r.setEnd(eNode, eOff);
  return r;
}

export function createVimController(deps: VimUiDeps) {
  const states = new Map<string, TabVim>();
  let gutterEl: HTMLElement | null = null;
  let hlEl: HTMLElement | null = null;
  let rafId = 0;
  let lineNumbersEnabled = true;
  let lastCurDiagram: HTMLElement | null = null;
  let lastSelDiagram: HTMLElement | null = null;

  function stateOf(tabId = deps.getActiveTabId()): TabVim {
    let st = states.get(tabId);
    if (!st) {
      st = {
        cursor: { line: 0, col: 0 },
        anchor: { line: 0, col: 0 },
        mode: "normal",
        pinned: false,
        showCharCursor: false,
        selectedDiagram: null,
      };
      states.set(tabId, st);
    }
    return st;
  }

  function ensureOverlays() {
    if (!hlEl || !hlEl.isConnected) {
      hlEl = document.createElement("div");
      hlEl.id = "vim-hl";
      deps.chat.prepend(hlEl);
    }
    if (!gutterEl || !gutterEl.isConnected) {
      gutterEl = document.createElement("div");
      gutterEl.id = "vim-gutter";
      deps.chat.prepend(gutterEl);
    }
  }

  function collectLines(root = deps.getTabRoot()): DomLine[] {
    const out: DomLine[] = [];
    let blockId = 0;

    for (const item of Array.from(root.children)) {
      if (!(item instanceof HTMLElement) || !item.classList.contains("item")) continue;
      blockId++;
      if (item.classList.contains("user")) {
        const vlines = item.querySelectorAll<HTMLElement>('[data-vline="1"]');
        if (vlines.length > 0) {
          vlines.forEach((el) => out.push({ el, text: el.textContent ?? "", blockId, kind: "user" }));
        } else {
          out.push({ el: item, text: cleanBlockText(item), blockId, kind: "user" });
        }
        continue;
      }
      if (item.classList.contains("text")) {
        const walk = (node: HTMLElement) => {
          if (node.classList.contains("diagram-box")) {
            blockId++;
            out.push({ el: node, text: node.dataset.source ?? "", blockId, kind: "diagram", diagramEl: node });
            return;
          }
          if (node.classList.contains("codebox")) {
            blockId++;
            const codeLines = node.querySelectorAll<HTMLElement>('pre code [data-vline="1"]');
            if (codeLines.length > 0) {
              codeLines.forEach((el) => out.push({ el, text: el.textContent ?? "", blockId, kind: "code" }));
            } else {
              const pre = node.querySelector<HTMLElement>("pre");
              if (pre) out.push({ el: pre, text: codeText(pre.textContent ?? ""), blockId, kind: "code" });
            }
            return;
          }
          const tag = node.tagName;
          if (tag === "H1" || tag === "H2" || tag === "H3" || tag === "H4" || tag === "P" || tag === "TR") {
            out.push({ el: node, text: cleanBlockText(node), blockId, kind: "text" });
            return;
          }
          if (tag === "LI") {
            const hasBlockP = Array.from(node.children).some((c) => c.tagName === "P" || c.classList.contains("codebox") || c.classList.contains("diagram-box"));
            if (!hasBlockP) {
              out.push({ el: node, text: cleanBlockText(node, true), blockId, kind: "text" });
              for (const child of Array.from(node.children)) {
                if (child instanceof HTMLElement && (child.tagName === "UL" || child.tagName === "OL")) walk(child);
              }
              return;
            }
          }
          for (const child of Array.from(node.children)) {
            if (child instanceof HTMLElement) walk(child);
          }
        };
        walk(item);
        continue;
      }
      if (item.classList.contains("tool")) {
        const head = item.querySelector<HTMLElement>(".head");
        if (head) {
          const name = head.querySelector(".name")?.textContent ?? "";
          const summary = head.querySelector(".summary")?.textContent ?? "";
          out.push({ el: head, text: summary ? `${name} ${summary}` : name, blockId, kind: "tool" });
        }
        item.querySelectorAll<HTMLElement>(".children .child").forEach((ch) => {
          const name = ch.querySelector(".name")?.textContent ?? "";
          const summary = ch.querySelector(".summary")?.textContent ?? "";
          out.push({ el: ch, text: summary ? `${name} ${summary}` : name, blockId, kind: "tool" });
        });
        item.querySelectorAll<HTMLElement>(".diff .row:not(.gap)").forEach((row) => {
          out.push({ el: row, text: row.querySelector(".code")?.textContent ?? "", blockId, kind: "diff" });
        });
        const res = item.querySelector<HTMLElement>(".result");
        if (res) out.push({ el: res, text: res.textContent ?? "", blockId, kind: "tool" });
        continue;
      }
      out.push({ el: item, text: cleanBlockText(item), blockId, kind: "other" });
    }
    return out;
  }

  function clampState(st: TabVim, lines: DomLine[]) {
    if (lines.length === 0) {
      st.cursor = { line: 0, col: 0 };
      st.anchor = { line: 0, col: 0 };
      st.mode = "normal";
      return;
    }
    st.cursor.line = Math.max(0, Math.min(lines.length - 1, st.cursor.line));
    st.cursor.col = clampCol(lines[st.cursor.line].text, st.cursor.col);
    st.anchor.line = Math.max(0, Math.min(lines.length - 1, st.anchor.line));
    st.anchor.col = clampCol(lines[st.anchor.line].text, st.anchor.col);
  }

  function lineMetric(el: HTMLElement, chatTop: number, fallbackTop: number): { top: number; height: number } {
    const r = el.getBoundingClientRect();
    if (r.height > 0) return { top: r.top - chatTop, height: r.height };
    const lh = parseFloat(getComputedStyle(el).lineHeight) || 20;
    return { top: r.top !== 0 ? r.top - chatTop : fallbackTop, height: lh };
  }

  function clearCharHighlights() {
    const all = (CSS as any).highlights;
    if (!all) return;
    all.delete("emakicc-cursor");
    all.delete("emakicc-visual");
  }

  function renderCharHighlights(st: TabVim, lines: DomLine[]) {
    const all = (CSS as any).highlights;
    if (!all) return;
    all.delete("emakicc-cursor");
    all.delete("emakicc-visual");
    if (lines.length === 0 || deps.isViewerOpen()) return;
    const curLine = lines[st.cursor.line];
    if (st.mode === "visual-char") {
      const { start, end } = orderedRange(st.anchor, st.cursor);
      const ranges: Range[] = [];
      for (let i = start.line; i <= end.line; i++) {
        const line = lines[i];
        if (line.kind === "diagram") continue;
        const len = charsOf(line.text).length;
        if (len === 0) continue;
        const from = i === start.line ? start.col : 0;
        const to = i === end.line ? end.col + 1 : len;
        const r = rangeForCpSlice(line.el, from, to);
        if (r) ranges.push(r);
      }
      if (ranges.length) all.set("emakicc-visual", new (window as any).Highlight(...ranges));
    }
    if ((st.showCharCursor || st.mode === "visual-char") && curLine.kind !== "diagram") {
      const r = rangeForCpSlice(curLine.el, st.cursor.col, st.cursor.col + 1);
      if (r) all.set("emakicc-cursor", new (window as any).Highlight(r));
    }
  }

  function renderNow() {
    rafId = 0;
    ensureOverlays();
    if (lastCurDiagram) { delete lastCurDiagram.dataset.vcur; lastCurDiagram = null; }
    if (lastSelDiagram) { delete lastSelDiagram.dataset.vdiag; lastSelDiagram = null; }

    const lines = collectLines();
    const st = stateOf();
    clampState(st, lines);

    gutterEl!.replaceChildren();
    hlEl!.replaceChildren();
    if (lines.length === 0) {
      clearCharHighlights();
      return;
    }

    const chatTop = deps.chat.getBoundingClientRect().top;
    const visual = st.mode === "visual-line" || st.mode === "visual-char";
    const range = visual ? orderedRange(st.anchor, st.cursor) : null;
    const gutterFrag = document.createDocumentFragment();
    const hlFrag = document.createDocumentFragment();

    let prevBottom = 0;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const { top, height } = lineMetric(line.el, chatTop, prevBottom);
      prevBottom = top + height;

      const isCur = i === st.cursor.line;
      const isSel = range !== null && i >= range.start.line && i <= range.end.line;

      const gn = document.createElement("div");
      gn.className = "gn" + (isCur ? " cur" : isSel ? " sel" : "") + (line.kind === "diagram" ? " diag" : "");
      gn.textContent = gutterLabel(i, st.cursor.line);
      gn.style.top = `${top}px`;
      gutterFrag.appendChild(gn);

      if (line.kind === "diagram") {
        if (isCur && line.diagramEl) {
          line.diagramEl.dataset.vcur = "1";
          lastCurDiagram = line.diagramEl;
        }
      } else if (st.mode === "visual-line" && isSel) {
        const band = document.createElement("div");
        band.className = "vsel-band";
        band.style.top = `${top}px`;
        band.style.height = `${height}px`;
        hlFrag.appendChild(band);
      } else if (isCur) {
        const band = document.createElement("div");
        band.className = "vcur-band";
        band.style.top = `${top}px`;
        band.style.height = `${height}px`;
        hlFrag.appendChild(band);
      }
    }

    if (st.selectedDiagram !== null) {
      const boxes = diagramBoxes();
      const box = boxes[st.selectedDiagram];
      if (box) {
        box.dataset.vdiag = "1";
        lastSelDiagram = box;
      }
    }

    gutterEl!.appendChild(gutterFrag);
    hlEl!.appendChild(hlFrag);
    renderCharHighlights(st, lines);
  }

  function scheduleRender() {
    if (rafId) return;
    rafId = requestAnimationFrame(renderNow);
  }

  function topInset(): number {
    const bar = document.getElementById("subagent-bar");
    return bar && !bar.hidden ? bar.getBoundingClientRect().height + 8 : 12;
  }

  function bottomInset(): number {
    const tasks = document.getElementById("tasks");
    return tasks && !tasks.hidden ? tasks.getBoundingClientRect().height + 12 : 12;
  }

  function ensureCursorVisible(lines: DomLine[], cursorLine: number) {
    const line = lines[cursorLine];
    if (!line) return;
    const r = line.el.getBoundingClientRect();
    const topLimit = topInset() + 28;
    const bottomLimit = window.innerHeight - bottomInset() - 28;
    if (r.top < topLimit) {
      window.scrollBy(0, r.top - topLimit);
    } else if (r.bottom > bottomLimit) {
      window.scrollBy(0, r.bottom - bottomLimit);
    }
  }

  function diagramBoxes(): HTMLElement[] {
    return Array.from(deps.getTabRoot().querySelectorAll<HTMLElement>(".diagram-box"));
  }

  function notifyMode(st: TabVim) {
    deps.notify({ event: "vim_mode", mode: st.mode });
  }

  function stateInfo() {
    const lines = collectLines();
    const st = stateOf();
    clampState(st, lines);
    return {
      mode: st.mode,
      line: lines.length ? st.cursor.line + 1 : 0,
      col: st.cursor.col,
      total: lines.length,
      anchorLine: lines.length ? st.anchor.line + 1 : 0,
      kind: lines[st.cursor.line]?.kind ?? null,
      lineNumbers: lineNumbersEnabled,
      selectedDiagram: st.selectedDiagram,
    };
  }

  function setCursorLine(targetLine: number, opts: { scroll?: "auto" | "top" | "bottom" | "center" | "none"; pin?: boolean } = {}) {
    const lines = collectLines();
    const st = stateOf();
    if (lines.length === 0) return stateInfo();
    const next = Math.max(0, Math.min(lines.length - 1, targetLine));
    st.cursor.line = next;
    st.cursor.col = clampCol(lines[next].text, st.cursor.col);
    st.pinned = opts.pin ?? (next < lines.length - 1);
    const mode = opts.scroll ?? "auto";
    if (mode === "top") window.scrollTo(0, 0);
    else if (mode === "bottom") window.scrollTo(0, document.documentElement.scrollHeight);
    else if (mode === "center") {
      const r = lines[next].el.getBoundingClientRect();
      window.scrollBy(0, r.top + r.height / 2 - window.innerHeight / 2);
    } else if (mode === "auto") {
      ensureCursorVisible(lines, next);
    }
    renderNow();
    return stateInfo();
  }

  function lineClosestToY(lines: DomLine[], targetViewportY: number): number {
    let best = 0, bestDist = Infinity;
    for (let i = 0; i < lines.length; i++) {
      const r = lines[i].el.getBoundingClientRect();
      const mid = r.top + r.height / 2;
      const dist = Math.abs(mid - targetViewportY);
      if (dist < bestDist) { best = i; bestDist = dist; }
    }
    return best;
  }

  return {
    state: stateInfo,
    gutter() {
      renderNow();
      const lines = collectLines();
      const st = stateOf();
      clampState(st, lines);
      const visual = st.mode === "visual-line" || st.mode === "visual-char";
      const range = visual ? orderedRange(st.anchor, st.cursor) : null;
      return lines.map((line, i) => ({
        line: i + 1,
        label: gutterLabel(i, st.cursor.line),
        isCursor: i === st.cursor.line,
        isSelected: range !== null && i >= range.start.line && i <= range.end.line,
        kind: line.kind,
      }));
    },
    setLineNumbers(enabled: boolean) {
      lineNumbersEnabled = Boolean(enabled);
      document.body.classList.toggle("line-numbers", lineNumbersEnabled);
      renderNow();
    },
    moveLine(delta: number, count = 1) {
      const st = stateOf();
      const lines = collectLines();
      if (lines.length === 0) return stateInfo();
      return setCursorLine(st.cursor.line + delta * Math.max(1, count));
    },
    moveCol(delta: number, count = 1) {
      const st = stateOf();
      const lines = collectLines();
      if (lines.length === 0) return stateInfo();
      clampState(st, lines);
      st.showCharCursor = true;
      st.cursor.col = clampCol(lines[st.cursor.line].text, st.cursor.col + delta * Math.max(1, count));
      renderNow();
      return stateInfo();
    },
    word(kind: "w" | "b" | "e", count = 1) {
      const st = stateOf();
      const lines = collectLines();
      if (lines.length === 0) return stateInfo();
      clampState(st, lines);
      st.showCharCursor = true;
      const fn = kind === "w" ? wordForward : kind === "b" ? wordBackward : wordEnd;
      for (let i = 0; i < Math.max(1, count); i++) {
        const text = lines[st.cursor.line].text;
        const before = st.cursor.col;
        const after = fn(text, before);
        if (after === before && kind === "w" && st.cursor.line < lines.length - 1) {
          st.cursor.line++;
          st.cursor.col = firstNonBlank(lines[st.cursor.line].text);
        } else if (after === before && kind === "b" && st.cursor.line > 0) {
          st.cursor.line--;
          st.cursor.col = Math.max(0, charsOf(lines[st.cursor.line].text).length - 1);
        } else {
          st.cursor.col = after;
        }
      }
      st.pinned = st.cursor.line < lines.length - 1;
      ensureCursorVisible(lines, st.cursor.line);
      renderNow();
      return stateInfo();
    },
    lineEdge(edge: "0" | "^" | "$") {
      const st = stateOf();
      const lines = collectLines();
      if (lines.length === 0) return stateInfo();
      clampState(st, lines);
      st.showCharCursor = true;
      const text = lines[st.cursor.line].text;
      if (edge === "0") st.cursor.col = 0;
      else if (edge === "^") st.cursor.col = firstNonBlank(text);
      else st.cursor.col = Math.max(0, charsOf(text).length - 1);
      renderNow();
      return stateInfo();
    },
    gotoLine(line1Based: number) {
      const lines = collectLines();
      if (lines.length === 0) return stateInfo();
      const idx = Math.max(0, Math.min(lines.length - 1, Math.floor(line1Based) - 1));
      return setCursorLine(idx, { scroll: idx === 0 ? "top" : idx === lines.length - 1 ? "bottom" : "center" });
    },
    gotoTop() {
      return setCursorLine(0, { scroll: "top", pin: true });
    },
    gotoBottom() {
      const lines = collectLines();
      return setCursorLine(Math.max(0, lines.length - 1), { scroll: "bottom", pin: false });
    },
    viewportJump(pos: "H" | "M" | "L") {
      const lines = collectLines();
      if (lines.length === 0) return stateInfo();
      const top = topInset();
      const bottom = window.innerHeight - bottomInset();
      const y = pos === "H" ? top + 10 : pos === "L" ? bottom - 10 : (top + bottom) / 2;
      return setCursorLine(lineClosestToY(lines, y), { scroll: "none" });
    },
    jumpBlock(dir: 1 | -1, count = 1) {
      const lines = collectLines();
      const st = stateOf();
      if (lines.length === 0) return stateInfo();
      return setCursorLine(jumpBlock(lines, st.cursor.line, dir, count));
    },
    jumpDiagram(dir: 1 | -1, count = 1) {
      const lines = collectLines();
      const st = stateOf();
      const diagIndexes: number[] = [];
      lines.forEach((l, i) => { if (l.kind === "diagram") diagIndexes.push(i); });
      if (diagIndexes.length === 0) return { found: false, ...stateInfo() };
      let target = st.cursor.line;
      for (let step = 0; step < Math.max(1, count); step++) {
        if (dir > 0) {
          const next = diagIndexes.find((i) => i > target);
          target = next !== undefined ? next : diagIndexes[0];
        } else {
          const prev = [...diagIndexes].reverse().find((i) => i < target);
          target = prev !== undefined ? prev : diagIndexes[diagIndexes.length - 1];
        }
      }
      const info = setCursorLine(target, { scroll: "center" });
      return { found: true, ...info };
    },
    scrollAlign(align: "center" | "top" | "bottom") {
      const lines = collectLines();
      const st = stateOf();
      if (lines.length === 0) return stateInfo();
      clampState(st, lines);
      const r = lines[st.cursor.line].el.getBoundingClientRect();
      if (align === "center") window.scrollBy(0, r.top + r.height / 2 - window.innerHeight / 2);
      else if (align === "top") window.scrollBy(0, r.top - topInset());
      else window.scrollBy(0, r.bottom - (window.innerHeight - bottomInset()));
      renderNow();
      return stateInfo();
    },
    scrollViewport(dy: number, moveCursor: boolean) {
      window.scrollBy(0, dy);
      const lines = collectLines();
      const st = stateOf();
      if (lines.length === 0) return stateInfo();
      clampState(st, lines);
      if (moveCursor) {
        st.cursor.line = lineClosestToY(lines, window.innerHeight / 2);
        st.cursor.col = clampCol(lines[st.cursor.line].text, st.cursor.col);
        st.pinned = st.cursor.line < lines.length - 1;
      } else {
        const r = lines[st.cursor.line].el.getBoundingClientRect();
        const top = topInset();
        const bottom = window.innerHeight - bottomInset();
        if (r.bottom < top) st.cursor.line = lineClosestToY(lines, top + 10);
        else if (r.top > bottom) st.cursor.line = lineClosestToY(lines, bottom - 10);
        st.cursor.col = clampCol(lines[st.cursor.line].text, st.cursor.col);
      }
      renderNow();
      return stateInfo();
    },
    toggleVisual(kind: "line" | "char") {
      const st = stateOf();
      const lines = collectLines();
      if (lines.length === 0) return stateInfo();
      clampState(st, lines);
      const target: VimMode = kind === "line" ? "visual-line" : "visual-char";
      if (st.mode === target) {
        st.mode = "normal";
      } else {
        if (st.mode === "normal") st.anchor = { ...st.cursor };
        st.mode = target;
        if (target === "visual-char") st.showCharCursor = true;
        st.pinned = true;
      }
      notifyMode(st);
      renderNow();
      return stateInfo();
    },
    swapVisualEnd() {
      const st = stateOf();
      if (st.mode === "normal") return stateInfo();
      const tmp = st.anchor;
      st.anchor = st.cursor;
      st.cursor = tmp;
      const lines = collectLines();
      ensureCursorVisible(lines, st.cursor.line);
      renderNow();
      return stateInfo();
    },
    clearVisual(): boolean {
      const st = stateOf();
      if (st.mode === "normal") return false;
      st.mode = "normal";
      notifyMode(st);
      renderNow();
      return true;
    },
    yankSelection() {
      const st = stateOf();
      const lines = collectLines();
      if (lines.length === 0) return null;
      clampState(st, lines);
      const res = extractYankedText(lines, st.mode, st.anchor, st.cursor);
      if (st.mode !== "normal") {
        st.mode = "normal";
        notifyMode(st);
        renderNow();
      }
      return res;
    },
    yankLines(count = 1) {
      const st = stateOf();
      const lines = collectLines();
      if (lines.length === 0) return null;
      clampState(st, lines);
      const endLine = Math.min(lines.length - 1, st.cursor.line + Math.max(1, count) - 1);
      return extractYankedText(lines, "visual-line", { line: st.cursor.line, col: 0 }, { line: endLine, col: 0 });
    },
    yankMotion(motion: string, count = 1) {
      const st = stateOf();
      const lines = collectLines();
      if (lines.length === 0) return null;
      clampState(st, lines);
      const n = Math.max(1, count);
      const start: VimPos = { ...st.cursor };
      if (motion === "j" || motion === "k") {
        const endLine = Math.max(0, Math.min(lines.length - 1, start.line + (motion === "j" ? n : -n)));
        return extractYankedText(lines, "visual-line", start, { line: endLine, col: 0 });
      }
      if (motion === "G") {
        const endLine = count > 0 ? Math.max(0, Math.min(lines.length - 1, count - 1)) : lines.length - 1;
        return extractYankedText(lines, "visual-line", start, { line: endLine, col: 0 });
      }
      if (motion === "gg") {
        const endLine = count > 0 ? Math.max(0, Math.min(lines.length - 1, count - 1)) : 0;
        return extractYankedText(lines, "visual-line", start, { line: endLine, col: 0 });
      }
      if (motion === "{" || motion === "}") {
        const endLine = jumpBlock(lines, start.line, motion === "}" ? 1 : -1, n);
        return extractYankedText(lines, "visual-line", start, { line: endLine, col: 0 });
      }
      const text = lines[start.line].text;
      if (motion === "$") {
        return extractYankedText(lines, "visual-char", start, { line: start.line, col: Math.max(0, charsOf(text).length - 1) });
      }
      if (motion === "0" || motion === "^") {
        const targetCol = motion === "0" ? 0 : firstNonBlank(text);
        return extractYankedText(lines, "visual-char", { line: start.line, col: targetCol }, start);
      }
      if (motion === "w" || motion === "b" || motion === "e") {
        const fn = motion === "w" ? wordForward : motion === "b" ? wordBackward : wordEnd;
        let col = start.col;
        for (let i = 0; i < n; i++) col = fn(text, col);
        const endCol = motion === "w" && col > start.col ? col - 1 : col;
        return extractYankedText(lines, "visual-char", start, { line: start.line, col: Math.max(0, endCol) });
      }
      return null;
    },
    diagramHints() {
      deps.clearHints();
      if (deps.isViewerOpen()) return [];
      const boxes = diagramBoxes();
      if (boxes.length === 0) return [];
      const lines = collectLines();
      const lineIdxByBox = new Map<HTMLElement, number>();
      lines.forEach((l, i) => { if (l.diagramEl) lineIdxByBox.set(l.diagramEl, i); });

      const layer = boxes.length > 1 ? deps.ensureHintLayer() : null;
      return boxes.slice(0, DIAG_HINT_KEYS.length).map((box, index) => {
        const label = DIAG_HINT_KEYS[index];
        if (layer) {
          const r = box.getBoundingClientRect();
          if (r.width > 0 && r.bottom > 0 && r.top < window.innerHeight) {
            const badge = document.createElement("span");
            badge.className = "hint";
            badge.textContent = label;
            badge.style.left = `${Math.max(4, r.left + 8)}px`;
            badge.style.top = `${Math.max(4, r.top + 8)}px`;
            layer.appendChild(badge);
          }
        }
        return {
          label,
          index,
          line: (lineIdxByBox.get(box) ?? 0) + 1,
          drawn: box.classList.contains("drawn"),
          source: box.dataset.source ?? "",
        };
      });
    },
    selectDiagram(index: number) {
      deps.clearHints();
      const boxes = diagramBoxes();
      const box = boxes[index];
      if (!box) return null;
      const st = stateOf();
      st.selectedDiagram = index;
      const lines = collectLines();
      const lineIdx = lines.findIndex((l) => l.diagramEl === box);
      if (lineIdx >= 0) setCursorLine(lineIdx, { scroll: "center" });
      else {
        box.scrollIntoView({ block: "center" });
        renderNow();
      }
      return { index, line: lineIdx >= 0 ? lineIdx + 1 : 0, drawn: box.classList.contains("drawn"), source: box.dataset.source ?? "" };
    },
    clearDiagram() {
      const st = stateOf();
      st.selectedDiagram = null;
      deps.clearHints();
      renderNow();
    },
    diagramSource(index?: number): string | null {
      const boxes = diagramBoxes();
      const st = stateOf();
      const idx = index ?? st.selectedDiagram;
      if (idx !== null && idx !== undefined && boxes[idx]) return boxes[idx].dataset.source ?? null;
      const lines = collectLines();
      const cur = lines[st.cursor.line];
      if (cur?.diagramEl) return cur.diagramEl.dataset.source ?? null;
      return boxes[0]?.dataset.source ?? null;
    },
    async diagramPng(index?: number): Promise<{ base64: string; width: number; height: number } | null> {
      const boxes = diagramBoxes();
      const st = stateOf();
      const idx = index ?? st.selectedDiagram;
      let box: HTMLElement | undefined = idx !== null && idx !== undefined ? boxes[idx] : undefined;
      if (!box) {
        const lines = collectLines();
        box = lines[st.cursor.line]?.diagramEl ?? boxes[0];
      }
      const svg = box?.querySelector<SVGSVGElement>(".diagram > svg");
      if (!svg) return null;
      const rect = svg.getBoundingClientRect();
      const vb = svg.viewBox?.baseVal;
      const w = Math.max(1, Math.round(rect.width || vb?.width || 600));
      const h = Math.max(1, Math.round(rect.height || vb?.height || 400));
      const clone = svg.cloneNode(true) as SVGSVGElement;
      clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
      clone.setAttribute("width", String(w));
      clone.setAttribute("height", String(h));
      const serialized = new XMLSerializer().serializeToString(clone);
      const url = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(serialized);
      const img = new Image();
      await new Promise<void>((resolve, reject) => {
        img.onload = () => resolve();
        img.onerror = () => reject(new Error("SVG の画像化に失敗しました"));
        img.src = url;
      });
      const scale = 2;
      const pad = 16;
      const canvas = document.createElement("canvas");
      canvas.width = (w + pad * 2) * scale;
      canvas.height = (h + pad * 2) * scale;
      const ctx = canvas.getContext("2d")!;
      ctx.scale(scale, scale);
      ctx.fillStyle = deps.getPalette().bg;
      ctx.fillRect(0, 0, w + pad * 2, h + pad * 2);
      ctx.drawImage(img, pad, pad, w, h);
      const dataUrl = canvas.toDataURL("image/png");
      const base64 = dataUrl.replace(/^data:image\/png;base64,/, "");
      return { base64, width: canvas.width, height: canvas.height };
    },
    cursorDiagram(): SVGSVGElement | null {
      const st = stateOf();
      if (st.selectedDiagram !== null) {
        const svg = diagramBoxes()[st.selectedDiagram]?.querySelector<SVGSVGElement>(".diagram > svg");
        if (svg) return svg;
      }
      const lines = collectLines();
      const cur = lines[st.cursor.line];
      if (!cur?.diagramEl) return null;
      const r = cur.diagramEl.getBoundingClientRect();
      if (r.bottom <= 0 || r.top >= window.innerHeight) return null;
      return cur.diagramEl.querySelector<SVGSVGElement>(".diagram > svg") ?? null;
    },
    cursorCode(): string | null {
      const st = stateOf();
      const lines = collectLines();
      const cur = lines[st.cursor.line];
      if (!cur) return null;
      const r = cur.el.getBoundingClientRect();
      if (r.bottom <= 0 || r.top >= window.innerHeight) return null;
      if (cur.diagramEl) return cur.diagramEl.dataset.source ?? null;
      const box = cur.el.closest<HTMLElement>(".codebox");
      if (box) return codeText(box.querySelector("pre")?.textContent ?? "");
      return null;
    },
    syncToRange(range: Range) {
      const lines = collectLines();
      if (lines.length === 0) return;
      const container = range.startContainer.nodeType === Node.ELEMENT_NODE
        ? (range.startContainer as HTMLElement)
        : range.startContainer.parentElement;
      if (!container) return;
      const idx = lines.findIndex((l) => l.el === container || l.el.contains(container));
      if (idx >= 0) {
        const st = stateOf();
        st.cursor.line = idx;
        st.cursor.col = 0;
        st.pinned = true;
        renderNow();
      }
    },
    onDomChange(followBottom = false) {
      const st = stateOf();
      if (followBottom || !st.pinned) {
        const lines = collectLines();
        if (lines.length > 0) {
          st.cursor.line = lines.length - 1;
          st.cursor.col = clampCol(lines[st.cursor.line].text, st.cursor.col);
        }
      }
      scheduleRender();
    },
    onTabSwitch() {
      const st = stateOf();
      notifyMode(st);
      scheduleRender();
    },
    dropTab(tabId: string) {
      states.delete(tabId);
      const prefix = `sub:${tabId}:`;
      for (const k of [...states.keys()]) {
        if (k.startsWith(prefix)) states.delete(k);
      }
    },
    renderNow,
    scheduleRender,
  };
}
