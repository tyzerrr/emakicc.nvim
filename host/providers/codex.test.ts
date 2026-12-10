import { describe, expect, test } from "bun:test";
import { addUser, applyEvents, create } from "../conversation";
import { CodexEventTranslator, inferCodexMode, resolveCodexCommand, sandboxToPolicy, translateCodexHistoryTurns } from "./codex";

describe("resolveCodexCommand", () => {
  test("既定は codex app-server --stdio で、providers.codex があれば上書きする", () => {
    expect(resolveCodexCommand({ cwd: "/x" })).toEqual({ cmd: "codex", args: ["app-server", "--stdio"] });
    expect(resolveCodexCommand({ cwd: "/x", providers: { codex: { cmd: "/opt/codex", args: ["app-server"] } } }))
      .toEqual({ cmd: "/opt/codex", args: ["app-server"] });
  });
});

describe("inferCodexMode / sandboxToPolicy", () => {
  test("approvalPolicy と sandbox の組み合わせからモード名を判定する", () => {
    expect(inferCodexMode("on-request", { type: "workspaceWrite" })).toBe("default");
    expect(inferCodexMode("never", { type: "workspaceWrite" })).toBe("auto");
    expect(inferCodexMode("on-request", { type: "readOnly" })).toBe("plan");
    expect(inferCodexMode("never", { type: "dangerFullAccess" })).toBe("full-access");
  });

  test("sandbox 名を turn/start 用の SandboxPolicy へ変換する", () => {
    expect(sandboxToPolicy("read-only", "/repo")).toEqual({ type: "readOnly", networkAccess: false });
    expect(sandboxToPolicy("danger-full-access", "/repo")).toEqual({ type: "dangerFullAccess" });
    expect(sandboxToPolicy("workspace-write", "/repo")).toMatchObject({ type: "workspaceWrite", writableRoots: ["/repo"] });
  });
});

describe("CodexEventTranslator", () => {
  test("思考・テキスト差分・コマンド実行・ファイル変更差分・計画・使用量を変換する", () => {
    const tr = new CodexEventTranslator();
    const c = create();
    addUser(c, "直して");
    const feed = (method: string, params: any) => applyEvents(c, tr.translate(method, params).map((t) => t.event));

    feed("item/reasoning/summaryTextDelta", { delta: "検討中" });
    expect(c.activity).toBe("thinking");

    feed("item/agentMessage/delta", { itemId: "m1", delta: "了解" });
    feed("item/agentMessage/delta", { itemId: "m1", delta: "です" });
    expect(c.items[1]).toEqual({ kind: "text", text: "了解です", streaming: true });
    feed("item/completed", { item: { type: "agentMessage", id: "m1", text: "了解です" } });
    expect(c.items[1]).toEqual({ kind: "text", text: "了解です", streaming: false });

    feed("item/started", { item: { type: "commandExecution", id: "cmd1", command: "bun test", cwd: "/repo", status: "inProgress" } });
    expect(c.items[2]).toMatchObject({ kind: "tool", id: "cmd1", name: "Bash", input: { command: "bun test", cwd: "/repo" }, status: "running" });

    const cmdDone = tr.translate("item/completed", {
      item: { type: "commandExecution", id: "cmd1", command: "bun test", cwd: "/repo", status: "completed", exitCode: 0, aggregatedOutput: "ok" },
    });
    expect(cmdDone.some((e) => e.event.type === "files_changed")).toBe(true);
    applyEvents(c, cmdDone.map((e) => e.event));
    expect(c.items[2]).toMatchObject({ kind: "tool", id: "cmd1", status: "done", result: "ok" });

    feed("item/started", {
      item: { type: "fileChange", id: "fc1", status: "inProgress", changes: [{ path: "src/app.ts", kind: { type: "update", move_path: null }, diff: "" }] },
    });
    expect(tr.filePathForItem("fc1")).toBe("src/app.ts");

    feed("item/completed", {
      item: {
        type: "fileChange", id: "fc1", status: "completed",
        changes: [{ path: "src/app.ts", kind: { type: "update", move_path: null }, diff: "@@ -1,2 +1,2 @@\n line1\n-line2\n+LINE2" }],
      },
    });
    expect(c.items[3]).toMatchObject({ kind: "tool", id: "fc1", name: "Edit", status: "done", diff: { added: 1, removed: 1, hidden: 0 } });
    expect(c.edits.get("fc1")?.path).toBe("src/app.ts");

    feed("turn/plan/updated", {
      plan: [
        { step: "読む", status: "completed" },
        { step: "直す", status: "inProgress" },
        { step: "確認", status: "pending" },
      ],
    });
    expect(c.tasks).toEqual([
      { id: "1", subject: "読む", status: "completed" },
      { id: "2", subject: "直す", status: "in_progress" },
      { id: "3", subject: "確認", status: "pending" },
    ]);

    feed("thread/tokenUsage/updated", { tokenUsage: { last: { totalTokens: 2500 }, modelContextWindow: 200000 } });
    expect(c.contextTokens).toBe(2500);
    expect(c.contextWindow).toBe(200000);
  });

  test("discarding 中は視覚更新を捨て、ツール完了の files_changed のみ通す", () => {
    const tr = new CodexEventTranslator();
    expect(tr.translate("item/agentMessage/delta", { itemId: "m1", delta: "遅れた文" }, true)).toEqual([]);
    expect(tr.translate("thread/tokenUsage/updated", { tokenUsage: { last: { totalTokens: 100 } } }, true)).toEqual([]);
    expect(tr.translate("item/completed", { item: { type: "commandExecution", id: "c1", status: "completed" } }, true))
      .toEqual([{ event: { type: "files_changed" }, visual: false }]);
  });
});

describe("translateCodexHistoryTurns", () => {
  test("thread/resume や thread/fork の turns 配列を過去の会話イベント列へ変換する", () => {
    const events = translateCodexHistoryTurns([
      {
        id: "turn-1",
        items: [
          { type: "userMessage", id: "u1", content: [{ type: "text", text: "前の質問", text_elements: [] }] },
          { type: "agentMessage", id: "a1", text: "前の答え" },
        ],
      },
    ]);
    const c = create();
    applyEvents(c, events);
    expect(c.busy).toBe(false);
    expect(c.items).toEqual([
      { kind: "user", text: "前の質問" },
      { kind: "text", text: "前の答え", streaming: false },
    ]);
  });
});
