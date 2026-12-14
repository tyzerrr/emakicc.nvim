import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { CLEAN, killStrays, startHost, type Host } from "./harness";

afterAll(killStrays);

describe("会話", () => {
  let h: Host;
  beforeAll(async () => { h = await startHost({ chat: { appendSystemPrompt: "図はmermaidで書く" } }); await h.open(); });
  afterAll(async () => { expect(await h.stop()).toEqual(CLEAN); });

  const classes = async () => (await h.items()).map((i) => i.cls);

  test("質問すると、質問と応答が順に並ぶ", async () => {
    const tab = await h.tab();

    await h.ask(tab, "こんにちは");

    expect(await h.items()).toEqual([
      { cls: "item user", text: "こんにちは" },
      { cls: "item text", text: "こたえ: こんにちは" },
    ]);
  });

  test("Claude Code を、画面なし・逐次出力・指定のセッションIDと追加の指示で起動する", async () => {
    const before = h.claudeLog().length;
    const sessionId = crypto.randomUUID();
    const tab = await h.tab({ sessionId });
    await h.ask(tab, "引数の確認");

    const start = h.claudeLog().slice(before).find((e) => e.event === "start");

    expect(start.cwd).toBe(h.cwd);
    expect(start.argv).toEqual([
      "-p", "--output-format", "stream-json", "--input-format", "stream-json", "--verbose", "--include-partial-messages", "--permission-prompt-tool", "stdio", "--disallowedTools", "AskUserQuestion,EnterPlanMode,ExitPlanMode",
      "--session-id", sessionId, "--append-system-prompt", "図はmermaidで書く",
    ]);
  });

  test("応答が始まったことと終わったことを、セッションIDとモデル名つきで知らせる", async () => {
    const sessionId = crypto.randomUUID();
    const tab = await h.tab({ sessionId });
    const from = h.messages.length;

    await h.ask(tab, "状態の確認");

    const states = h.messages.slice(from).filter((m) => m.type === "state" && m.tab === tab);
    expect(states.map((s) => s.busy)).toEqual([true, false]);
    expect(states[1]).toMatchObject({ sessionId, model: "fake-claude-1" });
  });

  test("応答を待つ間は状態と経過秒数を出し、文字が届くたびに書き足していく", async () => {
    const tab = await h.tab();
    h.send({ type: "prompt", tab, text: "scenario:slow" });

    await h.until(() => h.eval(`document.body.classList.contains("busy") && document.getElementById("busy").textContent.includes("出力中")`), "出力中の表示");
    const early = (await h.items())[1].text;
    await h.until(async () => (await h.items())[1].text.length > early.length, "書き足し");
    expect(await h.eval(`getComputedStyle(document.getElementById("busy")).display`)).toBe("block");
    expect(await h.eval(`document.getElementById("busy").textContent`)).toMatch(/^出力中… \d+秒$/);

    h.send({ type: "interrupt", tab });
    await h.idle(tab);
  });

  test("中断すると、そこまでの応答を残して待ち状態を解く", async () => {
    const tab = await h.tab();
    const from = h.messages.length, logFrom = h.claudeLog().length;
    h.send({ type: "prompt", tab, text: "scenario:slow" });
    await h.until(async () => ((await h.items())[1]?.text ?? "").includes("ゆっくり2"), "応答の途中");

    h.send({ type: "interrupt", tab });
    await h.until(() => h.messages.slice(from).some((m) => m.type === "state" && m.tab === tab && m.busy === false), "中断の完了");

    const items = await h.items();
    expect(items.map((i) => i.cls)).toEqual(["item user", "item text"]);
    expect(items[1].text).toContain("ゆっくり2");
    expect(items[1].text).not.toContain("ゆっくり49");
    expect(h.claudeLog().slice(logFrom).some((e) => e.event === "interrupt")).toBe(true);
    expect(await h.eval(`document.body.classList.contains("busy")`)).toBe(false);
  });

  test("中断した後も、同じ会話で質問を続けられる", async () => {
    const tab = await h.tab();
    h.send({ type: "prompt", tab, text: "scenario:slow" });
    await h.until(async () => ((await h.items())[1]?.text ?? "").includes("ゆっくり1"), "応答の途中");
    h.send({ type: "interrupt", tab });
    await h.idle(tab);

    await h.ask(tab, "続き");

    expect((await h.items()).at(-1)).toEqual({ cls: "item text", text: "こたえ: 続き" });
  });

  test("応答が出る前に中断して質問を取り戻すと、質問を画面から消し、本文を Neovim に返す", async () => {
    const tab = await h.tab();
    await h.ask(tab, "前の質問");
    const from = h.messages.length;
    h.send({ type: "prompt", tab, text: "scenario:late 間違えて送った質問" });
    await h.until(async () => (await h.items()).length === 3, "送った質問の表示");

    h.send({ type: "interrupt", tab, restore: true });
    await h.until(() => h.messages.slice(from).some((m) => m.type === "state" && m.tab === tab && m.busy === false), "中断の完了");

    expect(h.messages.slice(from).filter((m) => m.type === "restore")).toEqual([{ type: "restore", tab, text: "scenario:late 間違えて送った質問", removed: true }]);
    // 代役は中断の後にも応答の続きを流してくる。取り戻した質問への応答なので出さない。
    expect((await h.items()).map((i) => i.text)).toEqual(["前の質問", "こたえ: 前の質問"]);
  });

  test("最初の質問を取り戻すと、話しかける前の案内に戻る", async () => {
    const tab = await h.tab();
    const from = h.messages.length;
    h.send({ type: "prompt", tab, text: "scenario:late 間違い" });
    await h.until(async () => (await h.items()).length === 1, "送った質問の表示");

    h.send({ type: "interrupt", tab, restore: true });
    await h.until(() => h.messages.slice(from).some((m) => m.type === "state" && m.tab === tab && m.busy === false), "中断の完了");

    expect(await h.items()).toEqual([]);
    expect(await h.eval(`document.getElementById("empty").hidden`)).toBe(false);
  });

  test("取り戻した後に送り直した質問には、ふつうに応答が出る", async () => {
    const tab = await h.tab();
    const from = h.messages.length;
    h.send({ type: "prompt", tab, text: "scenario:late 間違い" });
    await h.until(async () => (await h.items()).length === 1, "送った質問の表示");
    h.send({ type: "interrupt", tab, restore: true });
    await h.until(() => h.messages.slice(from).some((m) => m.type === "restore"), "取り戻し");

    await h.ask(tab, "直した質問");

    expect((await h.items()).map((i) => i.text)).toEqual(["直した質問", "こたえ: 直した質問"]);
  });

  test("応答が出始めてから中断したときは、質問もそこまでの応答も会話に残したまま、本文を Neovim に返す", async () => {
    const tab = await h.tab();
    const from = h.messages.length;
    h.send({ type: "prompt", tab, text: "scenario:slow" });
    await h.until(async () => ((await h.items())[1]?.text ?? "").includes("ゆっくり1"), "応答の途中");

    h.send({ type: "interrupt", tab, restore: true });
    await h.until(() => h.messages.slice(from).some((m) => m.type === "state" && m.tab === tab && m.busy === false), "中断の完了");

    expect(h.messages.slice(from).filter((m) => m.type === "restore")).toEqual([{ type: "restore", tab, text: "scenario:slow", removed: false }]);
    expect((await h.items()).map((i) => i.cls)).toEqual(["item user", "item text"]);
  });

  test("ツールの実行は、名前・対象・成否を1行で出す", async () => {
    const tab = await h.tab();

    await h.ask(tab, "scenario:tool");

    expect(await classes()).toEqual(["item user", "item text", "item tool done", "item tool error", "item text"]);
    const tools = await h.eval(`[...document.querySelectorAll(".conv:not([hidden]) .tool")].map((el) => ({
      mark: el.querySelector(".mark").textContent, name: el.querySelector(".name").textContent,
      summary: el.querySelector(".summary").textContent, result: el.querySelector(".result")?.textContent ?? null }))`);
    expect(tools).toEqual([
      { mark: "✓", name: "Read", summary: "src/auth.ts", result: null },
      { mark: "✗", name: "Bash", summary: "bun test", result: "1 fail" },
    ]);
  });

  test("考えている途中の内容は会話に出さない", async () => {
    const tab = await h.tab();

    await h.ask(tab, "scenario:thinking");

    expect(await h.items()).toEqual([
      { cls: "item user", text: "scenario:thinking" },
      { cls: "item text", text: "考えた結果です。" },
    ]);
  });

  test("逐次出力なしで届いた応答も、1回だけ表示する", async () => {
    const tab = await h.tab();

    await h.ask(tab, "scenario:nostream");

    expect(await h.items()).toEqual([
      { cls: "item user", text: "scenario:nostream" },
      { cls: "item text", text: "ストリームなしの応答です。" },
    ]);
  });

  test("何も返ってこなかったときは、質問だけが残る", async () => {
    const tab = await h.tab();

    await h.ask(tab, "scenario:empty");

    expect(await classes()).toEqual(["item user"]);
  });

  test("失敗で終わったら、そこまでの応答の後に理由を出す", async () => {
    const tab = await h.tab();

    await h.ask(tab, "scenario:fail");

    expect(await h.items()).toEqual([
      { cls: "item user", text: "scenario:fail" },
      { cls: "item text", text: "途中まで" },
      { cls: "item error", text: "API Error: 529 Overloaded" },
    ]);
  });

  test("応答の途中で Claude Code が落ちたら、理由を出して待ち状態を解く", async () => {
    const tab = await h.tab();

    await h.ask(tab, "scenario:crash");

    const items = await h.items();
    expect(items.map((i) => i.cls)).toEqual(["item user", "item text", "item error"]);
    expect(items[2].text).toContain("claude が終了しました (code 3)");
    expect(items[2].text).toContain("crashed on purpose");
  });

  test("落ちた後に質問すると、同じセッションの続きとして起動し直す", async () => {
    const sessionId = crypto.randomUUID();
    const tab = await h.tab({ sessionId });
    await h.ask(tab, "最初の質問");
    await h.ask(tab, "scenario:crash");
    const logFrom = h.claudeLog().length;

    await h.ask(tab, "scenario:history");

    const restart = h.claudeLog().slice(logFrom).find((e) => e.event === "start");
    expect(restart.argv).toContain("--resume");
    expect(restart.argv[restart.argv.indexOf("--resume") + 1]).toBe(sessionId);
    expect((await h.items()).at(-1)).toEqual({ cls: "item text", text: "これまでの質問: 最初の質問 / scenario:crash" });
  });

  test("応答を待たずに続けて質問しても、両方に答えが付き、全部終わるまで応答中のまま", async () => {
    const tab = await h.tab();
    const from = h.messages.length;
    h.send({ type: "prompt", tab, text: "一つ目" });
    h.send({ type: "prompt", tab, text: "二つ目" });

    await h.until(async () => (await h.items()).filter((i) => i.cls === "item text").length === 2, "2つの応答");
    await h.idle(tab);

    const texts = (await h.items()).filter((i) => i.cls === "item text").map((i) => i.text);
    expect(texts).toEqual(["こたえ: 一つ目", "こたえ: 二つ目"]);
    const states = h.messages.slice(from).filter((m) => m.type === "state" && m.tab === tab).map((m) => m.busy);
    expect(states).toEqual([true, false]);
  });

  test("記号・改行・絵文字・長い文を含む質問も、そのまま表示して Claude に渡す", async () => {
    const tab = await h.tab();
    const logFrom = h.claudeLog().length;
    const text = `引用符 " ' \` と \\ と </script> と <b>太字</b>\n2行目   🎉 ${"長".repeat(20000)}`;

    await h.ask(tab, text);

    expect((await h.items())[0]).toEqual({ cls: "item user", text });
    expect(h.claudeLog().slice(logFrom).find((e) => e.event === "prompt").text).toBe(text);
    expect(await h.eval(`document.querySelectorAll(".conv:not([hidden]) .user b").length`)).toBe(0);
  });

  test("resize の後ろに並んだ直後の質問を interrupt で取り消すと、Claude に送られず入力欄へ戻る", async () => {
    const tab = await h.tab();
    const from = h.messages.length;
    const logFrom = h.claudeLog().length;
    h.send({ type: "resize", width: 900, height: 700, dpr: 1 });
    h.send({ type: "prompt", tab, text: "キュー中に中断する質問" });
    h.send({ type: "interrupt", tab, restore: true });

    await h.until(() => h.messages.slice(from).some((m) => m.type === "restore" && m.tab === tab), "取り戻しの通知");
    await h.until(() => h.messages.slice(from).some((m) => m.type === "state" && m.tab === tab && m.busy === false), "待機状態へ復帰");
    // resize + prompt の順でキューが消化された後も、取り消した質問は Claude へ送られない
    await new Promise((r) => setTimeout(r, 150));
    expect(h.messages.slice(from).find((m) => m.type === "restore" && m.tab === tab)).toEqual({
      type: "restore", tab, text: "キュー中に中断する質問", removed: true,
    });
    expect(h.claudeLog().slice(logFrom).some((e) => e.event === "prompt" && e.text === "キュー中に中断する質問")).toBe(false);
    expect(await h.items()).toEqual([]);
  });

  test("知らないタブへの質問や中断は無視する", async () => {
    h.send({ type: "prompt", tab: "no-such-tab", text: "誰もいない" });
    h.send({ type: "interrupt", tab: "no-such-tab" });

    expect(await h.eval("1 + 1")).toBe(2);
    expect(h.messages.filter((m) => m.type === "error")).toEqual([]);
  });

  test("やり取りごとに、Claude と会話画面のそれぞれにかかった時間を記録する", async () => {
    const tab = await h.tab();
    await h.ask(tab, "計測");

    const metrics = await h.call({ type: "metrics" });

    const turn = metrics.turns.at(-1);
    expect(turn.frames).toBeGreaterThan(0);
    expect(metrics.startup.chromeAndPageMs).toBeGreaterThan(0);
  });
});

describe("応答の描画", () => {
  let h: Host;
  beforeAll(async () => { h = await startHost(); await h.open(); });
  afterAll(async () => { expect(await h.stop()).toEqual(CLEAN); });

  const count = (selector: string) => h.eval<number>(`document.querySelectorAll(${JSON.stringify(".conv:not([hidden]) " + selector)}).length`);

  test("markdown の見出し・リスト・リンク・引用・行内コードを要素として描く", async () => {
    const tab = await h.tab();

    await h.ask(tab, "scenario:markdown");

    expect(await count("h1")).toBe(1);
    expect(await count("h2")).toBe(1);
    expect(await count("li")).toBe(2);
    expect(await count("blockquote")).toBe(1);
    expect(await count("p code")).toBe(1);
    expect(await h.eval(`document.querySelector(".conv:not([hidden]) a").getAttribute("href")`)).toBe("https://example.com");
  });

  test("コードブロックは言語に合わせて色分けする", async () => {
    const tab = await h.tab();

    await h.ask(tab, "scenario:code");

    expect(await count("pre code")).toBe(1);
    expect(await count("pre code .hljs-keyword")).toBeGreaterThan(0);
    expect(await count("pre code .hljs-comment")).toBe(1);
    expect(await h.eval(`document.querySelector(".conv:not([hidden]) pre code").textContent`)).toContain("return a + b;");
  });

  test("表は表として描く", async () => {
    const tab = await h.tab();

    await h.ask(tab, "scenario:table");

    expect(await count("table")).toBe(1);
    expect(await count("th")).toBe(2);
    expect(await count("td")).toBe(4);
  });

  test("応答に含まれるスクリプトや危険な属性は実行しない", async () => {
    const tab = await h.tab();

    await h.ask(tab, "scenario:xss");
    await h.sleep(300);

    expect(await h.eval(`String(window.__pwned)`)).toBe("undefined");
    expect(await count("script")).toBe(0);
    expect(await count("[onerror]")).toBe(0);
    expect(await count("a[href^='javascript:']")).toBe(0);
    expect((await h.items())[1].text).toContain("前");
  });

  test("長い応答の間は末尾を追いかけ、終わったときに最後の行が見えている", async () => {
    const tab = await h.tab();

    await h.ask(tab, "scenario:long");

    const [y, max] = await h.eval<[number, number]>(`[scrollY, emakicc.maxScroll()]`);
    expect(max).toBeGreaterThan(1000);
    expect(max - y).toBeLessThanOrEqual(1);
  });

  test("上へ戻って読んでいる間に応答が届いても、読んでいる位置を動かさない", async () => {
    const tab = await h.tab();
    await h.ask(tab, "scenario:long");
    await h.eval(`emakicc.scrollTo(200)`);
    // 質問した瞬間は自分の質問が見えるよう末尾へ移るので、応答が流れ始めてから上へ戻る
    h.send({ type: "prompt", tab, text: "scenario:slow" });
    await h.until(async () => (await h.items()).length === 4, "2つ目の応答の開始");
    await h.eval(`emakicc.scrollTo(200)`);
    const length = (await h.items())[3].text.length;
    await h.until(async () => (await h.items())[3].text.length > length + 10, "応答の続き");

    expect(await h.eval(`scrollY`)).toBe(200);

    h.send({ type: "interrupt", tab });
    await h.idle(tab);
  });

  test("質問した瞬間は、自分の質問が見えるように末尾へ移る", async () => {
    const tab = await h.tab();
    await h.ask(tab, "scenario:long");
    await h.eval(`emakicc.scrollTo(0)`);

    await h.ask(tab, "次の質問");

    const [y, max] = await h.eval<[number, number]>(`[scrollY, emakicc.maxScroll()]`);
    expect(max - y).toBeLessThanOrEqual(1);
  });
});
