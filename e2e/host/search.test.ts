import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { CLEAN, killStrays, startHost, type Host } from "./harness";

afterAll(killStrays);

describe("会話の中の検索", () => {
  let h: Host;
  beforeAll(async () => { h = await startHost(); await h.open(); });
  afterAll(async () => { expect(await h.stop()).toEqual(CLEAN); });

  const current = () => h.eval<{ text: string; visible: boolean } | null>(`(() => {
    const hl = CSS.highlights.get("emakicc-search-current");
    if (!hl) return null;
    const r = [...hl][0];
    const rect = r.getBoundingClientRect();
    return { text: r.startContainer.data.slice(r.startOffset, r.startOffset + 12), visible: rect.top >= 0 && rect.bottom <= innerHeight };
  })()`);
  const count = () => h.eval<number>(`CSS.highlights.get("emakicc-search")?.size ?? 0`);

  test("一致した所すべてに色を付け、今見ている位置から下の最初の一致へ移って、件数と何件目かを返す", async () => {
    const tab = await h.tab();
    await h.ask(tab, "scenario:long");
    await h.eval("window.scrollTo(0, 0)");

    expect(await h.eval(`emakicc.search("段落 7")`)).toEqual({ count: 11, index: 1 });
    expect(await count()).toBe(11);
    expect(await current()).toEqual({ text: "段落 7。これは長い応答", visible: true });
  });

  test("次と前へ移り、端では反対の端へ回る", async () => {
    const tab = await h.tab();
    await h.ask(tab, "scenario:long");
    await h.eval("window.scrollTo(0, 0)");
    await h.eval(`emakicc.search("段落 7")`);

    expect(await h.eval(`emakicc.searchNext(1)`)).toEqual({ count: 11, index: 2 });
    expect(await current()).toEqual({ text: "段落 70。これは長い応", visible: true });
    await h.eval(`emakicc.searchNext(-1)`);
    expect(await h.eval(`emakicc.searchNext(-1)`)).toEqual({ count: 11, index: 11 });
    expect((await current())!.visible).toBe(true);
  });

  test("見つからなければ 0 件を返し、前の色は消す。タブを切り替えても消す", async () => {
    const tab = await h.tab();
    await h.ask(tab, "scenario:long");
    await h.eval(`emakicc.search("段落")`);
    expect(await count()).toBeGreaterThan(0);

    expect(await h.eval(`emakicc.search("存在しない言葉")`)).toEqual({ count: 0, index: 0 });
    expect(await count()).toBe(0);

    await h.eval(`emakicc.search("段落")`);
    await h.tab();
    expect(await count()).toBe(0);
  });
});
