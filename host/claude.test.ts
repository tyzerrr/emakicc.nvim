import { describe, expect, test } from "bun:test";
import { buildArgs } from "./claude";

const base = ["-p", "--output-format", "stream-json", "--input-format", "stream-json", "--verbose", "--include-partial-messages"];

describe("Claude Code の起動引数", () => {
  test("新しい会話には、後から引き継げるようセッションIDを割り当てる", () => {
    expect(buildArgs({ cwd: "/x", sessionId: "new-id" })).toEqual([...base, "--session-id", "new-id"]);
  });

  test("再開するときは、元のセッションをそのまま続ける(新しいIDは付けない)", () => {
    expect(buildArgs({ cwd: "/x", resume: "old-id" })).toEqual([...base, "--resume", "old-id"]);
  });

  test("引き継ぐときは、元の会話を読み込んだうえで別のセッションとして分岐する", () => {
    expect(buildArgs({ cwd: "/x", resume: "old-id", fork: true, sessionId: "new-id" })).toEqual([...base, "--resume", "old-id", "--fork-session", "--session-id", "new-id"]);
  });

  test("追加の指示があれば渡す", () => {
    expect(buildArgs({ cwd: "/x", sessionId: "a", appendSystemPrompt: "図はmermaidで" }).slice(-2)).toEqual(["--append-system-prompt", "図はmermaidで"]);
  });
});
