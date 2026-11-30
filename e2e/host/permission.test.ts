import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { CLEAN, killStrays, startHost, type Host } from "./harness";

afterAll(killStrays);

describe("ツールの許可の確認", () => {
  let h: Host;
  beforeAll(async () => { h = await startHost(); await h.open(); });
  afterAll(async () => { expect(await h.stop()).toEqual(CLEAN); });

  const permissionMessages = (tab: string, from = 0) => h.messages.slice(from).filter((m) => m.type === "permission" && m.tab === tab);
  const responses = () => h.claudeLog().filter((e) => e.event === "permission_response");
  const cards = () => h.eval<{ cls: string; text: string }[]>(`[...document.querySelectorAll(".conv:not([hidden]) .permission")].map((el) => ({ cls: el.className, text: el.textContent.trim().replace(/\\s+/g, " ") }))`);
  const busy = () => h.eval<boolean>(`document.body.classList.contains("busy")`);

  // 質問して、許可の確認がページに出るまで待つ(応答はまだ終わらない)
  async function askAndWait(tab: string, text: string, count = 1) {
    const from = h.messages.length;
    h.send({ type: "prompt", tab, text });
    await h.until(() => permissionMessages(tab, from).some((m) => m.count === count), `許可待ち(${count}件)`);
    await h.until(() => h.eval(`document.querySelectorAll(".conv:not([hidden]) .permission.pending").length === ${count}`), "カードの表示");
    return from;
  }
  const finish = async (tab: string, from: number) => {
    await h.until(() => h.messages.slice(from).some((m) => m.type === "state" && m.tab === tab && m.busy === false), "応答の完了");
    await h.idle(tab);
  };

  test("確認が来ると、何を許可するかのカードを出し、Neovim にも知らせる。答えるまで先へ進まない", async () => {
    const tab = await h.tab();

    const from = await askAndWait(tab, "scenario:ask-write");

    expect(permissionMessages(tab, from).at(-1)).toEqual({ type: "permission", tab, count: 1, tool: "Write", summary: "/work/a.txt" });
    const [card] = await cards();
    expect(card.cls).toBe("item permission pending");
    expect(card.text).toContain("Writeの実行を許可しますか?");
    expect(card.text).toContain("/work/a.txt");
    expect(card.text).toContain("+ hi");
    expect(card.text).toContain("+ there");
    expect(card.text).toContain("このセッションの編集をすべて許可");
    expect(await busy()).toBe(true);
    expect(await h.eval(`document.getElementById("busy").textContent`)).toContain("許可待ち");
    await h.sleep(300);
    expect(responses()).toEqual([]);

    h.send({ type: "permission", tab, decision: "deny" });
    await finish(tab, from);
  });

  test("許可すると、元の引数のまま実行され、カードは1行の記録になって応答が続く", async () => {
    const tab = await h.tab();
    const from = await askAndWait(tab, "scenario:ask-write");

    h.send({ type: "permission", tab, decision: "allow" });
    await finish(tab, from);

    const last = responses().at(-1);
    expect(last.response).toEqual({ behavior: "allow", updatedInput: { file_path: "/work/a.txt", content: "hi\nthere" } });
    const items = await h.items();
    expect(items.map((i) => i.cls)).toEqual(["item user", "item text", "item tool done", "item permission resolved allowed", "item text"]);
    expect(items[3].text).toContain("許可しました");
    expect(items[4].text).toBe("書き終わりました。");
    expect(permissionMessages(tab, from).at(-1)).toMatchObject({ count: 0 });
  });

  test("拒否すると、拒否の理由を Claude に返し、ツールは失敗として表示され、会話は続く", async () => {
    const tab = await h.tab();
    const from = await askAndWait(tab, "scenario:ask-write");

    h.send({ type: "permission", tab, decision: "deny" });
    await finish(tab, from);

    expect(responses().at(-1).response).toEqual({ behavior: "deny", message: "The user denied this tool use." });
    const items = await h.items();
    expect(items.map((i) => i.cls)).toEqual(["item user", "item text", "item tool error", "item permission resolved denied", "item text"]);
    expect(items[3].text).toContain("拒否しました");
    expect(await busy()).toBe(false);
  });

  test("「今後も許可」を選ぶと、提案された規則を Claude に返し、同じ会話では二度と聞かれない", async () => {
    const tab = await h.tab();
    const from = await askAndWait(tab, "scenario:ask-write");

    h.send({ type: "permission", tab, decision: "always" });
    await finish(tab, from);

    expect(responses().at(-1).response.updatedPermissions).toEqual([{ type: "setMode", mode: "acceptEdits", destination: "session" }]);
    expect((await cards())[0].text).toContain("今後も許可しました");

    const before = h.claudeLog().filter((e) => e.event === "permission_request").length;
    await h.ask(tab, "scenario:ask-write");
    expect(h.claudeLog().filter((e) => e.event === "permission_request").length).toBe(before);
    expect((await cards()).length).toBe(1);
  });

  test("ページのボタンをクリックしても答えられる", async () => {
    const tab = await h.tab();
    const from = await askAndWait(tab, "scenario:ask-write");
    const [x, y] = await h.eval<[number, number]>(`(() => { const r = document.querySelector(".conv:not([hidden]) .permission.pending button[data-decision=allow]").getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`);

    h.send({ type: "mouse", action: "mousePressed", x, y, count: 1 });
    h.send({ type: "mouse", action: "mouseReleased", x, y, count: 1 });
    await finish(tab, from);

    expect(responses().at(-1).response.behavior).toBe("allow");
    expect(h.messages.slice(from).filter((m) => m.type === "page")).toEqual([]);
  });

  test("確認が同時に複数来たら、キー操作は届いた順に1つずつ答え、ボタンは選んだ確認に答える", async () => {
    const tab = await h.tab();
    const from = await askAndWait(tab, "scenario:ask-two", 2);
    expect(permissionMessages(tab, from).at(-1)).toMatchObject({ count: 2, tool: "Write" });

    // 2つ目(Bash)をボタンで拒否する
    await h.eval(`document.querySelectorAll(".conv:not([hidden]) .permission.pending")[1].querySelector("button[data-decision=deny]").click()`);
    await h.until(() => permissionMessages(tab, from).at(-1)?.count === 1, "残り1件");
    expect(permissionMessages(tab, from).at(-1)).toMatchObject({ tool: "Write", summary: "/work/one.txt" });

    h.send({ type: "permission", tab, decision: "allow" });
    await finish(tab, from);

    const items = await h.items();
    expect(items.filter((i) => i.cls.startsWith("item permission")).map((i) => i.cls)).toEqual(["item permission resolved allowed", "item permission resolved denied"]);
  });

  test("答え待ちの間に中断すると、確認は取り下げ扱いになりボタンが消える", async () => {
    const tab = await h.tab();
    const from = await askAndWait(tab, "scenario:ask-write");

    h.send({ type: "interrupt", tab });
    await finish(tab, from);

    const [card] = await cards();
    expect(card.cls).toBe("item permission resolved cancelled");
    expect(card.text).toContain("取り下げられました");
    expect(await h.eval(`document.querySelectorAll(".conv:not([hidden]) button[data-decision]").length`)).toBe(0);
    expect(permissionMessages(tab, from).at(-1)).toMatchObject({ count: 0 });
    // 取り下げた確認に遅れて答えても、何も起きない
    const n = responses().length;
    h.send({ type: "permission", tab, decision: "allow" });
    await h.sleep(200);
    expect(responses().length).toBe(n);
  });

  test("答えるものがないときや、不正な答えは無視する(ホストは落ちない)", async () => {
    const tab = await h.tab();
    await h.ask(tab, "ふつうの質問");

    h.send({ type: "permission", tab, decision: "allow" });
    h.send({ type: "permission", tab, id: "nope", decision: "allow" });
    h.send({ type: "permission", tab: "nope", decision: "allow" });
    h.send({ type: "permission", tab, decision: "maybe" });
    await h.sleep(200);

    expect(h.exited).toBeNull();
    expect(h.messages.filter((m) => m.type === "error")).toEqual([]);
  });

  test("別のタブの確認は、そのタブにだけ出て、答えもそのタブにだけ届く", async () => {
    const a = await h.tab();
    const fromA = await askAndWait(a, "scenario:ask-write");
    const b = await h.tab();
    const fromB = h.messages.length;

    h.send({ type: "prompt", tab: b, text: "scenario:ask-write" });
    await h.until(() => permissionMessages(b, fromB).some((m) => m.count === 1), "タブBの許可待ち");
    h.send({ type: "permission", tab: a, decision: "allow" });
    // 表示中はBなので、Aの完了は知らせだけで確かめる
    await h.until(() => h.messages.slice(fromA).some((m) => m.type === "state" && m.tab === a && m.busy === false), "タブAの応答の完了");

    expect(permissionMessages(b, fromB).at(-1)).toMatchObject({ count: 1 });
    h.send({ type: "permission", tab: b, decision: "deny" });
    await finish(b, fromB);
  });
});

describe("許可のモードの指定", () => {
  test("指定すると Claude Code にそのまま渡す", async () => {
    const h = await startHost({ chat: { permissionMode: "manual" } });
    await h.open();
    const tab = await h.tab();
    await h.ask(tab, "引数の確認");

    const start = h.claudeLog().find((e) => e.event === "start");

    expect(start.argv).toContain("--permission-mode");
    expect(start.argv[start.argv.indexOf("--permission-mode") + 1]).toBe("manual");
    expect(await h.stop()).toEqual(CLEAN);
  });
});
