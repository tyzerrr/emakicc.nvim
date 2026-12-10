import { describe, expect, test } from "bun:test";
import { describeSession, isSafeSessionId, loadTranscript, projectDirName, summarizeTranscript } from "./transcript";

const line = (o: any) => JSON.stringify(o);
const user = (content: any, extra: any = {}) => line({ type: "user", isSidechain: false, message: { role: "user", content }, ...extra });
const assistant = (id: string, block: any, extra: any = {}) => line({ type: "assistant", isSidechain: false, message: { id, role: "assistant", content: [block] }, ...extra });

describe("保存されている会話の読み込み", () => {
  test("質問・応答・ツールの呼び出しと結果を、画面に出す発言の一覧に戻す", () => {
    const c = loadTranscript([
      line({ type: "session-owner" }),
      user("1+1は？"),
      assistant("m1", { type: "thinking", thinking: "" }),
      assistant("m1", { type: "text", text: "2です。" }),
      assistant("m1", { type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }),
      user([{ type: "tool_result", tool_use_id: "t1", content: "a.txt", is_error: false }]),
      assistant("m2", { type: "text", text: "ファイルは a.txt です。" }),
    ]);

    expect(c.items).toEqual([
      { kind: "user", text: "1+1は？" },
      { kind: "text", text: "2です。", streaming: false },
      { kind: "tool", id: "t1", name: "Bash", input: { command: "ls" }, status: "done", result: "a.txt" },
      { kind: "text", text: "ファイルは a.txt です。", streaming: false },
    ]);
  });

  test("再開した会話でも、編集の差分を出す(記録では toolUseResult という名前で残っている)", () => {
    const patch = [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-a", "+A"] }];
    const c = loadTranscript([
      assistant("m1", { type: "tool_use", id: "e1", name: "Edit", input: { file_path: "/repo/f.txt" } }),
      user([{ type: "tool_result", tool_use_id: "e1", content: "ok", is_error: false }], { toolUseResult: { filePath: "/repo/f.txt", originalFile: "a\n", structuredPatch: patch } }),
    ]);

    expect((c.items[0] as any).diff.rows).toEqual([{ sign: "-", text: "a", line: 1 }, { sign: "+", text: "A", line: 1 }]);
    expect(c.edits.get("e1")?.after).toBe("A\n");
  });

  test("読み込んだ直後は応答待ちではない", () => {
    const c = loadTranscript([user("やあ")]);

    expect(c.busy).toBe(false);
    expect(c.activity).toBeNull();
  });

  test("サブエージェントの中のやり取りや、内部用の発言は出さない", () => {
    const c = loadTranscript([
      user("本編"),
      user("内部の指示", { isMeta: true }),
      user("サブの質問", { isSidechain: true }),
      assistant("s1", { type: "text", text: "サブの答え" }, { isSidechain: true }),
    ]);

    expect(c.items).toEqual([{ kind: "user", text: "本編" }]);
  });

  test("質問がブロックの配列で保存されていても文章として取り出す", () => {
    const c = loadTranscript([user([{ type: "text", text: "前半" }, { type: "text", text: "後半" }])]);

    expect(c.items).toEqual([{ kind: "user", text: "前半後半" }]);
  });

  test("中断の印として記録されている発言は、質問として出さない", () => {
    const c = loadTranscript([
      user("長い説明をして"),
      assistant("m1", { type: "text", text: "途中まで" }),
      user([{ type: "text", text: "[Request interrupted by user]" }]),
      user("続けて"),
    ]);

    expect(c.items.map((i) => (i as any).text)).toEqual(["長い説明をして", "途中まで", "続けて"]);
  });

  test("中断の印は、過去の会話の見出しにもやり取りの数にも入れない", () => {
    const d = describeSession([user([{ type: "text", text: "[Request interrupted by user]" }]), user("最初の質問")]);

    expect(d).toEqual({ title: "最初の質問", prompts: 1 });
  });

  test("壊れた行があっても、読める行だけで組み立てる", () => {
    const c = loadTranscript(["{not json", user("やあ"), ""]);

    expect(c.items).toEqual([{ kind: "user", text: "やあ" }]);
  });
});

describe("セッションの見出し", () => {
  test("Claudeが付けた題名があればそれを使い、やり取りの数も数える", () => {
    const d = describeSession([user("最初の質問"), assistant("m1", { type: "text", text: "答え" }), user("次の質問"), line({ type: "ai-title", aiTitle: "計算の確認" })]);

    expect(d).toEqual({ title: "計算の確認", prompts: 2 });
  });

  test("題名がなければ最初の質問を使う", () => {
    expect(describeSession([user("最初の質問\n2行目")])).toEqual({ title: "最初の質問", prompts: 1 });
  });

  test("質問が1つもない記録は、一覧に出さないよう見出しなしにする", () => {
    expect(describeSession([line({ type: "session-owner" })])).toEqual({ title: null, prompts: 0 });
  });

  test("履歴検索用に、本編の質問と応答の本文だけを行配列で集める", () => {
    const s = summarizeTranscript([
      user("認証の相談"),
      assistant("m1", { type: "text", text: "JWT の有効期限を見直しましょう\nリフレッシュトークンも必要です" }),
      user("内部指示", { isMeta: true }),
      user("サブエージェント質問", { isSidechain: true }),
      assistant("s1", { type: "text", text: "サブの答え" }, { isSidechain: true }),
      line({ type: "ai-title", aiTitle: "認証設計" }),
    ]);

    expect(s.title).toBe("認証設計");
    expect(s.prompts).toBe(1);
    expect(s.searchLines).toEqual([
      "認証の相談",
      "JWT の有効期限を見直しましょう",
      "リフレッシュトークンも必要です",
    ]);
  });
});

describe("セッション ID の安全性", () => {
  test("パス区切りや親ディレクトリ参照を含む ID は拒否する", () => {
    expect(isSafeSessionId("11111111-0000-0000-0000-000000000001")).toBe(true);
    expect(isSafeSessionId("")).toBe(false);
    expect(isSafeSessionId("..")).toBe(false);
    expect(isSafeSessionId("../secret")).toBe(false);
    expect(isSafeSessionId("a/b")).toBe(false);
    expect(isSafeSessionId("a\\b")).toBe(false);
  });
});

describe("会話の保存場所", () => {
  test("作業ディレクトリの英数字以外を - に置き換えた名前になる", () => {
    expect(projectDirName("/Users/araki/.t3/scratch/2026-11-24")).toBe("-Users-araki--t3-scratch-2026-11-24");
  });
});
