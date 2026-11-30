import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { CLEAN, killStrays, startHost, type Host } from "./harness";

afterAll(killStrays);

describe("編集の差分", () => {
  let h: Host;
  beforeAll(async () => { h = await startHost(); await h.open(); });
  afterAll(async () => { expect(await h.stop()).toEqual(CLEAN); });

  // ツールの行ごとに、行番号付きの差分の各行と、足した・消した行数、省いた行の知らせ
  const diffs = () => h.eval<{ name: string; stat: string | null; rows: string[]; hidden: string | null }[]>(`
    [...document.querySelectorAll(".conv:not([hidden]) .item.tool")].map((el) => ({
      name: el.querySelector(".name").textContent,
      stat: el.querySelector(".stat")?.textContent ?? null,
      rows: [...el.querySelectorAll(".diff .row")].map((r) => r.className.replace("row ", "") + "|" + (r.querySelector(".ln")?.textContent ?? "") + "|" + (r.querySelector(".code")?.textContent ?? "")),
      hidden: el.querySelector(".diff .hidden")?.textContent ?? null,
    }))`);

  test("Edit の行の下に、行番号付きの差分と、足した・消した行数を出す", async () => {
    const tab = await h.tab();
    await h.ask(tab, "scenario:edit-diff");

    const [edit] = await diffs();
    expect(edit).toEqual({
      name: "Edit", stat: "+3 -2", hidden: null,
      rows: [
        "ctx|1|line 1", "del|2|line 2", "add|2|LINE 2", "ctx|3|line 3",
        "gap||",
        "ctx|24|line 24", "del|25|line 25", "add|25|LINE 25", "add|26|added", "ctx|27|line 26",
      ],
    });
  });

  test("長い差分は先頭だけを出し、残りの行数と、全体を見る方法を添える", async () => {
    const tab = await h.tab();
    await h.ask(tab, "scenario:edit-diff");

    const write = (await diffs()).find((d) => d.name === "Write")!;
    expect(write.stat).toBe("+40");
    expect(write.rows.length).toBe(20);
    expect(write.rows[0]).toBe("add|1|new 1");
    expect(write.hidden).toBe("… 残り 20 行 · gd で全体を Neovim で見る");
  });

  test("画面の中央に近い編集の、前後の中身を Neovim に渡せる", async () => {
    const tab = await h.tab();
    await h.ask(tab, "scenario:edit-diff");
    const ids = await h.eval<string[]>(`[...document.querySelectorAll(".conv:not([hidden]) .item.tool[data-tool]")].map((el) => el.dataset.tool)`);
    expect(ids.length).toBe(2);
    expect(ids).toContain(await h.eval<string>("emakicc.nearestDiff()"));

    const edit = await h.call<any>({ type: "diff", tab, tool: ids[0] });

    expect(edit.path).toBe("notes.txt");
    expect(edit.before.split("\n").slice(0, 3)).toEqual(["line 1", "line 2", "line 3"]);
    expect(edit.after.split("\n").slice(0, 3)).toEqual(["line 1", "LINE 2", "line 3"]);
    expect(edit.after.split("\n").slice(23, 27)).toEqual(["line 24", "LINE 25", "added", "line 26"]);
    expect(await h.call({ type: "diff", tab, tool: "no-such-tool" })).toBeNull();
  });

  test("再開した会話でも、差分を出し、前後の中身を渡せる", async () => {
    const first = await h.tab();
    await h.ask(first, "scenario:edit-diff");
    const sessionId = h.claudeLog().filter((e) => e.event === "prompt" && e.text === "scenario:edit-diff").at(-1).sessionId;

    const tab = await h.tab({ resume: sessionId, loadFrom: sessionId });
    await h.until(async () => (await diffs()).length === 2, "読み込んだ会話");

    expect((await diffs())[0].stat).toBe("+3 -2");
    const tool = await h.eval<string>(`document.querySelector(".conv:not([hidden]) .item.tool[data-tool]").dataset.tool`);
    expect((await h.call<any>({ type: "diff", tab, tool })).after).toContain("LINE 2");
  });
});
