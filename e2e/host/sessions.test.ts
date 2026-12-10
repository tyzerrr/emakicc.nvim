import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { CLEAN, killStrays, startHost, type Host } from "./harness";

afterAll(killStrays);

const user = (text: string) => ({ type: "user", isSidechain: false, message: { role: "user", content: text } });
const assistant = (text: string, id = "m" + Math.random()) => ({ type: "assistant", isSidechain: false, message: { id, role: "assistant", content: [{ type: "text", text }] } });
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

describe("会話のタブ", () => {
  let h: Host;
  beforeAll(async () => { h = await startHost(); await h.open(); });
  afterAll(async () => { expect(await h.stop()).toEqual(CLEAN); });

  const select = async (tab: string) => {
    h.send({ type: "session.select", tab });
    await h.until(() => h.eval(`emakicc.maxScroll() >= 0`), "切り替え");
  };
  const texts = async () => (await h.items()).map((i) => i.text);

  test("タブごとに別の会話になり、表示するのは選んでいるタブだけ", async () => {
    const a = await h.tab();
    await h.ask(a, "Aの質問");
    const b = await h.tab();
    await h.ask(b, "Bの質問");

    expect(await texts()).toEqual(["Bの質問", "こたえ: Bの質問"]);
    await select(a);
    expect(await texts()).toEqual(["Aの質問", "こたえ: Aの質問"]);
    expect(await h.eval(`document.querySelectorAll(".conv:not([hidden])").length`)).toBe(1);
  });

  test("タブごとに別の Claude Code が動く", async () => {
    const before = h.claudeLog().filter((e) => e.event === "start").length;
    const a = await h.tab(), b = await h.tab();
    await h.ask(a, "一");
    await h.ask(b, "二");

    const log = h.claudeLog();
    const starts = log.filter((e) => e.event === "start").slice(before);
    expect(new Set(starts.map((e) => e.pid)).size).toBe(2);
    expect(new Set(starts.map((e) => e.sessionId)).size).toBe(2);
    const prompts = log.filter((e) => e.event === "prompt" && ["一", "二"].includes(e.text));
    // 2つの質問は、それぞれ別のプロセスが受け取っている(起動の順番は決まっていない)
    expect(prompts.map((e) => e.pid).sort()).toEqual(starts.map((e) => e.pid).sort());
  });

  test("裏のタブで応答が進んでいても、表示中のタブには混ざらない", async () => {
    const back = await h.tab();
    const from = h.messages.length;
    h.send({ type: "prompt", tab: back, text: "scenario:slow" });
    const front = await h.tab();
    await h.ask(front, "表の質問");

    expect(await texts()).toEqual(["表の質問", "こたえ: 表の質問"]);
    expect(await h.eval(`document.body.classList.contains("busy")`)).toBe(false);

    await select(back);
    expect(await h.eval(`document.body.classList.contains("busy")`)).toBe(true);
    await h.until(async () => (await texts()).length === 2, "裏で進んでいた応答の表示");
    expect((await texts())[1]).toContain("ゆっくり0");
    h.send({ type: "interrupt", tab: back });
    await h.until(() => h.messages.slice(from).some((m) => m.type === "state" && m.tab === back && m.busy === false), "裏のタブの完了の知らせ");
  });

  test("たくさんのタブで同時に質問しても、それぞれに自分の答えが返る", async () => {
    const tabs: string[] = [];
    for (let i = 0; i < 6; i++) tabs.push(await h.tab());
    const from = h.messages.length;

    tabs.forEach((tab, i) => h.send({ type: "prompt", tab, text: `同時の質問${i}` }));
    await h.until(() => tabs.every((tab) => h.messages.slice(from).some((m) => m.type === "state" && m.tab === tab && m.busy === false)), "全タブの完了");

    for (const [i, tab] of tabs.entries()) {
      await select(tab);
      await h.until(async () => (await texts()).length === 2, `タブ${i}の表示`);
      expect(await texts()).toEqual([`同時の質問${i}`, `こたえ: 同時の質問${i}`]);
    }
  });

  test("タブを離れて戻ると、読んでいた位置に戻る", async () => {
    const a = await h.tab();
    await h.ask(a, "scenario:long");
    await h.eval(`emakicc.scrollTo(321)`);
    const b = await h.tab();
    await h.ask(b, "scenario:long");
    await h.eval(`emakicc.scrollTo(55)`);

    await select(a);
    expect(await h.eval(`scrollY`)).toBe(321);
    await select(b);
    expect(await h.eval(`scrollY`)).toBe(55);
  });

  test("末尾を見ていたタブは、裏にいる間に届いた分も含めて末尾が見える状態で戻る", async () => {
    const a = await h.tab();
    await h.ask(a, "scenario:long");
    const from = h.messages.length;
    h.send({ type: "prompt", tab: a, text: "scenario:long" });
    const b = await h.tab();
    await h.until(() => h.messages.slice(from).some((m) => m.type === "state" && m.tab === a && m.busy === false), "裏での完了");

    await select(a);
    await h.until(async () => (await h.items()).length === 4, "表示");

    const [y, max] = await h.eval<[number, number]>(`[scrollY, emakicc.maxScroll()]`);
    expect(max).toBeGreaterThan(3000);
    expect(max - y).toBeLessThanOrEqual(1);
    h.send({ type: "session.close", tab: b });
  });

  test("タブを閉じると、その会話の表示と Claude Code を片付ける", async () => {
    const keep = await h.tab();
    await h.ask(keep, "残す会話");
    const before = h.claudeLog().length;
    const gone = await h.tab();
    await h.ask(gone, "閉じる会話");
    const pid = h.claudeLog().slice(before).find((e) => e.event === "start").pid;
    const roots = await h.eval<number>(`document.querySelectorAll(".conv").length`);

    h.send({ type: "session.close", tab: gone });
    await h.until(() => !alive(pid), "Claudeの終了");

    await h.until(async () => (await h.eval<number>(`document.querySelectorAll(".conv").length`)) === roots - 1, "表示の片付け");
    await select(keep);
    expect(await texts()).toEqual(["残す会話", "こたえ: 残す会話"]);
  });

  test("応答の途中のタブを閉じても、その会話の表示が後から復活しない", async () => {
    const tab = await h.tab();
    const from = h.messages.length;
    h.send({ type: "prompt", tab, text: "scenario:slow" });
    await h.until(async () => (await h.items()).length === 2, "応答の途中");
    const roots = await h.eval<number>(`document.querySelectorAll(".conv").length`);

    h.send({ type: "session.close", tab });
    await h.sleep(500);

    expect(await h.eval(`document.querySelectorAll(".conv").length`)).toBe(roots - 1);
    expect(h.messages.slice(from).filter((m) => m.type === "state" && m.tab === tab && m.busy === false)).toEqual([]);
    expect(h.messages.slice(from).filter((m) => m.type === "error")).toEqual([]);
  });

  test("閉じたタブと同じ名前でもう一度作ると、空の会話から始まる", async () => {
    h.send({ type: "session.new", tab: "again", sessionId: crypto.randomUUID() });
    h.send({ type: "session.select", tab: "again" });
    await h.ask("again", "一回目");
    h.send({ type: "session.close", tab: "again" });

    h.send({ type: "session.new", tab: "again", sessionId: crypto.randomUUID() });
    h.send({ type: "session.select", tab: "again" });
    await h.ask("again", "二回目");

    expect(await texts()).toEqual(["二回目", "こたえ: 二回目"]);
    h.send({ type: "session.close", tab: "again" });
  });

  test("すでにあるタブをもう一度作ろうとしても、会話は作り直さない", async () => {
    const tab = await h.tab();
    await h.ask(tab, "元の会話");
    const starts = h.claudeLog().filter((e) => e.event === "start").length;

    h.send({ type: "session.new", tab, sessionId: crypto.randomUUID() });
    await h.ask(tab, "続き");

    expect(await texts()).toEqual(["元の会話", "こたえ: 元の会話", "続き", "こたえ: 続き"]);
    expect(h.claudeLog().filter((e) => e.event === "start").length).toBe(starts);
  });

  test("ないタブを選んだり閉じたりしても、今の表示は変わらない", async () => {
    const tab = await h.tab();
    await h.ask(tab, "今の会話");

    h.send({ type: "session.select", tab: "no-such-tab" });
    h.send({ type: "session.close", tab: "no-such-tab" });

    expect(await h.eval("1 + 1")).toBe(2);
    expect(await texts()).toEqual(["今の会話", "こたえ: 今の会話"]);
  });
});

describe("過去のセッション", () => {
  let h: Host;
  beforeAll(async () => { h = await startHost(); await h.open(); });
  afterAll(async () => { expect(await h.stop()).toEqual(CLEAN); });

  const list = () => h.call<{ id: string; title: string; prompts: number; updatedAt: number }[]>({ type: "sessions.list" });
  const texts = async () => (await h.items()).map((i) => i.text);
  const NOW = Date.now();

  test("記録がなければ、一覧は空", async () => {
    expect(await list()).toEqual([]);
  });

  test("この作業ディレクトリの記録を、新しい順に、題名と質問の数つきで並べる", async () => {
    h.writeTranscript("11111111-0000-0000-0000-000000000001", [user("古い質問\n2行目"), assistant("答え")], NOW - 3 * 3600_000);
    h.writeTranscript("11111111-0000-0000-0000-000000000002", [user("新しい質問"), assistant("答え"), user("もう一つ"), assistant("答え2"), { type: "ai-title", aiTitle: "付けられた題名" }], NOW - 3600_000);
    // 質問のない記録(起動しただけ)は並べない
    h.writeTranscript("11111111-0000-0000-0000-000000000003", [{ type: "session-owner" }], NOW);

    const sessions = await list();

    expect(sessions.map((s) => ({ id: s.id, title: s.title, prompts: s.prompts }))).toEqual([
      { id: "11111111-0000-0000-0000-000000000002", title: "付けられた題名", prompts: 2 },
      { id: "11111111-0000-0000-0000-000000000001", title: "古い質問", prompts: 1 },
    ]);
    expect(sessions[0].updatedAt).toBeGreaterThan(sessions[1].updatedAt);
  });

  test("壊れた行やツールの結果が混ざった記録も読める", async () => {
    const path = h.writeTranscript("11111111-0000-0000-0000-000000000004", [
      user("ツールを使う質問"),
      { type: "assistant", isSidechain: false, message: { id: "m1", role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "a.ts" } }] } },
      { type: "user", isSidechain: false, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "中身" }] } },
      assistant("読みました"),
      { type: "user", isSidechain: true, message: { role: "user", content: "サブエージェントへの指示" } },
    ], NOW - 2 * 3600_000);
    // 書き込みの途中で切れた行
    const { appendFileSync } = await import("node:fs");
    appendFileSync(path, '{"type":"user","message":{"role":"user","content":"途中で切れ');

    const tab = await h.tab({ resume: "11111111-0000-0000-0000-000000000004", loadFrom: "11111111-0000-0000-0000-000000000004" });
    await h.until(async () => (await h.items()).length === 3, "過去の会話の表示");

    expect((await h.items()).map((i) => i.cls)).toEqual(["item user", "item tool done", "item text"]);
    expect(await texts()).toEqual(["ツールを使う質問", "✓Reada.ts", "読みました"]);
    expect((await list()).find((s) => s.id.endsWith("4"))!.prompts).toBe(1);
    h.send({ type: "session.close", tab });
  });

  test("再開すると、それまでの会話を表示し、同じセッションの続きとして Claude Code を起動する", async () => {
    const id = "22222222-0000-0000-0000-000000000001";
    h.writeTranscript(id, [user("前回の質問"), assistant("前回の答え")], NOW - 1000);
    const before = h.claudeLog().length, lines = readFileSync(h.writeTranscript(id, [user("前回の質問"), assistant("前回の答え")]), "utf8").split("\n").length;

    const tab = await h.tab({ resume: id, loadFrom: id });
    await h.until(async () => (await h.items()).length === 2, "過去の会話の表示");
    await h.ask(tab, "scenario:history");

    expect(await texts()).toEqual(["前回の質問", "前回の答え", "scenario:history", "これまでの質問: 前回の質問"]);
    const start = h.claudeLog().slice(before).find((e) => e.event === "start");
    expect(start.argv.slice(11)).toEqual(["--resume", id]);
    expect(start.sessionId).toBe(id);
    // 続きは同じ記録に書き足される
    expect(readFileSync(h.writeTranscript.length ? `${h.home}/.claude/projects/${h.cwd.replace(/[^a-zA-Z0-9]/g, "-")}/${id}.jsonl` : "", "utf8").split("\n").length).toBeGreaterThan(lines);
  });

  test("引き継ぐと、それまでの会話を表示し、元の記録を書き換えない別のセッションとして続ける", async () => {
    const source = "33333333-0000-0000-0000-000000000001", forked = crypto.randomUUID();
    const sourcePath = h.writeTranscript(source, [user("元の質問"), assistant("元の答え")], NOW - 1000);
    const original = readFileSync(sourcePath, "utf8");
    const before = h.claudeLog().length;

    const tab = await h.tab({ resume: source, fork: true, sessionId: forked, loadFrom: source });
    await h.until(async () => (await h.items()).length === 2, "元の会話の表示");
    await h.ask(tab, "scenario:history");

    expect(await texts()).toEqual(["元の質問", "元の答え", "scenario:history", "これまでの質問: 元の質問"]);
    const start = h.claudeLog().slice(before).find((e) => e.event === "start");
    expect(start.argv.slice(11)).toEqual(["--resume", source, "--fork-session", "--session-id", forked]);
    expect(readFileSync(sourcePath, "utf8")).toBe(original);
    expect((await list()).some((s) => s.id === forked)).toBe(true);
  });

  test("今の会話を引き継いだ会話では、元の会話の質問を覚えている", async () => {
    const source = crypto.randomUUID(), forked = crypto.randomUUID();
    const a = await h.tab({ sessionId: source });
    await h.ask(a, "合言葉はみかん42");

    const b = await h.tab({ resume: source, fork: true, sessionId: forked, loadFrom: source });
    await h.until(async () => (await h.items()).length === 2, "元の会話の表示");
    await h.ask(b, "scenario:history");

    expect((await texts()).at(-1)).toBe("これまでの質問: 合言葉はみかん42");
    // 元の会話は、引き継いだ側の質問を知らない
    h.send({ type: "session.select", tab: a });
    await h.ask(a, "scenario:history");
    expect((await texts()).at(-1)).toBe("これまでの質問: 合言葉はみかん42");
  });

  test("記録のないセッションを再開しようとしたら、質問したときに理由を出す", async () => {
    const tab = await h.tab({ resume: "99999999-0000-0000-0000-000000000000", loadFrom: "99999999-0000-0000-0000-000000000000" });

    await h.ask(tab, "こんにちは");

    const items = await h.items();
    expect(items.map((i) => i.cls)).toEqual(["item user", "item error"]);
    expect(items[1].text).toContain("No conversation found");
  });

  test("ほかの作業ディレクトリの記録は一覧に出さない", async () => {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const dir = `${h.home}/.claude/projects/-some-other-project`;
    mkdirSync(dir, { recursive: true });
    writeFileSync(`${dir}/44444444-0000-0000-0000-000000000001.jsonl`, JSON.stringify(user("よそのプロジェクトの質問")) + "\n");

    expect((await list()).some((s) => s.title.includes("よそのプロジェクト"))).toBe(false);
  });

  test("一覧は新しいものから30件まで", async () => {
    for (let i = 0; i < 35; i++) h.writeTranscript(`55555555-0000-0000-0000-${String(i).padStart(12, "0")}`, [user(`大量の記録${i}`)], NOW - 10 * 3600_000 - i * 60_000);

    expect((await list()).length).toBe(30);
  });

  test("一覧には履歴検索用の searchLines が含まれ、sessions.preview で会話履歴の Markdown を取れる", async () => {
    const id = "66666666-0000-0000-0000-000000000001";
    h.writeTranscript(id, [
      user("キャッシュの相談"),
      assistant("Redis を使う案とローカルメモリの案があります"),
      user("Redis にしよう"),
      assistant("承知しました。設定を書きます。"),
      { type: "ai-title", aiTitle: "キャッシュ設計" },
    ], NOW + 60_000);

    const sessions = await h.call<{ id: string; title: string; searchLines?: string[] }[]>({ type: "sessions.list" });
    const entry = sessions.find((s) => s.id === id);
    expect(entry?.title).toBe("キャッシュ設計");
    expect(entry?.searchLines).toContain("Redis を使う案とローカルメモリの案があります");

    const preview = await h.call<string[] | null>({ type: "sessions.preview", sessionId: id });
    expect(preview).toEqual([
      "## You",
      "",
      "キャッシュの相談",
      "",
      "## Assistant",
      "",
      "Redis を使う案とローカルメモリの案があります",
      "",
      "## You",
      "",
      "Redis にしよう",
      "",
      "## Assistant",
      "",
      "承知しました。設定を書きます。",
    ]);

    expect(await h.call({ type: "sessions.preview", sessionId: "no-such-session" })).toBeNull();
    expect(await h.call({ type: "sessions.preview", sessionId: "../escape" })).toBeNull();
  });

  test("不明なプロバイダで一覧を求めても、エラーを知らせつつ空配列で応答を返す", async () => {
    const before = h.messages.length;
    const result = await h.call({ type: "sessions.list", provider: "unknown" });

    expect(result).toEqual([]);
    expect(h.messages.slice(before).some((m) => m.type === "error" && m.message.includes("unknown"))).toBe(true);
  });
});
