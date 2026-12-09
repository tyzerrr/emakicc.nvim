import { describe, expect, test } from "bun:test";
import { addUser, applyEvent, applyEvents, create, interrupt, pendingPermissions, resolvePermission } from "./conversation";
import { ProviderRegistry, type AgentProvider } from "./provider";

function stubProvider(id: string, onDispose?: () => void): AgentProvider {
  return {
    id,
    createSession: () => { throw new Error("not used"); },
    loadConversation: () => null,
    listSessions: () => [],
    dispose: () => onDispose?.(),
  };
}

describe("ProviderRegistry", () => {
  test("登録したプロバイダを ID で取得でき、不明な ID はエラーになる", () => {
    const reg = new ProviderRegistry();
    const claude = stubProvider("claude");
    const agy = stubProvider("antigravity");
    reg.register(claude);
    reg.register(agy);

    expect(reg.get("claude")).toBe(claude);
    expect(reg.get("antigravity")).toBe(agy);
    expect(reg.has("claude")).toBe(true);
    expect(reg.has("unknown")).toBe(false);
    expect(reg.ids()).toEqual(["claude", "antigravity"]);
    expect(() => reg.get("unknown")).toThrow("不明なプロバイダです: unknown");
  });

  test("dispose は登録されたすべてのプロバイダの後片付けを呼ぶ", () => {
    const reg = new ProviderRegistry();
    const disposed: string[] = [];
    reg.register(stubProvider("a", () => disposed.push("a")));
    reg.register(stubProvider("b", () => disposed.push("b")));

    reg.dispose();

    expect(disposed).toEqual(["a", "b"]);
  });
});

describe("applyEvent (プロバイダ非依存イベント)", () => {
  test("テキストのストリーミング・確定・独立テキストを組み立てる", () => {
    const c = create();
    addUser(c, "hello");

    expect(applyEvent(c, { type: "thinking" })).toEqual([]);
    expect(c.activity).toBe("thinking");

    expect(applyEvent(c, { type: "text_delta", text: "こん" })).toEqual([1]);
    expect(applyEvent(c, { type: "text_delta", text: "にちは" })).toEqual([1]);
    expect(c.activity).toBe("writing");
    expect(c.items[1]).toEqual({ kind: "text", text: "こんにちは", streaming: true });

    expect(applyEvent(c, { type: "text_done" })).toEqual([1]);
    expect(c.items[1]).toEqual({ kind: "text", text: "こんにちは", streaming: false });

    expect(applyEvent(c, { type: "text", text: "追記" })).toEqual([2]);
    expect(c.items[2]).toEqual({ kind: "text", text: "追記", streaming: false });
  });

  test("blockId 付きストリーミングの途中で次の質問を送っても、同じブロックの続きは元の発言に追記される", () => {
    const c = create();
    addUser(c, "1つ目");
    expect(applyEvent(c, { type: "text_delta", text: "前半", blockId: "b1" })).toEqual([1]);

    addUser(c, "2つ目");
    expect(applyEvent(c, { type: "text_delta", text: "後半", blockId: "b1" })).toEqual([1]);
    expect(applyEvent(c, { type: "text_done", blockId: "b1" })).toEqual([1]);
    // 別ブロックは新しい発言になる
    expect(applyEvent(c, { type: "text_delta", text: "2つ目の答え", blockId: "b2" })).toEqual([3]);

    expect(c.items).toEqual([
      { kind: "user", text: "1つ目" },
      { kind: "text", text: "前半後半", streaming: false },
      { kind: "user", text: "2つ目" },
      { kind: "text", text: "2つ目の答え", streaming: true },
    ]);
  });

  test("ツールの開始・引数更新・結果・差分・サブエージェント進捗を反映する", () => {
    const c = create();
    const edit = {
      path: "/repo/a.ts",
      before: "old\n",
      after: "new\n",
      hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-old", "+new"] }],
    };

    expect(applyEvent(c, { type: "tool_start", id: "t1", name: "Edit", input: {} })).toEqual([0]);
    expect(c.activity).toBe("tool:Edit");

    expect(applyEvent(c, { type: "tool_input", id: "t1", input: { file_path: "/repo/a.ts" } })).toEqual([0]);
    expect(applyEvent(c, { type: "subagent_tool_start", parentId: "t1", id: "c1", name: "Read", input: {} })).toEqual([0]);
    expect(applyEvent(c, { type: "subagent_tool_done", parentId: "t1", id: "c1", isError: false })).toEqual([0]);
    expect(applyEvent(c, { type: "tool_progress", parentId: "t1", description: "running", toolUses: 1, seconds: 2 })).toEqual([0]);
    expect(applyEvent(c, { type: "tool_result", id: "t1", result: "ok", isError: false, edit })).toEqual([0]);

    expect(c.activity).toBe("waiting");
    expect(c.items[0]).toMatchObject({
      kind: "tool",
      id: "t1",
      name: "Edit",
      input: { file_path: "/repo/a.ts" },
      status: "done",
      result: "ok",
      children: [{ id: "c1", name: "Read", status: "done" }],
      progress: { description: "running", toolUses: 1, seconds: 2 },
      diff: { added: 1, removed: 1, hidden: 0 },
    });
    expect(c.edits.get("t1")).toEqual(edit);
  });

  test("プロバイダ非依存の許可要求を解決し、effectiveDecision と meta を返す", () => {
    const c = create();
    const meta = { optionIds: { allow: "opt-1", always: "opt-2", deny: "opt-3" } };
    applyEvent(c, {
      type: "permission_request", id: "p1", tool: "Bash", input: { command: "ls" },
      alwaysLabel: "今後も許可", meta,
    });

    expect(pendingPermissions(c)).toEqual(["p1"]);
    const resolved = resolvePermission(c, "p1", "always")!;
    expect(resolved.effectiveDecision).toBe("always");
    expect(resolved.meta).toBe(meta);
    expect((c.items[0] as any).status).toBe("always");
  });

  test("alwaysLabel がない許可要求で always を選んでも allow に落ちる", () => {
    const c = create();
    applyEvent(c, { type: "permission_request", id: "p1", tool: "Bash", input: { command: "ls" }, meta: { id: 1 } });

    const resolved = resolvePermission(c, "p1", "always")!;
    expect(resolved.effectiveDecision).toBe("allow");
    expect((c.items[0] as any).status).toBe("allowed");
  });

  test("質問を取り戻した後は、turn_end まで遅れた応答を会話に出さない", () => {
    const c = create();
    addUser(c, "間違い");
    expect(interrupt(c, true)).toEqual({ text: "間違い", removed: true });

    const changed = applyEvents(c, [
      { type: "text_delta", text: "遅れた応答" },
      { type: "tool_start", id: "t1", name: "Read", input: {} },
      { type: "turn_end", isError: true, errorText: "aborted", interrupted: true },
    ]);

    expect(changed).toEqual([]);
    expect(c.items).toEqual([]);
    expect(c.busy).toBe(false);
    expect(c.discarding).toBe(false);
  });

  test("tasks / session_info / mode / usage / effort / model_label / notice を反映する", () => {
    const c = create();
    applyEvents(c, [
      { type: "session_info", sessionId: "s1", model: "m1", permissionMode: "default", version: "1.0", outputStyle: "concise" },
      { type: "mode", mode: "plan" },
      { type: "effort", effort: "high" },
      { type: "model_label", label: "Model 2" },
      { type: "usage", contextTokens: 500, contextWindow: 100000, costUsd: 0.12 },
      { type: "tasks", tasks: [{ id: "1", subject: "A", status: "in_progress" }] },
      { type: "notice", text: "区切り" },
    ]);

    expect(c.sessionId).toBe("s1");
    expect(c.model).toBe("m1");
    expect(c.permissionMode).toBe("plan");
    expect(c.effort).toBe("high");
    expect(c.modelLabel).toBe("Model 2");
    expect(c.contextTokens).toBe(500);
    expect(c.contextWindow).toBe(100000);
    expect(c.costUsd).toBe(0.12);
    expect(c.tasks).toEqual([{ id: "1", subject: "A", status: "in_progress" }]);
    expect(c.tasksVersion).toBe(1);
    expect(c.items).toEqual([{ kind: "notice", text: "区切り" }]);
  });
});
