import { describe, expect, test } from "bun:test";
import { markShown, summarize, type Turn, type Update } from "./metrics";

describe("表示済みの記録", () => {
  test("ページの更新が終わった後に撮られたコマが表示されたら、その更新は表示済みになる", () => {
    const updates: Update[] = [
      { recvAt: 100, evalAt: 110 },
      { recvAt: 120, evalAt: 130 },
    ];

    markShown(updates, 125, 140);

    expect(updates[0]).toEqual({ recvAt: 100, evalAt: 110, shownAt: 140 });
    expect(updates[1].shownAt).toBeUndefined();
  });

  test("すでに表示済みの更新の時刻は上書きしない", () => {
    const updates: Update[] = [{ recvAt: 100, evalAt: 110, shownAt: 120 }];

    markShown(updates, 200, 210);

    expect(updates[0].shownAt).toBe(120);
  });

  test("ページの更新がまだ終わっていないものは表示済みにしない", () => {
    const updates: Update[] = [{ recvAt: 100 }];

    markShown(updates, 200, 210);

    expect(updates[0]).toEqual({ recvAt: 100 });
  });
});

describe("1回のやり取りの集計", () => {
  const turn: Turn = {
    promptAt: 1000,
    firstEventAt: 1200,
    firstTextAt: 4000,
    resultAt: 9000,
    reported: { ttftMs: 2900, apiMs: 7800 },
    updates: [
      { recvAt: 4000, evalAt: 4005, shownAt: 4030 },
      { recvAt: 4100, evalAt: 4110, shownAt: 4140 },
      { recvAt: 8990, evalAt: 9000, shownAt: 9040 },
      { recvAt: 9000 },
    ],
  };

  test("Claude Code側の時間は、送信から最初の文字・完了までで表す", () => {
    const s = summarize(turn);

    expect(s.claude).toEqual({ firstTextMs: 3000, totalMs: 8000, reportedTtftMs: 2900, reportedApiMs: 7800 });
  });

  test("webpane側の時間は、文字が届いてから画面に出るまでで表す", () => {
    const s = summarize(turn);

    expect(s.webpane.firstTextMs).toBe(30);
    expect(s.webpane.afterResultMs).toBe(40);
    expect(s.webpane.updates).toBe(4);
    expect(s.webpane.notShown).toBe(1);
    expect(s.webpane.lagMs).toMatchObject({ p50: 40, max: 50 });
    expect(s.webpane.pageUpdateMs.max).toBe(10);
    expect(s.webpane.captureAndShowMs.max).toBe(40);
  });

  test("見た目が変わらない更新は、次のコマまで待たされて見えるだけなので遅れの統計に入れない", () => {
    const s = summarize({
      promptAt: 0,
      resultAt: 2000,
      updates: [
        { recvAt: 100, evalAt: 105, shownAt: 130, visual: true },
        { recvAt: 200, evalAt: 205, shownAt: 900, visual: false },
      ],
    });

    expect(s.webpane.lagMs).toMatchObject({ n: 1, max: 30 });
    expect(s.webpane.updates).toBe(2);
  });

  test("画面に出た更新が1つもなくても集計できる", () => {
    const s = summarize({ promptAt: 0, resultAt: 10, updates: [] });

    expect(s.webpane).toMatchObject({ updates: 0, notShown: 0, firstTextMs: null, afterResultMs: null });
    expect(s.claude.firstTextMs).toBeNull();
  });
});
