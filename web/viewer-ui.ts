// 図の拡大ビューア。会話画面の上に重ねて開き、ドラッグ・スクロール・ボタン・キーで拡大縮小と移動ができる。
import { centerOn, fit, pan, visibleRect, wheelZoomFactor, zoomAt, zoomLimits, type Size, type View } from "./viewer";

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
    <div class="map"><div class="thumb"></div><div class="rect"></div></div>
    <div class="hint">ドラッグ / 2本指スクロール / hjkl で移動　i o / Ctrl+スクロール で拡大縮小　r で全体　q で閉じる</div>`;
  document.body.appendChild(root);
  const stage = root.querySelector<HTMLElement>(".stage")!;
  const pct = root.querySelector<HTMLElement>(".pct")!;
  const map = root.querySelector<HTMLElement>(".map")!;
  const thumb = root.querySelector<HTMLElement>(".thumb")!;
  const rect = root.querySelector<HTMLElement>(".rect")!;
  const MAP_WIDTH = 180, MAP_MAX_HEIGHT = 130;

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
    // 拡大すると今どこを見ているか分からなくなるので、全体図の上に見えている範囲を示す
    const r = visibleRect(view, content, stageSize());
    map.hidden = r.w >= 0.999 && r.h >= 0.999;
    rect.style.left = `${r.x * 100}%`;
    rect.style.top = `${r.y * 100}%`;
    rect.style.width = `${r.w * 100}%`;
    rect.style.height = `${r.h * 100}%`;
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
      const k = Math.min(MAP_WIDTH / content.w, MAP_MAX_HEIGHT / content.h);
      const small = svg.cloneNode(true) as SVGSVGElement;
      small.style.width = `${content.w * k}px`;
      small.style.height = `${content.h * k}px`;
      map.style.width = `${content.w * k}px`;
      map.style.height = `${content.h * k}px`;
      thumb.replaceChildren(small);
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
      if (ctrl) api.zoom(wheelZoomFactor(dy), x - r.left, y - r.top);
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

  // 全体図をクリック(またはなぞる)と、その位置へ移動する
  let mapDrag = false;
  const jump = (e: MouseEvent) => {
    const r = map.getBoundingClientRect();
    view = centerOn(view, content, stageSize(), (e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height);
    api.panBy(0, 0);
  };
  map.addEventListener("mousedown", (e) => { mapDrag = true; jump(e); e.preventDefault(); e.stopPropagation(); });
  window.addEventListener("mousemove", (e) => { if (mapDrag) jump(e); });
  window.addEventListener("mouseup", () => { mapDrag = false; });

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
