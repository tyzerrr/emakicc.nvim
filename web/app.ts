// 会話画面。ホストから発言を1件ずつ受け取り(emakicc.set)、markdown・コード・mermaidを描く。
import { markdown } from "./markdown";
import hljs from "highlight.js/lib/common";
import mermaid from "mermaid";
import DOMPurify from "dompurify";
import { splitBlocks, type Block } from "./blocks";
import { createViewer } from "./viewer-ui";
import { permissionDetail } from "./permission";
import { codeText, lastResponse } from "./copy";
import { parseFileRef, type FileRef } from "./fileref";
import { cssVariables, DEFAULT_PALETTE, mergePalette, mermaidConfig, type Palette } from "./theme";
import type { Item, Task } from "../host/conversation";
import { taskPanel } from "./tasks";
import { subagentView, toolSummary } from "./tools";
import { findMatches, firstIndex, step } from "./search";
import { splitCodeHtmlLines } from "./vim";
import { createVimController } from "./vim-ui";

function configureMermaid(palette: Palette | null, zoom = 1) {
  // モデルの出力をそのままHTMLにするので、スクリプトを実行できる要素は通さない
  mermaid.initialize({ startOnLoad: false, securityLevel: "strict", fontFamily: "-apple-system, 'Hiragino Sans', sans-serif", ...mermaidConfig(palette, zoom) });
}
configureMermaid(null, 1);

// DOMPurify の既定は file: を落とすため、Markdown のリンク(<a href="file://...">)だけ file: を通す。
// javascript: や data:、および <img src="file://..."> などリンク以外の属性は引き続き拒否する。
const ALLOWED_URI_REGEXP = /^(?:(?:(?:f|ht)tps?|file|mailto|tel|callto|sms|cid|xmpp|matrix):|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i;
DOMPurify.addHook("uponSanitizeAttribute", (node, data) => {
  if (/^file:/i.test(data.attrValue.replace(/[\x00-\x20]/g, "")) && !(node.tagName === "A" && data.attrName === "href")) {
    data.keepAttr = false;
  }
});
let palette = DEFAULT_PALETTE;
let currentZoom = 1;

// mermaid は図を描くとき、大きさを測るための下書きをページに置く。会話の流れの中に置かれると
// ページが伸びて表示位置がずれ、下書きが一瞬見えてしまうので、流れの外の見えない場所を渡す。
const sketch = document.getElementById("sketch")!;

const chat = document.getElementById("chat")!;

// 会話(タブ)ごとの表示。切り替えは表示・非表示の入れ替えだけで済ませ、描き直さない。
type Tab = {
  root: HTMLElement;
  els: HTMLElement[];
  rendered: Map<number, Rendered[]>;
  // 受け取った発言そのもの(直近の応答をそのまま取り出すために覚えておく)
  items: Item[];
  busy: boolean;
  activity: string | null;
  busySince: number;
  // 表示していない間のスクロール位置。stick は「末尾に張り付いていたか」。
  scrollY: number;
  stick: boolean;
  tasks: Task[];
};
const tabs = new Map<string, Tab>();
let activeTab = "1";

function tabOf(id: string): Tab {
  let t = tabs.get(id);
  if (!t) {
    const root = document.createElement("div");
    root.className = "conv";
    root.hidden = id !== activeTab;
    chat.appendChild(root);
    t = { root, els: [], rendered: new Map(), items: [], busy: false, activity: null, busySince: 0, scrollY: 0, stick: true, tasks: [] };
    tabs.set(id, t);
  }
  return t;
}
const svgCache = new Map<string, string>();
let diagramSeq = 0;

// 計測用: ページの中でかかった時間
const metrics = { loadMs: 0, setMs: [] as number[], mermaid: [] as { chars: number; ms: number; complete: boolean }[] };

const atBottom = () => window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 40;
const toBottom = () => window.scrollTo(0, document.documentElement.scrollHeight);

type Diagram = { el: HTMLElement; update(block: Extract<Block, { kind: "mermaid" }>): void; redraw(): void };
// 配色が変わったときに描き直すため、画面にある図を覚えておく
const diagrams = new Set<Diagram>();

// 図を1つ描く部品。書きかけの間も、書き終わった行までを途中経過として描き直していく。
// 描き直しは数十msかかるので、溜まった分は捨てて最新の内容だけを描く。
function diagram(): Diagram {
  // 図そのものは描き直しのたびに入れ替わるので、拡大ボタンは入れ替わらない外側に置く
  const outer = document.createElement("div");
  outer.className = "diagram-box";
  outer.innerHTML = `<div class="diagram pending"></div><button class="expand" title="拡大して見る">⤢ 拡大</button>`;
  outer.appendChild(copyButton(() => outer.dataset.source ?? ""));
  const el = outer.querySelector<HTMLElement>(".diagram")!;
  const openViewer = () => { const svg = el.querySelector("svg"); if (svg) viewer.open(svg); };
  outer.querySelector(".expand")!.addEventListener("click", openViewer);
  el.addEventListener("dblclick", openViewer);
  let drawn = false;
  let busy = false;
  let next: Extract<Block, { kind: "mermaid" }> | null = null;
  let last: Extract<Block, { kind: "mermaid" }> | null = null;

  const showSource = (cls: string, note: string, code: string) => {
    el.className = `diagram ${cls}`;
    el.innerHTML = `<div class="note"></div><pre><code></code></pre>`;
    el.querySelector(".note")!.textContent = note;
    el.querySelector("code")!.textContent = code;
  };

  // alt や loop などは end が届くまで文法エラーになる。途中経過では閉じたことにして描く。
  const render = async (code: string, complete: boolean): Promise<string> => {
    const cached = svgCache.get(code);
    if (cached) return cached;
    let lastError: unknown;
    for (const source of complete ? [code] : [code, code + "\nend", code + "\nend\nend"]) {
      const t0 = performance.now();
      const id = `emakicc-diagram-${diagramSeq++}`;
      try {
        await mermaid.parse(source);
        const { svg } = await mermaid.render(id, source, sketch);
        metrics.mermaid.push({ chars: source.length, ms: Math.round(performance.now() - t0), complete });
        svgCache.set(code, svg);
        return svg;
      } catch (e) {
        lastError = e;
        sketch.replaceChildren();
      }
    }
    throw lastError;
  };

  const run = async () => {
    if (busy) return;
    busy = true;
    while (next) {
      const block = next;
      next = null;
      const code = block.complete ? block.code : block.drawable;
      if (!code) { if (!drawn) showSource("pending", "図を受信中…", block.code); continue; }
      try {
        const svg = await render(code, block.complete);
        const stick = atBottom();
        el.className = "diagram";
        el.innerHTML = svg;
        drawn = true;
        outer.classList.add("drawn");
        if (stick) toBottom();
        vim.scheduleRender();
      } catch (e: any) {
        // 途中経過が描けないのは普通のこと(行の途中など)。直前の図を残し、完成版が描けないときだけ知らせる。
        if (block.complete) showSource("failed", "図を描けませんでした: " + String(e?.message ?? e).split("\n")[0], block.code);
        else if (!drawn) showSource("pending", "図を受信中…", block.code);
        vim.scheduleRender();
      }
    }
    busy = false;
  };

  const self: Diagram = {
    el: outer,
    update(block) { last = next = block; outer.dataset.source = block.code; run(); },
    redraw() { if (last) { next = last; run(); } },
  };
  diagrams.add(self);
  return self;
}

function markdownEl(block: Extract<Block, { kind: "markdown" }>, links: unknown): HTMLElement {
  const el = document.createElement("div");
  const html = markdown.parser(Object.assign([block.token], { links }) as any);
  el.innerHTML = DOMPurify.sanitize(html, { ALLOWED_URI_REGEXP });
  el.querySelectorAll("pre code").forEach((c) => {
    const code = c as HTMLElement;
    hljs.highlightElement(code);
    const lines = splitCodeHtmlLines(code.innerHTML);
    if (lines.length > 0) {
      code.innerHTML = lines.map((line) => `<span class="code-line" data-vline="1">${line}</span>`).join("\n");
    }
  });
  // コードは、そのままコピーできるようにボタンを付ける(会話は画像なので、文字を選んでコピーはできない)
  el.querySelectorAll("pre").forEach((pre) => {
    const box = document.createElement("div");
    box.className = "codebox";
    pre.replaceWith(box);
    box.append(pre, copyButton(() => codeText(pre.textContent ?? "")));
  });
  // 文中のコード(`host/main.ts:42` など)とリンクのうち、ファイルの場所であるものは、押して Neovim で開けるようにする
  el.querySelectorAll<HTMLElement>("code").forEach((code) => {
    // リンクの中の <code>([`init.lua:42`](file:///.../init.lua:42) など)に印を付けると、
    // クリックや gf が外側の <a> の href ではなくラベル文字を優先して誤ったパスを開くため除外する
    if (code.closest("pre") || code.closest("a")) return;
    const ref = parseFileRef(code.textContent ?? "");
    if (ref) markRef(code, ref);
  });
  el.querySelectorAll<HTMLAnchorElement>("a").forEach((a) => {
    const href = a.getAttribute("href") ?? "";
    const isFileScheme = /^file:/i.test(href);
    if (!isFileScheme && (/^[a-z][a-z0-9+.-]*:\/\//i.test(href) || /^mailto:/i.test(href))) return;
    // パス部分は符号化されている(日本語や空白が %E8… や %20 になる)ので、#フラグメントを分けて戻してから読む
    const hashIdx = href.indexOf("#");
    const rawBase = hashIdx >= 0 ? href.slice(0, hashIdx) : href;
    const rawHash = hashIdx >= 0 ? href.slice(hashIdx) : "";
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawBase);
    } catch {
      if (isFileScheme) a.removeAttribute("href");
      return;
    }
    const ref = parseFileRef(decoded + rawHash, { inLink: true });
    if (ref) markRef(a, ref);
    else if (isFileScheme) a.removeAttribute("href");
  });
  return el;
}

// 押すと Neovim で開ける印を付ける(場所は data 属性に持たせる)
function markRef(el: HTMLElement, ref: FileRef) {
  el.classList.add("fileref");
  el.dataset.path = ref.path;
  if (ref.line) el.dataset.line = String(ref.line);
  if (ref.col) el.dataset.col = String(ref.col);
  el.title = "Neovim で開く";
}

const refOf = (el: HTMLElement) => ({
  path: el.dataset.path!,
  line: el.dataset.line ? Number(el.dataset.line) : undefined,
  col: el.dataset.col ? Number(el.dataset.col) : undefined,
});

// Neovimのレジスタへコピーするボタン。押したことが分かるよう、少しの間だけ表示を変える。
function copyButton(getText: () => string): HTMLButtonElement {
  const button = document.createElement("button");
  button.className = "copy";
  button.title = "Neovim のレジスタへコピー";
  button.textContent = "コピー";
  button.addEventListener("click", () => {
    notify({ event: "copy", text: getText() });
    button.textContent = "✓ コピーしました";
    setTimeout(() => { button.textContent = "コピー"; }, 1500);
  });
  return button;
}

type Rendered = { key: string; el: HTMLElement; diagram?: Diagram };

function renderText(tab: Tab, i: number, el: HTMLElement, item: Extract<Item, { kind: "text" }>) {
  const blocks = splitBlocks(item.text, item.streaming);
  const prev = tab.rendered.get(i) ?? [];
  const next: Rendered[] = [];
  blocks.forEach((block, j) => {
    // 図は書きかけから完成まで同じ部品を使い続ける(作り直すと、描けていた途中経過が一瞬消える)
    const key = block.kind === "mermaid" ? "mermaid" : "markdown:" + block.raw;
    let entry = prev[j];
    if (entry?.key !== key) {
      const d = block.kind === "mermaid" ? diagram() : undefined;
      const child = d ? d.el : markdownEl(block as Extract<Block, { kind: "markdown" }>, blocks.links);
      if (entry) entry.el.replaceWith(child); else el.appendChild(child);
      entry = { key, el: child, diagram: d };
    }
    if (block.kind === "mermaid") entry.diagram!.update(block);
    next.push(entry);
  });
  for (let j = blocks.length; j < prev.length; j++) prev[j].el.remove();
  tab.rendered.set(i, next);
}


// サブエージェントは長く動くことがある。中で何をしているかを見せて、止まっていないと分かるようにする。
function renderSubagent(tabId: string, el: HTMLElement, item: Extract<Item, { kind: "tool" }>) {
  const view = subagentView(item.children ?? [], item.progress);
  const box = document.createElement("div");
  box.className = "children";
  if (view.more) {
    const more = document.createElement("div");
    more.className = "more";
    more.textContent = `ほか ${view.more} 件`;
    more.addEventListener("click", (e) => {
      e.stopPropagation();
      notify({ event: "subagent_open", tab: tabId, tool: item.id });
    });
    box.appendChild(more);
  }
  for (const r of view.rows) {
    const row = document.createElement("div");
    // .error は会話のエラー表示の枠が当たるので、状態には別の名前を使う
    row.className = `child is-${r.status}`;
    row.innerHTML = `<span class="mark"></span><span class="name"></span><span class="summary"></span>`;
    row.querySelector(".mark")!.textContent = r.mark;
    row.querySelector(".name")!.textContent = r.name;
    row.querySelector(".summary")!.textContent = r.summary;
    box.appendChild(row);
  }
  // 終わった後の経過時間は、もう進まないので出さない
  if (view.footer && item.status === "running") {
    const foot = document.createElement("div");
    foot.className = "progress";
    foot.textContent = view.footer;
    box.appendChild(foot);
  }
  if (box.childElementCount) el.appendChild(box);
}

// 書き換えた内容を、行番号付きの差分で出す。+/- の印は CSS で付ける(コピーや検索で拾わないように)。
function renderDiff(el: HTMLElement, item: Extract<Item, { kind: "tool" }>) {
  const diff = item.diff!;
  el.dataset.tool = item.id;
  const stat = document.createElement("span");
  stat.className = "stat";
  stat.innerHTML = `<span class="added"></span><span class="removed"></span>`;
  stat.querySelector(".added")!.textContent = diff.added ? `+${diff.added}` : "";
  stat.querySelector(".removed")!.textContent = diff.removed ? `${diff.added ? " " : ""}-${diff.removed}` : "";
  el.querySelector(".head")!.appendChild(stat);
  const box = document.createElement("div");
  box.className = "diff";
  const KIND = { "+": "add", "-": "del", " ": "ctx", gap: "gap" } as const;
  for (const row of diff.rows) {
    const r = document.createElement("div");
    r.className = `row ${KIND[row.sign]}`;
    r.innerHTML = `<span class="ln"></span><span class="code"></span>`;
    if (row.sign !== "gap") {
      r.querySelector(".ln")!.textContent = String(row.line);
      r.querySelector(".code")!.textContent = row.text;
    }
    box.appendChild(r);
  }
  if (diff.hidden) {
    const more = document.createElement("div");
    more.className = "hidden";
    more.textContent = `… 残り ${diff.hidden} 行 · gd で全体を Neovim で見る`;
    box.appendChild(more);
  }
  el.appendChild(box);
}

function renderTool(tabId: string, el: HTMLElement, item: Extract<Item, { kind: "tool" }>) {
  const isSubagent = Boolean(item.subagent || item.name === "Agent" || item.name === "Task" || item.children?.length || item.progress);
  el.className = `item tool ${item.status}${isSubagent ? " subagent" : ""}`;
  delete el.dataset.subagent;
  delete el.dataset.tool;
  el.innerHTML = `<div class="head"><span class="mark"></span><span class="name"></span><span class="summary"></span></div>`;
  el.querySelector(".mark")!.textContent = item.status === "done" ? "✓" : item.status === "error" ? "✗" : "…";
  el.querySelector(".name")!.textContent = item.name;
  const summary = el.querySelector<HTMLElement>(".summary")!;
  summary.textContent = toolSummary(item.name, item.input);
  if (typeof item.input?.file_path === "string") markRef(summary, { path: item.input.file_path });
  if (isSubagent && !tabId.startsWith("sub:")) {
    el.dataset.subagent = item.id;
    const btn = document.createElement("button");
    btn.className = "subagent-open";
    btn.type = "button";
    btn.title = "サブエージェントのセッションを見る (gs)";
    btn.textContent = "セッション ↗";
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      notify({ event: "subagent_open", tab: tabId, tool: item.id });
    });
    el.querySelector(".head")!.appendChild(btn);
  }
  if (item.children?.length || item.progress) renderSubagent(tabId, el, item);
  if (item.diff) renderDiff(el, item);
  if (item.result && item.status === "error") {
    const r = document.createElement("div");
    r.className = "result";
    r.textContent = item.result.slice(0, 600);
    el.appendChild(r);
  }
}

const RESOLVED = { allowed: "✓ 許可しました", always: "✓ 今後も許可しました", denied: "✗ 拒否しました", cancelled: "— 取り下げられました" } as const;

// ---- 会話の中の検索 ----
// 一致した所は CSS の Highlight で色を付ける(文書を書き換えないので、描画中の発言や図を壊さない)
let searching: { query: string; ranges: Range[]; current: number } | null = null;

function searchRanges(query: string): Range[] {
  const root = tabs.get(activeTab)?.root;
  if (!root) return [];
  const nodes: Text[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    // 図の中の文字やボタンのラベルは、位置へ移っても読めないので探さない
    acceptNode: (n) => (n.parentElement?.closest("svg, .copy, .expand, .subagent-open") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  for (let n = walker.nextNode(); n; n = walker.nextNode()) nodes.push(n as Text);
  return findMatches(nodes.map((n) => n.data), query).map((m) => {
    const r = document.createRange();
    r.setStart(nodes[m.node], m.start);
    r.setEnd(nodes[m.node], m.end);
    return r;
  });
}

function showSearch() {
  const all = (CSS as any).highlights;
  if (!all) return { count: 0, index: 0 };
  if (!searching || !searching.ranges.length) {
    all.delete("emakicc-search");
    all.delete("emakicc-search-current");
    return { count: 0, index: 0 };
  }
  const { ranges, current } = searching;
  all.set("emakicc-search", new (window as any).Highlight(...ranges));
  all.set("emakicc-search-current", new (window as any).Highlight(ranges[current]));
  const rect = ranges[current].getBoundingClientRect();
  window.scrollTo(0, window.scrollY + rect.top - window.innerHeight / 2);
  vim.syncToRange(ranges[current]);
  return { count: ranges.length, index: current + 1 };
}

function search(query: string) {
  viewer.close();
  const ranges = searchRanges(query);
  const tops = ranges.map((r) => r.getBoundingClientRect().top + window.scrollY);
  searching = { query, ranges, current: firstIndex(tops, window.scrollY) };
  return showSearch();
}

// 応答が流れている間に文字が増えることがあるので、移るたびに探し直す
function searchNext(dir: 1 | -1) {
  if (!searching) return { count: 0, index: 0 };
  const ranges = searchRanges(searching.query);
  searching = { query: searching.query, ranges, current: step(ranges.length, Math.min(searching.current, ranges.length - 1), dir) };
  return showSearch();
}

function clearSearch() {
  searching = null;
  showSearch();
}

// やることリストは会話の流れとは別に、画面の下に固定して出す(長い応答の途中でも進み具合が見える)
function renderTasks() {
  const el = document.getElementById("tasks")!;
  const { visible, title, rows } = taskPanel(tabs.get(activeTab)?.tasks ?? []);
  const stick = atBottom();
  el.hidden = !visible;
  el.replaceChildren();
  if (visible) {
    const head = document.createElement("div");
    head.className = "title";
    head.textContent = title;
    const list = document.createElement("ul");
    for (const r of rows) {
      const li = document.createElement("li");
      li.className = r.status;
      li.textContent = r.text;
      list.appendChild(li);
    }
    el.append(head, list);
  }
  // 固定した欄が会話の末尾を隠さないよう、その高さだけ下に余白を空ける
  document.body.style.paddingBottom = visible ? `${el.offsetHeight + 8}px` : "";
  if (stick) toBottom();
  vim.scheduleRender();
}

// ツールの許可の確認。答えを待つ間はボタン付きのカード、答えた後は1行の記録にする。
function renderPermission(tabId: string, el: HTMLElement, item: Extract<Item, { kind: "permission" }>) {
  if (item.status !== "pending") {
    el.className = `item permission resolved ${item.status}`;
    el.innerHTML = `<span class="name"></span><span class="note"></span>`;
    el.querySelector(".name")!.textContent = item.tool;
    el.querySelector(".note")!.textContent = RESOLVED[item.status];
    return;
  }
  el.className = "item permission pending";
  el.innerHTML = `<div class="head"><span class="name"></span><span class="ask">の実行を許可しますか?</span></div>
    <div class="detail"></div>
    <div class="buttons"><button data-decision="allow" class="primary">許可 <kbd>y</kbd></button><button data-decision="always" class="always"></button><button data-decision="deny">拒否 <kbd>n</kbd></button></div>`;
  el.querySelector(".name")!.textContent = item.tool;
  const detail = permissionDetail(item.tool, item.input);
  const box = el.querySelector<HTMLElement>(".detail")!;
  if (detail.title) {
    const t = document.createElement("div");
    t.className = "path";
    t.textContent = detail.title;
    if (detail.path) markRef(t, { path: detail.path });
    box.appendChild(t);
  }
  for (const row of detail.rows) {
    const r = document.createElement("div");
    r.className = "row" + (row.sign === "+" ? " add" : row.sign === "-" ? " del" : "");
    r.textContent = (row.sign === " " ? "" : row.sign + " ") + row.text;
    box.appendChild(r);
  }
  box.hidden = !detail.title && !detail.rows.length;
  const always = el.querySelector<HTMLButtonElement>(".always")!;
  if (item.always) always.innerHTML = `<span></span> <kbd>a</kbd>`;
  if (item.always) always.querySelector("span")!.textContent = item.always;
  else always.remove();
  el.querySelectorAll<HTMLButtonElement>("button").forEach((b) =>
    b.addEventListener("click", () => notify({ event: "permission", tab: tabId, id: item.id, decision: b.dataset.decision })),
  );
}

// ページからホスト(そしてNeovim)へ知らせる。分割ウィンドウを広げるなど、ページの外の動作に使う。
const notify = (message: unknown) => (window as any).emakiccNotify?.(JSON.stringify(message));
const viewer = createViewer((open) => notify({ event: "viewer", open }));

const subagentBar = document.getElementById("subagent-bar")!;
let subagentBarTab: string | null = null;
subagentBar.querySelector(".back")!.addEventListener("click", () => {
  notify({ event: "subagent_close", tab: subagentBarTab });
});

type SubagentBarMeta = { tab: string; tool: string; title: string; subagentType: string | null; status: "running" | "done" | "error"; toolCount: number };

function updateSubagentBar(meta: SubagentBarMeta | null) {
  if (!meta) {
    subagentBar.hidden = true;
    subagentBarTab = null;
    return;
  }
  subagentBarTab = meta.tab;
  subagentBar.querySelector(".title")!.textContent = meta.title || "Subagent";
  const typeEl = subagentBar.querySelector<HTMLElement>(".type")!;
  if (meta.subagentType) {
    typeEl.textContent = meta.subagentType;
    typeEl.hidden = false;
  } else {
    typeEl.hidden = true;
  }
  const metaEl = subagentBar.querySelector<HTMLElement>(".meta")!;
  const statusLabel = meta.status === "running" ? "実行中…" : meta.status === "error" ? "エラー" : "完了";
  metaEl.className = `meta is-${meta.status}`;
  metaEl.textContent = meta.toolCount > 0 ? `${statusLabel} · ツール ${meta.toolCount} 回` : statusLabel;
}

// ファイルの場所は Neovim で開く。リンクは、ここで開くとこのページが別のページに変わってしまうので、
// ページはそのままにして、Webのリンクだけを Neovim 経由でブラウザに開かせる。
chat.addEventListener("click", (e) => {
  // 文字を選ぶためのドラッグが、たまたまリンクの上で終わっただけのときは開かない
  if (selectedText()) return;
  const target = e.target as HTMLElement;
  const ref = target.closest<HTMLElement>(".fileref");
  const link = target.closest<HTMLAnchorElement>("a");
  if (link) e.preventDefault();
  if (ref) notify({ event: "open", ...refOf(ref) });
  else if (link && /^https?:\/\//i.test(link.href)) notify({ event: "link", url: link.href });
});

// 会話は画像なので、端末の範囲選択では文字を取れない。ページで選んだ文字を、離したときに Neovim のレジスタへ送る
// (端末の「選んだらコピー」と同じ使い方)。
function selectedText(): string {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || !chat.contains(selection.anchorNode)) return "";
  return selection.toString();
}

document.addEventListener("mouseup", () => {
  const text = selectedText();
  if (text.trim()) notify({ event: "copy", text, charwise: true });
});

// ---- キーで開くための目印(Vimium のように、見えている場所に1文字ずつ重ねる) ----
const HINT_KEYS = "sdweutpcmvbx";
let hintLayer: HTMLElement | null = null;

function ensureHintLayer(): HTMLElement {
  if (!hintLayer) {
    hintLayer = document.createElement("div");
    hintLayer.id = "hints";
    document.body.appendChild(hintLayer);
  }
  return hintLayer;
}

function clearHints() {
  hintLayer?.replaceChildren();
}

const vim = createVimController({
  chat,
  getTabRoot: () => tabOf(activeTab).root,
  getActiveTabId: () => activeTab,
  isViewerOpen: () => viewer.isOpen(),
  getPalette: () => palette,
  ensureHintLayer,
  clearHints,
  notify,
});

// 表示中の会話の、いま画面に見えているファイルの場所に目印を重ね、(目印, 場所)の一覧を返す
function showHints(): (FileRef & { label: string })[] {
  clearHints();
  // 拡大ビューアが会話を覆っている間は、どの場所も見えていない
  if (viewer.isOpen()) return [];
  const layer = ensureHintLayer();
  const found: (FileRef & { label: string })[] = [];
  for (const el of tabOf(activeTab).root.querySelectorAll<HTMLElement>(".fileref")) {
    if (found.length >= HINT_KEYS.length) break;
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.bottom <= 0 || r.top >= window.innerHeight) continue;
    const label = HINT_KEYS[found.length];
    const badge = document.createElement("span");
    badge.className = "hint";
    badge.textContent = label;
    layer.appendChild(badge);
    const bw = badge.offsetWidth || Math.round(14 * currentZoom);
    const bh = badge.offsetHeight || Math.round(18 * currentZoom);
    // 場所の文字に被らないよう、少し左(行頭なら左端)の、行の中央に置く
    badge.style.left = `${Math.max(0, r.left - bw - 5)}px`;
    badge.style.top = `${Math.max(0, r.top + r.height / 2 - bh / 2)}px`;
    found.push({ label, ...refOf(el) });
  }
  return found;
}

// 表示中の会話のうち、画面の中央にいちばん近い要素(キー操作の対象)。裏に隠れている会話は対象にしない。
function nearest<T extends Element>(selector: string): T | null {
  const mid = window.innerHeight / 2;
  let best: T | null = null, bestDistance = Infinity;
  tabOf(activeTab).root.querySelectorAll<T>(selector).forEach((el) => {
    const r = el.getBoundingClientRect();
    const distance = r.top <= mid && r.bottom >= mid ? 0 : Math.min(Math.abs(r.top - mid), Math.abs(r.bottom - mid));
    if (distance < bestDistance) { best = el; bestDistance = distance; }
  });
  return best;
}

// 拡大するときの対象の図(Vim カーソルが図の上にあればそれを優先する)
const nearestDiagram = () => vim.cursorDiagram() ?? nearest<SVGSVGElement>(".diagram-box.drawn .diagram > svg");

// コピーするときの対象のコードブロックの中身(Vim カーソルがコードや図の上にあればそれを優先する)
function nearestCode(): string | null {
  const fromCursor = vim.cursorCode();
  if (fromCursor !== null) return fromCursor;
  const el = nearest<HTMLElement>(".codebox, .diagram-box[data-source]");
  if (!el) return null;
  return el.dataset.source ?? codeText(el.querySelector("pre")?.textContent ?? "");
}

let busyTimer: any;

// 表示中の会話の状態(考え中・出力中・ツール実行中)と経過秒数を出す
function showBusy() {
  const t = tabOf(activeTab);
  document.body.classList.toggle("busy", t.busy);
  document.getElementById("empty")!.hidden = t.els.length > 0 || !subagentBar.hidden;
  if (!t.busy) return;
  const a = t.activity;
  const label = a === "thinking" ? "考え中" : a === "writing" ? "出力中" : a === "permission" ? "許可待ち" : a?.startsWith("tool:") ? `${a.slice(5)} を実行中` : "応答待ち";
  document.getElementById("busy")!.textContent = `${label}… ${Math.floor((performance.now() - t.busySince) / 1000)}秒`;
}

function fileUrl(path: string): string {
  const encoded = path.split("/").map((seg) => encodeURIComponent(seg)).join("/");
  return `file://${encoded.startsWith("/") ? encoded : "/" + encoded}`;
}

function renderLinesInto(el: HTMLElement, text: string) {
  el.replaceChildren();
  const lines = text.split("\n");
  lines.forEach((line, idx) => {
    if (idx > 0) el.appendChild(document.createTextNode("\n"));
    const span = document.createElement("span");
    span.dataset.vline = "1";
    span.textContent = line;
    el.appendChild(span);
  });
}

function renderUser(el: HTMLElement, item: Extract<Item, { kind: "user" }>) {
  el.className = "item user";
  if (!item.images?.length) {
    renderLinesInto(el, item.text);
    return;
  }
  el.replaceChildren();
  const gallery = document.createElement("div");
  gallery.className = "attachments";
  for (const img of item.images) {
    const figure = document.createElement("figure");
    figure.className = "attachment";
    const image = document.createElement("img");
    image.src = fileUrl(img.path);
    image.alt = img.name;
    figure.appendChild(image);
    const caption = document.createElement("figcaption");
    caption.textContent = img.name;
    figure.appendChild(caption);
    gallery.appendChild(figure);
  }
  el.appendChild(gallery);
  if (item.text) {
    const body = document.createElement("div");
    body.className = "user-text";
    renderLinesInto(body, item.text);
    el.appendChild(body);
  }
}

const emakicc = {
  ready: Promise.resolve(),
  metrics,
  // タブを省いた呼び出し(emakicc.set(0, item))は、表示中の会話に対するものとして扱う
  set(a: string | number, b: number | Item, c?: Item) {
    const [id, i, item] = typeof a === "string" ? [a, b as number, c as Item] : [activeTab, a, b as Item];
    const t0 = performance.now();
    emakicc.apply(id, i, item);
    metrics.setMs.push(Math.round((performance.now() - t0) * 10) / 10);
  },
  apply(id: string, i: number, item: Item) {
    const tab = tabOf(id);
    tab.items[i] = item;
    const visible = id === activeTab;
    const stick = visible && atBottom();
    while (tab.els.length <= i) {
      const el = document.createElement("div");
      el.className = "item";
      tab.root.appendChild(el);
      tab.els.push(el);
    }
    const el = tab.els[i];
    if (item.kind === "user") renderUser(el, item);
    else if (item.kind === "text") { el.className = "item text"; renderText(tab, i, el, item); }
    else if (item.kind === "tool") renderTool(id, el, item);
    else if (item.kind === "permission") renderPermission(id, el, item);
    else if (item.kind === "notice") { el.className = "item notice"; el.textContent = item.text; }
    else { el.className = "item error"; el.textContent = item.text; }
    if (!visible) return;
    document.getElementById("empty")!.hidden = true;
    const follow = stick || item.kind === "user";
    if (follow) toBottom();
    vim.onDomChange(follow);
  },
  // 会話の末尾の発言を消して、length 件にする(送った質問を取り戻したとき)
  trim(id: string, length: number) {
    const tab = tabOf(id);
    for (const el of tab.els.splice(length)) el.remove();
    tab.items.length = Math.min(tab.items.length, length);
    for (const i of [...tab.rendered.keys()]) if (i >= length) tab.rendered.delete(i);
    if (id === activeTab) {
      showBusy();
      vim.onDomChange(false);
    }
  },
  status(a: string | { busy: boolean; activity?: string | null }, b?: { busy: boolean; activity?: string | null }) {
    const [id, s] = typeof a === "string" ? [a, b!] : [activeTab, a];
    const tab = tabOf(id);
    const stick = id === activeTab && atBottom();
    if (s.busy && !tab.busy) tab.busySince = performance.now();
    tab.busy = s.busy;
    tab.activity = s.activity ?? null;
    if (id !== activeTab) return;
    // 最初の文字が届くまで数十秒かかることがある。止まって見えないよう、1秒に1回だけ経過秒数を描き直す。
    clearInterval(busyTimer);
    showBusy();
    if (tab.busy) busyTimer = setInterval(showBusy, 1000);
    if (stick) toBottom();
  },
  // 表示する会話を切り替える。離れる会話のスクロール位置を覚えておき、戻ったときに同じ場所から読めるようにする。
  show(id: string) {
    if (id === activeTab && tabs.has(id)) return;
    const from = tabs.get(activeTab);
    if (from) { from.scrollY = window.scrollY; from.stick = atBottom(); from.root.hidden = true; }
    viewer.close();
    activeTab = id;
    const to = tabOf(id);
    to.root.hidden = false;
    clearInterval(busyTimer);
    showBusy();
    if (to.busy) busyTimer = setInterval(showBusy, 1000);
    clearSearch();
    renderTasks();
    if (to.stick) toBottom(); else window.scrollTo(0, to.scrollY);
    vim.onTabSwitch();
  },
  openSubagent(viewId: string, meta: SubagentBarMeta | null) {
    updateSubagentBar(meta);
    subagentBar.hidden = !meta;
    emakicc.show(viewId);
    // 初回表示で先頭から読みやすいよう、まだスクロール位置を触っていない完了済みサブエージェントは先頭に置く
    const t = tabOf(viewId);
    if (!t.busy && t.scrollY === 0) vim.gotoTop();
  },
  closeSubagent(parentTabId: string) {
    subagentBar.hidden = true;
    subagentBarTab = null;
    emakicc.show(parentTabId);
  },
  updateSubagentBar,
  isSubagentOpen: () => !subagentBar.hidden,
  tasks(id: string, list: Task[]) {
    tabOf(id).tasks = list;
    if (id === activeTab) renderTasks();
  },
  drop(id: string) {
    tabs.get(id)?.root.remove();
    tabs.delete(id);
    const prefix = `sub:${id}:`;
    for (const key of [...tabs.keys()]) {
      if (key.startsWith(prefix)) {
        tabs.get(key)?.root.remove();
        tabs.delete(key);
      }
    }
    vim.dropTab(id);
  },
  // 今の見た目が画面に描き終わるのを待つ。描き直す前に画面の取り出しを始めると、最初のコマが古い見た目になる。
  // 2回目のフレームの頃には、1回目で変えた見た目が画面に反映されている。フレームが来ない場合に備えて上限も置く。
  painted(): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, 500);
      requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(timer); resolve(); }));
    });
  },
  // Neovimのカラースキームに合わせる。図は色を埋め込んだ画像なので、描き直さないと古い色のまま残る。
  theme(input: unknown) {
    const next = mergePalette(palette, input);
    if (!next) return;
    palette = next;
    const style = document.documentElement.style;
    for (const [name, value] of Object.entries(cssVariables(palette))) style.setProperty(name, value);
    configureMermaid(palette, currentZoom);
    svgCache.clear();
    // 拡大ビューアは図の複製を持っている。古い色の図を残さないよう閉じる。
    viewer.close();
    for (const d of diagrams) {
      if (d.el.isConnected) d.redraw(); else diagrams.delete(d);
    }
    vim.scheduleRender();
  },
  // 端末の文字サイズ変更(<Cmd+> / <Cmd->)に合わせて、ページ全体の文字・余白(rem)と図の字の大きさを連動させる
  setZoom(input: unknown) {
    const num = Number(input);
    const next = Math.max(0.5, Math.min(4, Number.isFinite(num) && num > 0 ? num : 1));
    if (Math.abs(next - currentZoom) < 0.001) return currentZoom;
    currentZoom = next;
    document.documentElement.style.fontSize = `${Math.round(14 * currentZoom * 100) / 100}px`;
    configureMermaid(palette, currentZoom);
    svgCache.clear();
    for (const d of diagrams) {
      if (d.el.isConnected) d.redraw(); else diagrams.delete(d);
    }
    renderTasks();
    vim.scheduleRender();
    return currentZoom;
  },
  zoomLevel: () => currentZoom,
  // 拡大ビューアを開いている間は、スクロールの操作を図の移動として扱う
  scrollBy(dy: number) { viewer.isOpen() ? viewer.panBy(0, -dy) : window.scrollBy(0, dy); },
  panX(dx: number) { viewer.isOpen() ? viewer.panBy(-dx, 0) : window.scrollBy(dx, 0); },
  scrollTo(y: number) { if (!viewer.isOpen()) window.scrollTo(0, y); },
  bottom() { if (!viewer.isOpen()) toBottom(); },
  wheel(dx: number, dy: number, x: number, y: number, ctrl: boolean) {
    if (viewer.isOpen()) viewer.wheel(dx, dy, x, y, ctrl);
    else if (!ctrl) window.scrollBy(dx, dy);
  },
  zoom(factor: number) { if (viewer.isOpen()) viewer.zoom(factor); },
  fitView() { if (viewer.isOpen()) viewer.fit(); },
  toggleViewer() {
    if (viewer.close()) return false;
    const svg = nearestDiagram();
    if (svg) viewer.open(svg);
    return viewer.isOpen();
  },
  closeViewer: () => viewer.close(),
  fileRefs: showHints,
  clearHints,
  search,
  searchNext,
  clearSearch,
  vim,
  setLineNumbers: (enabled: boolean) => vim.setLineNumbers(enabled),
  // 画面の中央にいちばん近いコードブロック(mermaidの図なら、その元の記述)。キー操作でのコピーの対象。
  codeBlock(): string | null { return nearestCode(); },
  // Neovim の差分表示で開く編集(ツールのID)
  nearestDiff(): string | null { return nearest<HTMLElement>(".item.tool[data-tool]")?.dataset.tool ?? null; },
  // 画面の中央にいちばん近いサブエージェント(親ツールのID)
  nearestSubagent(): string | null { return nearest<HTMLElement>(".item.tool[data-subagent]")?.dataset.subagent ?? null; },
  // 最後の質問に対する、Claudeの応答(markdownのまま)
  lastResponse(): string | null { return lastResponse(tabOf(activeTab).items); },
  viewerState: () => viewer.state(),
  maxScroll() { return document.documentElement.scrollHeight - window.innerHeight; },
};
(window as any).emakicc = emakicc;
window.addEventListener("resize", () => vim.scheduleRender());
metrics.loadMs = Math.round(performance.now());
