import { describe, expect, test } from "bun:test";
import { applyPatch, diffFromTexts, diffFromUnified, diffView, fileEdit, formatUnifiedPatch } from "./diff";

// 本物の Claude Code が Edit の結果に付けてくるもの(stream-json の tool_use_result)
const EDIT_RESULT = {
  filePath: "/repo/f.txt",
  oldString: "d\ne",
  newString: "D\ne",
  originalFile: "a\nb\nc\nd\ne\nf\ng\n",
  structuredPatch: [{ oldStart: 1, oldLines: 7, newStart: 1, newLines: 7, lines: [" a", " b", " c", "-d", "+D", " e", " f", " g"] }],
  userModified: false,
  replaceAll: false,
};

describe("差分の当て直し", () => {
  test("元のファイルに差分を当てて、書き換えた後の中身を作る", () => {
    expect(applyPatch(EDIT_RESULT.originalFile, EDIT_RESULT.structuredPatch)).toBe("a\nb\nc\nD\ne\nf\ng\n");
  });

  test("離れた所の複数の変更と、行の追加・削除", () => {
    const original = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "10"].join("\n") + "\n";
    const hunks = [
      { oldStart: 1, oldLines: 2, newStart: 1, newLines: 3, lines: [" 1", "+1.5", " 2"] },
      { oldStart: 8, oldLines: 3, newStart: 9, newLines: 2, lines: [" 8", "-9", " 10"] },
    ];
    expect(applyPatch(original, hunks)).toBe(["1", "1.5", "2", "3", "4", "5", "6", "7", "8", "10"].join("\n") + "\n");
  });

  test("末尾に改行がないファイルも、そのまま保つ", () => {
    expect(applyPatch("a\nb", [{ oldStart: 2, oldLines: 1, newStart: 2, newLines: 1, lines: ["-b", "+B", "\\ No newline at end of file"] }])).toBe("a\nB");
  });
});

describe("編集の前後", () => {
  test("Edit は、元のファイルと差分から前後の中身を作る", () => {
    expect(fileEdit("Edit", { file_path: "/repo/f.txt" }, EDIT_RESULT)).toEqual({
      path: "/repo/f.txt", before: EDIT_RESULT.originalFile, after: "a\nb\nc\nD\ne\nf\ng\n", hunks: EDIT_RESULT.structuredPatch,
    });
  });

  test("Write で新しく作ったファイルは、前を空にし、全部の行を足した差分にする", () => {
    const r = { type: "create", filePath: "/repo/new.txt", content: "x\ny", structuredPatch: [], originalFile: null };
    expect(fileEdit("Write", { file_path: "/repo/new.txt", content: "x\ny" }, r)).toEqual({
      path: "/repo/new.txt", before: "", after: "x\ny", hunks: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 2, lines: ["+x", "+y"] }],
    });
  });

  test("Write で上書きしたファイルは、書いた中身を後にする", () => {
    const r = { type: "update", filePath: "/repo/f.txt", content: "new\n", originalFile: "old\n", structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-old", "+new"] }] };
    expect(fileEdit("Write", {}, r)).toEqual({ path: "/repo/f.txt", before: "old\n", after: "new\n", hunks: r.structuredPatch });
  });

  test("元の中身が分からないときは、差分だけを持つ(前後は比べられない)", () => {
    const { originalFile: _, ...r } = EDIT_RESULT;
    expect(fileEdit("Edit", {}, r)).toEqual({ path: "/repo/f.txt", hunks: EDIT_RESULT.structuredPatch });
  });

  test("ファイルを書き換えないツールや、形の違う結果は扱わない", () => {
    expect(fileEdit("Read", {}, { type: "text", file: { filePath: "/repo/f.txt", content: "a" } })).toBeNull();
    expect(fileEdit("Edit", {}, "Error: String not found")).toBeNull();
    expect(fileEdit("Edit", {}, undefined)).toBeNull();
  });
});

describe("会話に出す差分", () => {
  test("行番号と +/- を付け、足した行数と消した行数を数える", () => {
    expect(diffView(EDIT_RESULT.structuredPatch, 50)).toEqual({
      added: 1, removed: 1, hidden: 0,
      rows: [
        { sign: " ", text: "a", line: 1 }, { sign: " ", text: "b", line: 2 }, { sign: " ", text: "c", line: 3 },
        { sign: "-", text: "d", line: 4 }, { sign: "+", text: "D", line: 4 },
        { sign: " ", text: "e", line: 5 }, { sign: " ", text: "f", line: 6 }, { sign: " ", text: "g", line: 7 },
      ],
    });
  });

  test("離れた変更の間には区切りを入れる", () => {
    const view = diffView([
      { oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-a", "+A"] },
      { oldStart: 20, oldLines: 1, newStart: 20, newLines: 1, lines: ["-t", "+T"] },
    ], 50);
    expect(view.rows).toEqual([
      { sign: "-", text: "a", line: 1 }, { sign: "+", text: "A", line: 1 },
      { sign: "gap" },
      { sign: "-", text: "t", line: 20 }, { sign: "+", text: "T", line: 20 },
    ]);
  });

  test("長い差分は先頭だけにして、省いた行数を数える(数は全体のもの)", () => {
    const lines = Array.from({ length: 30 }, (_, i) => `+line ${i + 1}`);
    const view = diffView([{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 30, lines }], 12);
    expect(view.rows.length).toBe(12);
    expect(view.rows[11]).toEqual({ sign: "+", text: "line 12", line: 12 });
    expect(view.hidden).toBe(18);
    expect(view.added).toBe(30);
  });

  test("「改行がない」印は行として出さない", () => {
    const view = diffView([{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-b", "+B", "\\ No newline at end of file"] }], 50);
    expect(view.rows).toEqual([{ sign: "-", text: "b", line: 1 }, { sign: "+", text: "B", line: 1 }]);
  });
});

describe("前後の全文から差分を作る(diffFromTexts)", () => {
  test("変更された行の前後3行を文脈として Hunk を作り、before/after も保つ", () => {
    const before = "1\n2\n3\n4\n5\n6\n7\n8\n9\n";
    const after = "1\n2\n3\n4\nFIVE\n6\n7\n8\n9\n";
    const edit = diffFromTexts("/repo/a.txt", before, after)!;

    expect(edit.path).toBe("/repo/a.txt");
    expect(edit.before).toBe(before);
    expect(edit.after).toBe(after);
    expect(edit.hunks).toEqual([
      { oldStart: 2, oldLines: 7, newStart: 2, newLines: 7, lines: [" 2", " 3", " 4", "-5", "+FIVE", " 6", " 7", " 8"] },
    ]);
    expect(applyPatch(before, edit.hunks)).toBe(after);
  });

  test("離れた2箇所の変更は別の Hunk に分かれる", () => {
    const lines = Array.from({ length: 20 }, (_, i) => `l${i + 1}`);
    const afterLines = [...lines];
    afterLines[1] = "L2";
    afterLines[18] = "L19";
    const edit = diffFromTexts("/repo/b.txt", lines.join("\n") + "\n", afterLines.join("\n") + "\n")!;

    expect(edit.hunks.length).toBe(2);
    expect(applyPatch(lines.join("\n") + "\n", edit.hunks)).toBe(afterLines.join("\n") + "\n");
  });

  test("新規ファイル(before が null/undefined)は全行追加の Hunk になる", () => {
    const edit = diffFromTexts("/repo/new.txt", null, "a\nb\n")!;
    expect(edit).toEqual({
      path: "/repo/new.txt", before: "", after: "a\nb\n",
      hunks: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 2, lines: ["+a", "+b"] }],
    });
  });

  test("前後が同じなら null を返す", () => {
    expect(diffFromTexts("/repo/same.txt", "a\nb\n", "a\nb\n")).toBeNull();
  });

  test("末尾改行の有無だけが変わった場合も差分として保持する", () => {
    const edit = diffFromTexts("/repo/eol.txt", "a\n", "a")!;
    expect(edit).not.toBeNull();
    expect(edit.before).toBe("a\n");
    expect(edit.after).toBe("a");
    expect(edit.hunks).toEqual([{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-a", "+a", "\\ No newline at end of file"] }]);
  });
});

describe("unified diff 文字列から差分を作る(diffFromUnified)", () => {
  test("複数ハンクの unified diff を Hunk[] へ変換する", () => {
    const patch = [
      "--- a/src/app.ts",
      "+++ b/src/app.ts",
      "@@ -1,3 +1,3 @@",
      " line1",
      "-line2",
      "+LINE2",
      " line3",
      "@@ -10 +10,2 @@",
      " tail",
      "+added",
    ].join("\n");
    expect(diffFromUnified("src/app.ts", patch)).toEqual({
      path: "src/app.ts",
      hunks: [
        { oldStart: 1, oldLines: 3, newStart: 1, newLines: 3, lines: [" line1", "-line2", "+LINE2", " line3"] },
        { oldStart: 10, oldLines: 1, newStart: 10, newLines: 2, lines: [" tail", "+added"] },
      ],
    });
  });

  test("ハンクのない文字列や空文字は null を返す", () => {
    expect(diffFromUnified("a.ts", "")).toBeNull();
    expect(diffFromUnified("a.ts", "just text")).toBeNull();
  });

  test("formatUnifiedPatch で Hunk[] から unified diff 文字列を再構築できる", () => {
    const edit = diffFromUnified("src/app.ts", "@@ -1,2 +1,2 @@\n a\n-b\n+B\n")!;
    expect(formatUnifiedPatch(edit)).toBe("--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1,2 +1,2 @@\n a\n-b\n+B\n");
  });
});
