import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { decodePng, hexToRgb, isPng } from "../png";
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

const THEME = {
  dark: false, bg: "#e1e2e7", fg: "#3760bf", dim: "#848cb5", card: "#d7dae5", line: "#c9d0e1", border: "#b5c0dd", user: "#d0d5e3",
  accent: "#2e7de9", heading: "#2e7de9", ok: "#005523", err: "#c64343", warn: "#8c6c3e",
  syn_keyword: "#007197", syn_string: "#587539", syn_comment: "#848cb5", syn_func: "#2e7de9", syn_number: "#b15c00", syn_attr: "#387068", syn_type: "#188092",
};

describe("起動", () => {
  let h: Host;
  beforeAll(async () => { h = await startHost(); await h.open(); });
  afterAll(async () => { expect(await h.stop()).toEqual(CLEAN); });

  test("準備ができると、会話画面のコマが届く", async () => {
    await h.until(() => h.frames.length > 0, "最初のコマ");

    const frame = h.frames[0];
    expect(frame.existed).toBe(true);
    expect(isPng(frame.data)).toBe(true);
  });

  test("コマの大きさは、指定した表示領域と同じ", async () => {
    const image = await h.settledFrame();

    expect([image.width, image.height]).toEqual([600, 800]);
  });

  test("コマのファイル名は、端末が「読んだら消してよい一時ファイル」と認める形になっている", async () => {
    await h.until(() => h.frames.length > 0, "最初のコマ");

    for (const f of h.frames) {
      expect(f.path).toContain("tty-graphics-protocol");
      expect(f.path.startsWith(h.tmp)).toBe(true);
    }
  });

  test("会話がないうちは、使い方の案内を出す", async () => {
    expect(await h.eval(`document.getElementById("empty").hidden`)).toBe(false);
    expect(await h.eval(`document.getElementById("empty").textContent`)).toContain("Claude Code");
  });

  test("配色を渡さなければ、内蔵の暗い配色で描く", async () => {
    const image = await h.settledFrame();

    expect(image.pixel(3, 3)).toEqual(hexToRgb("#181616"));
  });

  test("知らない種類のメッセージや壊れた行が届いても、動き続ける", async () => {
    h.send({ type: "no-such-message" });
    h.proc.stdin!.write("これはJSONではない\n");
    h.proc.stdin!.write("\n");

    expect(await h.eval("1 + 1")).toBe(2);
  });
});

describe("起動: 高精細な画面", () => {
  test("倍率2では、縦横2倍の画素数のコマが届く", async () => {
    const h = await startHost({ width: 400, height: 500, dpr: 2 });
    await h.open();

    const image = await h.settledFrame();

    expect([image.width, image.height]).toEqual([800, 1000]);
    expect(await h.eval("[innerWidth, innerHeight, devicePixelRatio]")).toEqual([400, 500, 2]);
    expect(await h.stop()).toEqual(CLEAN);
  });
});

describe("起動: 配色つき", () => {
  test("最初のコマから渡した配色で描かれている(既定の色の画面が一瞬見えることがない)", async () => {
    const h = await startHost({ theme: THEME });
    await h.open();
    await h.settledFrame();

    expect(h.frames.length).toBeGreaterThan(0);
    for (const f of h.frames) expect(decodePng(f.data).pixel(3, 3)).toEqual(hexToRgb(THEME.bg));
    expect(await h.stop()).toEqual(CLEAN);
  });
});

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

  test("動いている途中で Chrome が落ちたら、理由を知らせて、何も残さず終了する", async () => {
    const h = await startHost();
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

  test("Chrome の本体だけが落ちて補助のプロセスが残っても、止めてから終了する", async () => {
    const h = await startHost();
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
