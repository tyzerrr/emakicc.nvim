import { describe, expect, test } from "bun:test";
import { centerOn, fit, pan, visibleRect, wheelZoomFactor, zoomAt, zoomLimits } from "./viewer";

const stage = { w: 1000, h: 600 };

describe("全体表示", () => {
  test("横長の図は、余白を残して幅いっぱいに収め、縦は中央に置く", () => {
    const v = fit({ w: 2000, h: 400 }, stage, 20);

    expect(v.scale).toBeCloseTo(0.48);
    expect(v.x).toBeCloseTo(20);
    expect(v.y).toBeCloseTo((600 - 400 * 0.48) / 2);
  });

  test("縦長の図は高さに合わせ、横は中央に置く", () => {
    const v = fit({ w: 200, h: 1120 }, stage, 20);

    expect(v.scale).toBeCloseTo(0.5);
    expect(v.x).toBeCloseTo((1000 - 100) / 2);
    expect(v.y).toBeCloseTo(20);
  });

  test("小さい図は画面に合わせて大きくする(拡大して見るための画面なので)", () => {
    expect(fit({ w: 100, h: 100 }, stage, 0).scale).toBeCloseTo(6);
  });
});

describe("拡大縮小", () => {
  const limits = { min: 0.1, max: 10 };

  test("ポインタの下にある図の点は、拡大しても同じ位置に留まる", () => {
    const before = { scale: 1, x: 100, y: 50 };

    const after = zoomAt(before, 2, 300, 250, limits);

    // 図の中の点 (200, 200) がポインタ (300, 250) の下にあった
    expect(after.scale).toBe(2);
    expect(after.x + 200 * after.scale).toBeCloseTo(300);
    expect(after.y + 200 * after.scale).toBeCloseTo(250);
  });

  test("上限と下限を超えては拡大縮小しない", () => {
    expect(zoomAt({ scale: 8, x: 0, y: 0 }, 2, 0, 0, limits).scale).toBe(10);
    expect(zoomAt({ scale: 0.15, x: 0, y: 0 }, 0.5, 0, 0, limits).scale).toBe(0.1);
  });

  test("限界に達しているときは位置も動かさない", () => {
    const v = { scale: 10, x: -500, y: -300 };

    expect(zoomAt(v, 2, 400, 300, limits)).toEqual(v);
  });

  test("拡大の上限は等倍の3倍。それ以上は図の何もない部分を映しやすく、見失うだけなので", () => {
    const l = zoomLimits({ w: 2000, h: 400 }, stage);

    expect(l.max).toBe(3);
    expect(l.min).toBeCloseTo(fit({ w: 2000, h: 400 }, stage).scale / 2);
  });

  test("全体表示がすでに3倍を超える小さな図は、全体表示までしか拡大しない", () => {
    const l = zoomLimits({ w: 100, h: 100 }, stage);

    expect(l.max).toBeCloseTo(fit({ w: 100, h: 100 }, stage).scale);
  });
});

describe("スクロールでの拡大縮小", () => {
  test("上方向(負の量)で拡大、下方向で縮小し、同じ量なら元に戻る", () => {
    expect(wheelZoomFactor(-0.03)).toBeGreaterThan(1);
    expect(wheelZoomFactor(0.03)).toBeLessThan(1);
    expect(wheelZoomFactor(-0.03) * wheelZoomFactor(0.03)).toBeCloseTo(1);
  });

  test("トラックパッドが一度に大量の量を送ってきても、1回の変化は2倍(半分)までに抑える", () => {
    expect(wheelZoomFactor(-50)).toBe(2);
    expect(wheelZoomFactor(50)).toBe(0.5);
  });
});

describe("全体図(ミニマップ)", () => {
  const content = { w: 2000, h: 1000 };

  test("今見えている範囲を、図全体に対する割合で返す", () => {
    // 2倍に拡大し、図の (500, 250) が表示領域の左上に来ている
    const r = visibleRect({ scale: 2, x: -1000, y: -500 }, content, stage);

    expect(r.x).toBeCloseTo(0.25);
    expect(r.y).toBeCloseTo(0.25);
    expect(r.w).toBeCloseTo(0.25);
    expect(r.h).toBeCloseTo(0.3);
  });

  test("図の外にはみ出た分は切り詰める", () => {
    const r = visibleRect({ scale: 0.25, x: 250, y: 175 }, content, stage);

    expect(r).toEqual({ x: 0, y: 0, w: 1, h: 1 });
  });

  test("全体図でクリックした位置が、表示領域の中央に来る", () => {
    const v = centerOn({ scale: 2, x: 0, y: 0 }, content, stage, 0.5, 0.5);

    // 図の中央 (1000, 500) が、表示領域の中央 (500, 300) に来る
    expect(v).toEqual({ scale: 2, x: 500 - 1000 * 2, y: 300 - 500 * 2 });
  });
});

describe("移動", () => {
  const content = { w: 500, h: 300 };

  test("指定した分だけ動く", () => {
    expect(pan({ scale: 1, x: 100, y: 100 }, 30, -20, content, stage)).toEqual({ scale: 1, x: 130, y: 80 });
  });

  test("図が画面の外へ完全に出てしまう手前で止まる", () => {
    const right = pan({ scale: 1, x: 100, y: 100 }, 5000, 0, content, stage, 40);
    const left = pan({ scale: 1, x: 100, y: 100 }, -5000, 0, content, stage, 40);
    const down = pan({ scale: 2, x: 0, y: 0 }, 0, 5000, content, stage, 40);

    expect(right.x).toBe(1000 - 40);
    expect(left.x).toBe(40 - 500);
    expect(down.y).toBe(600 - 40);
  });
});
