import { afterAll, describe, expect, test } from "bun:test";
import { CLEAN, killStrays, leftoverProcesses, startHost, type Host } from "./harness";

afterAll(killStrays);

// Chrome の補助のプロセスを1つ止めて、本体が終わっても自分では終われない状態にする。
// 負荷が高いと補助のプロセスの終了が遅れることがあり、それを毎回起こすため。
function freezeHelper(h: Host): number {
  const helper = leftoverProcesses(h.tmp).find((l) => l.includes("Helper") && l.includes("--type=renderer"));
  expect(helper).toBeDefined();
  const pid = Number(helper!.split(" ")[0]);
  process.kill(pid, "SIGSTOP");
  return pid;
}

describe("終了", () => {
  // 会話中のClaudeとChromeがいる状態から終わらせる
  async function running() {
    const h = await startHost();
    await h.open();
    const tab = await h.tab();
    await h.ask(tab, "こんにちは");
    expect(h.claudeLog().filter((e) => e.event === "start").length).toBe(1);
    return h;
  }

  test("quit で、Chrome・Claude・一時ファイルを残さず終わる", async () => {
    const h = await running();

    expect(await h.stop("quit")).toEqual(CLEAN);
  });

  test("Neovimが落ちて入力が閉じたときも、何も残さず終わる", async () => {
    const h = await running();

    expect(await h.stop("stdin-end")).toEqual(CLEAN);
  });

  test("SIGTERM でも、何も残さず終わる", async () => {
    const h = await running();

    expect(await h.stop("sigterm")).toEqual(CLEAN);
  });

  test("Chrome の補助のプロセスが終わらずに残っていても、止めてから終わる", async () => {
    const h = await running();
    freezeHelper(h);

    expect(await h.stop("quit")).toEqual(CLEAN);
  });

  test("起動の途中で quit が来ても、何も残さず終わる", async () => {
    const h = await startHost();
    h.send({ type: "open", url: "file://" + process.cwd() + "/web/index.html", width: 600, height: 800, dpr: 1 });
    await h.sleep(150);

    expect(await h.stop("quit")).toEqual(CLEAN);
  });
});

describe("起動の失敗", () => {
  test("Chrome が見つからないときは、理由を知らせて終了する", async () => {
    const h = await startHost({ env: { EMAKICC_CHROME: "/nonexistent/chrome" } });
    h.send({ type: "open", url: "file:///dev/null", width: 600, height: 800, dpr: 1 });

    const fatal = await h.until(() => h.messages.find((m) => m.type === "fatal"), "致命的なエラーの知らせ", 20000);

    expect(fatal.message).toContain("Chrome");
    expect(fatal.message).toContain("/nonexistent/chrome");
    expect(h.messages.some((m) => m.type === "ready")).toBe(false);
    await h.until(() => h.exited, "ホストの終了");
    expect(await h.stop()).toEqual({ ...CLEAN, code: 1 });
  });

  test("動いている途中で Chrome が落ちて再接続できないときは、理由を知らせて、何も残さず終了する", async () => {
    const h = await startHost({ env: { EMAKICC_MAX_RECONNECTS: "0" } });
    await h.open();
    const tab = await h.tab();
    await h.ask(tab, "こんにちは");
    const chrome = h.messages.find((m) => m.type === "chrome");

    process.kill(chrome.pid, "SIGKILL");

    const fatal = await h.until(() => h.messages.find((m) => m.type === "fatal"), "致命的なエラーの知らせ");
    expect(fatal.message).toContain("Chrome が終了しました");
    await h.until(() => h.exited, "ホストの終了");
    expect(await h.stop()).toEqual({ ...CLEAN, code: 1 });
  });

  test("Chrome の本体だけが落ちて補助のプロセスが残っていても、再接続不可なら止めてから終了する", async () => {
    const h = await startHost({ env: { EMAKICC_MAX_RECONNECTS: "0" } });
    await h.open();
    freezeHelper(h);
    const chrome = h.messages.find((m) => m.type === "chrome");

    process.kill(chrome.pid, "SIGKILL");

    await h.until(() => h.exited, "ホストの終了");
    expect(await h.stop()).toEqual({ ...CLEAN, code: 1 });
  });

  test("Chrome を起動したら、そのプロセスIDと作業用の場所を知らせる(ホストが強制終了されたときに片付けられるように)", async () => {
    const h = await startHost();
    await h.open();

    const chrome = h.messages.find((m) => m.type === "chrome");

    expect(chrome.pid).toBeGreaterThan(0);
    expect(chrome.profile.startsWith(h.tmp + "/emakicc-chrome-")).toBe(true);
    expect(await h.stop()).toEqual(CLEAN);
  });

  test("claude コマンドが見つからないときは、会話の中に理由を出して待ち状態を解く", async () => {
    const h = await startHost({ chat: { claude: "/nonexistent/claude" } });
    await h.open();
    const tab = await h.tab();

    await h.ask(tab, "こんにちは");

    const items = await h.items();
    expect(items.map((i) => i.cls)).toEqual(["item user", "item error"]);
    expect(items[1].text).toContain("/nonexistent/claude");
    expect(await h.eval("1 + 1")).toBe(2);
    expect(await h.stop()).toEqual(CLEAN);
  });
});
