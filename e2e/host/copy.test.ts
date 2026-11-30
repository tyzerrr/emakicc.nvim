import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { CLEAN, killStrays, startHost, type Host } from "./harness";

afterAll(killStrays);

describe("コードのコピー", () => {
  let h: Host;
  beforeAll(async () => { h = await startHost({ height: 500 }); await h.open(); });
  afterAll(async () => { expect(await h.stop()).toEqual(CLEAN); });

  const VISIBLE = ".conv:not([hidden])";
  const copies = (from: number) => h.messages.slice(from).filter((m) => m.type === "page" && m.event === "copy");
  const center = (selector: string) => h.eval<[number, number]>(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`);

  test("コードブロックにコピーボタンが付き、押すとコードの文字だけが Neovim に届く(色付けの印は含まない)", async () => {
    const tab = await h.tab();
    await h.ask(tab, "scenario:code");
    const from = h.messages.length;

    const [x, y] = await center(`${VISIBLE} .codebox .copy`);
    h.send({ type: "mouse", action: "mousePressed", x, y, count: 1 });
    h.send({ type: "mouse", action: "mouseReleased", x, y, count: 1 });

    await h.until(() => copies(from).length === 1, "コピーの知らせ");
    expect(copies(from)[0]).toEqual({ type: "page", event: "copy", text: "// 足し算\nexport function add(a: number, b: number): number {\n  return a + b;\n}" });
    expect(await h.eval(`document.querySelector("${VISIBLE} .codebox .copy").textContent`)).toBe("✓ コピーしました");
    await h.until(async () => (await h.eval<string>(`document.querySelector("${VISIBLE} .codebox .copy").textContent`)) === "コピー", "表示が戻る", 3000);
  });

  test("mermaidの図は、描き終わってからコピーボタンが出て、元の記述がそのままコピーされる", async () => {
    const tab = await h.tab();
    await h.ask(tab, "scenario:flowchart");
    const from = h.messages.length;

    await h.eval(`document.querySelector("${VISIBLE} .diagram-box > .copy").click()`);

    await h.until(() => copies(from).length === 1, "コピーの知らせ");
    expect(copies(from)[0].text).toBe("flowchart LR\n  A[受付] --> B[検証]\n  B --> C[発行]");
  });

  test("キー操作用に、画面の中央にいちばん近いコードブロックを返す", async () => {
    const tab = await h.tab();
    await h.ask(tab, "scenario:two-codes");

    await h.eval(`window.scrollTo(0, 0)`);
    expect(await h.eval(`emakicc.codeBlock()`)).toBe("const a = 1;");

    await h.eval(`window.scrollTo(0, document.documentElement.scrollHeight)`);
    expect(await h.eval(`emakicc.codeBlock()`)).toBe("const b = 2;");
  });

  test("コードブロックがなければ null。別のタブのコードは対象にしない", async () => {
    const withCode = await h.tab();
    await h.ask(withCode, "scenario:code");
    const plain = await h.tab();
    await h.ask(plain, "こんにちは");

    expect(await h.eval(`emakicc.codeBlock()`)).toBeNull();
  });

  test("直近の応答を、markdownのまま返す。質問のたびに、その質問への応答に変わる", async () => {
    const tab = await h.tab();
    await h.ask(tab, "scenario:code");
    expect(await h.eval(`emakicc.lastResponse()`)).toBe("```ts\n// 足し算\nexport function add(a: number, b: number): number {\n  return a + b;\n}\n```");

    await h.ask(tab, "つぎ");
    expect(await h.eval(`emakicc.lastResponse()`)).toBe("こたえ: つぎ");
  });

  test("何もない会話では null", async () => {
    await h.tab();

    expect(await h.eval(`emakicc.lastResponse()`)).toBeNull();
  });

  test("コピーボタンを付けても、文章中のコードや表は崩れない", async () => {
    const tab = await h.tab();
    await h.ask(tab, "scenario:markdown");

    expect(await h.eval(`document.querySelectorAll("${VISIBLE} .copy").length`)).toBe(0);
    expect(await h.eval(`document.querySelector("${VISIBLE} .text code").textContent`)).toBe("コード");
  });
});
