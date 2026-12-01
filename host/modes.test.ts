import { describe, expect, test } from "bun:test";
import { autoModeAvailable, nextMode } from "./modes";

describe("Shift+Tab で切り替えるモードの順番(Claude Code と同じ)", () => {
  test("default → acceptEdits → plan → auto → default", () => {
    const opts = { bypass: false, auto: true };
    expect(nextMode("default", opts)).toBe("acceptEdits");
    expect(nextMode("acceptEdits", opts)).toBe("plan");
    expect(nextMode("plan", opts)).toBe("auto");
    expect(nextMode("auto", opts)).toBe("default");
  });

  test("bypassPermissions は、起動時に許していたときだけ plan と auto の間に入る", () => {
    const opts = { bypass: true, auto: true };
    expect(nextMode("plan", opts)).toBe("bypassPermissions");
    expect(nextMode("bypassPermissions", opts)).toBe("auto");
  });

  test("auto に対応していないモデルでは、auto を飛ばす", () => {
    expect(nextMode("plan", { bypass: false, auto: false })).toBe("default");
    expect(nextMode("bypassPermissions", { bypass: true, auto: false })).toBe("default");
  });

  test("順番に入らないモード(dontAsk)や、分からないモードからは default に戻る", () => {
    expect(nextMode("dontAsk", { bypass: false, auto: true })).toBe("default");
    expect(nextMode("someday", { bypass: false, auto: true })).toBe("default");
  });
});

describe("auto モードを使えるか", () => {
  const models = [
    { value: "opus", resolvedModel: "claude-opus-5-5", supportsAutoMode: true },
    { value: "claude-haiku-4-5-20251001", resolvedModel: "claude-haiku-4-5-20251001" },
  ];

  test("モデルの一覧で、今のモデルが対応しているかを見る", () => {
    expect(autoModeAvailable(models, "claude-opus-5-5")).toBe(true);
    expect(autoModeAvailable(models, "claude-haiku-4-5-20251001")).toBe(false);
  });

  test("一覧にないモデルや、モデルが分からないときは、Claude Code に任せる(断られたら知らせる)", () => {
    expect(autoModeAvailable(models, "claude-x")).toBe(true);
    expect(autoModeAvailable(undefined, null)).toBe(true);
  });
});
