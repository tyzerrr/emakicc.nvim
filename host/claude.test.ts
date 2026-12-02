import { describe, expect, test } from "bun:test";
import { buildArgs, restartOptions } from "./claude";

// 許可の確認は画面から答えられるよう、Claude Code に自分で断らせず問い合わせてもらう。
// この指定をすると、答える画面のない対話のツール(質問フォーム・計画の承認)が使えるようになってしまうので、使えなくしておく。
const base = ["-p", "--output-format", "stream-json", "--input-format", "stream-json", "--verbose", "--include-partial-messages", "--permission-prompt-tool", "stdio", "--disallowedTools", "AskUserQuestion,EnterPlanMode,ExitPlanMode"];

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

describe("許可の確認の設定", () => {
  test("許可のモードを指定すると、そのまま渡す(未指定ならユーザーの設定に任せる)", () => {
    expect(buildArgs({ cwd: "/x", sessionId: "a", permissionMode: "manual" })).toEqual([...base, "--session-id", "a", "--permission-mode", "manual"]);
    expect(buildArgs({ cwd: "/x", sessionId: "a" })).not.toContain("--permission-mode");
  });

  test("モデルを指定すると、そのまま渡す(未指定ならユーザーの設定に任せる)", () => {
    expect(buildArgs({ cwd: "/x", sessionId: "a", model: "opus" })).toEqual([...base, "--session-id", "a", "--model", "opus"]);
    expect(buildArgs({ cwd: "/x", sessionId: "a" })).not.toContain("--model");
  });

  test("effort を指定すると、そのまま渡す(未指定ならユーザーの設定に任せる)", () => {
    expect(buildArgs({ cwd: "/x", sessionId: "a", effort: "high" })).toEqual([...base, "--session-id", "a", "--effort", "high"]);
    expect(buildArgs({ cwd: "/x", sessionId: "a" })).not.toContain("--effort");
  });
});

describe("落ちた Claude Code の起動し直し", () => {
  test("応答したことのあるセッションは、同じIDで新しく始めずに続きとして起動する(IDは使用中として断られるため)", () => {
    const opts = restartOptions({ cwd: "/x", sessionId: "new-id", appendSystemPrompt: "図はmermaidで" }, "new-id");

    expect(buildArgs(opts)).toEqual([...base, "--resume", "new-id", "--append-system-prompt", "図はmermaidで"]);
  });

  test("引き継いで作ったセッションは、引き継ぎ元ではなく自分の続きとして起動する", () => {
    const opts = restartOptions({ cwd: "/x", resume: "old-id", fork: true, sessionId: "new-id" }, "new-id");

    expect(buildArgs(opts)).toEqual([...base, "--resume", "new-id"]);
  });

  test("まだ一度も応答していないセッションは、最初と同じ引数で起動する", () => {
    const opts = { cwd: "/x", sessionId: "new-id" };

    expect(restartOptions(opts, undefined)).toEqual(opts);
  });
});
