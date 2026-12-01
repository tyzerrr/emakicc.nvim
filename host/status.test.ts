import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { effortQuery, initialModel, modelFromLabel, modelName, parseAnsi, parseEffortStatus, rateLimits, readSettings, statusInput } from "./status";

describe("ANSI の色付き文字の読み取り", () => {
  test("色の指定ごとに区切り、24bit・256色・16色・太字を読む", () => {
    expect(parseAnsi("\x1b[48;2;69;71;88m\x1b[38;2;255;255;255m ~/x \x1b[0m main \x1b[1;31mred\x1b[0m")).toEqual([[
      { text: " ~/x ", fg: "#ffffff", bg: "#454758" },
      { text: " main " },
      { text: "red", fg: { ansi: 1 }, bold: true },
    ]]);
    expect(parseAnsi("\x1b[38;5;196ma\x1b[92mb\x1b[39mc")).toEqual([[
      { text: "a", fg: { ansi: 196 } }, { text: "b", fg: { ansi: 10 } }, { text: "c" },
    ]]);
  });

  test("行ごとに分け、末尾の空行と色以外の制御文字は捨てる", () => {
    expect(parseAnsi("one\n\x1b[32mtwo\x1b[0m\n\n")).toEqual([[{ text: "one" }], [{ text: "two", fg: { ansi: 2 } }]]);
    expect(parseAnsi("a\x1b[2Kb\r")).toEqual([[{ text: "ab" }]]);
  });
});

describe("設定の読み取り", () => {
  test("ユーザー・プロジェクト・ローカルの順に上書きする", () => {
    const home = mkdtempSync(join(tmpdir(), "emk-status-")), cwd = join(home, "proj");
    mkdirSync(join(home, ".claude"), { recursive: true });
    mkdirSync(join(cwd, ".claude"), { recursive: true });
    writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ statusLine: { type: "command", command: "user.sh" }, effortLevel: "high", model: "opus" }));
    writeFileSync(join(cwd, ".claude", "settings.local.json"), JSON.stringify({ statusLine: { type: "command", command: "local.sh" } }));

    expect(readSettings(cwd, home)).toEqual({ statusLine: "local.sh", effort: "high", model: "opus" });
  });

  test("ファイルがない・壊れている・形が違うときは無しとして扱う", () => {
    const home = mkdtempSync(join(tmpdir(), "emk-status-"));
    mkdirSync(join(home, ".claude"));
    writeFileSync(join(home, ".claude", "settings.json"), "{ broken");
    expect(readSettings(join(home, "none"), home)).toEqual({ statusLine: null, effort: null, model: null });
    writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ statusLine: { type: "static" } }));
    expect(readSettings(join(home, "none"), home)).toEqual({ statusLine: null, effort: null, model: null });
  });
});

describe("モデルの表示名", () => {
  const models = [
    { value: "default", resolvedModel: "claude-opus-5-5", displayName: "Default (recommended)" },
    { value: "opus", resolvedModel: "claude-opus-5-5", displayName: "Opus 5.5" },
    { value: "claude-opus-4-8", displayName: "Opus 4.8" },
  ];

  test("既定(default)ではない項目の名前を使う", () => {
    expect(modelName(models, "claude-opus-5-5")).toBe("Opus 5.5");
    expect(modelName(models, "claude-opus-4-8")).toBe("Opus 4.8");
  });

  test("最初の質問の前(init が届く前)のモデルは、設定の model か、一覧の既定から決める", () => {
    expect(initialModel(models, null)).toBe("claude-opus-5-5");
    expect(initialModel(models, "claude-opus-4-8")).toBe("claude-opus-4-8");
    expect(initialModel([...models, { value: "sonnet", resolvedModel: "claude-sonnet-5-5" }], "sonnet")).toBe("claude-sonnet-5-5");
    expect(initialModel(undefined, null)).toBeNull();
  });

  test("/model の答えの表示名から、モデルの ID を引く(既定に戻したときの \"(default)\" は外す)", () => {
    const list = [...models, { value: "sonnet", resolvedModel: "claude-sonnet-5-5", displayName: "Sonnet 5.5" }];
    expect(modelFromLabel(list, "Sonnet 5.5")).toBe("claude-sonnet-5-5");
    expect(modelFromLabel(list, "Opus 5.5 (default)")).toBe("claude-opus-5-5");
    // opusplan のように、一覧にない選び方は分からない
    expect(modelFromLabel(list, "Opus in plan mode, else Sonnet")).toBeNull();
    expect(modelFromLabel(undefined, "Sonnet 5.5")).toBeNull();
  });

  test("一覧にないモデルは ID のまま", () => {
    expect(modelName(models, "claude-x")).toBe("claude-x");
    expect(modelName(undefined, "claude-x")).toBe("claude-x");
  });
});

describe("上限の使用率", () => {
  test("rate_limit_event の窓ごとの使用率を、statusLine と同じ形(百分率・秒)にする", () => {
    const prev = { five_hour: { used_percentage: 10, resets_at: 1 } };
    expect(rateLimits(prev, { rate_limit_info: { unifiedWindows: { seven_day: { utilization: 0.25, resetsAt: 1796479200 } } } })).toEqual({
      five_hour: { used_percentage: 10, resets_at: 1 },
      seven_day: { used_percentage: 25, resets_at: 1796479200 },
    });
  });
});

describe("statusLine に渡す情報", () => {
  test("Claude Code が渡すのと同じ形で、分かっている値を入れる", () => {
    const input = statusInput({
      sessionId: "s1", transcriptPath: "/t/s1.jsonl", cwd: "/w", model: "claude-opus-5-5", modelName: "Opus 5.5", version: "2.1.321",
      outputStyle: "default", costUsd: 0.27, contextTokens: 250000, contextWindow: 1000000, rateLimits: { seven_day: { used_percentage: 25, resets_at: 9 } },
    });
    expect(input).toEqual({
      session_id: "s1", transcript_path: "/t/s1.jsonl", cwd: "/w",
      model: { id: "claude-opus-5-5", display_name: "Opus 5.5" },
      workspace: { current_dir: "/w", project_dir: "/w" },
      version: "2.1.321", output_style: { name: "default" },
      cost: { total_cost_usd: 0.27 },
      context_window: { context_window_size: 1000000, used_percentage: 25, total_input_tokens: 250000 },
      exceeds_200k_tokens: true,
      rate_limits: { seven_day: { used_percentage: 25, resets_at: 9 } },
    });
  });

  test("まだ分からない値は入れない", () => {
    expect(statusInput({ cwd: "/w" })).toEqual({ cwd: "/w", workspace: { current_dir: "/w", project_dir: "/w" }, rate_limits: {} });
  });
});

describe("今の effort の問い合わせ", () => {
  test("/effort status の答えから、今使われている値を読む", () => {
    expect(parseEffortStatus("Effort level: auto (currently medium)")).toBe("medium");
    expect(parseEffortStatus("Current effort level: high (Comprehensive implementation with extensive testing)")).toBe("high");
    expect(parseEffortStatus("Effort level: xhigh")).toBe("xhigh");
  });

  test("値が書かれていない答えや、知らない形の答えは、分からないとする", () => {
    expect(parseEffortStatus("Effort level: auto")).toBeNull();
    expect(parseEffortStatus("Unknown command: /effort")).toBeNull();
    expect(parseEffortStatus(undefined)).toBeNull();
  });

  test("会話とは別に、記録を残さずフックも動かさないプロセスで聞く(同じモデルと、起動時に渡した effort で)", () => {
    expect(effortQuery("claude-opus-5-5", undefined)).toEqual([
      "-p", "--no-session-persistence", "--settings", '{"disableAllHooks":true}', "--output-format", "json", "--model", "claude-opus-5-5", "/effort status",
    ]);
    expect(effortQuery("claude-opus-5-5", "high")).toContain("--effort");
    expect(effortQuery("claude-opus-5-5", "high").slice(-3)).toEqual(["--effort", "high", "/effort status"]);
  });
});
