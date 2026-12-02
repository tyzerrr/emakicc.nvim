import { describe, expect, test } from "bun:test";
import { commandList, modelChoices } from "./commands";

describe("スラッシュコマンドの一覧", () => {
  test("Claude Code の initialize の答えから、名前・説明・引数の書き方・別名と、組み込みかどうかを取り出す", () => {
    const response = {
      commands: [
        { name: "compact", description: "Free up context", argumentHint: "<instructions>", builtin: true },
        { name: "clear", description: "Start a new session", argumentHint: "[name]", aliases: ["reset", "new"], builtin: true },
        { name: "tdd:red", description: "TDD赤フェーズ (user)", argumentHint: "" },
      ],
      models: [],
    };

    expect(commandList(response)).toEqual([
      { name: "compact", description: "Free up context", argumentHint: "<instructions>", aliases: [], builtin: true },
      { name: "clear", description: "Start a new session", argumentHint: "[name]", aliases: ["reset", "new"], builtin: true },
      { name: "tdd:red", description: "TDD赤フェーズ (user)", argumentHint: "", aliases: [], builtin: false },
    ]);
  });

  test("内部向けのコマンド(名前が __ で始まる)は候補に出さない", () => {
    expect(commandList({ commands: [{ name: "__remote-workflow", description: "x" }, { name: "context", description: "y" }] }).map((c) => c.name)).toEqual(["context"]);
  });

  test("形の合わない答えでも落ちず、名前のないものは捨てる", () => {
    expect(commandList(undefined)).toEqual([]);
    expect(commandList({ commands: "x" })).toEqual([]);
    expect(commandList({ commands: [null, { description: "名前なし" }, { name: "model" }] })).toEqual([
      { name: "model", description: "", argumentHint: "", aliases: [], builtin: false },
    ]);
  });
});

describe("/model で選べるモデル", () => {
  test("initialize の答えのモデル一覧から、/model に渡す値・表示名・説明を取り出す", () => {
    const response = {
      models: [
        { value: "default", resolvedModel: "claude-opus-5-5", displayName: "Default (recommended)", description: "Opus 5.5 · Best for everyday, complex tasks", supportsEffort: true },
        { value: "sonnet", resolvedModel: "claude-sonnet-5-5", displayName: "Sonnet 5.5", description: "Most efficient for simpler tasks" },
        { value: "claude-opus-4-8", displayName: "Opus 4.8" },
      ],
    };

    expect(modelChoices(response)).toEqual([
      { value: "default", displayName: "Default (recommended)", description: "Opus 5.5 · Best for everyday, complex tasks" },
      { value: "sonnet", displayName: "Sonnet 5.5", description: "Most efficient for simpler tasks" },
      { value: "claude-opus-4-8", displayName: "Opus 4.8", description: "" },
    ]);
  });

  test("形の合わない答えでも落ちず、値のないものは捨てる", () => {
    expect(modelChoices(undefined)).toEqual([]);
    expect(modelChoices({ models: [null, { displayName: "値なし" }, { value: "haiku" }] })).toEqual([{ value: "haiku", displayName: "", description: "" }]);
  });
});
