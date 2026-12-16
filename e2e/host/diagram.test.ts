import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { CLEAN, killStrays, startHost, type Host } from "./harness";

afterAll(killStrays);

const VISIBLE = ".conv:not([hidden])";

describe("図の描画", () => {
  let h: Host;
  beforeAll(async () => { h = await startHost(); await h.open(); });
  afterAll(async () => { expect(await h.stop()).toEqual(CLEAN); });

  const count = (selector: string) => h.eval<number>(`document.querySelectorAll(${JSON.stringify(`${VISIBLE} ${selector}`)}).length`);

  test("mermaid のコードブロックは、前後の文章の間に図として描く", async () => {
    const tab = await h.tab();

    await h.ask(tab, "scenario:diagram");

    expect(await count(".diagram-box.drawn .diagram > svg")).toBe(1);
    expect(await h.eval(`document.querySelector("${VISIBLE} .diagram svg").textContent`)).toContain("ユーザー");
    const text = (await h.items())[1].text;
    expect(text.startsWith("認証の流れです。")).toBe(true);
    expect(text.endsWith("以上です。")).toBe(true);
    // 図のソースがそのまま文字で残っていない
    expect(await count("pre")).toBe(0);
  });

  test("図が描けたら、拡大ボタンを出す", async () => {
    const tab = await h.tab();

    await h.ask(tab, "scenario:flowchart");

    expect(await h.eval(`getComputedStyle(document.querySelector("${VISIBLE} .expand")).display`)).toBe("block");
  });

  test("受信の途中でも、届いた行までの図を描いて見せる", async () => {
    const tab = await h.tab();
    h.send({ type: "prompt", tab, text: "scenario:diagram delay:150" });

    await h.until(() => h.eval(`document.body.classList.contains("busy") && !!document.querySelector("${VISIBLE} .diagram > svg")`), "応答中に描かれた図");

    await h.idle(tab);
    expect(await count(".diagram-box.drawn .diagram > svg")).toBe(1);
    expect(await h.eval(`document.querySelector("${VISIBLE} .diagram svg").textContent`)).toContain("401");
  });

  test("まだ描ける行がないうちは、受信中であることとソースを出す", async () => {
    const tab = await h.tab();
    h.send({ type: "prompt", tab, text: "scenario:diagram delay:150" });

    await h.until(() => h.eval(`document.querySelector("${VISIBLE} .diagram.pending .note")?.textContent === "図を受信中…"`), "受信中の表示");

    await h.idle(tab);
    expect(await count(".diagram.pending")).toBe(0);
  });

  test("描けない図は、理由とソースを出し、拡大ボタンは出さない", async () => {
    const tab = await h.tab();

    await h.ask(tab, "scenario:broken-diagram");

    expect(await count(".diagram.failed")).toBe(1);
    expect(await h.eval(`document.querySelector("${VISIBLE} .diagram.failed .note").textContent`)).toContain("図を描けませんでした");
    expect(await h.eval(`document.querySelector("${VISIBLE} .diagram.failed code").textContent`)).toContain("これは図ではない");
    expect(await h.eval(`getComputedStyle(document.querySelector("${VISIBLE} .expand")).display`)).toBe("none");
  });

  test("描けなかった図の残骸(エラーの絵)をページに残さない", async () => {
    const tab = await h.tab();

    await h.ask(tab, "scenario:broken-diagram");

    expect(await h.eval(`[...document.body.children].map((el) => el.tagName + "#" + el.id)`)).toEqual(["DIV#subagent-bar", "DIV#tasks", "DIV#empty", "DIV#chat", "DIV#busy", "DIV#sketch", "SCRIPT#", "DIV#viewer"]);
    expect(await h.eval(`document.getElementById("sketch").children.length`)).toBe(0);
    expect(await h.eval(`document.body.innerText.includes("Syntax error")`)).toBe(false);
  });

  test("図を描く途中の下書きを、ページの中に置かない(置くとページが伸びて、表示位置がずれたり下書きが見えたりする)", async () => {
    const tab = await h.tab();
    await h.eval(`window.__added = []; window.__observer = new MutationObserver((ms) => ms.forEach((m) => m.addedNodes.forEach((n) => window.__added.push(n.nodeName + "#" + n.id)))); window.__observer.observe(document.body, { childList: true }); 0`);

    await h.ask(tab, "scenario:diagram delay:30");

    expect(await h.eval(`window.__observer.disconnect(), window.__added`)).toEqual([]);
  });

  test("同じ図が2回出ても、両方描く", async () => {
    const tab = await h.tab();

    await h.ask(tab, "scenario:flowchart");
    await h.ask(tab, "scenario:flowchart");

    expect(await count(".diagram-box.drawn .diagram > svg")).toBe(2);
  });

  test("横に長い図は、会話の幅に収まるように縮めて描く", async () => {
    const tab = await h.tab();

    await h.ask(tab, "scenario:wide");

    const [svg, box] = await h.eval<[number, number]>(`[document.querySelector("${VISIBLE} .diagram svg").getBoundingClientRect().width, document.querySelector("${VISIBLE} .diagram").clientWidth]`);
    expect(svg).toBeLessThanOrEqual(box);
    expect(await h.eval(`document.documentElement.scrollWidth <= innerWidth`)).toBe(true);
  });

  test("ラベルの文字は、mermaid が測った枠からはみ出さずに全部見える", async () => {
    const tab = await h.tab();

    await h.ask(tab, "scenario:long-label");

    // 文字の並ぶ範囲が、ラベルの枠(foreignObject)の中に収まっていること(枠の外は切れて見えない)
    const overflows = await h.eval<string[]>(`[...document.querySelectorAll("${VISIBLE} .diagram svg foreignObject")].flatMap((fo) => {
      const box = fo.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(fo);
      const text = range.getBoundingClientRect();
      const fits = text.left >= box.left - 1 && text.right <= box.right + 1 && text.top >= box.top - 1 && text.bottom <= box.bottom + 1;
      return fits ? [] : [fo.textContent];
    })`);
    expect(overflows).toEqual([]);
  });

  test("文字倍率(setZoom)を拡大・縮小すると本文・コード・図が連動し、図のラベルも枠からはみ出さない", async () => {
    const tab = await h.tab();
    await h.ask(tab, "scenario:long-label");
    await h.ask(tab, "scenario:code");

    const baseBody = await h.eval<number>(`parseFloat(getComputedStyle(document.body).fontSize)`);
    const baseCode = await h.eval<number>(`parseFloat(getComputedStyle(document.querySelector("${VISIBLE} pre code")).fontSize)`);

    await h.eval(`emakicc.setZoom(1.5)`);
    await h.until(async () => (await h.eval<number>(`document.querySelectorAll("${VISIBLE} .diagram-box.drawn .diagram > svg").length`)) === 1, "拡大後の図の再描画");
    const grownBody = await h.eval<number>(`parseFloat(getComputedStyle(document.body).fontSize)`);
    const grownCode = await h.eval<number>(`parseFloat(getComputedStyle(document.querySelector("${VISIBLE} pre code")).fontSize)`);
    expect(grownBody).toBeCloseTo(baseBody * 1.5, 1);
    expect(grownCode).toBeCloseTo(baseCode * 1.5, 1);

    const overflows = await h.eval<string[]>(`[...document.querySelectorAll("${VISIBLE} .diagram svg foreignObject")].flatMap((fo) => {
      const box = fo.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(fo);
      const text = range.getBoundingClientRect();
      const fits = text.left >= box.left - 1 && text.right <= box.right + 1 && text.top >= box.top - 1 && text.bottom <= box.bottom + 1;
      return fits ? [] : [fo.textContent];
    })`);
    expect(overflows).toEqual([]);

    await h.eval(`emakicc.setZoom(0.75)`);
    const shrunkBody = await h.eval<number>(`parseFloat(getComputedStyle(document.body).fontSize)`);
    expect(shrunkBody).toBeCloseTo(baseBody * 0.75, 1);

    await h.eval(`emakicc.setZoom(1)`);
  });
});

describe("図の拡大ビューア", () => {
  let h: Host;
  let tab: string;
  beforeAll(async () => {
    h = await startHost();
    await h.open();
    tab = await h.tab();
    await h.ask(tab, "scenario:wide");
  });
  afterAll(async () => { expect(await h.stop()).toEqual(CLEAN); });

  type ViewerState = { open: boolean; scale: number; x: number; y: number; content: { w: number; h: number }; stage: { w: number; h: number } };
  const state = () => h.eval<ViewerState>(`emakicc.viewerState()`);
  const close = async () => { await h.eval(`emakicc.closeViewer()`); };
  const open = async () => { await close(); expect(await h.eval(`emakicc.toggleViewer()`)).toBe(true); };
  const center = (selector: string) => h.eval<[number, number]>(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`);
  const click = async (x: number, y: number, count = 1) => {
    h.send({ type: "mouse", action: "mousePressed", x, y, count });
    h.send({ type: "mouse", action: "mouseReleased", x, y, count });
  };

  test("拡大ボタンを押すと開き、開いたことを Neovim に知らせる", async () => {
    await close();
    const from = h.messages.length;
    const [x, y] = await center(`${VISIBLE} .expand`);

    await click(x, y);

    await h.until(async () => (await state()).open, "ビューアが開く");
    expect(h.messages.slice(from).filter((m) => m.type === "page")).toEqual([{ type: "page", event: "viewer", open: true }]);
  });

  test("操作の案内は、図の邪魔にならない地味な文字で出す(パスを開く目印の、目立つ色の札にしない)", async () => {
    await open();

    expect(await h.eval(`getComputedStyle(document.querySelector("#viewer .hint")).backgroundColor`)).toBe("rgba(0, 0, 0, 0)");
  });

  test("図をダブルクリックしても開く", async () => {
    await close();
    const [x, y] = await center(`${VISIBLE} .diagram svg`);

    await click(x, y, 1);
    await click(x, y, 2);

    await h.until(async () => (await state()).open, "ビューアが開く");
  });

  test("開いた直後は、図の全体が収まる大きさで中央に置く", async () => {
    await open();

    const s = await state();

    expect(s.content.w * s.scale).toBeLessThanOrEqual(s.stage.w);
    expect(s.content.h * s.scale).toBeLessThanOrEqual(s.stage.h);
    expect(Math.abs(s.x + (s.content.w * s.scale) / 2 - s.stage.w / 2)).toBeLessThan(1);
    expect(await h.eval(`document.querySelector("#viewer .map").hidden`)).toBe(true);
    expect(await h.eval(`document.querySelector("#viewer .pct").textContent`)).toBe(`${Math.round(s.scale * 100)}%`);
  });

  test("拡大すると、今見えている範囲を全体図の上に示す", async () => {
    await open();
    const before = await state();

    await h.eval(`emakicc.zoom(1.25)`);
    await h.eval(`emakicc.zoom(1.25)`);
    await h.eval(`emakicc.zoom(1.25)`);

    const after = await state();
    expect(after.scale).toBeCloseTo(before.scale * 1.25 ** 3, 5);
    expect(await h.eval(`document.querySelector("#viewer .map").hidden`)).toBe(false);
    const rect = await h.eval<number>(`document.querySelector("#viewer .map .rect").getBoundingClientRect().width / document.querySelector("#viewer .map").getBoundingClientRect().width`);
    expect(rect).toBeLessThan(1);
  });

  test("拡大しすぎて図を見失わないよう、上限と下限で止める", async () => {
    await open();
    const fitted = (await state()).scale;

    for (let i = 0; i < 40; i++) await h.eval(`emakicc.zoom(1.25)`);
    const max = (await state()).scale;
    for (let i = 0; i < 80; i++) await h.eval(`emakicc.zoom(0.8)`);
    const min = (await state()).scale;

    expect(max).toBeCloseTo(Math.max(3, fitted), 5);
    expect(min).toBeCloseTo(fitted * 0.5, 5);
  });

  test("「全体」で、全体が収まる大きさに戻る", async () => {
    await open();
    const fitted = await state();
    await h.eval(`emakicc.zoom(2)`);

    await h.eval(`emakicc.fitView()`);

    expect(await state()).toEqual(fitted);
  });

  test("ドラッグで図を動かせる", async () => {
    await open();
    await h.eval(`emakicc.zoom(2)`);
    const before = await state();
    const [x, y] = [before.stage.w / 2, before.stage.h / 2];

    h.send({ type: "mouse", action: "mousePressed", x, y, count: 1 });
    h.send({ type: "mouse", action: "mouseMoved", x: x - 60, y: y + 25 });
    h.send({ type: "mouse", action: "mouseReleased", x: x - 60, y: y + 25, count: 1 });

    await h.until(async () => (await state()).x !== before.x, "図の移動");
    const after = await state();
    expect(after.x - before.x).toBeCloseTo(-60, 0);
    expect(after.y - before.y).toBeCloseTo(25, 0);
  });

  test("スクロールの操作は、会話ではなく図を動かす", async () => {
    await open();
    await h.eval(`emakicc.zoom(2)`);
    const before = await state();
    const scrollY = await h.eval(`scrollY`);

    h.send({ type: "wheel", dx: 40, dy: 0, x: 300, y: 400, ctrl: false, key: 1 });
    await h.until(async () => (await state()).x !== before.x, "図の移動");

    expect((await state()).x - before.x).toBeCloseTo(-40, 0);
    expect(await h.eval(`scrollY`)).toBe(scrollY);
  });

  test("Ctrl+スクロールは、ポインタの位置を動かさずに拡大縮小する", async () => {
    await open();
    const before = await state();
    const [px, py] = [200, 300];

    h.send({ type: "wheel", dx: 0, dy: -0.3, x: px, y: py, ctrl: true, key: 2 });
    await h.until(async () => (await state()).scale !== before.scale, "拡大");

    const after = await state();
    expect(after.scale).toBeCloseTo(before.scale * Math.exp(0.3), 5);
    // ポインタの下にあった図の点は、拡大後も同じ場所にある
    expect((px - after.x) / after.scale).toBeCloseTo((px - before.x) / before.scale, 3);
    expect((py - after.y) / after.scale).toBeCloseTo((py - before.y) / before.scale, 3);
  });

  test("どれだけ動かしても、図の一部は画面に残る", async () => {
    await open();

    for (let i = 0; i < 30; i++) await h.eval(`emakicc.panX(400)`);

    const s = await state();
    expect(s.x + s.content.w * s.scale).toBeGreaterThanOrEqual(47);
    expect(s.x).toBeLessThanOrEqual(s.stage.w - 47);
  });

  test("全体図をクリックすると、その場所へ移動する", async () => {
    await open();
    for (let i = 0; i < 6; i++) await h.eval(`emakicc.zoom(1.25)`);
    const before = await state();
    const map = await h.eval<{ left: number; top: number; width: number; height: number }>(`(() => { const r = document.querySelector("#viewer .map").getBoundingClientRect(); return { left: r.left, top: r.top, width: r.width, height: r.height }; })()`);

    await click(map.left + map.width * 0.9, map.top + map.height / 2);

    await h.until(async () => (await state()).x !== before.x, "移動");
    const after = await state();
    // 図の右端のあたり(9割の位置)が中央に来る
    expect((after.stage.w / 2 - after.x) / (after.content.w * after.scale)).toBeCloseTo(0.9, 1);
  });

  test("閉じると会話に戻り、閉じたことを Neovim に知らせる", async () => {
    await open();
    const from = h.messages.length;

    expect(await h.eval(`emakicc.closeViewer()`)).toBe(true);

    expect((await state()).open).toBe(false);
    expect(await h.eval(`document.body.classList.contains("viewing")`)).toBe(false);
    expect(h.messages.slice(from).filter((m) => m.type === "page")).toEqual([{ type: "page", event: "viewer", open: false }]);
    expect(await h.eval(`emakicc.closeViewer()`)).toBe(false);
  });

  test("ビューアの「✕」ボタンでも閉じる", async () => {
    await open();
    const [x, y] = await center(`#viewer [data-act="close"]`);

    await click(x, y);

    await h.until(async () => !(await state()).open, "ビューアが閉じる");
  });

  test("表示領域の大きさが変わったら、全体が収まる大きさに合わせ直す", async () => {
    await open();
    await h.eval(`emakicc.zoom(2)`);

    h.send({ type: "resize", width: 900, height: 500, dpr: 1 });
    const s = await h.until(async () => { const v = await state(); return v.stage.w === 900 && v.content.w * v.scale <= 900 ? v : null; }, "大きさの変更に合わせた全体表示");

    expect(s.content.h * s.scale).toBeLessThanOrEqual(500);
    h.send({ type: "resize", width: 600, height: 800, dpr: 1 });
    await h.until(async () => (await state()).stage.w === 600, "大きさを戻す");
  });

  test("別の会話に切り替えたら閉じる", async () => {
    await open();

    const other = await h.tab();

    expect((await state()).open).toBe(false);
    h.send({ type: "session.select", tab });
    await h.until(() => h.eval(`!!document.querySelector("${VISIBLE} .diagram svg")`), "元の会話へ戻る");
    h.send({ type: "session.close", tab: other });
  });

  test("図のない会話では、開こうとしても何も起きない", async () => {
    await close();
    const empty = await h.tab();

    expect(await h.eval(`emakicc.toggleViewer()`)).toBe(false);

    h.send({ type: "session.select", tab });
    h.send({ type: "session.close", tab: empty });
    await h.until(() => h.eval(`!!document.querySelector("${VISIBLE} .diagram svg")`), "元の会話へ戻る");
  });
});
