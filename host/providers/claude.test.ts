import { describe, expect, test } from "bun:test";
import { addUser, applyEvents, create } from "../conversation";
import { ClaudeEventTranslator } from "./claude";

const stream = (event: any) => ({ type: "stream_event", event, parent_tool_use_id: null });

describe("ClaudeEventTranslator", () => {
  test("ストリーミングテキストと重複する完成版 assistant を正規化する", () => {
    const tr = new ClaudeEventTranslator();
    const c = create();
    addUser(c, "q");

    const feed = (msg: any) => applyEvents(c, tr.translate(msg).map((t) => t.event));
    feed(stream({ type: "message_start", message: { id: "m1" } }));
    feed(stream({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }));
    feed(stream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "こん" } }));
    feed(stream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "にちは" } }));
    const stop = tr.translate(stream({ type: "content_block_stop", index: 0 }));
    expect(stop).toEqual([{ event: { type: "text_done", blockId: "b1" }, visual: false }]);
    applyEvents(c, stop.map((t) => t.event));
    // すでにストリーム済みの assistant は重複追加しない
    feed({ type: "assistant", parent_tool_use_id: null, message: { id: "m1", content: [{ type: "text", text: "こんにちは" }] } });

    expect(c.items).toEqual([{ kind: "user", text: "q" }, { kind: "text", text: "こんにちは", streaming: false }]);
  });

  test("Edit の結果から差分と files_changed を生成し、タスクツールも変換する", () => {
    const tr = new ClaudeEventTranslator();
    const c = create();
    const feed = (msg: any) => tr.translate(msg).map((t) => t.event);

    applyEvents(c, feed({ type: "assistant", parent_tool_use_id: null, message: { id: "m1", content: [
      { type: "tool_use", id: "e1", name: "Edit", input: { file_path: "/repo/f.txt" } },
      { type: "tool_use", id: "t1", name: "TaskCreate", input: { subject: "やること" } },
    ] } }));

    const editEvents = feed({
      type: "user", parent_tool_use_id: null,
      message: { content: [
        { type: "tool_result", tool_use_id: "e1", content: "ok", is_error: false },
        { type: "tool_result", tool_use_id: "t1", content: "Task #1 created successfully", is_error: false },
      ] },
      tool_use_result: {
        filePath: "/repo/f.txt", originalFile: "a\nb\n",
        structuredPatch: [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 2, lines: [" a", "-b", "+B"] }],
      },
    });
    expect(editEvents.some((e) => e.type === "files_changed")).toBe(true);
    applyEvents(c, editEvents);

    expect(c.edits.get("e1")).toMatchObject({ path: "/repo/f.txt", before: "a\nb\n", after: "a\nB\n" });
    expect(c.tasks).toEqual([{ id: "1", subject: "やること", status: "pending" }]);
  });

  test("許可要求の suggestions を meta に保持し、result の effort / model / usage を抽出する", () => {
    const tr = new ClaudeEventTranslator();
    const initEvents = tr.translate({ type: "system", subtype: "init", session_id: "s1", model: "claude-opus-5-5" }).map((t) => t.event);
    expect(initEvents).toEqual([{ type: "session_info", sessionId: "s1", model: "claude-opus-5-5", permissionMode: undefined, version: undefined, outputStyle: undefined }]);

    const permEvents = tr.translate({
      type: "control_request", request_id: "r1",
      request: {
        subtype: "can_use_tool", tool_name: "Write", display_name: "Write",
        input: { file_path: "/a" }, permission_suggestions: [{ type: "setMode", mode: "acceptEdits" }],
      },
    }).map((t) => t.event);
    expect(permEvents).toEqual([{
      type: "permission_request", id: "r1", tool: "Write", input: { file_path: "/a" },
      description: undefined, alwaysLabel: "このセッションの編集をすべて許可",
      meta: { input: { file_path: "/a" }, suggestions: [{ type: "setMode", mode: "acceptEdits" }] },
    }]);

    const resEvents = tr.translate({
      type: "result", is_error: false, total_cost_usd: 0.4,
      modelUsage: { "claude-opus-5-5": { contextWindow: 1000000 } },
      result: "Set effort level to high (this session only)",
      ttft_ms: 120, duration_api_ms: 800,
    }).map((t) => t.event);
    expect(resEvents).toEqual([
      { type: "usage", costUsd: 0.4, contextWindow: 1000000 },
      { type: "effort", effort: "high" },
      { type: "turn_end", isError: false, errorText: undefined, interrupted: false, ttftMs: 120, apiMs: 800 },
    ]);
  });

  test("discarding 中に遅れて届いた assistant の使用量や TaskCreate 結果では状態を変えない", () => {
    const tr = new ClaudeEventTranslator();
    const c = create();
    c.contextTokens = 100;

    // 取り戻した質問に対する遅れた assistant (usage 付き) は破棄する
    expect(tr.translate({ type: "assistant", parent_tool_use_id: null, message: { id: "m1", content: [{ type: "text", text: "遅れた文" }], usage: { input_tokens: 999 } } }, true)).toEqual([]);

    // 取り戻した質問に対する遅れた TaskCreate と成功結果でもタスクを増やさない
    expect(tr.translate({ type: "assistant", parent_tool_use_id: null, message: { id: "m2", content: [{ type: "tool_use", id: "t1", name: "TaskCreate", input: { subject: "破棄タスク" } }] } }, true)).toEqual([]);
    const lateResult = tr.translate({ type: "user", parent_tool_use_id: null, message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "Task #1 created successfully", is_error: false }] } }, true);
    expect(lateResult).toEqual([{ event: { type: "files_changed" }, visual: false }]);

    // 次の正常なターンで別タスクを作っても、破棄したタスクは復活しない
    applyEvents(c, tr.translate({ type: "assistant", parent_tool_use_id: null, message: { id: "m3", content: [{ type: "tool_use", id: "t2", name: "TaskCreate", input: { subject: "本番タスク" } }] } }, false).map((t) => t.event));
    applyEvents(c, tr.translate({ type: "user", parent_tool_use_id: null, message: { content: [{ type: "tool_result", tool_use_id: "t2", content: "Task #2 created successfully", is_error: false }] } }, false).map((t) => t.event));

    expect(c.contextTokens).toBe(100);
    expect(c.tasks).toEqual([{ id: "2", subject: "本番タスク", status: "pending" }]);
  });
});
