import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { CLEAN, killStrays, startHost, type Host } from "./harness";

afterAll(killStrays);

const lastStatus = (h: Host, tab: string) => h.messages.filter((m) => m.type === "status" && m.tab === tab).at(-1);
const modeRequests = (h: Host) => h.claudeLog().filter((e) => e.event === "set-permission-mode").map((e) => e.mode);

describe("モードの切り替え(Shift+Tab)", () => {
  let h: Host;
  beforeAll(async () => { h = await startHost(); await h.open(); });
  afterAll(async () => { expect(await h.stop()).toEqual(CLEAN); });

  test("Claude Code と同じ順番でモードを切り替え、質問を待たずに表示も変える", async () => {
    const tab = await h.tab();
    await h.until(() => lastStatus(h, tab)?.mode === "default", "起動時のモード");

    const seen: string[] = [];
    for (let i = 0; i < 4; i++) {
      const before = lastStatus(h, tab).mode;
      h.send({ type: "mode", tab });
      await h.until(() => lastStatus(h, tab)?.mode !== before, `${i + 1} 回目の切り替え`);
      seen.push(lastStatus(h, tab).mode);
    }

    expect(seen).toEqual(["acceptEdits", "plan", "auto", "default"]);
    // 会話の記録には残さず、Claude Code にモードを変える命令として送る
    expect(modeRequests(h).slice(-4)).toEqual(["acceptEdits", "plan", "auto", "default"]);
    expect(h.claudeLog().filter((e) => e.event === "prompt")).toEqual([]);
  });

  test("auto に対応していないモデルでは、auto を飛ばす", async () => {
    const tab = await h.tab();
    await h.ask(tab, "/model fake2");
    for (const _ of [1, 2]) {
      const before = lastStatus(h, tab)?.mode;
      h.send({ type: "mode", tab });
      await h.until(() => lastStatus(h, tab)?.mode !== before, "切り替え");
    }
    expect(lastStatus(h, tab).mode).toBe("plan");

    h.send({ type: "mode", tab });
    await h.until(() => lastStatus(h, tab)?.mode === "default", "auto を飛ばして default");
  });

  test("モードを名前で選べる。Claude Code に断られたら、表示を戻して知らせる", async () => {
    const tab = await h.tab();
    h.send({ type: "mode", tab, mode: "dontAsk" });
    await h.until(() => lastStatus(h, tab)?.mode === "dontAsk", "dontAsk");

    const from = h.messages.length;
    h.send({ type: "mode", tab, mode: "bypassPermissions" });
    await h.until(() => h.messages.slice(from).some((m) => m.type === "error"), "断られた知らせ");

    expect(h.messages.slice(from).find((m) => m.type === "error").message).toContain("--dangerously-skip-permissions");
    await h.until(() => lastStatus(h, tab)?.mode === "dontAsk", "元のモードのまま");
  });

  test("Claude Code が落ちて起動し直しても、選んだモードのまま", async () => {
    const tab = await h.tab();
    h.send({ type: "mode", tab, mode: "plan" });
    await h.until(() => lastStatus(h, tab)?.mode === "plan", "plan");
    await h.ask(tab, "scenario:crash");
    const starts = h.claudeLog().filter((e) => e.event === "start").length;

    await h.ask(tab, "こんにちは");

    expect(h.claudeLog().filter((e) => e.event === "start").length).toBe(starts + 1);
    expect(modeRequests(h).at(-1)).toBe("plan");
    await h.until(() => lastStatus(h, tab)?.mode === "plan", "起動し直した後も plan");
    expect(h.claudeLog().filter((e) => e.event === "init-mode").at(-1)?.mode).toBe("plan");
  });
});

