import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CdpHost, chromeArgs, frameOrder } from "./cdp";

describe("Chrome の起動オプション", () => {
  // e2e は HOME を空の仮の場所に差し替えて起動する。キーチェーンを使うと macOS が
  // 「キーチェーンが見つかりません」をテストのたびに出し、操作できなくなる。
  test("macOS のキーチェーンを使わない", () => {
    expect(chromeArgs({ profile: "/tmp/p", dpr: 2 })).toContain("--use-mock-keychain");
  });

  test("作業用のプロファイルと倍率を渡し、空のページで起動する", () => {
    const args = chromeArgs({ profile: "/tmp/p", dpr: 2 });
    expect(args).toContain("--headless=new");
    expect(args).toContain("--user-data-dir=/tmp/p");
    expect(args).toContain("--force-device-scale-factor=2");
    expect(args.at(-1)).toBe("about:blank");
  });
});

describe("コマの順番", () => {
  // Chrome はコマを並行して画像にする。全幅の大きなコマは時間がかかるので、幅を戻した後の小さなコマより後に届くことがある。
  test("すでに受け取ったコマより前に撮られたコマは、後から届いても使わない", () => {
    const isNewest = frameOrder();
    expect(isNewest(10.0)).toBe(true);
    expect(isNewest(10.5)).toBe(true);
    expect(isNewest(10.2)).toBe(false);
    expect(isNewest(10.4)).toBe(false);
    expect(isNewest(10.6)).toBe(true);
  });

  test("撮った時刻が同じコマや、時刻の付いていないコマは使う", () => {
    const isNewest = frameOrder();
    expect(isNewest(10.0)).toBe(true);
    expect(isNewest(10.0)).toBe(true);
    expect(isNewest(undefined)).toBe(true);
    expect(isNewest(9.0)).toBe(false);
  });
});

// テスト用の偽 Chrome (DevTools HTTP + WebSocket を話し、切断・無応答・クラッシュ・再起動を再現できる)
const FAKE_CHROME_SRC = `#!/usr/bin/env bun
let pageAlive = false;
let connCount = 0;
let screencastCount = 0;
let dropNextMode = process.env.FAKE_CDP_MODE || "";
let hangAfterConn = Number(process.env.FAKE_CDP_HANG_AFTER || 0);
let failOnStart = process.env.FAKE_CDP_FAIL === "1";

if (failOnStart) {
  process.stderr.write("fake chrome failed to start\\n");
  process.exit(1);
}

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(req, srv) {
    const url = new URL(req.url);
    if (url.pathname === "/json/list") {
      return Response.json([{
        type: "page",
        webSocketDebuggerUrl: \`ws://127.0.0.1:\${srv.port}/devtools/page/1\`,
      }]);
    }
    if (url.pathname === "/devtools/page/1") {
      if (srv.upgrade(req)) return;
      return new Response("upgrade failed", { status: 400 });
    }
    return new Response("not found", { status: 404 });
  },
  websocket: {
    open() {
      connCount++;
    },
    message(ws, raw) {
      const msg = JSON.parse(String(raw));
      const reply = (result: any = {}) => ws.send(JSON.stringify({ id: msg.id, result }));
      if (hangAfterConn > 0 && connCount === hangAfterConn && msg.method === "Runtime.evaluate" && msg.params?.expression === "1") {
        // 応答を返さず半開き接続を再現する
        return;
      }
      if (msg.method === "Page.navigate") {
        pageAlive = true;
        reply({ frameId: "f1" });
        ws.send(JSON.stringify({ method: "Page.loadEventFired", params: {} }));
        return;
      }
      if (msg.method === "Page.startScreencast") {
        screencastCount++;
        reply();
        ws.send(JSON.stringify({
          method: "Page.screencastFrame",
          params: { sessionId: screencastCount, data: Buffer.from("png").toString("base64"), metadata: { timestamp: Date.now() / 1000 } },
        }));
        return;
      }
      if (msg.method === "Runtime.evaluate") {
        const expr = msg.params?.expression;
        if (expr === "__drop_ws__") {
          if (connCount === 1) {
            ws.close();
            return;
          }
          reply({ result: { value: "recovered" } });
          return;
        }
        if (expr === "__crash_target__") {
          pageAlive = false;
          ws.send(JSON.stringify({ method: "Inspector.targetCrashed", params: {} }));
          return;
        }
        if (expr === "__exit_chrome__") {
          process.exit(1);
        }
        if (expr === "__stats__") {
          reply({ result: { value: { pid: process.pid, connCount, screencastCount, pageAlive } } });
          return;
        }
        if (typeof expr === "string" && expr.includes("document.readyState")) {
          reply({ result: { value: pageAlive } });
          return;
        }
        if (expr === "1") {
          reply({ result: { value: 1 } });
          return;
        }
        reply({ result: { value: expr } });
        return;
      }
      reply();
    },
  },
});

process.stderr.write(\`DevTools listening on ws://127.0.0.1:\${server.port}/devtools/browser/fake\\n\`);
process.on("SIGTERM", () => { server.stop(true); process.exit(0); });
`;

describe("CdpHost の自動再接続", () => {
  let tmpDir: string;
  let fakeChrome: string;

  beforeAll(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "emakicc-cdp-test-"));
    fakeChrome = join(tmpDir, "fake-chrome.ts");
    writeFileSync(fakeChrome, FAKE_CHROME_SRC, "utf8");
    chmodSync(fakeChrome, 0o755);
  });

  afterAll(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("WebSocket が切れても Chrome が生きていれば同じプロセスへ再接続し、DOM と screencast を維持する", async () => {
    const cdp = new CdpHost({ chromeBin: fakeChrome, watchIntervalMs: 0, reconnectDelaysMs: [0, 20, 20] });
    const spawned: { pid: number; profile: string }[] = [];
    const reconnects: { reloaded: boolean; restarted: boolean }[] = [];
    let restores = 0;
    let frames = 0;
    cdp.onSpawn = (pid, profile) => spawned.push({ pid, profile });
    cdp.onReconnect = (info) => reconnects.push(info);
    cdp.onRestore = async () => { restores++; };
    cdp.onFrame = () => { frames++; };

    try {
      await cdp.start({ url: "file:///index.html", width: 600, height: 800, dpr: 1 });
      await cdp.startScreencast("png");
      const before = await cdp.eval("__stats__");
      const framesBefore = frames;

      // サーバー側から WebSocket を切断しても、同じ Chrome へ再接続して進行中の呼び出しも自動再送される
      const recovered = await cdp.eval("__drop_ws__");
      expect(recovered).toBe("recovered");
      const after = await cdp.eval("__stats__");
      expect(after.pid).toBe(before.pid);
      expect(after.connCount).toBeGreaterThan(before.connCount);
      expect(spawned).toHaveLength(1);
      expect(restores).toBe(0);
      expect(reconnects).toEqual([{ reloaded: false, restarted: false }]);
      expect(frames).toBeGreaterThan(framesBefore);
    } finally {
      await cdp.stop();
    }
  });

  test("ページがクラッシュ(Inspector.targetCrashed)したら再読込して onRestore を呼ぶ", async () => {
    const cdp = new CdpHost({ chromeBin: fakeChrome, watchIntervalMs: 0, reconnectDelaysMs: [0, 20] });
    const reconnects: { reloaded: boolean; restarted: boolean }[] = [];
    let restores = 0;
    cdp.onReconnect = (info) => reconnects.push(info);
    cdp.onRestore = async (evalRaw) => {
      restores++;
      expect(await evalRaw("1")).toBe(1);
    };

    try {
      await cdp.start({ url: "file:///index.html", width: 600, height: 800, dpr: 1 });
      const before = await cdp.eval("__stats__");

      // skipAfterReload を付けた呼び出しは、再読込後に古い命令を送り直さず undefined を返す
      const res = await cdp.eval("__crash_target__", false, { skipAfterReload: true });
      expect(res).toBeUndefined();
      const after = await cdp.eval("__stats__");
      expect(after.pid).toBe(before.pid);
      expect(restores).toBe(1);
      expect(reconnects).toEqual([{ reloaded: true, restarted: false }]);
    } finally {
      await cdp.stop();
    }
  });

  test("半開き接続で応答が返らなくなっても、ヘルスチェックのタイムアウトから自動で再接続する", async () => {
    const prev = process.env.FAKE_CDP_HANG_AFTER;
    process.env.FAKE_CDP_HANG_AFTER = "1";
    const cdp = new CdpHost({ chromeBin: fakeChrome, watchIntervalMs: 0, pingTimeoutMs: 120, reconnectDelaysMs: [0, 20] });
    const reconnects: { reloaded: boolean; restarted: boolean }[] = [];
    cdp.onReconnect = (info) => reconnects.push(info);

    try {
      await cdp.start({ url: "file:///index.html", width: 600, height: 800, dpr: 1 });
      await cdp.checkHealth({ refreshScreencast: true });
      expect(reconnects).toEqual([{ reloaded: false, restarted: false }]);
      expect(await cdp.eval("1")).toBe(1);
    } finally {
      await cdp.stop();
      if (prev === undefined) delete process.env.FAKE_CDP_HANG_AFTER;
      else process.env.FAKE_CDP_HANG_AFTER = prev;
    }
  });

  test("Chrome プロセス自体が終了したら新しいプロセスを起動し直し、古いプロファイルを片付けて onRestore を呼ぶ", async () => {
    const cdp = new CdpHost({ chromeBin: fakeChrome, watchIntervalMs: 0, reconnectDelaysMs: [0, 20] });
    const spawned: { pid: number; profile: string }[] = [];
    const reconnects: { reloaded: boolean; restarted: boolean }[] = [];
    let restores = 0;
    cdp.onSpawn = (pid, profile) => spawned.push({ pid, profile });
    cdp.onReconnect = (info) => reconnects.push(info);
    cdp.onRestore = async () => { restores++; };

    try {
      await cdp.start({ url: "file:///index.html", width: 600, height: 800, dpr: 1 });
      const first = spawned[0];
      expect(existsSync(first.profile)).toBe(true);

      await cdp.eval("__exit_chrome__", false, { skipAfterReload: true });
      expect(spawned).toHaveLength(2);
      expect(spawned[1].pid).not.toBe(first.pid);
      expect(existsSync(first.profile)).toBe(false);
      expect(restores).toBe(1);
      expect(reconnects).toEqual([{ reloaded: true, restarted: true }]);
      expect(await cdp.eval("1")).toBe(1);
    } finally {
      await cdp.stop();
    }
  });

  test("再接続上限(maxReconnects=0)を超えたら onExit を1回だけ呼び、プロファイルを片付ける", async () => {
    const cdp = new CdpHost({ chromeBin: fakeChrome, watchIntervalMs: 0, maxReconnects: 0 });
    const spawned: { pid: number; profile: string }[] = [];
    const exits: string[] = [];
    cdp.onSpawn = (pid, profile) => spawned.push({ pid, profile });
    cdp.onExit = (reason) => exits.push(reason);

    try {
      await cdp.start({ url: "file:///index.html", width: 600, height: 800, dpr: 1 });
      await expect(cdp.eval("__exit_chrome__")).rejects.toThrow();
      expect(exits).toHaveLength(1);
      expect(exits[0]).toContain("Chrome が終了しました");
      expect(existsSync(spawned[0].profile)).toBe(false);
    } finally {
      await cdp.stop();
    }
  });
});
