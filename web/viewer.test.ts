import { describe, expect, test } from "bun:test";
import { fit, pan, zoomAt, zoomLimits } from "./viewer";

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

  test("拡大の上限は、全体表示より十分大きく、下限は全体表示より小さい", () => {
    const l = zoomLimits({ w: 2000, h: 400 }, stage);
    const fitted = fit({ w: 2000, h: 400 }, stage).scale;

    expect(l.max).toBeGreaterThanOrEqual(fitted * 8);
    expect(l.min).toBeLessThan(fitted);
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
