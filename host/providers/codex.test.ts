import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { addUser, applyEvents, create } from "../conversation";
import type { AgentEvent } from "../provider";
import {
  buildCodexTurnInput, CodexEventTranslator, CodexProvider, inferCodexMode,
  registerCodexSkills, resolveCodexCommand, sandboxToPolicy, translateCodexHistoryTurns,
} from "./codex";

const FAKE_CODEX = resolve(import.meta.dir, "../../e2e/fake-codex.ts");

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
    expect(tr.fileChangeTargetForItem("fc1")).toEqual({ paths: ["src/app.ts"], incomplete: false });

    feed("item/completed", {
      item: {
        type: "fileChange", id: "fc1", status: "completed",
        changes: [{ path: "src/app.ts", kind: { type: "update", move_path: null }, diff: "@@ -1,2 +1,2 @@\n line1\n-line2\n+LINE2" }],
      },
    });
    expect(c.items[3]).toMatchObject({ kind: "tool", id: "fc1", name: "Edit", status: "done", diff: { added: 1, removed: 1, hidden: 0 } });
    expect(c.edits.get("fc1")?.path).toBe("src/app.ts");

    // 複数ファイルの変更はファイルごとにツール項目と差分を保持し、承認対象も全パスを保持する
    feed("item/started", {
      item: {
        type: "fileChange", id: "fc-multi", status: "inProgress",
        changes: [
          { path: "src/a.ts", kind: { type: "update", move_path: null }, diff: "" },
          { path: "src/b.ts", kind: { type: "add", move_path: null }, diff: "" },
        ],
      },
    });
    expect(tr.fileChangeTargetForItem("fc-multi")).toEqual({ paths: ["src/a.ts", "src/b.ts"], incomplete: false });
    feed("item/completed", {
      item: {
        type: "fileChange", id: "fc-multi", status: "completed",
        changes: [
          { path: "src/a.ts", kind: { type: "update", move_path: null }, diff: "@@ -1,1 +1,1 @@\n-old\n+new" },
          // add の本文が unified diff に見える文字列でも、全行追加として扱う
          { path: "src/b.ts", kind: { type: "add", move_path: null }, diff: "@@ -1 +1 @@\n-old\n+new\n" },
          // delete の本文は削除前コンテンツから空文字列への差分として保持する
          { path: "src/c.ts", kind: { type: "delete", move_path: null }, diff: "obsolete\n" },
        ],
      },
    });
    expect(c.edits.get("fc-multi")?.path).toBe("src/a.ts");
    expect(c.edits.get("fc-multi#1")).toMatchObject({
      path: "src/b.ts",
      before: "",
      after: "@@ -1 +1 @@\n-old\n+new\n",
      hunks: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 3, lines: ["+@@ -1 +1 @@", "+-old", "++new"] }],
    });
    expect(c.edits.get("fc-multi#2")).toMatchObject({
      path: "src/c.ts",
      before: "obsolete\n",
      after: "",
      hunks: [{ oldStart: 1, oldLines: 1, newStart: 0, newLines: 0, lines: ["-obsolete"] }],
    });
    expect(c.items.some((i) => i.kind === "tool" && i.id === "fc-multi#1" && i.name === "Write" && i.status === "done")).toBe(true);
    expect(c.items.some((i) => i.kind === "tool" && i.id === "fc-multi#2" && i.name === "Edit" && i.status === "done")).toBe(true);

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
  test("thread/resume や thread/fork の turns 配列を過去の会話イベント列へ変換し、複数ファイル差分も復元する", () => {
    const events = translateCodexHistoryTurns([
      {
        id: "turn-1",
        items: [
          { type: "userMessage", id: "u1", content: [{ type: "skill", name: "review-pr", path: "/skills/review-pr/SKILL.md" }, { type: "text", text: "前の質問", text_elements: [] }] },
          {
            type: "fileChange", id: "fc-hist", status: "completed",
            changes: [
              { path: "a.ts", kind: { type: "update" }, diff: "@@ -1,1 +1,1 @@\n-1\n+2" },
              { path: "b.ts", kind: { type: "update" }, diff: "@@ -1,1 +1,1 @@\n-x\n+y" },
            ],
          },
          { type: "agentMessage", id: "a1", text: "前の答え" },
        ],
      },
    ]);
    const c = create();
    applyEvents(c, events);
    expect(c.busy).toBe(false);
    expect(c.items[0]).toEqual({ kind: "user", text: "/review-pr\n前の質問" });
    expect(c.edits.get("fc-hist")?.path).toBe("a.ts");
    expect(c.edits.get("fc-hist#1")?.path).toBe("b.ts");
    expect(c.items.at(-1)).toEqual({ kind: "text", text: "前の答え", streaming: false });
  });
});

describe("registerCodexSkills / buildCodexTurnInput", () => {
  test("スキルのパスを保持して skill 入力へ変換し、組み込み・ローカルコマンドと同名なら skill: で区別する", () => {
    const skills = registerCodexSkills([{
      cwd: "/repo",
      skills: [
        { name: "review-pr", path: "/skills/review-pr/SKILL.md", description: "PR review", enabled: true },
        { name: "compact", path: "/skills/compact/SKILL.md", description: "Compact skill", enabled: true },
        { name: "resume", path: "/skills/resume/SKILL.md", description: "Resume skill", enabled: true },
        { name: "disabled", path: "/skills/disabled/SKILL.md", description: "Off", enabled: false },
      ],
    }]);
    expect(skills.map((s) => ({ commandName: s.commandName, name: s.name, aliases: s.aliases }))).toEqual([
      { commandName: "review-pr", name: "review-pr", aliases: [] },
      { commandName: "skill:compact", name: "compact", aliases: ["compact"] },
      { commandName: "skill:resume", name: "resume", aliases: ["resume"] },
    ]);

    expect(buildCodexTurnInput("/review-pr", skills)).toEqual([
      { type: "skill", name: "review-pr", path: "/skills/review-pr/SKILL.md" },
    ]);
    expect(buildCodexTurnInput("/review-pr focus on diff", skills)).toEqual([
      { type: "skill", name: "review-pr", path: "/skills/review-pr/SKILL.md" },
      { type: "text", text: "focus on diff", text_elements: [] },
    ]);
    expect(buildCodexTurnInput("/skill:compact extra", skills)).toEqual([
      { type: "skill", name: "compact", path: "/skills/compact/SKILL.md" },
      { type: "text", text: "extra", text_elements: [] },
    ]);
    expect(buildCodexTurnInput("/skill:resume", skills)).toEqual([
      { type: "skill", name: "resume", path: "/skills/resume/SKILL.md" },
    ]);
    expect(buildCodexTurnInput("/compact", skills)).toEqual([
      { type: "text", text: "/compact", text_elements: [] },
    ]);
  });
});

describe("CodexProvider のタイムアウトと異常系", () => {
  const waitUntil = async (fn: () => boolean, ms = 3000) => {
    const deadline = Date.now() + ms;
    while (!fn()) {
      if (Date.now() > deadline) throw new Error("timeout");
      await new Promise((r) => setTimeout(r, 10));
    }
  };

  test("skills/list が応答しなくてもタイムアウト後にスレッドを開始し、最初の質問を処理できる", async () => {
    const prev = process.env.FAKE_CODEX_HANG_SKILLS;
    process.env.FAKE_CODEX_HANG_SKILLS = "1";
    const provider = new CodexProvider({ discoveryTimeoutMs: 120, initTimeoutMs: 3000 });
    const conv = create();
    const events: AgentEvent[] = [];
    const session = provider.createSession(
      { cwd: process.cwd(), providers: { codex: { cmd: FAKE_CODEX, args: [] } } },
      {},
      conv,
      {
        onEvent: (e) => { events.push(e); applyEvents(conv, [e]); },
        onCapabilities: () => {},
        onStatus: () => {},
        onError: () => {},
        onSpawn: () => {},
        onInit: () => {},
        onExit: () => {},
      },
    );
    try {
      session.prompt("疎通テスト");
      await waitUntil(() => events.some((e) => e.type === "turn_end"));
      expect(events.some((e) => e.type === "turn_end" && !e.isError)).toBe(true);
      expect(conv.items.some((i) => i.kind === "text" && i.text.includes("codexこたえ: 疎通テスト"))).toBe(true);
    } finally {
      session.stop();
      if (prev === undefined) delete process.env.FAKE_CODEX_HANG_SKILLS;
      else process.env.FAKE_CODEX_HANG_SKILLS = prev;
    }
  });

  test("必須 RPC(thread/start)がタイムアウトしたら停止してエラーを通知する", async () => {
    const prev = process.env.FAKE_CODEX_HANG_THREAD_START;
    process.env.FAKE_CODEX_HANG_THREAD_START = "1";
    const provider = new CodexProvider({ discoveryTimeoutMs: 100, initTimeoutMs: 400 });
    const conv = create();
    const events: AgentEvent[] = [];
    const errors: string[] = [];
    let initialized = false;
    const session = provider.createSession(
      { cwd: process.cwd(), providers: { codex: { cmd: FAKE_CODEX, args: [] } } },
      {},
      conv,
      {
        onEvent: (e) => { events.push(e); applyEvents(conv, [e]); },
        onCapabilities: () => {},
        onStatus: () => {},
        onError: (m) => errors.push(m),
        onSpawn: () => {},
        onInit: () => { initialized = true; },
        onExit: () => {},
      },
    );
    try {
      session.prompt("待たされない質問");
      await waitUntil(() => events.some((e) => e.type === "turn_end"));
      expect(initialized).toBe(true);
      expect(errors.some((m) => m.includes("thread/start がタイムアウトしました"))).toBe(true);
      expect(events.some((e) => e.type === "turn_end" && e.isError)).toBe(true);
    } finally {
      session.stop();
      if (prev === undefined) delete process.env.FAKE_CODEX_HANG_THREAD_START;
      else process.env.FAKE_CODEX_HANG_THREAD_START = prev;
    }
  });

  test("turn/start の応答待ち中に stop() しても未処理の Promise 拒否を起こさない", async () => {
    const prevHang = process.env.FAKE_CODEX_HANG_TURN_START;
    const prevLog = process.env.FAKE_CODEX_LOG;
    const tmpDir = mkdtempSync(join(tmpdir(), "emakicc-codex-unit-"));
    const logFile = join(tmpDir, "codex.log");
    process.env.FAKE_CODEX_HANG_TURN_START = "1";
    process.env.FAKE_CODEX_LOG = logFile;
    const readLogs = () => (existsSync(logFile) ? readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
    const isAlive = (pid: number) => {
      try { process.kill(pid, 0); return true; } catch { return false; }
    };
    const provider = new CodexProvider();
    const conv = create();
    let ready = false;
    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown) => unhandled.push(err);
    process.on("unhandledRejection", onUnhandled);
    const session = provider.createSession(
      { cwd: process.cwd(), providers: { codex: { cmd: FAKE_CODEX, args: [] } } },
      {},
      conv,
      {
        onEvent: (e) => { if (e.type === "session_info") ready = true; },
        onCapabilities: () => {},
        onStatus: () => {},
        onError: () => {},
        onSpawn: () => {},
        onInit: () => {},
        onExit: () => {},
      },
    );
    try {
      session.start();
      await waitUntil(() => ready);
      session.prompt("応答が返らない質問");
      // 偽サーバーが turn/start を受信したことを確認してから停止する
      await waitUntil(() => readLogs().some((e) => e.event === "turn.start.hanging"));
      const childPid = readLogs().find((e) => e.event === "start")?.pid as number;
      expect(typeof childPid).toBe("number");
      session.stop();
      await waitUntil(() => readLogs().some((e) => e.event === "unsubscribe") && !isAlive(childPid));
      await new Promise((r) => setImmediate(r));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      if (prevHang === undefined) delete process.env.FAKE_CODEX_HANG_TURN_START;
      else process.env.FAKE_CODEX_HANG_TURN_START = prevHang;
      if (prevLog === undefined) delete process.env.FAKE_CODEX_LOG;
      else process.env.FAKE_CODEX_LOG = prevLog;
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("listSessions は thread/list の失敗を空配列へ握り潰さずエラーを伝播する", async () => {
    const prev = process.env.FAKE_CODEX_FAIL_LIST;
    process.env.FAKE_CODEX_FAIL_LIST = "1";
    const provider = new CodexProvider({ listTimeoutMs: 3000 });
    try {
      await expect(provider.listSessions({ cwd: process.cwd(), providers: { codex: { cmd: FAKE_CODEX, args: [] } } }))
        .rejects.toThrow("simulated thread/list failure");
    } finally {
      provider.dispose();
      if (prev === undefined) delete process.env.FAKE_CODEX_FAIL_LIST;
      else process.env.FAKE_CODEX_FAIL_LIST = prev;
    }
  });
});
