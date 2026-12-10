import { afterAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { CdpHost } from "../../host/cdp";
import { CLEAN, killStrays, leftoverProcesses, ROOT, startHost, type Host } from "./harness";

afterAll(killStrays);

function freezeHelper(h: Host): number {
  const helper = leftoverProcesses(h.tmp).find((l) => l.includes("Helper") && l.includes("--type=renderer"));
  expect(helper).toBeDefined();
  const pid = Number(helper!.split(" ")[0]);
  process.kill(pid, "SIGSTOP");
  return pid;
}

describe("Chrome との自動再接続", () => {
  test("実 Chrome で WebSocket が切れても、同じ Chrome プロセスへ再接続して DOM とコマ送りを取り戻す", async () => {
    const cdp = new CdpHost({ watchIntervalMs: 0, reconnectDelaysMs: [0, 100] });
    const spawned: number[] = [];
    const reconnects: { reloaded: boolean; restarted: boolean }[] = [];
    let frames = 0;
    cdp.onSpawn = (pid) => spawned.push(pid);
    cdp.onReconnect = (info) => reconnects.push(info);
    cdp.onFrame = () => { frames++; };

    try {
      await cdp.start({ url: "file://" + join(ROOT, "web/index.html"), width: 600, height: 800, dpr: 1 });
      await cdp.eval("window.emakicc && emakicc.ready", true);
      await cdp.startScreencast("png");
      await cdp.eval("window.__emakiccReconnectMarker = 'alive'");

      const framesBefore = frames;
      // スリープ復帰等で WebSocket だけが切れた状況を再現する
      (cdp as any).ws.close();

      const deadline = Date.now() + 10_000;
      while (reconnects.length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(reconnects).toEqual([{ reloaded: false, restarted: false }]);
      expect(spawned).toHaveLength(1);
      // ページを再読込していないので DOM 上の状態もそのまま残る
      expect(await cdp.eval("window.__emakiccReconnectMarker")).toBe("alive");
      while (frames <= framesBefore && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(frames).toBeGreaterThan(framesBefore);
    } finally {
      await cdp.stop();
    }
  });

  test("Chrome が強制終了しても自動で再起動し、古い補助プロセス・プロファイルを片付けて配色と複数タブの会話を復元する", async () => {
    const h = await startHost({ theme: { bg: "#102030", fg: "#f0f0f0" } });
    try {
      await h.open();
      const tab1 = await h.tab();
      await h.ask(tab1, "タブ1の質問");
      const tab2 = await h.tab();
      await h.ask(tab2, "タブ2の質問");
      h.send({ type: "session.select", tab: tab1 });
      await h.until(async () => (await h.items())[0]?.text === "タブ1の質問", "タブ1へ切替");

      const firstChrome = h.messages.find((m) => m.type === "chrome");
      expect(firstChrome).toBeDefined();
      const claudeStartsBefore = h.claudeLog().filter((e) => e.event === "start").length;
      const framesBefore = h.frames.length;

      // 補助のプロセスが止まっていても、再起動時にまとめて片付けられること
      freezeHelper(h);
      process.kill(firstChrome.pid, "SIGKILL");

      // 新しい Chrome が立ち上がり、古いプロファイルが消える
      const secondChrome = await h.until(
        () => h.messages.filter((m) => m.type === "chrome").find((m) => m.pid !== firstChrome.pid),
        "新しい Chrome の起動",
        15_000,
      );
      expect(secondChrome.pid).not.toBe(firstChrome.pid);
      expect(existsSync(firstChrome.profile)).toBe(false);
      expect(h.messages.some((m) => m.type === "fatal")).toBe(false);

      // 配色・表示中のタブ・裏のタブの会話がすべて復元され、新しいコマも届く
      await h.until(async () => (await h.items()).length === 2, "タブ1の会話復元");
      // ページ再作成時に Neovim のビューア状態もリセットされること
      expect(h.messages.some((m) => m.type === "page" && m.event === "viewer" && m.open === false)).toBe(true);
      expect(await h.items()).toEqual([
        { cls: "item user", text: "タブ1の質問" },
        { cls: "item text", text: "こたえ: タブ1の質問" },
      ]);
      expect(await h.eval(`getComputedStyle(document.documentElement).getPropertyValue("--bg").trim()`)).toBe("#102030");
      await h.until(() => h.frames.length > framesBefore, "再接続後の新しいコマ");

      // 裏のタブへ切り替えても会話が残っている
      h.send({ type: "session.select", tab: tab2 });
      await h.until(async () => (await h.items())[0]?.text === "タブ2の質問", "タブ2の会話復元");
      expect(await h.items()).toEqual([
        { cls: "item user", text: "タブ2の質問" },
        { cls: "item text", text: "こたえ: タブ2の質問" },
      ]);

      // そのまま続けて質問しても、エージェントのセッションを切らさず応答できる
      await h.ask(tab2, "復旧後の質問");
      expect((await h.items()).at(-1)?.text).toBe("こたえ: 復旧後の質問");
      expect(h.claudeLog().filter((e) => e.event === "start").length).toBe(claudeStartsBefore);

      // 応答の途中で Chrome が落ちて再接続中に turn_end が届いても、Neovim への busy=false 通知を落とさない
      const from = h.messages.length;
      h.send({ type: "prompt", tab: tab2, text: "scenario:slow" });
      await h.until(() => h.messages.slice(from).some((m) => m.type === "state" && m.tab === tab2 && m.busy === true), "応答中");
      process.kill(secondChrome.pid, "SIGKILL");
      await h.until(
        () => h.messages.slice(from).some((m) => m.type === "state" && m.tab === tab2 && m.busy === false),
        "再接続をまたいだ応答完了通知",
        15_000,
      );
      await h.idle(tab2);
    } finally {
      expect(await h.stop()).toEqual(CLEAN);
    }
  });

  test("wakeup メッセージで疎通確認し、問題なければエラーを出さず動き続ける", async () => {
    const h = await startHost();
    try {
      await h.open();
      const tab = await h.tab();
      await h.ask(tab, "スリープ前の質問");
      h.send({ type: "wakeup" });
      await h.ask(tab, "復帰後の質問");
      expect((await h.items()).at(-1)?.text).toBe("こたえ: 復帰後の質問");
      expect(h.messages.filter((m) => m.type === "error" || m.type === "fatal")).toEqual([]);
    } finally {
      expect(await h.stop()).toEqual(CLEAN);
    }
  });
});
