import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { CLEAN, killStrays, startHost, type Host } from "./harness";

afterAll(killStrays);

describe("ファイルの場所とリンク", () => {
  let h: Host;
  beforeAll(async () => { h = await startHost({ height: 500 }); await h.open(); });
  afterAll(async () => { expect(await h.stop()).toEqual(CLEAN); });

  const V = ".conv:not([hidden])";
  const pageEvents = (from: number) => h.messages.slice(from).filter((m) => m.type === "page");
  const center = (selector: string, nth = 0) => h.eval<[number, number]>(`(() => { const r = document.querySelectorAll(${JSON.stringify(selector)})[${nth}].getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`);
  const click = async (selector: string, nth = 0) => {
    const [x, y] = await center(selector, nth);
    h.send({ type: "mouse", action: "mousePressed", x, y, count: 1 });
    h.send({ type: "mouse", action: "mouseReleased", x, y, count: 1 });
  };
  const refTexts = () => h.eval<string[]>(`[...document.querySelectorAll("${V} .fileref")].map((e) => e.textContent)`);

  test("文中のコードのうち、ファイルの場所だけに印が付く(関数名・コードブロックの中は付かない)", async () => {
    const tab = await h.tab();
    await h.ask(tab, "scenario:refs");

    expect(await refTexts()).toEqual(["host/main.ts:42", "lua/emakicc/init.lua#L10-20", "README.md", "設計", "last/one.ts"]);
    expect(await h.eval(`document.querySelectorAll("${V} pre .fileref").length`)).toBe(0);
  });

  test("場所を押すと、パスと行番号が Neovim に届く", async () => {
    const tab = await h.tab();
    await h.ask(tab, "scenario:refs");
    await h.eval(`window.scrollTo(0, 0)`);
    const from = h.messages.length;

    await click(`${V} .fileref`, 0);
    await click(`${V} .fileref`, 1);
    await click(`${V} .fileref`, 2);

    await h.until(() => pageEvents(from).length === 3, "3つの知らせ");
    expect(pageEvents(from)).toEqual([
      { type: "page", event: "open", path: "host/main.ts", line: 42 },
      { type: "page", event: "open", path: "lua/emakicc/init.lua", line: 10 },
      { type: "page", event: "open", path: "README.md" },
    ]);
  });

  test("Webのリンクを押しても、ページは別のページに変わらず、Neovim にURLが届く", async () => {
    const tab = await h.tab();
    await h.ask(tab, "scenario:refs");
    await h.eval(`window.scrollTo(0, 0)`);
    const before = await h.eval<string>(`location.href`);
    const from = h.messages.length;

    await click(`${V} a:not(.fileref)`);

    await h.until(() => pageEvents(from).length === 1, "知らせ");
    expect(pageEvents(from)[0]).toEqual({ type: "page", event: "link", url: "https://example.com/docs" });
    await h.sleep(300);
    expect(await h.eval(`location.href`)).toBe(before);
    expect(await h.eval(`document.querySelectorAll("${V} .item").length`)).toBeGreaterThan(0);
  });

  test("ツールの表示のファイルや、許可の確認のファイルも、押して開ける", async () => {
    const tab = await h.tab();
    await h.ask(tab, "scenario:tool");
    const from = h.messages.length;

    await click(`${V} .tool .summary.fileref`);

    await h.until(() => pageEvents(from).length === 1, "知らせ");
    expect(pageEvents(from)[0]).toEqual({ type: "page", event: "open", path: "src/auth.ts" });

    const t2 = await h.tab();
    h.send({ type: "prompt", tab: t2, text: "scenario:ask-write" });
    await h.until(() => h.eval(`document.querySelectorAll("${V} .permission .path.fileref").length === 1`), "確認カード");
    const from2 = h.messages.length;
    await click(`${V} .permission .path.fileref`);
    await h.until(() => pageEvents(from2).length === 1, "知らせ");
    expect(pageEvents(from2)[0]).toEqual({ type: "page", event: "open", path: "/work/a.txt" });
    expect(await h.eval(`document.querySelectorAll("${V} .permission.pending").length`)).toBe(1);
    h.send({ type: "permission", tab: t2, decision: "deny" });
    await h.until(() => h.eval(`document.querySelectorAll("${V} .permission.pending").length === 0`), "後片付け");
  });

  test("目印を出すと、いま画面に見えている場所だけに1文字ずつ付き、場所の一覧が返る", async () => {
    const tab = await h.tab();
    await h.ask(tab, "scenario:refs");
    await h.eval(`window.scrollTo(0, 0)`);

    const refs = await h.eval<any[]>(`emakicc.fileRefs()`);

    expect(refs).toEqual([
      { label: "s", path: "host/main.ts", line: 42 },
      { label: "d", path: "lua/emakicc/init.lua", line: 10 },
      { label: "w", path: "README.md" },
      { label: "e", path: "docs/design.md" },
    ]);
    expect(await h.eval(`[...document.querySelectorAll("#hints .hint")].map((e) => e.textContent).join("")`)).toBe("sdwe");

    await h.eval(`emakicc.clearHints()`);
    expect(await h.eval(`document.querySelectorAll("#hints .hint").length`)).toBe(0);

    await h.eval(`window.scrollTo(0, document.documentElement.scrollHeight)`);
    expect((await h.eval<any[]>(`emakicc.fileRefs()`)).map((r) => r.path)).toEqual(["last/one.ts"]);
    await h.eval(`emakicc.clearHints()`);
  });

  test("目印が付いても、ページの操作は邪魔しない(目印の上を押しても下の場所が押せる)", async () => {
    const tab = await h.tab();
    await h.ask(tab, "scenario:refs");
    await h.eval(`window.scrollTo(0, 0)`);
    await h.eval(`emakicc.fileRefs()`);
    const from = h.messages.length;

    await click(`${V} .fileref`, 0);

    await h.until(() => pageEvents(from).length === 1, "知らせ");
    expect(pageEvents(from)[0].path).toBe("host/main.ts");
    await h.eval(`emakicc.clearHints()`);
  });

  test("日本語を含むリンクの場所も読む(リンクの中では文字が符号化されている)", async () => {
    const tab = await h.tab();
    await h.ask(tab, "scenario:jp-link");
    const from = h.messages.length;

    expect(await refTexts()).toEqual(["メモ", "手順"]);
    await click(`${V} .fileref`, 0);
    await click(`${V} .fileref`, 1);

    await h.until(() => pageEvents(from).length === 2, "知らせ");
    expect(pageEvents(from).map((m) => [m.path, m.line])).toEqual([["設計/メモ.md", undefined], ["docs/手順.md", 3]]);
  });

  test("file:// リンク・コードラベル付きリンクを開け、不正な file:// ホストや画像は通さない", async () => {
    const tab = await h.tab();
    await h.ask(tab, "scenario:file-links");
    const from = h.messages.length;

    expect(await refTexts()).toEqual(["notes.md", "init.lua:4", "sub.lua:2", "my file.md"]);
    // 外部ホストの file:// リンクは href が除去され、<img> の file:// も除去される
    expect(await h.eval(`document.querySelector("${V} img")?.getAttribute("src") ?? null`)).toBeNull();
    expect(await h.eval(`[...document.querySelectorAll("${V} a")].find((a) => a.textContent === "evil")?.getAttribute("href") ?? null`)).toBeNull();

    await click(`${V} .fileref`, 0);
    await click(`${V} .fileref`, 1);
    await click(`${V} .fileref`, 2);
    await click(`${V} .fileref`, 3);
    // https:// リンクの中の <code> はローカルファイルではなく Web リンクを開く
    await click(`${V} a[href^="https://"]`);

    await h.until(() => pageEvents(from).length === 5, "5つの知らせ");
    expect(pageEvents(from)).toEqual([
      { type: "page", event: "open", path: "/work/notes.md", line: 3 },
      { type: "page", event: "open", path: "/work/sub/init.lua", line: 4 },
      { type: "page", event: "open", path: "sub/sub.lua", line: 2 },
      { type: "page", event: "open", path: "/work/my dir/my file.md", line: 2 },
      { type: "page", event: "link", url: "https://github.com/org/repo/blob/main/host/main.ts#L1" },
    ]);
  });

  test("裸の URL の直後に日本語や注釈の括弧が続いても、URL の部分だけをリンクとして開く", async () => {
    const tab = await h.tab();
    await h.ask(tab, "scenario:pr-link");
    const from = h.messages.length;

    expect(await h.eval<string[]>(`[...document.querySelectorAll("${V} a")].map((a) => a.textContent)`)).toEqual([
      "https://github.com/org/repo/pull/123",
      "https://github.com/org/repo/pull/456",
    ]);
    await click(`${V} a`, 0);
    await click(`${V} a`, 1);

    await h.until(() => pageEvents(from).length === 2, "2つのリンク");
    expect(pageEvents(from)).toEqual([
      { type: "page", event: "link", url: "https://github.com/org/repo/pull/123" },
      { type: "page", event: "link", url: "https://github.com/org/repo/pull/456" },
    ]);
  });

  test("拡大ビューアを開いている間は、裏に隠れた場所に目印を付けない", async () => {
    const tab = await h.tab();
    await h.ask(tab, "scenario:refs");
    await h.ask(tab, "scenario:flowchart");
    expect(await h.eval(`emakicc.toggleViewer()`)).toBe(true);

    expect(await h.eval(`emakicc.fileRefs()`)).toEqual([]);
    expect(await h.eval(`document.querySelectorAll("#hints .hint").length`)).toBe(0);
    await h.eval(`emakicc.closeViewer()`);
  });

  test("場所がない会話では、目印の一覧は空", async () => {
    const tab = await h.tab();
    await h.ask(tab, "こんにちは");

    expect(await h.eval(`emakicc.fileRefs()`)).toEqual([]);
  });
});
