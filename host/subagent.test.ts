import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyEvents, create, listSubagents } from "./conversation";
import { ClaudeEventTranslator, ClaudeProvider } from "./providers/claude";
import { loadSubagentTranscript, loadTranscript, projectDirName } from "./transcript";

describe("Claude サブエージェントの会話記録と復元", () => {
  test("parent_tool_use_id 付きの指示・応答・ツール・差分を親会話へ漏らさずサブエージェント専用会話へ積む", () => {
    const c = create();
    const tr = new ClaudeEventTranslator();
    const feed = (msg: any) => applyEvents(c, tr.translate(msg).map((t) => t.event));

    feed({ type: "assistant", parent_tool_use_id: null, message: { id: "m1", content: [{ type: "tool_use", id: "agent-1", name: "Agent", input: { description: "コード調査", subagent_type: "Explore", prompt: "調べて" } }] } });
    feed({ type: "system", subtype: "task_started", tool_use_id: "agent-1", description: "コード調査", subagent_type: "Explore" });
    feed({ type: "user", parent_tool_use_id: "agent-1", message: { role: "user", content: [{ type: "text", text: "src/app.ts を調べて" }] } });
    feed({ type: "assistant", parent_tool_use_id: "agent-1", message: { id: "s1", content: [{ type: "text", text: "確認します。" }, { type: "tool_use", id: "sub-edit-1", name: "Edit", input: { file_path: "src/app.ts", old_string: "a", new_string: "b" } }] } });
    feed({
      type: "user",
      parent_tool_use_id: "agent-1",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "sub-edit-1", content: "ok", is_error: false }] },
      tool_use_result: { originalFile: "a\n", structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-a", "+b"] }] },
    });
    feed({
      type: "user",
      parent_tool_use_id: null,
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "agent-1", content: "調査が完了しました。", is_error: false }] },
      tool_use_result: { agentId: "a1234567890", status: "completed", totalToolUseCount: 1 },
    });

    // 親会話には Agent ツール 1 件だけ(サブエージェント内の文章は漏れない)
    expect(c.items.length).toBe(1);
    expect(c.items[0]).toMatchObject({
      kind: "tool",
      id: "agent-1",
      name: "Agent",
      status: "done",
      subagent: { title: "コード調査", subagentType: "Explore", agentId: "a1234567890" },
    });

    // サブエージェント専用の会話には、指示・途中の文章・ツール・差分・最終応答が揃っている
    const sub = c.subagents.get("agent-1")!;
    expect(sub.agentId).toBe("a1234567890");
    expect(sub.conversation.items.map((it) => it.kind)).toEqual(["user", "text", "tool", "text"]);
    expect((sub.conversation.items[0] as any).text).toBe("src/app.ts を調べて");
    expect((sub.conversation.items[1] as any).text).toBe("確認します。");
    expect((sub.conversation.items[2] as any).diff?.added).toBe(1);
    expect((sub.conversation.items[3] as any).text).toBe("調査が完了しました。");
    expect(sub.conversation.edits.has("sub-edit-1")).toBe(true);

    expect(listSubagents(c)).toEqual([
      { id: "agent-1", title: "コード調査", subagentType: "Explore", agentId: "a1234567890", status: "done", toolCount: 1 },
    ]);
  });

  test("親 JSONL から agentId を拾い、isSidechain: true のサブエージェント JSONL を会話として復元できる", () => {
    const parentLines = [
      JSON.stringify({ type: "user", isSidechain: false, message: { role: "user", content: "調べて" } }),
      JSON.stringify({ type: "assistant", isSidechain: false, message: { id: "m1", role: "assistant", content: [{ type: "tool_use", id: "toolu_agent", name: "Agent", input: { description: "履歴調査", subagent_type: "Explore", prompt: "詳細を調べて" } }] } }),
      JSON.stringify({
        type: "user",
        isSidechain: false,
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_agent", content: "要約です" }] },
        toolUseResult: { agentId: "deadbeef123", status: "completed", totalToolUseCount: 2 },
      }),
    ];
    const parentConv = loadTranscript(parentLines);
    expect(listSubagents(parentConv)).toEqual([
      { id: "toolu_agent", title: "履歴調査", subagentType: "Explore", agentId: "deadbeef123", status: "done", toolCount: 2 },
    ]);

    const subLines = [
      JSON.stringify({ type: "user", isSidechain: true, agentId: "deadbeef123", message: { role: "user", content: "詳細を調べて" } }),
      JSON.stringify({ type: "user", isSidechain: true, isMeta: true, agentId: "deadbeef123", message: { role: "user", content: "meta は除外" } }),
      JSON.stringify({ type: "assistant", isSidechain: true, agentId: "deadbeef123", message: { id: "sm1", role: "assistant", content: [{ type: "text", text: "ファイルを確認します。" }, { type: "tool_use", id: "st1", name: "Read", input: { file_path: "README.md" } }] } }),
      JSON.stringify({ type: "user", isSidechain: true, agentId: "deadbeef123", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "st1", content: "# Title" }] } }),
      JSON.stringify({ type: "assistant", isSidechain: true, agentId: "deadbeef123", message: { id: "sm2", role: "assistant", content: [{ type: "text", text: "タイトルは # Title でした。" }] } }),
    ];
    const subConv = loadSubagentTranscript(subLines);
    expect(subConv.items.map((it) => it.kind)).toEqual(["user", "text", "tool", "text"]);
    expect((subConv.items[0] as any).text).toBe("詳細を調べて");
    expect((subConv.items[3] as any).text).toBe("タイトルは # Title でした。");
  });

  test("ClaudeProvider.loadSubagentConversation が ~/.claude/projects/<project>/<sessionId>/subagents/agent-<agentId>.jsonl を読む", () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "emakicc-sub-home-"));
    const prevHome = process.env.HOME;
    try {
      process.env.HOME = fakeHome;
      const cwd = "/tmp/sample-proj";
      const sessionId = "11111111-1111-1111-1111-111111111111";
      const agentId = "abc12345";
      const subDir = join(fakeHome, ".claude", "projects", projectDirName(cwd), sessionId, "subagents");
      mkdirSync(subDir, { recursive: true });
      writeFileSync(
        join(subDir, `agent-${agentId}.jsonl`),
        [
          JSON.stringify({ type: "user", isSidechain: true, message: { role: "user", content: "ディスク上の指示" } }),
          JSON.stringify({ type: "assistant", isSidechain: true, message: { id: "a1", role: "assistant", content: [{ type: "text", text: "ディスク上の応答" }] } }),
        ].join("\n") + "\n",
      );

      const provider = new ClaudeProvider();
      const loaded = provider.loadSubagentConversation({ cwd }, sessionId, agentId);
      expect(loaded).not.toBeNull();
      expect(loaded!.items).toEqual([
        { kind: "user", text: "ディスク上の指示" },
        { kind: "text", text: "ディスク上の応答", streaming: false },
      ]);
      // パストラバーサルは拒否される
      expect(provider.loadSubagentConversation({ cwd }, sessionId, "../evil")).toBeNull();
    } finally {
      process.env.HOME = prevHome;
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });
});
