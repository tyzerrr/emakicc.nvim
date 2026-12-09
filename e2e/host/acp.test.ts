import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { CLEAN, killStrays, ROOT, startHost, type Host } from "./harness";

afterAll(killStrays);

const FAKE_ACP = join(ROOT, "e2e/fake-acp.ts");

describe("ACP プロバイダ", () => {
  let h: Host;
  beforeAll(async () => {
    h = await startHost({
      chat: {
        provider: "acp",
        providers: { acp: { cmd: FAKE_ACP, args: [] } },
      },
      env: {
        FAKE_ACP_SESSIONS: JSON.stringify([
          { sessionId: "acp-s1", title: "過去のACP会話", prompts: 2, updatedAt: "2026-12-01T00:00:00Z" },
        ]),
      },
    });
    await h.open();
  });
  afterAll(async () => { expect(await h.stop()).toEqual(CLEAN); });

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
    expect(items.some((i) => i.cls.includes("tool") && i.text.includes("src/app.ts"))).toBe(true);
    expect(h.messages.filter((m) => m.type === "files" && m.tab === tab).length).toBeGreaterThan(filesBefore);

    const diff = await h.call({ type: "diff", tab, tool: "tc-edit" });
    expect(diff).toEqual({ path: "src/app.ts", before: "line1\nline2\n", after: "line1\nLINE2\n" });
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
    h.send({ type: "prompt", tab, text: "scenario:late" });
    await h.until(() => h.messages.slice(from).some((m) => m.type === "state" && m.tab === tab && m.busy === true), "応答待ち");

    h.send({ type: "interrupt", tab, restore: true });
    await h.until(() => h.messages.slice(from).some((m) => m.type === "restore" && m.tab === tab && m.removed === true), "質問の取り戻し");
    await h.until(() => h.messages.slice(from).some((m) => m.type === "state" && m.tab === tab && m.busy === false), "中断完了");

    expect(await h.items()).toEqual([]);
  });

  test("sessions.list と session/load による過去会話の再生ができる", async () => {
    const list = await h.call({ type: "sessions.list", provider: "acp" });
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: "acp-s1", title: "過去のACP会話", prompts: 2 });

    const tab = await h.tab({ provider: "acp", resume: "acp-s1" });
    await h.until(async () => (await h.items()).length === 2, "過去の会話の再生");
    expect(await h.items()).toEqual([
      { cls: "item user", text: "再開前の質問" },
      { cls: "item text", text: "再開前の答え" },
    ]);
  });
});
