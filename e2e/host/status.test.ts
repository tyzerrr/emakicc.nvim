import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CLEAN, killStrays, startHost, type Host } from "./harness";

afterAll(killStrays);

// 受け取った情報の一部を、色付きの2行にして出す statusLine のスクリプト
const SCRIPT = `#!/usr/bin/env python3
import json, sys
d = json.load(sys.stdin)
open(__file__ + ".input.json", "w").write(json.dumps(d))
model = d.get("model", {}).get("display_name", "-")
ctx = d.get("context_window", {}).get("used_percentage", "-")
week = d.get("rate_limits", {}).get("seven_day", {}).get("used_percentage", "-")
print(f"\\x1b[38;2;255;0;0m{model}\\x1b[0m ctx {ctx}%")
print(f"\\x1b[32m7d {week}%\\x1b[0m")
`;

function configure(h: Host, settings: Record<string, unknown>) {
  mkdirSync(join(h.home, ".claude"), { recursive: true });
  const script = join(h.home, "statusline.py");
  writeFileSync(script, SCRIPT);
  chmodSync(script, 0o755);
  writeFileSync(join(h.home, ".claude", "settings.json"), JSON.stringify({ statusLine: { type: "command", command: script }, ...settings }));
  return script;
}

describe("状態表示", () => {
  let h: Host;
  let script: string;
  beforeAll(async () => {
    h = await startHost();
    script = configure(h, {});
    await h.open();
  });
  afterAll(async () => { expect(await h.stop()).toEqual(CLEAN); });

  const lastStatus = (tab: string) => h.messages.filter((m) => m.type === "status" && m.tab === tab).at(-1);

  test("許可のモード・effort・モデルの表示名と、statusLine の出力(色付き)を Neovim に送る", async () => {
    const tab = await h.tab();
    await h.ask(tab, "こんにちは");

    // effort は別のプロセスに聞くので、statusLine の出力より後に届くことがある
    await h.until(() => lastStatus(tab)?.lines?.[0]?.[0]?.text === "Fake 1" && lastStatus(tab)?.effort, "statusLine の出力と effort");
    expect(lastStatus(tab)).toEqual({
      type: "status", tab, mode: "default", effort: "medium", model: "Fake 1",
      lines: [
        [{ text: "Fake 1", fg: "#ff0000" }, { text: " ctx 10%" }],
        [{ text: "7d 25%", fg: { ansi: 2 } }],
      ],
    });
  });

  test("statusLine には、Claude Code と同じ形の情報を標準入力で渡す", async () => {
    const tab = await h.tab();
    await h.ask(tab, "こんにちは");
    await h.until(() => lastStatus(tab)?.lines?.[0]?.[1]?.text === " ctx 10%", "statusLine の出力");

    const input = JSON.parse(require("node:fs").readFileSync(script + ".input.json", "utf8"));
    expect(input.model).toEqual({ id: "fake-claude-1", display_name: "Fake 1" });
    expect(input.workspace).toEqual({ current_dir: h.cwd, project_dir: h.cwd });
    expect(input.version).toBe("9.9.9");
    expect(input.cost).toEqual({ total_cost_usd: 0.5 });
    expect(input.context_window.used_percentage).toBe(10);
    expect(input.rate_limits.seven_day.used_percentage).toBe(25);
    expect(input.session_id).toBeString();
    expect(input.transcript_path).toEndWith(`${input.session_id}.jsonl`);
  });

  test("/effort と /model で変えたら、表示も変える(モデルを変えたら、そのモデルの effort を聞き直す)", async () => {
    const tab = await h.tab();
    await h.ask(tab, "こんにちは");
    await h.ask(tab, "/effort high");
    await h.until(() => lastStatus(tab)?.effort === "high", "effort の更新");

    await h.ask(tab, "/effort auto");
    await h.until(() => lastStatus(tab)?.effort === "medium", "モデルの既定に戻る");

    await h.ask(tab, "/model fake2");
    await h.until(() => lastStatus(tab)?.model === "Fake 2" && lastStatus(tab)?.effort === "xhigh", "モデルと effort の更新");
  });

  test("effort は会話とは別のプロセスで聞き、会話の記録は増やさない", async () => {
    const before = h.claudeLog().filter((e) => e.event === "effort-status").length;
    const tab = await h.tab();
    await h.until(() => lastStatus(tab)?.effort === "medium", "質問する前から effort を出す");

    const asked = h.claudeLog().filter((e) => e.event === "effort-status");
    // 同じ条件の問い合わせは、ほかのタブの答えを使い回す
    expect(asked.length).toBe(before);
    const prompts = h.claudeLog().filter((e) => e.event === "prompt").map((e) => e.text);
    expect(prompts).not.toContain("/effort status");
  });
});

describe("statusLine を設定していないとき", () => {
  let h: Host;
  beforeAll(async () => { h = await startHost(); await h.open(); });
  afterAll(async () => { expect(await h.stop()).toEqual(CLEAN); });

  test("statusLine の行は送らず、モード・effort・モデルだけを送る", async () => {
    const tab = await h.tab();

    // 最初の質問の前でも、起動時のモード・既定のモデル・そのモデルの effort が分かる
    await h.until(() => h.messages.some((m) => m.type === "status" && m.tab === tab && m.effort === "medium"), "状態");
    const status = h.messages.filter((m) => m.type === "status" && m.tab === tab).at(-1);
    expect(status).toEqual({ type: "status", tab, mode: "default", effort: "medium", model: "Fake 1", lines: null });
    expect(h.claudeLog().find((e) => e.event === "effort-status").argv).toContain("fake-claude-1");
  });
});

describe("モデルを指定して開いたとき", () => {
  let h: Host;
  // 別名(fake2)でも、モデルのID(fake-claude-2)でも指定できる
  beforeAll(async () => { h = await startHost({ chat: { model: "fake2" } }); await h.open(); });
  afterAll(async () => { expect(await h.stop()).toEqual(CLEAN); });

  test("そのモデルで Claude Code を起動し、質問する前から、そのモデルと effort を出す", async () => {
    const tab = await h.tab();

    await h.until(() => h.messages.some((m) => m.type === "status" && m.tab === tab && m.effort === "xhigh"), "状態");
    const status = h.messages.filter((m) => m.type === "status" && m.tab === tab).at(-1);
    expect(status).toEqual({ type: "status", tab, mode: "default", effort: "xhigh", model: "Fake 2", lines: null });
    const argv: string[] = h.claudeLog().find((e) => e.event === "start").argv;
    expect(argv.slice(argv.indexOf("--model"), argv.indexOf("--model") + 2)).toEqual(["--model", "fake2"]);
  });

  test("質問した後も、指定したモデルのまま", async () => {
    const tab = await h.tab();

    await h.ask(tab, "こんにちは");

    await h.until(() => h.messages.some((m) => m.type === "state" && m.tab === tab && m.model === "fake-claude-2"), "応答したモデル");
    // 状態の知らせは少し遅れて届く
    await h.until(() => h.messages.filter((m) => m.type === "status" && m.tab === tab).at(-1)?.model === "Fake 2", "モデルの表示");
  });
});
