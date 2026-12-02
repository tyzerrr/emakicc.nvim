import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { CLEAN, killStrays, startHost, type Host } from "./harness";

afterAll(killStrays);

describe("スラッシュコマンド", () => {
  let h: Host;
  beforeAll(async () => { h = await startHost(); await h.open(); });
  afterAll(async () => { expect(await h.stop()).toEqual(CLEAN); });

  const commandsFor = (tab: string) => h.messages.filter((m) => m.type === "commands" && m.tab === tab);

  test("Claude Code が起動したら、質問を待たずに使えるコマンドの一覧を聞き、Neovim に送る", async () => {
    const tab = await h.tab();

    await h.until(() => commandsFor(tab).length === 1, "コマンドの一覧");
    const { commands } = commandsFor(tab)[0];
    expect(commands.map((c: any) => c.name)).toEqual(["compact", "context", "clear", "tdd:red"]);
    expect(commands.find((c: any) => c.name === "clear")).toEqual({ name: "clear", description: "Start a new session with empty context", argumentHint: "[name]", aliases: ["reset", "new"], builtin: true });
    // /model の後ろに書けるモデルも一緒に送る
    expect(commandsFor(tab)[0].models.map((m: any) => m.value)).toEqual(["default", "fake", "fake2"]);
    expect(h.claudeLog().filter((e) => e.event === "initialize").length).toBe(1);
  });

  test("コマンドはそのまま Claude Code に送り、返ってきた結果を会話に出す", async () => {
    const tab = await h.tab();
    await h.ask(tab, "/context");

    expect((await h.items()).map((i) => i.text)).toEqual(["/context", "ran /context"]);
  });

  test("/clear で会話が新しくなったら区切りの印を出し、新しいセッションIDを Neovim に知らせる", async () => {
    const tab = await h.tab();
    await h.ask(tab, "こんにちは");
    const before = h.messages.filter((m) => m.type === "state" && m.tab === tab).at(-1).sessionId;
    const from = h.messages.length;

    await h.ask(tab, "/clear");

    const items = await h.items();
    expect(items.at(-1)).toEqual({ cls: "item notice", text: "ここから新しい会話です(それまでの内容は Claude に引き継がれません)" });
    const after = h.messages.slice(from).filter((m) => m.type === "state" && m.tab === tab).at(-1).sessionId;
    expect(after).toBeString();
    expect(after).not.toBe(before);
  });
});
