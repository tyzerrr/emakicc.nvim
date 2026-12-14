import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { CLEAN, killStrays, startHost, type Host } from "./harness";

afterAll(killStrays);

describe("会話画面の Vim 操作と図の選択・PNG化", () => {
  let h: Host;
  beforeAll(async () => { h = await startHost({ height: 500 }); await h.open(); });
  afterAll(async () => { expect(await h.stop()).toEqual(CLEAN); });

  test("ハイブリッド行番号(絶対値＋相対値)とカーソル移動・ヤンクが動作する", async () => {
    const tab = await h.tab();
    await h.ask(tab, "scenario:code");

    const top = await h.eval<any>("emakicc.vim.gotoTop()");
    expect(top.line).toBe(1);
    expect(top.total).toBeGreaterThanOrEqual(4);

    // 3行目へ移動すると、3行目が絶対番号 "3"、2行目と4行目が相対番号 "1" になる
    await h.eval("emakicc.vim.gotoLine(3)");
    const gutter = await h.eval<{ line: number; label: string; isCursor: boolean }[]>("emakicc.vim.gutter()");
    expect(gutter[0].label).toBe("2");
    expect(gutter[1].label).toBe("1");
    expect(gutter[2].label).toBe("3");
    expect(gutter[2].isCursor).toBe(true);
    expect(gutter[3].label).toBe("1");

    // 2行目(コードブロック1行目 "// 足し算")から2行ヤンク
    await h.eval("emakicc.vim.gotoLine(2)");
    const yanked = await h.eval<{ text: string; charwise: boolean; lineCount: number }>("emakicc.vim.yankLines(2)");
    expect(yanked).toEqual({
      text: "// 足し算\nexport function add(a: number, b: number): number {",
      charwise: false,
      lineCount: 2,
    });

    // 文字単位ビジュアル選択で単語 "export" をヤンク
    await h.eval("emakicc.vim.gotoLine(3)");
    await h.eval("emakicc.vim.lineEdge('0')");
    await h.eval("emakicc.vim.toggleVisual('char')");
    await h.eval("emakicc.vim.word('e', 1)");
    const charYank = await h.eval<{ text: string; charwise: boolean; lineCount: number }>("emakicc.vim.yankSelection()");
    expect(charYank).toEqual({ text: "export", charwise: true, lineCount: 1 });
    expect((await h.eval<any>("emakicc.vim.state()")).mode).toBe("normal");
  });

  test("図のヒント取得・選択・ソース取得・PNG 変換ができる", async () => {
    const tab = await h.tab();
    await h.ask(tab, "scenario:flowchart");
    await h.ask(tab, "scenario:diagram delay:0");
    await h.until(async () => (await h.eval<number>("document.querySelectorAll('.conv:not([hidden]) .diagram-box.drawn').length")) === 2, "2つの図の描画完了");

    const hints = await h.eval<{ label: string; index: number; drawn: boolean; source: string }[]>("emakicc.vim.diagramHints()");
    expect(hints.length).toBe(2);
    expect(hints[0].label).toBe("a");
    expect(hints[1].label).toBe("s");
    expect(hints[0].source).toContain("flowchart LR");
    expect(hints[1].source).toContain("sequenceDiagram");

    const selected = await h.eval<any>("emakicc.vim.selectDiagram(1)");
    expect(selected.index).toBe(1);
    expect(await h.eval<string>("emakicc.vim.diagramSource(1)")).toContain("sequenceDiagram");

    const png = await h.eval<{ base64: string; width: number; height: number }>("emakicc.vim.diagramPng(1)");
    expect(png.width).toBeGreaterThan(20);
    expect(png.height).toBeGreaterThan(20);
    // PNG マジックバイト (\x89PNG) が先頭に含まれること
    const bytes = Buffer.from(png.base64, "base64");
    expect(bytes[0]).toBe(0x89);
    expect(bytes[1]).toBe(0x50);
    expect(bytes[2]).toBe(0x4e);
    expect(bytes[3]).toBe(0x47);

    await h.eval("emakicc.vim.clearDiagram()");
    expect((await h.eval<any>("emakicc.vim.state()")).selectedDiagram).toBeNull();
  });
});
