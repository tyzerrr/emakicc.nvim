// 会話画面。ホストから発言を1件ずつ受け取り(wp.set)、markdown・コード・mermaidを描く。
import { marked } from "marked";
import hljs from "highlight.js/lib/common";
import mermaid from "mermaid";
import DOMPurify from "dompurify";
import { splitBlocks, type Block } from "./blocks";
import { createViewer } from "./viewer-ui";
import type { Item } from "../host/conversation";

// モデルの出力をそのままHTMLにするので、スクリプトを実行できる要素は通さない
mermaid.initialize({ startOnLoad: false, theme: "dark", securityLevel: "strict", fontFamily: "-apple-system, 'Hiragino Sans', sans-serif" });

const chat = document.getElementById("chat")!;
const els: HTMLElement[] = [];
const rendered = new Map<number, Rendered[]>();
const svgCache = new Map<string, string>();
let diagramSeq = 0;

// 計測用: ページの中でかかった時間
const metrics = { loadMs: 0, setMs: [] as number[], mermaid: [] as { chars: number; ms: number; complete: boolean }[] };

const atBottom = () => window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 40;
const toBottom = () => window.scrollTo(0, document.documentElement.scrollHeight);

type Diagram = { el: HTMLElement; update(block: Extract<Block, { kind: "mermaid" }>): void };

// 図を1つ描く部品。書きかけの間も、書き終わった行までを途中経過として描き直していく。
// 描き直しは数十msかかるので、溜まった分は捨てて最新の内容だけを描く。
function diagram(): Diagram {
  // 図そのものは描き直しのたびに入れ替わるので、拡大ボタンは入れ替わらない外側に置く
  const outer = document.createElement("div");
  outer.className = "diagram-box";
  outer.innerHTML = `<div class="diagram pending"></div><button class="expand" title="拡大して見る">⤢ 拡大</button>`;
  const el = outer.querySelector<HTMLElement>(".diagram")!;
  const openViewer = () => { const svg = el.querySelector("svg"); if (svg) viewer.open(svg); };
  outer.querySelector(".expand")!.addEventListener("click", openViewer);
  el.addEventListener("dblclick", openViewer);
  let drawn = false;
  let busy = false;
  let next: Extract<Block, { kind: "mermaid" }> | null = null;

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
      const id = `wp-diagram-${diagramSeq++}`;
      try {
        await mermaid.parse(source);
        const { svg } = await mermaid.render(id, source);
        metrics.mermaid.push({ chars: source.length, ms: Math.round(performance.now() - t0), complete });
        svgCache.set(code, svg);
        return svg;
      } catch (e) {
        lastError = e;
        document.getElementById("d" + id)?.remove();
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
      } catch (e: any) {
        // 途中経過が描けないのは普通のこと(行の途中など)。直前の図を残し、完成版が描けないときだけ知らせる。
        if (block.complete) showSource("failed", "図を描けませんでした: " + String(e?.message ?? e).split("\n")[0], block.code);
        else if (!drawn) showSource("pending", "図を受信中…", block.code);
      }
    }
    busy = false;
  };

  return { el: outer, update(block) { next = block; run(); } };
}

function markdownEl(block: Extract<Block, { kind: "markdown" }>, links: unknown): HTMLElement {
  const el = document.createElement("div");
  const html = marked.parser(Object.assign([block.token], { links }) as any);
  el.innerHTML = DOMPurify.sanitize(html);
  el.querySelectorAll("pre code").forEach((c) => hljs.highlightElement(c as HTMLElement));
  return el;
}

type Rendered = { key: string; el: HTMLElement; diagram?: Diagram };

function renderText(i: number, el: HTMLElement, item: Extract<Item, { kind: "text" }>) {
  const blocks = splitBlocks(item.text, item.streaming);
  const prev = rendered.get(i) ?? [];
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
  rendered.set(i, next);
}

function toolSummary(item: Extract<Item, { kind: "tool" }>): string {
  const input = item.input ?? {};
  const v = input.command ?? input.file_path ?? input.pattern ?? input.path ?? input.url ?? input.query ?? input.description ?? input.prompt;
  return typeof v === "string" ? v : Object.keys(input).length ? JSON.stringify(input) : "";
}

function renderTool(el: HTMLElement, item: Extract<Item, { kind: "tool" }>) {
  el.className = `item tool ${item.status}`;
  el.innerHTML = `<div class="head"><span class="mark"></span><span class="name"></span><span class="summary"></span></div>`;
  el.querySelector(".mark")!.textContent = item.status === "done" ? "✓" : item.status === "error" ? "✗" : "…";
  el.querySelector(".name")!.textContent = item.name;
  el.querySelector(".summary")!.textContent = toolSummary(item);
  if (item.result && item.status === "error") {
    const r = document.createElement("div");
    r.className = "result";
    r.textContent = item.result.slice(0, 600);
    el.appendChild(r);
  }
}

// ページからホスト(そしてNeovim)へ知らせる。分割ウィンドウを広げるなど、ページの外の動作に使う。
const notify = (message: unknown) => (window as any).wpNotify?.(JSON.stringify(message));
const viewer = createViewer((open) => notify({ event: "viewer", open }));

// 画面の中央にいちばん近い図を返す(キー操作で拡大するときの対象)
function nearestDiagram(): SVGSVGElement | null {
  const mid = window.innerHeight / 2;
  let best: SVGSVGElement | null = null, bestDistance = Infinity;
  document.querySelectorAll<SVGSVGElement>(".diagram-box.drawn .diagram > svg").forEach((svg) => {
    const r = svg.getBoundingClientRect();
    const distance = r.top <= mid && r.bottom >= mid ? 0 : Math.min(Math.abs(r.top - mid), Math.abs(r.bottom - mid));
    if (distance < bestDistance) { best = svg; bestDistance = distance; }
  });
  return best;
}

let busyTimer: any;
let busySince = 0;
let activity: string | null = null;

function showBusy() {
  const label = activity === "thinking" ? "考え中" : activity === "writing" ? "出力中" : activity?.startsWith("tool:") ? `${activity.slice(5)} を実行中` : "応答待ち";
  document.getElementById("busy")!.textContent = `${label}… ${Math.floor((performance.now() - busySince) / 1000)}秒`;
}

const wp = {
  ready: Promise.resolve(),
  metrics,
  set(i: number, item: Item) {
    const t0 = performance.now();
    wp.apply(i, item);
    metrics.setMs.push(Math.round((performance.now() - t0) * 10) / 10);
  },
  apply(i: number, item: Item) {
    const stick = atBottom();
    document.getElementById("empty")?.remove();
    while (els.length <= i) {
      const el = document.createElement("div");
      el.className = "item";
      chat.appendChild(el);
      els.push(el);
    }
    const el = els[i];
    if (item.kind === "user") { el.className = "item user"; el.textContent = item.text; }
    else if (item.kind === "text") { el.className = "item text"; renderText(i, el, item); }
    else if (item.kind === "tool") renderTool(el, item);
    else { el.className = "item error"; el.textContent = item.text; }
    if (stick || item.kind === "user") toBottom();
  },
  status(s: { busy: boolean; activity?: string | null }) {
    const stick = atBottom();
    document.body.classList.toggle("busy", s.busy);
    // 最初の文字が届くまで数十秒かかることがある。止まって見えないよう、今の状態と経過秒数を出す(1秒に1回だけ描き直す)。
    if (s.busy && !busySince) busySince = performance.now();
    if (!s.busy) busySince = 0;
    activity = s.activity ?? null;
    clearInterval(busyTimer);
    if (s.busy) {
      showBusy();
      busyTimer = setInterval(showBusy, 1000);
    }
    if (stick) toBottom();
  },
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
  viewerState: () => viewer.state(),
  maxScroll() { return document.documentElement.scrollHeight - window.innerHeight; },
};
(window as any).wp = wp;
metrics.loadMs = Math.round(performance.now());
