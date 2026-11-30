import { describe, expect, test } from "bun:test";
import { commandList } from "./commands";

describe("スラッシュコマンドの一覧", () => {
  test("Claude Code の initialize の答えから、名前・説明・引数の書き方・別名を取り出す", () => {
    const response = {
      commands: [
        { name: "compact", description: "Free up context", argumentHint: "<instructions>", builtin: true },
        { name: "clear", description: "Start a new session", argumentHint: "[name]", aliases: ["reset", "new"], builtin: true },
        { name: "tdd:red", description: "TDD赤フェーズ (user)", argumentHint: "" },
      ],
      models: [],
    };

    expect(commandList(response)).toEqual([
      { name: "compact", description: "Free up context", argumentHint: "<instructions>", aliases: [] },
      { name: "clear", description: "Start a new session", argumentHint: "[name]", aliases: ["reset", "new"] },
      { name: "tdd:red", description: "TDD赤フェーズ (user)", argumentHint: "", aliases: [] },
    ]);
  });

  test("内部向けのコマンド(名前が __ で始まる)は候補に出さない", () => {
    expect(commandList({ commands: [{ name: "__remote-workflow", description: "x" }, { name: "context", description: "y" }] }).map((c) => c.name)).toEqual(["context"]);
  });

  test("形の合わない答えでも落ちず、名前のないものは捨てる", () => {
    expect(commandList(undefined)).toEqual([]);
    expect(commandList({ commands: "x" })).toEqual([]);
    expect(commandList({ commands: [null, { description: "名前なし" }, { name: "model" }] })).toEqual([
      { name: "model", description: "", argumentHint: "", aliases: [] },
    ]);
  });
});
