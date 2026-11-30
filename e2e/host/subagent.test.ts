import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { CLEAN, killStrays, startHost, type Host } from "./harness";

afterAll(killStrays);

describe("サブエージェントの途中経過", () => {
  let h: Host;
  beforeAll(async () => { h = await startHost(); await h.open(); });
  afterAll(async () => { expect(await h.stop()).toEqual(CLEAN); });

  const agentRow = () => h.eval<{ children: string[]; more: string | null; progress: string | null } | null>(`(() => {
    const el = [...document.querySelectorAll(".conv:not([hidden]) .item.tool")].find((e) => e.querySelector(".name").textContent === "Agent");
    if (!el) return null;
    return {
      children: [...el.querySelectorAll(".child")].map((c) => c.className + " " + c.textContent),
      more: el.querySelector(".more")?.textContent ?? null,
      progress: el.querySelector(".progress")?.textContent ?? null,
    };
  })()`);

  test("Agent の行の下に、中で動いたツールの直近5件と、残りの数を出す", async () => {
    const tab = await h.tab();
    await h.ask(tab, "scenario:subagent");

    expect(await agentRow()).toEqual({
      children: [
        "child is-done ✓Readdoc3.md", "child is-done ✓Readdoc4.md", "child is-done ✓Readdoc5.md", "child is-done ✓Readdoc6.md", "child is-error ✗GrepTODO",
      ],
      more: "ほか 3 件",
      // 終わった後は経過時間を出さない
      progress: null,
    });
  });

  test("動いている間は、今していることとツールの回数・経過時間を出す", async () => {
    const tab = await h.tab();
    h.send({ type: "prompt", tab, text: "scenario:subagent" });

    await h.until(async () => ((await agentRow())?.progress ?? "").includes("ツール"), "進み具合");
    expect((await agentRow())!.progress).toMatch(/^.+ を実行 · ツール \d+ 回 · 1分\d+秒$/);
    await h.until(() => h.messages.some((m) => m.type === "state" && m.tab === tab && m.busy === false), "応答の完了");
  });

  test("サブエージェントへの指示や途中の文章は、会話に出さない", async () => {
    const tab = await h.tab();
    await h.ask(tab, "scenario:subagent");

    const texts = (await h.items()).map((i) => i.text);
    expect(texts.some((t) => t.includes("サブエージェントへの指示"))).toBe(false);
    expect(texts.at(-1)).toBe("調べ終わりました。");
  });
});
