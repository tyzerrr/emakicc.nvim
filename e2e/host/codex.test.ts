import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLEAN, killStrays, ROOT, startHost, type Host } from "./harness";

afterAll(killStrays);

const FAKE_CODEX = join(ROOT, "e2e/fake-codex.ts");

describe("Codex プロバイダ", () => {
  let h: Host;
  let logDir: string;
  let codexLog: string;
  beforeAll(async () => {
    logDir = mkdtempSync(join(tmpdir(), "emakicc-codex-e2e-"));
    codexLog = join(logDir, "codex.log");
    h = await startHost({
      chat: {
        provider: "codex",
        appendSystemPrompt: "図示は mermaid で書く",
        providers: {
          codex: { cmd: FAKE_CODEX, args: [] },
        },
      },
      env: {
        FAKE_CODEX_LOG: codexLog,
        FAKE_CODEX_PAGE_SIZE: "1",
        FAKE_CODEX_SESSIONS: JSON.stringify([
          { id: "codex-s1", name: "過去のCodex会話", preview: "preview1", updatedAt: 1764550800 },
          { id: "codex-s2", name: null, preview: "2ページ目のCodex会話", updatedAt: 1764464400 },
        ]),
      },
    });
    await h.open();
  });
  afterAll(async () => {
    try { expect(await h.stop()).toEqual(CLEAN); } finally { rmSync(logDir, { recursive: true, force: true }); }
  });

  const readCodexLog = () => (existsSync(codexLog) ? readFileSync(codexLog, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
  const lastStatus = (tab: string) => h.messages.filter((m) => m.type === "status" && m.tab === tab).at(-1);
  const lastCommands = (tab: string) => h.messages.filter((m) => m.type === "commands" && m.tab === tab).at(-1);

  test("ストリーミング応答・スキル一覧・モデル/モード/effort 状態と追加指示を届ける", async () => {
    const tab = await h.tab({ provider: "codex" });
    await h.until(() => lastCommands(tab)?.commands?.some((c: any) => c.name === "review-pr"), "Codex スキル一覧");
    await h.until(() => lastStatus(tab)?.model === "GPT-6-Luna", "Codex 初期状態");

    expect(lastStatus(tab)).toEqual({ type: "status", tab, mode: "default", effort: "high", model: "GPT-6-Luna", lines: null });
    expect(lastCommands(tab).models.map((m: any) => m.value)).toEqual(["gpt-6-luna", "gpt-5.6-luna"]);
    expect(lastCommands(tab).modes.map((m: any) => m.id)).toEqual(["default", "auto", "plan", "full-access"]);
    expect(lastCommands(tab).efforts.map((e: any) => e.value)).toEqual(["low", "medium", "high", "xhigh"]);

    const started = readCodexLog().filter((e) => e.event === "thread.start").at(-1);
    expect(started.developerInstructions).toBe("図示は mermaid で書く");

    await h.ask(tab, "こんにちは");
    expect(await h.items()).toEqual([
      { cls: "item user", text: "こんにちは" },
      { cls: "item text", text: "codexこたえ: こんにちは" },
    ]);
  });

  test("モード循環・指定切替と /model・/effort・/compact が次の turn/start へ反映される", async () => {
    const tab = await h.tab({ provider: "codex" });
    await h.until(() => lastStatus(tab)?.model === "GPT-6-Luna", "初期状態");

    h.send({ type: "mode", tab });
    await h.until(() => lastStatus(tab)?.mode === "auto", "次のモード");

    h.send({ type: "mode", tab, mode: "plan" });
    await h.until(() => lastStatus(tab)?.mode === "plan", "plan モード");

    const errBefore = h.messages.filter((m) => m.type === "error").length;
    h.send({ type: "mode", tab, mode: "invalid" });
    await h.until(() => h.messages.filter((m) => m.type === "error").length > errBefore, "不正モードエラー");
    expect(lastStatus(tab)?.mode).toBe("plan");

    await h.ask(tab, "/model gpt-5.6-luna");
    await h.until(() => lastStatus(tab)?.model === "GPT-5.6-Luna", "モデル更新");
    // モデル変更で effort 候補もそのモデルのものへ更新され、未対応の high は既定(medium)へ切り替わる
    expect(lastCommands(tab).efforts.map((e: any) => e.value)).toEqual(["low", "medium"]);
    expect(lastStatus(tab)?.effort).toBe("medium");

    await h.ask(tab, "/effort low");
    await h.until(() => lastStatus(tab)?.effort === "low", "effort 更新");

    await h.ask(tab, "確認して");
    const turn = readCodexLog().filter((e) => e.event === "turn.start" && e.text === "確認して").at(-1);
    expect(turn.model).toBe("gpt-5.6-luna");
    expect(turn.effort).toBe("low");
    expect(turn.approvalPolicy).toBe("on-request");
    expect(turn.sandboxPolicy).toEqual({ type: "readOnly", networkAccess: false });

    // /compact は圧縮ターン(turn/completed)の完了まで待ってから次の質問を送る
    const fromCompact = h.messages.length;
    h.send({ type: "prompt", tab, text: "/compact" });
    h.send({ type: "prompt", tab, text: "圧縮後の質問" });
    await h.until(() => readCodexLog().some((e) => e.event === "turn.start" && e.text === "圧縮後の質問"), "圧縮後の質問開始");
    await h.until(() => h.messages.slice(fromCompact).filter((m) => m.type === "state" && m.tab === tab && m.busy === false).length >= 1, "完了");
    await h.idle(tab);
    const logs = readCodexLog();
    const compactDoneIdx = logs.findIndex((e) => e.event === "compact.done");
    const afterPromptIdx = logs.findIndex((e) => e.event === "turn.start" && e.text === "圧縮後の質問");
    expect(compactDoneIdx).toBeGreaterThanOrEqual(0);
    expect(afterPromptIdx).toBeGreaterThan(compactDoneIdx);
  });

  test("補完スキルを skill UserInput として送り、組み込みコマンドと同名(compact)でも区別できる", async () => {
    const tab = await h.tab({ provider: "codex" });
    await h.until(() => lastCommands(tab)?.commands?.some((c: any) => c.name === "skill:compact"), "スキル一覧");
    const cmdNames = lastCommands(tab).commands.map((c: any) => c.name);
    expect(cmdNames).toContain("compact");
    expect(cmdNames).toContain("skill:compact");
    expect(cmdNames).toContain("review-pr");

    await h.ask(tab, "/review-pr check tests");
    const reviewTurn = readCodexLog().filter((e) => e.event === "turn.start").at(-1);
    expect(reviewTurn.input).toEqual([
      { type: "skill", name: "review-pr", path: "/skills/review-pr/SKILL.md" },
      { type: "text", text: "check tests", text_elements: [] },
    ]);

    const compactBefore = readCodexLog().filter((e) => e.event === "compact.start").length;
    await h.ask(tab, "/skill:compact");
    const skillCompactTurn = readCodexLog().filter((e) => e.event === "turn.start").at(-1);
    expect(skillCompactTurn.input).toEqual([
      { type: "skill", name: "compact", path: "/skills/compact/SKILL.md" },
    ]);
    expect(readCodexLog().filter((e) => e.event === "compact.start").length).toBe(compactBefore);
  });

  test("コマンド実行と複数ファイル変更(unified diff)を個別に表示し、diff RPC でパッチを返し、ファイル再読込通知も届く", async () => {
    const tab = await h.tab({ provider: "codex" });
    const filesBefore = h.messages.filter((m) => m.type === "files" && m.tab === tab).length;

    await h.ask(tab, "scenario:tool");

    const items = await h.items();
    expect(items.some((i) => i.cls.includes("tool") && i.text.includes("Bash") && i.text.includes("ls -la"))).toBe(true);
    expect(items.some((i) => i.cls.includes("tool") && i.text.includes("Edit") && i.text.includes("src/app.ts") && i.text.includes("+1 -1"))).toBe(true);
    expect(items.some((i) => i.cls.includes("tool") && i.text.includes("Edit") && i.text.includes("src/util.ts") && i.text.includes("+1 -1"))).toBe(true);
    expect(h.messages.filter((m) => m.type === "files" && m.tab === tab).length).toBeGreaterThan(filesBefore);

    const diff1 = await h.call<any>({ type: "diff", tab, tool: "fc-1" });
    expect(diff1).toMatchObject({ path: "src/app.ts", before: null, after: null });
    expect(diff1.patch).toContain("-line2\n+LINE2");

    const diff2 = await h.call<any>({ type: "diff", tab, tool: "fc-1#1" });
    expect(diff2).toMatchObject({ path: "src/util.ts", before: null, after: null });
    expect(diff2.patch).toContain("-a\n+b");
  });

  test("コマンド・ネットワーク・複数ファイル変更の許可確認で対象を明示し、allow / always / deny / 中断で答えられる", async () => {
    const tab = await h.tab({ provider: "codex" });
    let from = h.messages.length;
    h.send({ type: "prompt", tab, text: "scenario:permission" });
    await h.until(() => h.messages.slice(from).some((m) => m.type === "permission" && m.tab === tab && m.count === 1), "コマンド許可待ち");
    h.send({ type: "permission", tab, decision: "always" });
    await h.until(() => h.messages.slice(from).some((m) => m.type === "state" && m.tab === tab && m.busy === false), "完了");
    await h.idle(tab);
    expect((await h.items()).at(-1)?.text).toBe("許可結果: acceptForSession");

    // ネットワーク承認は接続先ホストとプロトコルを表示する
    from = h.messages.length;
    h.send({ type: "prompt", tab, text: "scenario:network-permission" });
    await h.until(() => h.messages.slice(from).some((m) => m.type === "permission" && m.tab === tab && m.count === 1), "ネットワーク許可待ち");
    const netCard = (await h.items()).find((i) => i.cls.includes("permission") && i.cls.includes("pending"));
    expect(netCard?.text).toContain("Network");
    expect(netCard?.text).toContain("https://api.example.com");
    expect(netCard?.text).toContain("protocol: https");
    expect(netCard?.text).toContain("host: api.example.com");
    h.send({ type: "permission", tab, decision: "allow" });
    await h.until(() => h.messages.slice(from).some((m) => m.type === "state" && m.tab === tab && m.busy === false), "ネットワーク許可完了");
    await h.idle(tab);
    expect((await h.items()).at(-1)?.text).toBe("ネットワーク許可: accept");

    // 複数ファイル変更の承認は対象パスをすべて表示する
    from = h.messages.length;
    h.send({ type: "prompt", tab, text: "scenario:multi-file-permission" });
    await h.until(() => h.messages.slice(from).some((m) => m.type === "permission" && m.tab === tab && m.count === 1), "複数ファイル許可待ち");
    const multiCard = (await h.items()).find((i) => i.cls.includes("permission") && i.cls.includes("pending"));
    expect(multiCard?.text).toContain("FileChange");
    expect(multiCard?.text).toContain("src/first.ts");
    expect(multiCard?.text).toContain("src/second.ts");
    h.send({ type: "permission", tab, decision: "deny" });
    await h.until(() => h.messages.slice(from).some((m) => m.type === "state" && m.tab === tab && m.busy === false), "複数ファイル拒否完了");
    await h.idle(tab);
    expect((await h.items()).at(-1)?.text).toBe("複数ファイル許可: decline");

    from = h.messages.length;
    h.send({ type: "prompt", tab, text: "scenario:file-permission" });
    await h.until(() => h.messages.slice(from).some((m) => m.type === "permission" && m.tab === tab && m.count === 1), "ファイル許可待ち");
    h.send({ type: "permission", tab, decision: "deny" });
    await h.until(() => h.messages.slice(from).some((m) => m.type === "state" && m.tab === tab && m.busy === false), "拒否完了");
    await h.idle(tab);
    expect((await h.items()).at(-1)?.text).toBe("ファイル許可: decline");

    from = h.messages.length;
    h.send({ type: "prompt", tab, text: "scenario:permission" });
    await h.until(() => h.messages.slice(from).some((m) => m.type === "permission" && m.tab === tab && m.count === 1), "中断用許可待ち");
    h.send({ type: "interrupt", tab, restore: false });
    await h.until(() => h.messages.slice(from).some((m) => m.type === "state" && m.tab === tab && m.busy === false), "中断完了");
    await h.idle(tab);
    expect((await h.items()).at(-1)?.text).toBe("許可結果: cancel");
  });

  test("turn/plan/updated がやることリスト(#tasks)に表示される", async () => {
    const tab = await h.tab({ provider: "codex" });
    await h.ask(tab, "scenario:plan");

    const tasks = await h.eval<string[]>(`[...document.querySelectorAll("#tasks li")].map((el) => el.textContent.trim())`);
    expect(tasks.length).toBe(3);
    expect(tasks[0]).toContain("コードを読む");
    expect(tasks[1]).toContain("実装する");
  });

  test("中断(turn/interrupt)で応答を止め、出力前なら質問を会話から取り戻せる", async () => {
    const tab = await h.tab({ provider: "codex" });
    const from = h.messages.length;
    const interruptBefore = readCodexLog().filter((e) => e.event === "interrupt").length;
    h.send({ type: "prompt", tab, text: "scenario:late" });
    await h.until(() => readCodexLog().some((e) => e.event === "turn.start" && e.text === "scenario:late"), "ターン開始");

    h.send({ type: "interrupt", tab, restore: true });
    await h.until(() => h.messages.slice(from).some((m) => m.type === "restore" && m.tab === tab && m.removed === true), "質問の取り戻し");
    await h.until(() => h.messages.slice(from).some((m) => m.type === "state" && m.tab === tab && m.busy === false), "中断完了");

    expect(await h.items()).toEqual([]);
    expect(readCodexLog().filter((e) => e.event === "interrupt").length).toBeGreaterThan(interruptBefore);
  });

  test("sessions.list(updated_at・ページング)・thread/resume・thread/fork が動き、履歴再生後に続けて質問できる", async () => {
    const list = await h.call({ type: "sessions.list", provider: "codex" });
    expect(list).toHaveLength(2);
    expect(list[0]).toMatchObject({ id: "codex-s1", title: "過去のCodex会話", updatedAt: 1764550800000 });
    expect(list[0].searchLines).toContain("過去のCodex会話");
    expect(list[0].searchLines).toContain("プレビュー応答: 過去のCodex会話");
    expect(list[1]).toMatchObject({ id: "codex-s2", title: "2ページ目のCodex会話", updatedAt: 1764464400000 });
    const listCalls = readCodexLog().filter((e) => e.event === "thread.list");
    expect(listCalls.length).toBeGreaterThanOrEqual(2);
    expect(listCalls.every((e) => e.sortKey === "updated_at")).toBe(true);

    const preview = await h.call<string[] | null>({ type: "sessions.preview", provider: "codex", sessionId: "codex-s1" });
    expect(preview).toEqual([
      "## You",
      "",
      "preview1",
      "",
      "## Assistant",
      "",
      "プレビュー応答: 過去のCodex会話",
    ]);
    expect(readCodexLog().some((e) => e.event === "thread.read" && e.threadId === "codex-s1" && e.includeTurns === true)).toBe(true);

    const tab = await h.tab({ provider: "codex", resume: "codex-s1" });
    await h.until(async () => (await h.items()).length === 2, "過去の会話の再生");
    expect(await h.items()).toEqual([
      { cls: "item user", text: "再開前の質問" },
      { cls: "item text", text: "再開前の答え" },
    ]);
    await h.ask(tab, "続きの質問");
    expect(await h.items()).toEqual([
      { cls: "item user", text: "再開前の質問" },
      { cls: "item text", text: "再開前の答え" },
      { cls: "item user", text: "続きの質問" },
      { cls: "item text", text: "codexこたえ: 続きの質問" },
    ]);

    const forkTab = await h.tab({ provider: "codex", resume: "codex-s1", fork: true });
    await h.until(async () => (await h.items()).length === 2, "分岐会話の再生");
    expect(await h.items()).toEqual([
      { cls: "item user", text: "分岐元の質問" },
      { cls: "item text", text: "分岐元の答え" },
    ]);
    await h.ask(forkTab, "分岐後の質問");
    expect((await h.items()).at(-1)?.text).toBe("codexこたえ: 分岐後の質問");
  });
});
