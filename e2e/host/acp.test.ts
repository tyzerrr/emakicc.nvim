import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLEAN, killStrays, ROOT, startHost, type Host } from "./harness";

afterAll(killStrays);

const FAKE_ACP = join(ROOT, "e2e/fake-acp.ts");

describe("ACP プロバイダ", () => {
  let h: Host;
  let logDir: string;
  let acpLog: string;
  beforeAll(async () => {
    logDir = mkdtempSync(join(tmpdir(), "emakicc-acp-e2e-"));
    acpLog = join(logDir, "acp.log");
    h = await startHost({
      chat: {
        provider: "acp",
        appendSystemPrompt: "図示は mermaid で書く",
        providers: {
          acp: { cmd: FAKE_ACP, args: [] },
          antigravity: { cmd: FAKE_ACP, args: [] },
        },
      },
      env: {
        FAKE_ACP_LOG: acpLog,
        FAKE_ACP_PAGE_SIZE: "1",
        FAKE_ACP_SESSIONS: JSON.stringify([
          { sessionId: "acp-s1", title: "過去のACP会話", prompts: 2, updatedAt: "2026-12-01T00:00:00Z" },
          { sessionId: "acp-s2", title: "2ページ目のACP会話", prompts: 1, updatedAt: "2026-11-01T00:00:00Z" },
        ]),
      },
    });
    await h.open();
  });
  afterAll(async () => {
    try { expect(await h.stop()).toEqual(CLEAN); } finally { rmSync(logDir, { recursive: true, force: true }); }
  });

  const readAcpLog = () => (existsSync(acpLog) ? readFileSync(acpLog, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);

  const lastStatus = (tab: string) => h.messages.filter((m) => m.type === "status" && m.tab === tab).at(-1);
  const lastCommands = (tab: string) => h.messages.filter((m) => m.type === "commands" && m.tab === tab).at(-1);

  test("ストリーミング応答・コマンド一覧・モード/モデル/effort 状態を届ける", async () => {
    const tab = await h.tab({ provider: "acp" });
    await h.until(() => lastCommands(tab)?.commands?.some((c: any) => c.name === "plan"), "ACP コマンド一覧");
    await h.until(() => lastStatus(tab)?.model === "Gemini 4 Neon", "ACP 初期状態");

    expect(lastStatus(tab)).toEqual({ type: "status", tab, mode: "default", effort: "high", model: "Gemini 4 Neon", lines: null });
    expect(lastCommands(tab).models.map((m: any) => m.value)).toEqual(["gemini-4-neon", "gemini-4-carbon"]);
    expect(lastCommands(tab).modes.map((m: any) => m.id)).toEqual(["default", "accept-edits", "auto", "plan"]);
    expect(lastCommands(tab).efforts.map((e: any) => e.value)).toEqual(["low", "medium", "high", "xhigh"]);

    await h.ask(tab, "こんにちは");
    expect(await h.items()).toEqual([
      { cls: "item user", text: "こんにちは" },
      { cls: "item text", text: "acpこたえ: こんにちは" },
    ]);
  });

  test("モードを循環・指定切り替えでき、不正なモードは元に戻る", async () => {
    const tab = await h.tab({ provider: "acp" });
    await h.until(() => lastStatus(tab)?.mode === "default", "初期モード");

    h.send({ type: "mode", tab });
    await h.until(() => lastStatus(tab)?.mode === "accept-edits", "次のモード");

    h.send({ type: "mode", tab, mode: "plan" });
    await h.until(() => lastStatus(tab)?.mode === "plan", "指定モード");

    const errBefore = h.messages.filter((m) => m.type === "error").length;
    h.send({ type: "mode", tab, mode: "invalid" });
    await h.until(() => h.messages.filter((m) => m.type === "error").length > errBefore, "拒否エラー");
    await h.until(() => lastStatus(tab)?.mode === "plan", "元のモードへ戻る");
  });

  test("/model と /effort でセッション設定を切り替えられる", async () => {
    const tab = await h.tab({ provider: "acp" });
    await h.until(() => lastStatus(tab)?.model === "Gemini 4 Neon", "初期状態");

    await h.ask(tab, "/model gemini-4-carbon");
    await h.until(() => lastStatus(tab)?.model === "Gemini 4 Carbon", "モデル更新");

    await h.ask(tab, "/effort medium");
    await h.until(() => lastStatus(tab)?.effort === "medium", "effort 更新");
  });

  test("ツール実行の差分を会話に出し、Neovim の diff 要求とファイル再読込通知も動く", async () => {
    const tab = await h.tab({ provider: "acp" });
    const filesBefore = h.messages.filter((m) => m.type === "files" && m.tab === tab).length;

    await h.ask(tab, "scenario:tool");

    const items = await h.items();
    const toolItem = items.find((i) => i.cls.includes("tool"));
    expect(toolItem?.text).toContain("Edit");
    expect(toolItem?.text).toContain("src/app.ts");
    // パス入り title をそのままツール名にせず、パスが二重に出ないこと
    expect(toolItem?.text).not.toContain("File src/app.ts");
    expect(h.messages.filter((m) => m.type === "files" && m.tab === tab).length).toBeGreaterThan(filesBefore);

    const diff = await h.call({ type: "diff", tab, tool: "tc-edit" });
    expect(diff).toMatchObject({ path: "src/app.ts", before: "line1\nline2\n", after: "line1\nLINE2\n" });
  });

  test("許可の確認に allow / always / deny で答えられる", async () => {
    const tab = await h.tab({ provider: "acp" });
    const from = h.messages.length;
    h.send({ type: "prompt", tab, text: "scenario:permission" });

    await h.until(() => h.messages.slice(from).some((m) => m.type === "permission" && m.tab === tab && m.count === 1), "許可待ち");
    h.send({ type: "permission", tab, decision: "always" });
    await h.until(() => h.messages.slice(from).some((m) => m.type === "state" && m.tab === tab && m.busy === false), "完了");
    await h.idle(tab);

    expect((await h.items()).at(-1)?.text).toBe("許可結果: allow_always");
  });

  test("plan 通知がやることリスト(#tasks)に表示される", async () => {
    const tab = await h.tab({ provider: "acp" });
    await h.ask(tab, "scenario:plan");

    const tasks = await h.eval<string[]>(`[...document.querySelectorAll("#tasks li")].map((el) => el.textContent.trim())`);
    expect(tasks.length).toBe(3);
    expect(tasks[0]).toContain("コードを読む");
    expect(tasks[1]).toContain("実装する");
  });

  test("中断(session/cancel)で応答を止め、出力前なら質問を会話から取り戻せる", async () => {
    const tab = await h.tab({ provider: "acp" });
    const from = h.messages.length;
    const cancelBefore = readAcpLog().filter((e) => e.event === "cancel").length;
    h.send({ type: "prompt", tab, text: "scenario:late" });
    await h.until(() => readAcpLog().some((e) => e.event === "prompt" && e.text === "scenario:late"), "プロンプト受信");

    h.send({ type: "interrupt", tab, restore: true });
    await h.until(() => h.messages.slice(from).some((m) => m.type === "restore" && m.tab === tab && m.removed === true), "質問の取り戻し");
    await h.until(() => h.messages.slice(from).some((m) => m.type === "state" && m.tab === tab && m.busy === false), "中断完了");

    expect(await h.items()).toEqual([]);
    expect(readAcpLog().filter((e) => e.event === "cancel").length).toBeGreaterThan(cancelBefore);
  });

  test("許可待ち中に中断すると、保留中の許可 RPC へ cancelled を返してターンを終えられる", async () => {
    const tab = await h.tab({ provider: "acp" });
    const from = h.messages.length;
    h.send({ type: "prompt", tab, text: "scenario:permission" });
    await h.until(() => h.messages.slice(from).some((m) => m.type === "permission" && m.tab === tab && m.count === 1), "許可待ち");

    h.send({ type: "interrupt", tab, restore: false });
    await h.until(() => h.messages.slice(from).some((m) => m.type === "state" && m.tab === tab && m.busy === false), "中断完了");
    expect(h.messages.slice(from).some((m) => m.type === "permission" && m.tab === tab && m.count === 0)).toBe(true);
    await h.idle(tab);
    expect((await h.items()).at(-1)?.text).toBe("許可結果: cancelled");
  });

  test("sessions.list(ページング) と session/load による過去会話の再生後、続けて質問しても古い応答に連結されない", async () => {
    const list = await h.call({ type: "sessions.list", provider: "acp" });
    expect(list).toHaveLength(2);
    expect(list[0]).toMatchObject({ id: "acp-s1", title: "過去のACP会話", prompts: 2 });
    expect(list[1]).toMatchObject({ id: "acp-s2", title: "2ページ目のACP会話", prompts: 1 });

    const tab = await h.tab({ provider: "acp", resume: "acp-s1" });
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
      { cls: "item text", text: "acpこたえ: 続きの質問" },
    ]);
  });

  test("分岐(fork)非対応の ACP エージェントで fork を頼むとエラーで終わり、元セッションを上書きしない", async () => {
    const tab = await h.tab({ provider: "acp", resume: "acp-s1", fork: true });
    await h.ask(tab, "分岐テスト");

    const items = await h.items();
    expect(items.map((i) => i.cls)).toEqual(["item user", "item error"]);
    expect(items[1].text).toContain("分岐");
  });

  test("antigravity プロバイダは session/new に systemPrompt.append の _meta を渡す", async () => {
    const before = readAcpLog().filter((e) => e.event === "session.new").length;
    const tab = await h.tab({ provider: "antigravity" });
    await h.until(() => readAcpLog().filter((e) => e.event === "session.new").length > before, "antigravity session/new");

    const entry = readAcpLog().filter((e) => e.event === "session.new").at(-1);
    expect(entry.meta).toEqual({ antigravity: { systemPrompt: { append: "図示は mermaid で書く" } } });
    await h.ask(tab, "Antigravity テスト");
    expect((await h.items()).at(-1)?.text).toBe("acpこたえ: Antigravity テスト");
  });
});
