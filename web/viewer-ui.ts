// 図の拡大ビューア。会話画面の上に重ねて開き、ドラッグ・スクロール・ボタン・キーで拡大縮小と移動ができる。
import { fit, pan, zoomAt, zoomLimits, type Size, type View } from "./viewer";

const ZOOM_STEP = 1.25;

export function createViewer(onToggle: (open: boolean) => void) {
  const root = document.createElement("div");
  root.id = "viewer";
  root.hidden = true;
  root.innerHTML = `
    <div class="stage"></div>
    <div class="bar">
      <button data-act="out" title="縮小">−</button>
      <span class="pct">100%</span>
      <button data-act="in" title="拡大">＋</button>
      <button data-act="fit" title="全体を表示">全体</button>
      <button data-act="close" title="閉じる">✕</button>
    </div>
    <div class="hint">ドラッグ / 2本指スクロール / hjkl で移動　＋ − / Ctrl+スクロール で拡大縮小　0 で全体　q で閉じる</div>`;
  document.body.appendChild(root);
  const stage = root.querySelector<HTMLElement>(".stage")!;
  const pct = root.querySelector<HTMLElement>(".pct")!;

  let svg: SVGSVGElement | null = null;
  let content: Size = { w: 1, h: 1 };
  let view: View = { scale: 1, x: 0, y: 0 };

  const stageSize = (): Size => ({ w: stage.clientWidth, h: stage.clientHeight });

  function apply() {
    if (!svg) return;
    // 拡大は transform ではなく実寸の変更で行う(transform だと引き伸ばされてぼやけることがある)
    svg.style.width = `${content.w * view.scale}px`;
    svg.style.height = `${content.h * view.scale}px`;
    svg.style.transform = `translate(${view.x}px, ${view.y}px)`;
    pct.textContent = `${Math.round(view.scale * 100)}%`;
  }

  const api = {
    isOpen: () => !root.hidden,
    state: () => ({ open: !root.hidden, ...view, content, stage: stageSize() }),
    open(source: SVGSVGElement) {
      const box = source.viewBox.baseVal;
      content = box && box.width ? { w: box.width, h: box.height } : { w: source.clientWidth, h: source.clientHeight };
      svg = source.cloneNode(true) as SVGSVGElement;
      svg.removeAttribute("width");
      svg.removeAttribute("height");
      svg.style.maxWidth = "none";
      stage.replaceChildren(svg);
      const wasOpen = !root.hidden;
      root.hidden = false;
      document.body.classList.add("viewing");
      api.fit();
      if (!wasOpen) onToggle(true);
    },
    close() {
      if (root.hidden) return false;
      root.hidden = true;
      document.body.classList.remove("viewing");
      stage.replaceChildren();
      svg = null;
      onToggle(false);
      return true;
    },
    fit() { view = fit(content, stageSize()); apply(); },
    zoom(factor: number, px?: number, py?: number) {
      const s = stageSize();
      view = zoomAt(view, factor, px ?? s.w / 2, py ?? s.h / 2, zoomLimits(content, s));
      apply();
    },
    panBy(dx: number, dy: number) { view = pan(view, dx, dy, content, stageSize()); apply(); },
    wheel(dx: number, dy: number, x: number, y: number, ctrl: boolean) {
      const r = stage.getBoundingClientRect();
      if (ctrl) api.zoom(Math.exp(-dy / 240), x - r.left, y - r.top);
      else api.panBy(-dx, -dy);
    },
  };

  root.querySelector(".bar")!.addEventListener("click", (e) => {
    const act = (e.target as HTMLElement).closest("button")?.dataset.act;
    if (act === "in") api.zoom(ZOOM_STEP);
    else if (act === "out") api.zoom(1 / ZOOM_STEP);
    else if (act === "fit") api.fit();
    else if (act === "close") api.close();
  });

  let drag: { x: number; y: number } | null = null;
  stage.addEventListener("mousedown", (e) => { drag = { x: e.clientX, y: e.clientY }; e.preventDefault(); });
  window.addEventListener("mousemove", (e) => {
    if (!drag) return;
    api.panBy(e.clientX - drag.x, e.clientY - drag.y);
    drag = { x: e.clientX, y: e.clientY };
  });
  window.addEventListener("mouseup", () => { drag = null; });
  stage.addEventListener("dblclick", (e) => {
    const r = stage.getBoundingClientRect();
    api.zoom(ZOOM_STEP * ZOOM_STEP, e.clientX - r.left, e.clientY - r.top);
  });
  // 分割ウィンドウの大きさが変わったら、図を見失わないよう全体表示に戻す
  window.addEventListener("resize", () => { if (!root.hidden) api.fit(); });

  return api;
}
