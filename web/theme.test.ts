import { describe, expect, test } from "bun:test";
import { cssVariables, mermaidConfig, type Palette } from "./theme";

const palette: Palette = {
  dark: true,
  bg: "#1a1b26", fg: "#c0caf5", dim: "#565f89", card: "#24253a", line: "#313348", border: "#45475f", user: "#2a2c40",
  accent: "#7aa2f7", heading: "#7aa2f7", ok: "#73daca", err: "#db4b4b", warn: "#e0af68",
  syn_keyword: "#9d7cd8", syn_string: "#9ece6a", syn_comment: "#565f89", syn_func: "#7aa2f7",
  syn_number: "#ff9e64", syn_attr: "#73daca", syn_type: "#2ac3de",
};

describe("ページの色", () => {
  test("配色の名前を、CSSの変数の名前に直す", () => {
    const vars = cssVariables(palette);

    expect(vars["--bg"]).toBe("#1a1b26");
    expect(vars["--accent"]).toBe("#7aa2f7");
    expect(vars["--syn-keyword"]).toBe("#9d7cd8");
  });

  test("色でない値(暗いかどうかの印)は変数にしない", () => {
    expect(Object.keys(cssVariables(palette))).not.toContain("--dark");
  });

  test("#rrggbb でない値は捨てる(CSSに別の宣言を紛れ込ませないため)", () => {
    const vars = cssVariables({ ...palette, bg: "red; background:url(x)" });

    expect(vars["--bg"]).toBeUndefined();
    expect(vars["--fg"]).toBe("#c0caf5");
  });
});

describe("図の色", () => {
  test("配色がなければ、これまでどおり暗い配色で描く", () => {
    expect(mermaidConfig(null)).toEqual({ theme: "dark" });
  });

  test("配色があれば、その背景・文字・線の色で描く", () => {
    const config = mermaidConfig(palette);

    expect(config.theme).toBe("base");
    expect(config.themeVariables).toMatchObject({
      darkMode: true,
      background: "#1a1b26",
      primaryColor: "#24253a",
      primaryTextColor: "#c0caf5",
      primaryBorderColor: "#7aa2f7",
      lineColor: "#565f89",
      textColor: "#c0caf5",
    });
  });

  test("明るい配色では、明るい背景向けの色の作り方をさせる", () => {
    const config = mermaidConfig({ ...palette, dark: false, bg: "#fafafa", fg: "#333333" });

    expect(config.themeVariables!.darkMode).toBe(false);
    expect(config.themeVariables!.background).toBe("#fafafa");
  });

  test("シーケンス図の参加者・メッセージ・注釈も配色に合わせる", () => {
    const v = mermaidConfig(palette).themeVariables!;

    expect(v.actorBkg).toBe("#24253a");
    expect(v.actorBorder).toBe("#7aa2f7");
    expect(v.actorTextColor).toBe("#c0caf5");
    expect(v.signalColor).toBe("#c0caf5");
    expect(v.signalTextColor).toBe("#c0caf5");
    expect(v.noteBkgColor).toBe("#2a2c40");
    expect(v.noteTextColor).toBe("#c0caf5");
  });
});
