// 会話画面。ホストから発言を1件ずつ受け取り(wp.set)、markdown・コード・mermaidを描く。
import { marked } from "marked";
import hljs from "highlight.js/lib/common";
import mermaid from "mermaid";
import DOMPurify from "dompurify";
import { splitBlocks, type Block } from "./blocks";
import type { Item } from "../host/conversation";

// モデルの出力をそのままHTMLにするので、スクリプトを実行できる要素は通さない
mermaid.initialize({ startOnLoad: false, theme: "dark", securityLevel: "strict", fontFamily: "-apple-system, 'Hiragino Sans', sans-serif" });

const chat = document.getElementById("chat")!;
const els: HTMLElement[] = [];
const rendered = new Map<number, { key: string; el: HTMLElement }[]>();
const svgCache = new Map<string, string>();
let diagramSeq = 0;

const atBottom = () => window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 40;
const toBottom = () => window.scrollTo(0, document.documentElement.scrollHeight);

function diagramEl(block: Extract<Block, { kind: "mermaid" }>): HTMLElement {
  const el = document.createElement("div");
  el.className = "diagram";
  const showSource = (cls: string, note: string) => {
    el.className = `diagram ${cls}`;
    el.innerHTML = `<div class="note"></div><pre><code></code></pre>`;
    el.querySelector(".note")!.textContent = note;
    el.querySelector("code")!.textContent = block.code;
  };
  if (!block.complete) { showSource("pending", "図を受信中…"); return el; }
  const cached = svgCache.get(block.code);
  if (cached) { el.innerHTML = cached; return el; }
  showSource("pending", "図を描画中…");
  (async () => {
    const stick = atBottom();
    try {
      await mermaid.parse(block.code);
      const { svg } = await mermaid.render(`wp-diagram-${diagramSeq++}`, block.code);
      svgCache.set(block.code, svg);
      el.className = "diagram";
      el.innerHTML = svg;
    } catch (e: any) {
      showSource("failed", "図を描けませんでした: " + String(e?.message ?? e).split("\n")[0]);
    }
    if (stick) toBottom();
  })();
  return el;
}

function markdownEl(block: Extract<Block, { kind: "markdown" }>, links: unknown): HTMLElement {
  const el = document.createElement("div");
  const html = marked.parser(Object.assign([block.token], { links }) as any);
  el.innerHTML = DOMPurify.sanitize(html);
  el.querySelectorAll("pre code").forEach((c) => hljs.highlightElement(c as HTMLElement));
  return el;
}

function renderText(i: number, el: HTMLElement, item: Extract<Item, { kind: "text" }>) {
  const blocks = splitBlocks(item.text, item.streaming);
  const prev = rendered.get(i) ?? [];
  const next: { key: string; el: HTMLElement }[] = [];
  blocks.forEach((block, j) => {
    const key = block.kind + ":" + (block.kind === "mermaid" ? block.complete : "") + ":" + block.raw;
    if (prev[j]?.key === key) { next.push(prev[j]); return; }
    const child = block.kind === "mermaid" ? diagramEl(block) : markdownEl(block, blocks.links);
    if (prev[j]) prev[j].el.replaceWith(child); else el.appendChild(child);
    next.push({ key, el: child });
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

const wp = {
  ready: Promise.resolve(),
  set(i: number, item: Item) {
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
  status(s: { busy: boolean }) {
    const stick = atBottom();
    document.body.classList.toggle("busy", s.busy);
    if (stick) toBottom();
  },
  scrollBy(dy: number) { window.scrollBy(0, dy); },
  scrollTo(y: number) { window.scrollTo(0, y); },
  bottom: toBottom,
  maxScroll() { return document.documentElement.scrollHeight - window.innerHeight; },
};
(window as any).wp = wp;
