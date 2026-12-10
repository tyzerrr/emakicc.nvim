import { describe, expect, test } from "bun:test";
import { create } from "./conversation";
import { extractSearchLines, formatConversationPreview } from "./preview";

describe("検索用テキスト行の抽出", () => {
  test("複数行をトリム・重複除去して配列にする", () => {
    const lines = extractSearchLines([
      "  最初の質問  \n\n次の   行",
      "最初の質問\n別の答え",
    ]);
    expect(lines).toEqual(["最初の質問", "次の 行", "別の答え"]);
  });

  test("1行の長さと最大行数・合計文字数の上限を守る", () => {
    const long = "a".repeat(300);
    const lines = extractSearchLines([long, "b", "c", "d"], { maxLines: 2, maxLineLen: 50, maxChars: 100 });
    expect(lines).toEqual(["a".repeat(50), "b"]);
  });

  test("サロゲートペアの途中で切断せず、孤立サロゲートを残さない", () => {
    const text = "a".repeat(199) + "😀続き";
    const lines = extractSearchLines([text], { maxLineLen: 200 });
    expect(lines).toEqual(["a".repeat(199)]);
    expect(JSON.stringify(lines)).not.toContain("\\ud83d");
  });
});

describe("会話プレビューの Markdown 整形", () => {
  test("質問・応答・ツール・通知・エラーを Markdown 行に並べる", () => {
    const c = create();
    c.items.push(
      { kind: "user", text: "テストを直して" },
      { kind: "text", text: "確認します。", streaming: false },
      { kind: "tool", id: "t1", name: "Bash", input: { command: "bun test" }, status: "done" },
      { kind: "tool", id: "t2", name: "Edit", input: { file_path: "host/a.ts" }, status: "error" },
      { kind: "text", text: "直しました。", streaming: false },
      { kind: "notice", text: "要約しました" },
      { kind: "error", text: "通信に失敗" },
      { kind: "permission", id: "p1", tool: "Bash", input: {}, status: "allowed" },
    );

    expect(formatConversationPreview(c)).toEqual([
      "## You",
      "",
      "テストを直して",
      "",
      "## Assistant",
      "",
      "確認します。",
      "",
      "- `Bash` bun test",
      "",
      "- ✗ `Edit` host/a.ts",
      "",
      "直しました。",
      "",
      "> 要約しました",
      "",
      "> Error: 通信に失敗",
    ]);
  });

  test("質問の直後にツール呼び出しから始まる応答でも Assistant 見出しを出し、直後の本文で重複させない", () => {
    const c = create();
    c.items.push(
      { kind: "user", text: "調べて" },
      { kind: "tool", id: "t1", name: "Read", input: { file_path: "a.ts" }, status: "done" },
      { kind: "text", text: "確認しました。", streaming: false },
    );

    expect(formatConversationPreview(c)).toEqual([
      "## You",
      "",
      "調べて",
      "",
      "## Assistant",
      "",
      "- `Read` a.ts",
      "",
      "確認しました。",
    ]);
  });

  test("ツール要約の短縮でもサロゲートペアを分断しない", () => {
    const c = create();
    c.items.push({ kind: "tool", id: "t1", name: "Bash", input: { command: "a".repeat(118) + "😀rest" }, status: "done" });
    const lines = formatConversationPreview(c);
    expect(JSON.stringify(lines)).not.toContain("\\ud83d");
    expect(lines.at(-1)).toBe(`- \`Bash\` ${"a".repeat(118)}…`);
  });

  test("行数が上限を超えたら末尾を省略する", () => {
    const c = create();
    c.items.push({ kind: "user", text: Array.from({ length: 20 }, (_, i) => `行${i + 1}`).join("\n") });

    const lines = formatConversationPreview(c, 5);
    expect(lines.length).toBe(7);
    expect(lines.at(-1)).toBe("… (以下省略)");
  });
});
