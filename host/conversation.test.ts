import { describe, expect, test } from "bun:test";
import { addUser, apply, create, fail } from "./conversation";

const stream = (event: any, extra: any = {}) => ({ type: "stream_event", event, parent_tool_use_id: null, ...extra });
const start = (id: string) => stream({ type: "message_start", message: { id } });
const textStart = (index: number) => stream({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
const textDelta = (index: number, text: string) => stream({ type: "content_block_delta", index, delta: { type: "text_delta", text } });
const stop = (index: number) => stream({ type: "content_block_stop", index });

describe("会話の組み立て", () => {
  test("ユーザーの入力は発言として追加され、応答待ちになる", () => {
    const c = create();

    const changed = addUser(c, "図を描いて");

    expect(c.items).toEqual([{ kind: "user", text: "図を描いて" }]);
    expect(changed).toEqual([0]);
    expect(c.busy).toBe(true);
  });

  test("少しずつ届く文章は1つの発言に連結され、届き終わると書きかけでなくなる", () => {
    const c = create();
    apply(c, start("m1"));
    apply(c, textStart(0));
    apply(c, textDelta(0, "こん"));

    expect(c.items).toEqual([{ kind: "text", text: "こん", streaming: true }]);

    const changed = apply(c, textDelta(0, "にちは"));
    apply(c, stop(0));

    expect(changed).toEqual([0]);
    expect(c.items).toEqual([{ kind: "text", text: "こんにちは", streaming: false }]);
  });

  test("中身のない文章ブロックは発言にしない", () => {
    const c = create();
    apply(c, start("m1"));
    apply(c, textStart(0));
    apply(c, stop(0));

    expect(c.items).toEqual([]);
  });

  test("ツールの呼び出しは、少しずつ届く引数を組み立て、結果が届いたら完了にする", () => {
    const c = create();
    apply(c, start("m1"));
    apply(c, stream({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "t1", name: "Bash", input: {} } }));
    apply(c, stream({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"command": "ls' } }));
    apply(c, stream({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: ' -la"}' } }));
    apply(c, stop(1));

    expect(c.items[0]).toEqual({ kind: "tool", id: "t1", name: "Bash", input: { command: "ls -la" }, status: "running" });

    const changed = apply(c, { type: "user", parent_tool_use_id: null, message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "a.txt", is_error: false }] } });

    expect(changed).toEqual([0]);
    expect(c.items[0]).toEqual({ kind: "tool", id: "t1", name: "Bash", input: { command: "ls -la" }, status: "done", result: "a.txt" });
  });

  test("ツールの結果がブロックの配列で届いても文章として取り出し、失敗は失敗として記録する", () => {
    const c = create();
    apply(c, start("m1"));
    apply(c, stream({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t1", name: "Read", input: {} } }));
    apply(c, stop(0));

    apply(c, { type: "user", parent_tool_use_id: null, message: { content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "not found" }], is_error: true }] } });

    expect(c.items[0]).toMatchObject({ status: "error", result: "not found" });
  });

  test("少しずつ届いた発言は、あとから届く完成版で二重に追加しない", () => {
    const c = create();
    apply(c, start("m1"));
    apply(c, textStart(0));
    apply(c, textDelta(0, "はい"));
    apply(c, stop(0));

    apply(c, { type: "assistant", parent_tool_use_id: null, message: { id: "m1", content: [{ type: "text", text: "はい" }] } });

    expect(c.items).toHaveLength(1);
  });

  test("完成版しか届かなかった発言は、そこから追加する", () => {
    const c = create();

    apply(c, { type: "assistant", parent_tool_use_id: null, message: { id: "m9", content: [{ type: "text", text: "まとめ" }, { type: "tool_use", id: "t2", name: "Grep", input: { pattern: "x" } }] } });

    expect(c.items).toEqual([
      { kind: "text", text: "まとめ", streaming: false },
      { kind: "tool", id: "t2", name: "Grep", input: { pattern: "x" }, status: "running" },
    ]);
  });

  test("2つ目の応答メッセージは、同じ番号のブロックでも別の発言になる", () => {
    const c = create();
    apply(c, start("m1"));
    apply(c, textStart(0));
    apply(c, textDelta(0, "一つ目"));
    apply(c, stop(0));
    apply(c, start("m2"));
    apply(c, textStart(0));
    apply(c, textDelta(0, "二つ目"));

    expect(c.items.map((i: any) => i.text)).toEqual(["一つ目", "二つ目"]);
  });

  test("サブエージェントの中のやり取りは会話に出さない", () => {
    const c = create();

    apply(c, stream({ type: "message_start", message: { id: "s1" } }, { parent_tool_use_id: "t1" }));
    apply(c, { ...textStart(0), parent_tool_use_id: "t1" });
    apply(c, { ...textDelta(0, "内部"), parent_tool_use_id: "t1" });

    expect(c.items).toEqual([]);
  });

  test("ターンが終わると応答待ちが解け、書きかけの発言は確定する", () => {
    const c = create();
    addUser(c, "q");
    apply(c, start("m1"));
    apply(c, textStart(0));
    apply(c, textDelta(0, "途中"));

    apply(c, { type: "result", subtype: "success", is_error: false, result: "途中" });

    expect(c.busy).toBe(false);
    expect(c.items[1]).toEqual({ kind: "text", text: "途中", streaming: false });
  });

  test("失敗で終わったターンは、理由をエラーとして会話に出す", () => {
    const c = create();
    addUser(c, "q");

    apply(c, { type: "result", subtype: "error_during_execution", is_error: true, result: "API Error" });

    expect(c.items[1]).toEqual({ kind: "error", text: "API Error" });
  });

  test("今なにをしているか(考え中・出力中・ツール実行中)を追える", () => {
    const c = create();
    addUser(c, "q");
    expect(c.activity).toBe("waiting");

    apply(c, start("m1"));
    apply(c, stream({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } }));
    expect(c.activity).toBe("thinking");

    apply(c, textStart(1));
    apply(c, textDelta(1, "はい"));
    expect(c.activity).toBe("writing");

    apply(c, stream({ type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "t1", name: "Bash", input: {} } }));
    expect(c.activity).toBe("tool:Bash");

    apply(c, { type: "user", parent_tool_use_id: null, message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] } });
    expect(c.activity).toBe("waiting");

    apply(c, { type: "result", subtype: "success", is_error: false });
    expect(c.activity).toBeNull();
  });

  test("開始時の情報からセッションIDとモデルを覚える", () => {
    const c = create();

    apply(c, { type: "system", subtype: "init", session_id: "abc", model: "claude-opus-5-5" });

    expect(c.sessionId).toBe("abc");
    expect(c.model).toBe("claude-opus-5-5");
  });

  test("続けて2回質問したら、1つ目の応答が終わっても応答待ちのままにする", () => {
    const c = create();
    addUser(c, "一つ目");
    addUser(c, "二つ目");

    apply(c, { type: "result", is_error: false, result: "一つ目の答え" });

    expect(c.busy).toBe(true);
    expect(c.activity).toBe("waiting");

    apply(c, { type: "result", is_error: false, result: "二つ目の答え" });

    expect(c.busy).toBe(false);
    expect(c.activity).toBe(null);
  });

  test("Claude が落ちたときは、待っている質問がいくつあっても応答待ちを解き、理由を出す", () => {
    const c = create();
    addUser(c, "一つ目");
    addUser(c, "二つ目");

    const changed = fail(c, "claude が終了しました");

    expect(c.busy).toBe(false);
    expect(c.activity).toBe(null);
    expect(c.items[2]).toEqual({ kind: "error", text: "claude が終了しました" });
    expect(changed).toEqual([2]);
  });
});
