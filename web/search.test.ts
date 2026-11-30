import { describe, expect, test } from "bun:test";
import { findMatches, firstIndex, step } from "./search";

describe("会話の中の検索", () => {
  test("小文字だけなら大文字と小文字を区別せず、全部の位置を返す", () => {
    expect(findMatches(["Foo foo", "bar FOO"], "foo")).toEqual([
      { node: 0, start: 0, end: 3 }, { node: 0, start: 4, end: 7 }, { node: 1, start: 4, end: 7 },
    ]);
  });

  test("大文字を含むときは区別する", () => {
    expect(findMatches(["Foo foo"], "Foo")).toEqual([{ node: 0, start: 0, end: 3 }]);
  });

  test("日本語も探せ、重ならないように数える", () => {
    expect(findMatches(["段落と段落", "ああああ"], "段落")).toEqual([{ node: 0, start: 0, end: 2 }, { node: 0, start: 3, end: 5 }]);
    expect(findMatches(["ああああ"], "ああ")).toEqual([{ node: 0, start: 0, end: 2 }, { node: 0, start: 2, end: 4 }]);
  });

  test("空の言葉では何も返さない", () => {
    expect(findMatches(["abc"], "")).toEqual([]);
  });

  test("最初の一致は今見ている位置から下で最初のもの。なければ先頭に戻る", () => {
    expect(firstIndex([10, 200, 500], 150)).toBe(1);
    expect(firstIndex([10, 200, 500], 600)).toBe(0);
    expect(firstIndex([], 0)).toBe(-1);
  });

  test("次と前は端で反対の端へ回る", () => {
    expect(step(3, 2, 1)).toBe(0);
    expect(step(3, 0, -1)).toBe(2);
    expect(step(0, 0, 1)).toBe(-1);
  });
});
