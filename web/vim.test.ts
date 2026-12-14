import { describe, expect, test } from "bun:test";
import { cpToUtf16, extractYankedText, firstNonBlank, gutterLabel, jumpBlock, splitCodeHtmlLines, wordBackward, wordEnd, wordForward } from "./vim";

describe("web/vim 純粋ロジック", () => {
  test("gutterLabel は現在行に絶対行番号、それ以外に相対行番号を返す", () => {
    expect([0, 1, 2, 3, 4].map((i) => gutterLabel(i, 2))).toEqual(["2", "1", "3", "1", "2"]);
  });

  test("splitCodeHtmlLines は複数行コメント等の span タグを行ごとに正しく閉じ開きする", () => {
    const html = '<span class="hljs-comment">/* line 1\n * line 2 */</span>\n<span class="hljs-keyword">const</span> x = 1;\n';
    expect(splitCodeHtmlLines(html)).toEqual([
      '<span class="hljs-comment">/* line 1</span>',
      '<span class="hljs-comment"> * line 2 */</span>',
      '<span class="hljs-keyword">const</span> x = 1;',
    ]);
  });

  test("単語モーション w / b / e と ^ が空白・識別子・記号・日本語を正しく移動する", () => {
    const s = "  const foo = bar(1);";
    expect(firstNonBlank(s)).toBe(2);
    expect(wordForward(s, 0)).toBe(2);
    expect(wordForward(s, 2)).toBe(8);
    expect(wordForward(s, 8)).toBe(12);
    expect(wordForward(s, 12)).toBe(14);
    expect(wordEnd(s, 2)).toBe(6);
    expect(wordEnd(s, 6)).toBe(10);
    expect(wordBackward(s, 14)).toBe(12);
    expect(wordBackward(s, 12)).toBe(8);
    expect(wordBackward(s, 8)).toBe(2);
  });

  test("jumpBlock ({ / }) はブロック境界単位で移動する", () => {
    const lines = [
      { blockId: 0 }, { blockId: 0 },
      { blockId: 1 }, { blockId: 1 }, { blockId: 1 },
      { blockId: 2 },
    ];
    expect(jumpBlock(lines, 0, 1, 1)).toBe(2);
    expect(jumpBlock(lines, 0, 1, 2)).toBe(5);
    expect(jumpBlock(lines, 4, -1, 1)).toBe(2);
    expect(jumpBlock(lines, 2, -1, 1)).toBe(0);
  });

  test("extractYankedText は行ビジュアル・文字ビジュアルの両方を正しく切り出す", () => {
    const lines = [
      { text: "alpha beta", blockId: 0, kind: "text" as const },
      { text: "😀 gamma", blockId: 0, kind: "text" as const },
      { text: "delta", blockId: 1, kind: "code" as const },
    ];
    expect(extractYankedText(lines, "visual-line", { line: 2, col: 0 }, { line: 0, col: 0 })).toEqual({
      text: "alpha beta\n😀 gamma\ndelta",
      charwise: false,
      lineCount: 3,
    });
    expect(extractYankedText(lines, "visual-char", { line: 1, col: 0 }, { line: 1, col: 4 })).toEqual({
      text: "😀 gam",
      charwise: true,
      lineCount: 1,
    });
    expect(cpToUtf16("😀a", 1)).toBe(2);
  });
});
