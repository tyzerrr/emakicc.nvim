import { describe, expect, test } from "bun:test";
import { addUser, alwaysLabel, apply, create, fail, interrupt, pendingPermissions, permissionSummary, resolvePermission } from "./conversation";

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

// 本物の Claude Code は、中断されたターンを「実行中の失敗」として終わらせる
const interruptedResult = (extra: any = {}) => ({ type: "result", subtype: "error_during_execution", is_error: true, ...extra });

describe("応答の中断", () => {
  test("中断で終わったターンは、失敗として会話に出さない", () => {
    const c = create();
    addUser(c, "q");
    apply(c, start("m1"));
    apply(c, textDelta(0, "途中"));

    interrupt(c, false);
    apply(c, interruptedResult());

    expect(c.items).toEqual([{ kind: "user", text: "q" }, { kind: "text", text: "途中", streaming: false }]);
    expect(c.busy).toBe(false);
  });

  test("Claude Code が中断で終わったと知らせてきたターンも、失敗として出さない(別の画面から止められたとき)", () => {
    const c = create();
    addUser(c, "q");

    apply(c, interruptedResult({ terminal_reason: "aborted_streaming" }));

    expect(c.items).toEqual([{ kind: "user", text: "q" }]);
  });

  test("中断の次のターンが失敗したら、それは失敗として出す", () => {
    const c = create();
    addUser(c, "一つ目");
    interrupt(c, false);
    apply(c, interruptedResult());
    addUser(c, "二つ目");

    apply(c, { type: "result", subtype: "error_during_execution", is_error: true, result: "API Error" });

    expect(c.items.at(-1)).toEqual({ kind: "error", text: "API Error" });
  });

  test("応答を待っていないときの中断は覚えない(次のターンの失敗を隠さない)", () => {
    const c = create();

    interrupt(c, false);
    addUser(c, "q");
    apply(c, { type: "result", subtype: "error_during_execution", is_error: true, result: "API Error" });

    expect(c.items.at(-1)).toEqual({ kind: "error", text: "API Error" });
  });

  test("中断の後に Claude が落ちたら、落ちた理由は出す", () => {
    const c = create();
    addUser(c, "q");
    interrupt(c, false);

    fail(c, "claude が終了しました");

    expect(c.items.at(-1)).toEqual({ kind: "error", text: "claude が終了しました" });
  });
});

describe("送った質問の取り戻し", () => {
  test("応答がまだ何も出ていない質問は、中断すると会話から消え、本文が返る", () => {
    const c = create();
    addUser(c, "前の質問");
    apply(c, { type: "result", subtype: "success", is_error: false, result: "" });
    addUser(c, "間違えて送った質問");

    const text = interrupt(c, true);

    expect(text).toEqual({ text: "間違えて送った質問", removed: true });
    expect(c.items).toEqual([{ kind: "user", text: "前の質問" }]);
  });

  test("考えている途中(まだ何も画面に出ていない)でも取り戻せる", () => {
    const c = create();
    addUser(c, "q");
    apply(c, start("m1"));
    apply(c, stream({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } }));

    expect(interrupt(c, true)).toEqual({ text: "q", removed: true });
  });

  test("応答が出始めていても本文は返す。出たものは消さず、質問もそこまでの応答も会話に残す", () => {
    const c = create();
    addUser(c, "q");
    apply(c, start("m1"));
    apply(c, textDelta(0, "途中"));

    const text = interrupt(c, true);

    expect(text).toEqual({ text: "q", removed: false });
    expect(c.items).toEqual([{ kind: "user", text: "q" }, { kind: "text", text: "途中", streaming: true }]);
  });

  test("ツールを使い始めた後でも本文は返し、中断までの続きはふつうに会話に出す", () => {
    const c = create();
    addUser(c, "q");
    apply(c, start("m1"));
    apply(c, stream({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t1", name: "Agent", input: {} } }));

    const text = interrupt(c, true);
    apply(c, { type: "user", parent_tool_use_id: null, message: { content: [{ type: "tool_result", tool_use_id: "t1", is_error: true, content: "The user doesn't want to proceed" }] } });
    apply(c, interruptedResult());

    expect(text).toEqual({ text: "q", removed: false });
    expect(c.items.map((i) => i.kind)).toEqual(["user", "tool"]);
    expect((c.items[1] as any).status).toBe("error");
  });

  test("取り戻しを頼まれなければ(入力欄に打ちかけがあるとき)、質問を残す", () => {
    const c = create();
    addUser(c, "q");

    const text = interrupt(c, false);

    expect(text).toBeNull();
    expect(c.items).toEqual([{ kind: "user", text: "q" }]);
  });

  test("続けて2つ質問しているときは取り戻さない(止まるのは先の質問で、後の質問はそのまま答えられる)", () => {
    const c = create();
    addUser(c, "一つ目");
    addUser(c, "二つ目");

    expect(interrupt(c, true)).toBeNull();
    expect(c.items.length).toBe(2);
  });

  test("応答を待っていないときは、何も取り戻さない", () => {
    const c = create();
    addUser(c, "q");
    apply(c, { type: "result", subtype: "success", is_error: false, result: "" });

    expect(interrupt(c, true)).toBeNull();
    expect(c.items).toEqual([{ kind: "user", text: "q" }]);
  });

  test("取り戻した質問への応答が遅れて届いても、会話に出さない", () => {
    const c = create();
    addUser(c, "q");
    interrupt(c, true);

    apply(c, start("m1"));
    apply(c, textDelta(0, "遅れて届いた文章"));
    apply(c, { type: "assistant", parent_tool_use_id: null, message: { id: "m2", content: [{ type: "text", text: "完成版" }] } });
    apply(c, interruptedResult());

    expect(c.items).toEqual([]);
    expect(c.busy).toBe(false);
  });

  test("取り戻した後に送り直した質問には、ふつうに応答が出る", () => {
    const c = create();
    addUser(c, "間違い");
    interrupt(c, true);
    apply(c, interruptedResult());
    addUser(c, "直した質問");

    apply(c, start("m1"));
    apply(c, textDelta(0, "答え"));

    expect(c.items).toEqual([{ kind: "user", text: "直した質問" }, { kind: "text", text: "答え", streaming: true }]);
  });
});

const askWrite = (id = "req-1") => ({
  type: "control_request",
  request_id: id,
  request: {
    subtype: "can_use_tool", tool_name: "Write", display_name: "Write", tool_use_id: "toolu_1",
    input: { file_path: "/p/a.txt", content: "hi" }, description: "a.txt",
    permission_suggestions: [{ type: "setMode", mode: "acceptEdits", destination: "session" }],
  },
});

describe("ツールの許可の確認", () => {
  test("確認の要求は、答えを待つ発言になり、応答待ちのまま「許可待ち」の状態になる", () => {
    const c = create();
    addUser(c, "書いて");

    const changed = apply(c, askWrite());

    expect(changed).toEqual([1]);
    expect(c.items[1]).toEqual({
      kind: "permission", id: "req-1", tool: "Write", input: { file_path: "/p/a.txt", content: "hi" },
      description: "a.txt", status: "pending", always: "このセッションの編集をすべて許可",
    });
    expect(c.busy).toBe(true);
    expect(c.activity).toBe("permission");
    expect(pendingPermissions(c)).toEqual(["req-1"]);
  });

  test("許可すると、元の引数のまま実行するよう Claude Code に返す", () => {
    const c = create();
    apply(c, askWrite());

    const r = resolvePermission(c, "req-1", "allow")!;

    expect(r.response).toEqual({ behavior: "allow", updatedInput: { file_path: "/p/a.txt", content: "hi" } });
    expect(r.changed).toEqual([0]);
    expect((c.items[0] as any).status).toBe("allowed");
    expect(pendingPermissions(c)).toEqual([]);
    expect(c.activity).toBe("tool:Write");
  });

  test("今後も許可を選ぶと、Claude Code が提案した許可の規則も一緒に返す", () => {
    const c = create();
    apply(c, askWrite());

    const r = resolvePermission(c, "req-1", "always")!;

    expect(r.response).toEqual({
      behavior: "allow", updatedInput: { file_path: "/p/a.txt", content: "hi" },
      updatedPermissions: [{ type: "setMode", mode: "acceptEdits", destination: "session" }],
    });
    expect((c.items[0] as any).status).toBe("always");
  });

  test("提案がない確認で「今後も許可」を選んでも、その場の許可として扱う", () => {
    const c = create();
    const ask = askWrite();
    delete (ask.request as any).permission_suggestions;
    apply(c, ask);

    const r = resolvePermission(c, "req-1", "always")!;

    expect(r.response.updatedPermissions).toBeUndefined();
    expect((c.items[0] as any).status).toBe("allowed");
  });

  test("拒否すると、Claude が事情を分かる理由を添えて返す", () => {
    const c = create();
    apply(c, askWrite());

    const r = resolvePermission(c, "req-1", "deny")!;

    expect(r.response).toEqual({ behavior: "deny", message: "The user denied this tool use." });
    expect((c.items[0] as any).status).toBe("denied");
  });

  test("答え済みの確認や、知らない確認への答えは無視する(画面のボタンを二度押しても二重に返さない)", () => {
    const c = create();
    apply(c, askWrite());
    resolvePermission(c, "req-1", "allow");

    expect(resolvePermission(c, "req-1", "deny")).toBeNull();
    expect(resolvePermission(c, "nope", "allow")).toBeNull();
    expect((c.items[0] as any).status).toBe("allowed");
  });

  test("確認が複数たまったときは、届いた順に答える。ほかに待ちがあれば「許可待ち」のまま", () => {
    const c = create();
    apply(c, askWrite("req-1"));
    apply(c, askWrite("req-2"));
    expect(pendingPermissions(c)).toEqual(["req-1", "req-2"]);

    resolvePermission(c, "req-1", "allow");

    expect(pendingPermissions(c)).toEqual(["req-2"]);
    expect(c.activity).toBe("permission");
  });

  test("Claude Code が確認を取り下げたら(中断したとき)、答えを待たない表示にする", () => {
    const c = create();
    apply(c, askWrite());

    const changed = apply(c, { type: "control_cancel_request", request_id: "req-1" });

    expect(changed).toEqual([0]);
    expect((c.items[0] as any).status).toBe("cancelled");
    expect(pendingPermissions(c)).toEqual([]);
  });

  test("応答が終わったとき、答えを待ったままの確認は取り下げ扱いにする(ボタンを残さない)", () => {
    const c = create();
    addUser(c, "書いて");
    apply(c, askWrite());

    const changed = apply(c, { type: "result", subtype: "error_during_execution", is_error: true, result: "x" });

    expect((c.items[1] as any).status).toBe("cancelled");
    expect(changed).toContain(1);
  });

  test("Claude Code が落ちたときも、待ったままの確認を取り下げる", () => {
    const c = create();
    addUser(c, "書いて");
    apply(c, askWrite());

    fail(c, "落ちた");

    expect((c.items[1] as any).status).toBe("cancelled");
  });

  test("確認以外の要求(中断への返事など)は発言にしない", () => {
    const c = create();

    expect(apply(c, { type: "control_response", response: { subtype: "success", request_id: "x" } })).toEqual([]);
    expect(apply(c, { type: "control_request", request_id: "x", request: { subtype: "hook_callback" } })).toEqual([]);
    expect(c.items).toEqual([]);
  });
});

describe("「今後も許可」の見出し", () => {
  test("編集の一括許可・規則の追加・提案なしを、それぞれ分かる言葉にする", () => {
    expect(alwaysLabel([{ type: "setMode", mode: "acceptEdits", destination: "session" }])).toBe("このセッションの編集をすべて許可");
    expect(alwaysLabel([{ type: "addRules", behavior: "allow", destination: "localSettings", rules: [{ toolName: "Bash", ruleContent: "npm test:*" }] }]))
      .toBe("Bash(npm test:*) を許可して設定に保存");
    expect(alwaysLabel([{ type: "addRules", behavior: "allow", destination: "session", rules: [{ toolName: "WebFetch" }] }]))
      .toBe("WebFetch を許可(このセッションのみ)");
    expect(alwaysLabel(undefined)).toBeUndefined();
    expect(alwaysLabel([])).toBeUndefined();
  });
});

describe("確認の見出し", () => {
  test("コマンドなら1行目、ファイルならその場所、どちらもなければ説明を、短くして出す", () => {
    const c = create();
    apply(c, { ...askWrite("a"), request: { ...askWrite().request, tool_name: "Bash", input: { command: "make test\nmake e2e" } } });
    apply(c, askWrite("b"));
    apply(c, { ...askWrite("c"), request: { ...askWrite().request, input: { x: 1 }, description: "説明だけ" } });
    apply(c, { ...askWrite("d"), request: { ...askWrite().request, input: { command: "x".repeat(100) } } });

    expect(permissionSummary(c, "a")).toBe("make test");
    expect(permissionSummary(c, "b")).toBe("/p/a.txt");
    expect(permissionSummary(c, "c")).toBe("説明だけ");
    expect(permissionSummary(c, "d")).toBe("x".repeat(59) + "…");
    expect(permissionSummary(c, "nope")).toBe("");
  });
});

describe("会話の切り替わり", () => {
  test("/clear で会話が新しくなったら、そこからが新しい会話だと分かる印を入れる", () => {
    const c = create();
    addUser(c, "/clear");

    const changed = apply(c, { type: "conversation_reset" });

    expect(c.items.at(-1)).toEqual({ kind: "notice", text: "ここから新しい会話です(それまでの内容は Claude に引き継がれません)" });
    expect(changed).toEqual([1]);
  });

  test("会話が要約されたら、その位置に印を入れる", () => {
    const c = create();

    const changed = apply(c, { type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "manual", pre_tokens: 1000 } });

    expect(c.items).toEqual([{ kind: "notice", text: "ここまでの会話を要約しました" }]);
    expect(changed).toEqual([0]);
  });

  test("/clear の後に届く新しいセッションIDに切り替える", () => {
    const c = create();
    apply(c, { type: "system", subtype: "init", session_id: "old", model: "m" });
    apply(c, { type: "conversation_reset" });
    apply(c, { type: "system", subtype: "init", session_id: "new", model: "m" });

    expect(c.sessionId).toBe("new");
  });
});

describe("やることリスト", () => {
  const toolUse = (id: string, name: string, input: any) => ({ type: "assistant", message: { id: "m-" + id, content: [{ type: "tool_use", id, name, input }] }, parent_tool_use_id: null });
  const toolResult = (id: string, content: string, is_error = false) => ({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content, is_error }] }, parent_tool_use_id: null });

  test("TaskCreate の結果で番号が分かったら、リストに加える", () => {
    const c = create();
    apply(c, toolUse("t1", "TaskCreate", { subject: "テストを書く", description: "詳細" }));
    expect(c.tasks).toEqual([]);

    apply(c, toolResult("t1", "Task #1 created successfully: テストを書く"));

    expect(c.tasks).toEqual([{ id: "1", subject: "テストを書く", status: "pending" }]);
  });

  test("TaskUpdate で状態や題名を変え、deleted なら外す", () => {
    const c = create();
    apply(c, toolUse("t1", "TaskCreate", { subject: "A" }));
    apply(c, toolResult("t1", "Task #1 created successfully: A"));
    apply(c, toolUse("t2", "TaskCreate", { subject: "B" }));
    apply(c, toolResult("t2", "Task #2 created successfully: B"));

    apply(c, toolUse("t3", "TaskUpdate", { taskId: "1", status: "in_progress", subject: "A'" }));
    apply(c, toolResult("t3", "Updated task #1 status"));
    apply(c, toolUse("t4", "TaskUpdate", { taskId: "2", status: "deleted" }));
    apply(c, toolResult("t4", "Updated task #2 status"));

    expect(c.tasks).toEqual([{ id: "1", subject: "A'", status: "in_progress" }]);
  });

  test("失敗したツールではリストを変えない", () => {
    const c = create();
    apply(c, toolUse("t1", "TaskCreate", { subject: "A" }));
    apply(c, toolResult("t1", "error", true));

    expect(c.tasks).toEqual([]);
  });

  test("TodoWrite(古い版の Claude Code)は、渡されたリストで丸ごと置き換える", () => {
    const c = create();
    apply(c, toolUse("t1", "TodoWrite", { todos: [{ content: "A", status: "completed", activeForm: "A中" }, { content: "B", status: "pending" }] }));
    apply(c, toolResult("t1", "Todos have been modified successfully"));

    expect(c.tasks).toEqual([{ id: "1", subject: "A", status: "completed" }, { id: "2", subject: "B", status: "pending" }]);
  });

  test("リストが変わるたびに版が上がる(画面へ送り直す合図)", () => {
    const c = create();
    const before = c.tasksVersion;
    apply(c, toolUse("t1", "TaskCreate", { subject: "A" }));
    expect(c.tasksVersion).toBe(before);
    apply(c, toolResult("t1", "Task #1 created successfully: A"));
    expect(c.tasksVersion).toBe(before + 1);
  });
});

describe("サブエージェントの途中経過", () => {
  const agentUse = { type: "assistant", message: { id: "m1", content: [{ type: "tool_use", id: "agent1", name: "Agent", input: { description: "READMEを読む", prompt: "..." } }] }, parent_tool_use_id: null };
  const sub = (msg: any) => ({ ...msg, parent_tool_use_id: "agent1" });

  test("サブエージェントの中で動いたツールを、親のツールの行に子として積む", () => {
    const c = create();
    apply(c, agentUse);

    const changed = apply(c, sub({ type: "assistant", message: { id: "s1", content: [{ type: "tool_use", id: "r1", name: "Read", input: { file_path: "README.md" } }] } }));

    expect(changed).toEqual([0]);
    expect((c.items[0] as any).children).toEqual([{ id: "r1", name: "Read", input: { file_path: "README.md" }, status: "running" }]);
  });

  test("子のツールの結果が届いたら、その子を終わった印にする", () => {
    const c = create();
    apply(c, agentUse);
    apply(c, sub({ type: "assistant", message: { id: "s1", content: [{ type: "tool_use", id: "r1", name: "Read", input: {} }, { type: "tool_use", id: "g1", name: "Grep", input: {} }] } }));

    apply(c, sub({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "r1", content: "x" }, { type: "tool_result", tool_use_id: "g1", content: "e", is_error: true }] } }));

    expect((c.items[0] as any).children.map((ch: any) => ch.status)).toEqual(["done", "error"]);
  });

  test("サブエージェントの文章や最初の指示は、会話には出さない", () => {
    const c = create();
    apply(c, agentUse);
    apply(c, sub({ type: "user", message: { content: [{ type: "text", text: "指示" }] } }));
    apply(c, sub({ type: "assistant", message: { id: "s2", content: [{ type: "text", text: "途中の考え" }] } }));

    expect(c.items.length).toBe(1);
    expect((c.items[0] as any).children ?? []).toEqual([]);
  });

  test("進み具合の知らせ(今していること・ツールの回数・経過時間)を親のツールに付ける", () => {
    const c = create();
    apply(c, agentUse);

    apply(c, { type: "system", subtype: "task_progress", tool_use_id: "agent1", description: "Reading README.md", usage: { total_tokens: 10, tool_uses: 3, duration_ms: 4519 } });
    expect((c.items[0] as any).progress).toEqual({ description: "Reading README.md", toolUses: 3, seconds: 4 });

    const changed = apply(c, { type: "tool_progress", tool_use_id: "agent1-heartbeat-0", tool_name: "Agent", parent_tool_use_id: "agent1", elapsed_time_seconds: 30 });
    expect(changed).toEqual([0]);
    expect((c.items[0] as any).progress).toEqual({ description: "Reading README.md", toolUses: 3, seconds: 30 });
  });

  test("知らない親を指すものは無視する", () => {
    const c = create();
    expect(apply(c, { type: "assistant", message: { id: "s", content: [{ type: "tool_use", id: "x", name: "Read", input: {} }] }, parent_tool_use_id: "nope" })).toEqual([]);
    expect(apply(c, { type: "system", subtype: "task_progress", tool_use_id: "nope", usage: {} })).toEqual([]);
  });
});

describe("状態表示の材料", () => {
  test("init から許可のモード・バージョン・出力スタイルを覚える", () => {
    const c = create();
    apply(c, { type: "system", subtype: "init", session_id: "s", model: "claude-opus-5-5", permissionMode: "auto", claude_code_version: "2.1.321", output_style: "default" });

    expect([c.permissionMode, c.version, c.outputStyle]).toEqual(["auto", "2.1.321", "default"]);
  });

  test("最後の応答の使用量から、コンテキストに載っているトークン数を出す(サブエージェントの分は数えない)", () => {
    const c = create();
    const usage = { input_tokens: 2, cache_creation_input_tokens: 100, cache_read_input_tokens: 1000, output_tokens: 50 };
    apply(c, { type: "assistant", message: { id: "m1", content: [], usage }, parent_tool_use_id: null });
    expect(c.contextTokens).toBe(1152);

    apply(c, { type: "assistant", message: { id: "s1", content: [], usage: { input_tokens: 9, output_tokens: 9 } }, parent_tool_use_id: "agent" });
    expect(c.contextTokens).toBe(1152);
  });

  test("result から料金とコンテキストの大きさを覚える", () => {
    const c = create();
    apply(c, { type: "system", subtype: "init", session_id: "s", model: "claude-opus-5-5" });
    addUser(c, "x");

    apply(c, { type: "result", subtype: "success", total_cost_usd: 0.27, modelUsage: { "claude-haiku-5-5": { contextWindow: 200000 }, "claude-opus-5-5": { contextWindow: 1000000 } } });

    expect([c.costUsd, c.contextWindow]).toEqual([0.27, 1000000]);
  });

  test("/effort の結果から effort を覚える", () => {
    const c = create();
    addUser(c, "/effort high");

    apply(c, { type: "result", subtype: "success", result: "Set effort level to high (this session only): Comprehensive" });

    expect(c.effort).toBe("high");
  });

  test("/effort auto なら、/effort で選んだ値を忘れる(モデルの既定に戻る)", () => {
    const c = create();
    addUser(c, "/effort high");
    apply(c, { type: "result", subtype: "success", result: "Set effort level to high (this session only)" });
    addUser(c, "/effort auto");

    apply(c, { type: "result", subtype: "success", result: "Effort level set to auto (this session only)" });

    expect(c.effort).toBe("auto");
  });
});

describe("モードの切り替え", () => {
  test("会話の途中でモードを変えた知らせ(system status)で、今のモードを書き換える", () => {
    const c = create();
    apply(c, { type: "system", subtype: "init", session_id: "s", model: "m", permissionMode: "default" });

    expect(apply(c, { type: "system", subtype: "status", status: null, permissionMode: "plan", session_id: "s" })).toEqual([]);
    expect(c.permissionMode).toBe("plan");
  });
});

describe("/model で選んだモデル", () => {
  test("答えの表示名を覚えておき、次の init で本物の ID に置き換える", () => {
    const c = create();
    apply(c, { type: "system", subtype: "init", session_id: "s", model: "claude-opus-5-5" });
    addUser(c, "/model sonnet");

    apply(c, { type: "result", subtype: "success", result: "Set model to `Sonnet 5.5` for this session only" });
    expect(c.modelLabel).toBe("Sonnet 5.5");

    apply(c, { type: "system", subtype: "init", session_id: "s", model: "claude-sonnet-5-5" });
    expect(c.model).toBe("claude-sonnet-5-5");
    expect(c.modelLabel).toBeUndefined();
  });

  test("モデルが見つからなかったときは、何も変えない", () => {
    const c = create();
    addUser(c, "/model nope");
    apply(c, { type: "result", subtype: "success", result: "Model 'nope' not found" });
    expect(c.modelLabel).toBeUndefined();
  });
});

describe("編集の差分", () => {
  const toolUse = (id: string, name: string, input: any) => ({ type: "assistant", message: { id: "m-" + id, content: [{ type: "tool_use", id, name, input }] }, parent_tool_use_id: null });
  const toolResult = (id: string, content: string, toolUseResult: any, is_error = false) => ({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content, is_error }] }, parent_tool_use_id: null, tool_use_result: toolUseResult });
  const EDIT = {
    filePath: "/repo/f.txt", oldString: "b", newString: "B", originalFile: "a\nb\nc\n",
    structuredPatch: [{ oldStart: 1, oldLines: 3, newStart: 1, newLines: 3, lines: [" a", "-b", "+B", " c"] }],
  };

  test("Edit が終わったら、ツールの行に差分を付け、Neovim で比べるための前後の中身を覚える", () => {
    const c = create();
    apply(c, toolUse("e1", "Edit", { file_path: "/repo/f.txt", old_string: "b", new_string: "B" }));

    const changed = apply(c, toolResult("e1", "The file has been updated.", EDIT));

    expect(changed).toEqual([0]);
    expect(c.items[0]).toMatchObject({ kind: "tool", status: "done", diff: {
      added: 1, removed: 1, hidden: 0,
      rows: [{ sign: " ", text: "a", line: 1 }, { sign: "-", text: "b", line: 2 }, { sign: "+", text: "B", line: 2 }, { sign: " ", text: "c", line: 3 }],
    } });
    expect(c.edits.get("e1")).toEqual({ path: "/repo/f.txt", before: "a\nb\nc\n", after: "a\nB\nc\n", hunks: EDIT.structuredPatch });
  });

  test("失敗した編集や、ファイルを書き換えないツールには付けない", () => {
    const c = create();
    apply(c, toolUse("e1", "Edit", { file_path: "/repo/f.txt" }));
    apply(c, toolResult("e1", "String not found", "Error: String to replace not found in file.", true));
    apply(c, toolUse("r1", "Read", { file_path: "/repo/f.txt" }));
    apply(c, toolResult("r1", "a", { type: "text", file: { filePath: "/repo/f.txt", content: "a" } }));

    expect(c.items.map((i: any) => i.diff)).toEqual([undefined, undefined]);
    expect(c.edits.size).toBe(0);
  });
});
