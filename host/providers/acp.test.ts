import { describe, expect, test } from "bun:test";
import { addUser, applyEvent, applyEvents, create, interrupt } from "../conversation";
import { AcpEventTranslator, formatToolName, resolveAcpCommand } from "./acp";

describe("resolveAcpCommand", () => {
  test("既定のコマンドと引数を返し、providers 設定があれば上書きする", () => {
    const opts = { id: "antigravity", defaultCmd: "agy", defaultArgs: ["acp"] };
    expect(resolveAcpCommand({ cwd: "/x" }, opts)).toEqual({ cmd: "agy", args: ["acp"] });
    expect(resolveAcpCommand({ cwd: "/x", providers: { antigravity: { cmd: "/opt/agy", args: ["acp", "--sandbox"] } } }, opts))
      .toEqual({ cmd: "/opt/agy", args: ["acp", "--sandbox"] });
  });
});

describe("AcpEventTranslator", () => {
  test("思考・テキストチャンク・ツール実行(差分付き)・完了・タスク計画を変換する", () => {
    const tr = new AcpEventTranslator();
    const c = create();
    addUser(c, "直して");
    const feed = (u: any) => applyEvents(c, tr.translate(u).map((t) => t.event));

    feed({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "考える" } });
    expect(c.activity).toBe("thinking");

    feed({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "了解" } });
    feed({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "です" } });
    expect(c.items[1]).toEqual({ kind: "text", text: "了解です", streaming: true });

    // ツール開始で前のテキストブロックが確定する
    feed({
      sessionUpdate: "tool_call", toolCallId: "tc-1", title: "Edit", kind: "edit",
      rawInput: { Path: "/repo/a.ts" }, status: "in_progress",
    });
    expect(c.items[1]).toEqual({ kind: "text", text: "了解です", streaming: false });
    expect(c.items[2]).toMatchObject({ kind: "tool", id: "tc-1", name: "Edit", input: { Path: "/repo/a.ts", file_path: "/repo/a.ts" }, status: "running" });

    const doneEvents = tr.translate({
      sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "completed",
      content: [
        { type: "diff", path: "/repo/a.ts", oldText: "a\nb\n", newText: "a\nB\n" },
        { type: "content", content: { type: "text", text: "updated" } },
      ],
    });
    expect(doneEvents.some((e) => e.event.type === "files_changed")).toBe(true);
    applyEvents(c, doneEvents.map((e) => e.event));

    expect(c.items[2]).toMatchObject({ kind: "tool", status: "done", result: "updated", diff: { added: 1, removed: 1, hidden: 0 } });
    expect(c.edits.get("tc-1")).toMatchObject({ path: "/repo/a.ts", before: "a\nb\n", after: "a\nB\n" });

    feed({
      sessionUpdate: "plan",
      entries: [{ content: "調査", status: "completed" }, { content: "修正", status: "in_progress" }],
    });
    expect(c.tasks).toEqual([{ id: "1", subject: "調査", status: "completed" }, { id: "2", subject: "修正", status: "in_progress" }]);
  });

  test("ストリーミングの途中で次の質問が追加されても、同じ応答ブロックへ追記される", () => {
    const tr = new AcpEventTranslator();
    const c = create();
    addUser(c, "1つ目");
    const feed = (u: any) => applyEvents(c, tr.translate(u).map((t) => t.event));

    feed({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "前半" } });
    addUser(c, "2つ目");
    feed({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "後半" } });
    applyEvents(c, tr.finishTurn().map((t) => t.event));

    expect(c.items).toEqual([
      { kind: "user", text: "1つ目" },
      { kind: "text", text: "前半後半", streaming: false },
      { kind: "user", text: "2つ目" },
    ]);
  });

  test("discarding 中はテキスト・使用量・タスクを破棄し、完了ツールからは files_changed のみ通す", () => {
    const tr = new AcpEventTranslator();
    expect(tr.translate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "遅れた文" } }, true)).toEqual([]);
    expect(tr.translate({ sessionUpdate: "usage_update", used: 100, size: 1000 }, true)).toEqual([]);
    expect(tr.translate({ sessionUpdate: "plan", entries: [{ content: "x", status: "pending" }] }, true)).toEqual([]);
    expect(tr.translate({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" }, true))
      .toEqual([{ event: { type: "files_changed" }, visual: false }]);
  });

  test("session/load の user_message_chunk は busy にせず過去の質問として再生する", () => {
    const tr = new AcpEventTranslator();
    const c = create();
    const feed = (u: any) => applyEvents(c, tr.translate(u).map((t) => t.event));

    feed({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "前の" } });
    feed({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "質問" } });
    feed({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "前の答え" } });
    applyEvents(c, tr.finishTurn().map((t) => t.event));

    expect(c.busy).toBe(false);
    expect(c.items).toEqual([
      { kind: "user", text: "前の質問" },
      { kind: "text", text: "前の答え", streaming: false },
    ]);
  });

  test("tool_call_update で省略された rawInput / rawOutput は前回の値を保持する", () => {
    const tr = new AcpEventTranslator();
    const c = create();
    addUser(c, "実行して");
    const feed = (u: any) => applyEvents(c, tr.translate(u).map((t) => t.event));

    feed({
      sessionUpdate: "tool_call", toolCallId: "tc-err", title: "Bash", kind: "execute",
      rawInput: { command: "false" }, rawOutput: "permission denied", status: "in_progress",
    });
    // locations のみの更新で以前の command が消えない
    feed({
      sessionUpdate: "tool_call_update", toolCallId: "tc-err",
      locations: [{ path: "/repo/script.sh" }],
    });
    // status: failed のみの更新で以前の rawOutput が結果本文として残る
    feed({
      sessionUpdate: "tool_call_update", toolCallId: "tc-err", status: "failed",
    });

    expect(c.items[1]).toMatchObject({
      kind: "tool", id: "tc-err", status: "error",
      input: { command: "false", file_path: "/repo/script.sh" },
      result: "permission denied",
    });
  });

  test("tool_call_update で content が明示置換された場合は古い差分を除去する", () => {
    const tr = new AcpEventTranslator();
    const c = create();
    addUser(c, "編集");
    const feed = (u: any) => applyEvents(c, tr.translate(u).map((t) => t.event));

    feed({
      sessionUpdate: "tool_call", toolCallId: "tc-clear", title: "Edit", kind: "edit", status: "in_progress",
      content: [{ type: "diff", path: "a.ts", oldText: "1\n", newText: "2\n" }],
    });
    feed({
      sessionUpdate: "tool_call_update", toolCallId: "tc-clear", status: "completed",
      content: [],
    });

    expect(c.edits.has("tc-clear")).toBe(false);
    expect((c.items[1] as any).diff).toBeUndefined();
  });

  test("history_prepend は送信済みの新規質問より前に履歴を差し込み、中断で新規質問を取り戻せる", () => {
    const c = create();
    addUser(c, "新しい質問");
    const idx = applyEvent(c, {
      type: "history_prepend",
      items: [
        { kind: "user", text: "過去の質問" },
        { kind: "text", text: "過去の答え", streaming: false },
      ],
    });

    expect(idx).toEqual([0, 1, 2]);
    expect(c.items).toEqual([
      { kind: "user", text: "過去の質問" },
      { kind: "text", text: "過去の答え", streaming: false },
      { kind: "user", text: "新しい質問" },
    ]);
    expect(interrupt(c, true)).toEqual({ text: "新しい質問", removed: true });
    expect(c.items).toEqual([
      { kind: "user", text: "過去の質問" },
      { kind: "text", text: "過去の答え", streaming: false },
    ]);
  });

  test("実機 agy acp のように title にパスが混ざる tool_call でも短いツール名へ正規化する", () => {
    expect(formatToolName("read_file", "read", "File ../../../demo.txt")).toBe("Read");
    expect(formatToolName("edit_file", "edit", "File ../../../demo.txt")).toBe("Edit");
    expect(formatToolName("run_command", "execute", "Running ls")).toBe("Bash");
    expect(formatToolName(undefined, "edit", "File src/app.ts")).toBe("Edit");
    expect(formatToolName(undefined, "other", "Custom Tool")).toBe("Custom Tool");
    expect(formatToolName("__proto__", "read", "x")).toBe("__proto__");
    expect(formatToolName("constructor", "read", "x")).toBe("constructor");

    const tr = new AcpEventTranslator();
    const c = create();
    addUser(c, "読んで");
    applyEvents(c, tr.translate({
      sessionUpdate: "tool_call", toolCallId: "tc-read", name: "read_file", kind: "read",
      title: "File ../../../demo.txt", locations: [{ path: "/repo/demo.txt" }],
      rawInput: { Path: "/repo/demo.txt" }, status: "completed",
    }).map((t) => t.event));

    expect(c.items[1]).toMatchObject({ kind: "tool", name: "Read", input: { file_path: "/repo/demo.txt" }, status: "done" });
  });
});
