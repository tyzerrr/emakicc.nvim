import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { CLEAN, killStrays, startHost, type Host } from "./harness";

afterAll(killStrays);

describe("やることリスト", () => {
  let h: Host;
  beforeAll(async () => { h = await startHost(); await h.open(); });
  afterAll(async () => { expect(await h.stop()).toEqual(CLEAN); });

  const panel = () => h.eval<{ hidden: boolean; title: string; rows: { cls: string; text: string }[] }>(`(() => {
    const el = document.getElementById("tasks");
    return { hidden: el.hidden, title: el.querySelector(".title")?.textContent ?? "", rows: [...el.querySelectorAll("li")].map((li) => ({ cls: li.className, text: li.textContent.trim() })) };
  })()`);

  test("Claude Code のやることリストのツールを有効にして起動する(-p では既定で無効)", async () => {
    await h.tab();
    await h.until(() => h.claudeLog().some((e) => e.event === "start"), "起動");
    expect(h.claudeLog().find((e) => e.event === "start").todoTools).toBe("1");
  });

  test("リストを会話画面の下に固定して出し、状態ごとに印を付ける", async () => {
    const tab = await h.tab();
    await h.ask(tab, "scenario:tasks");

    expect(await panel()).toEqual({
      hidden: false,
      title: "やること 1/3 完了",
      rows: [
        { cls: "completed", text: "☑ テストを書く" },
        { cls: "in_progress", text: "◐ 実装する" },
        { cls: "pending", text: "☐ ドキュメントを直す" },
      ],
    });
  });

  test("ツールの行には、追加した題名や変えた状態を短く出す", async () => {
    const tab = await h.tab();
    await h.ask(tab, "scenario:tasks");

    const texts = (await h.items()).map((i) => i.text);
    expect(texts).toContain("✓TaskCreateテストを書く");
    expect(texts).toContain("✓TaskUpdate#1 → 完了");
  });

  test("リストはタブごとに持ち、リストのないタブでは出さない", async () => {
    const withTasks = await h.tab();
    await h.ask(withTasks, "scenario:tasks");
    const plain = await h.tab();
    await h.ask(plain, "こんにちは");

    expect((await panel()).hidden).toBe(true);
    h.send({ type: "session.select", tab: withTasks });
    await h.until(async () => !(await panel()).hidden, "リストの表示");
  });

  test("全部終わったら出さない", async () => {
    const tab = await h.tab();
    await h.ask(tab, "scenario:tasks-done");

    expect((await panel()).hidden).toBe(true);
  });
});
