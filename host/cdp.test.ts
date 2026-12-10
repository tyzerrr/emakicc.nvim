import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
let lastViewport: any = null;
let nonIdempotentHits = 0;
let hangAfterConn = Number(process.env.FAKE_CDP_HANG_AFTER || 0);
let failOnStart = process.env.FAKE_CDP_FAIL === "1";
const dprArg = process.argv.find((a) => a.startsWith("--force-device-scale-factor="));
const launchDpr = dprArg ? Number(dprArg.split("=")[1]) : 1;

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
      if (msg.method === "Emulation.setDeviceMetricsOverride") {
        lastViewport = msg.params;
        // DPR 1 起動中に DPR 2 相当の大きさが来たら応答前に落ちて再起動を誘発するテスト用フック
        if (process.env.FAKE_CDP_CRASH_ON_RESIZE === "1" && launchDpr === 1 && msg.params?.width === 1200) {
          process.exit(1);
        }
        reply();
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
        if (expr === "__hang_forever__") {
          return;
        }
        if (expr === "__drop_ws__") {
          if (connCount === 1) {
            ws.close();
            return;
          }
          reply({ result: { value: "recovered" } });
          return;
        }
        if (expr === "__non_idempotent_drop__") {
          nonIdempotentHits++;
          if (connCount === 1) {
            ws.close();
            return;
          }
          reply({ result: { value: nonIdempotentHits } });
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
          reply({ result: { value: { pid: process.pid, connCount, screencastCount, pageAlive, launchDpr, lastViewport, nonIdempotentHits } } });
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

      // べき等な命令(retryOnDisconnect: true)はサーバー側から WebSocket を切断されても自動で再接続・再送される
      const recovered = await cdp.eval("__drop_ws__", false, { retryOnDisconnect: true });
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

  test("実行済みか不明な非べき等コマンドは送信後の切断で自動再送せず、接続だけ復旧する", async () => {
    const cdp = new CdpHost({ chromeBin: fakeChrome, watchIntervalMs: 0, reconnectDelaysMs: [0, 20] });
    try {
      await cdp.start({ url: "file:///index.html", width: 600, height: 800, dpr: 1 });
      await expect(cdp.eval("__non_idempotent_drop__")).rejects.toThrow();
      const after = await cdp.eval("__stats__");
      // 1回送信された後に自動再送されていないこと
      expect(after.nonIdempotentHits).toBe(1);
      expect(after.connCount).toBe(2);
    } finally {
      await cdp.stop();
    }
  });

  test("ソケット交換時に旧ソケットの timeoutMs: 0 の保留コマンドも拒否されて残らない", async () => {
    const cdp = new CdpHost({ chromeBin: fakeChrome, watchIntervalMs: 0, commandTimeoutMs: 120, reconnectDelaysMs: [0, 20] });
    try {
      await cdp.start({ url: "file:///index.html", width: 600, height: 800, dpr: 1 });
      const [hungErr, timedErr] = await Promise.all([
        cdp.eval("__hang_forever__", false, { timeoutMs: 0 }).then(() => null, (e) => e),
        cdp.eval("__hang_forever__", false, { timeoutMs: 80 }).then(() => null, (e) => e),
      ]);
      expect(timedErr?.message).toContain("タイムアウト");
      expect(hungErr?.message).toContain("WebSocket 接続を切り替えました");
      // 新しいソケットは正常に使える
      expect(await cdp.eval("1")).toBe(1);
    } finally {
      await cdp.stop();
    }
  });

  test("onRestore が途中で失敗しても復元完了まで再試行し、不完全な状態で成功扱いにしない", async () => {
    const cdp = new CdpHost({ chromeBin: fakeChrome, watchIntervalMs: 0, reconnectDelaysMs: [0, 20, 20] });
    const reconnects: { reloaded: boolean; restarted: boolean }[] = [];
    let restoreAttempts = 0;
    cdp.onReconnect = (info) => reconnects.push(info);
    cdp.onRestore = async () => {
      restoreAttempts++;
      if (restoreAttempts === 1) throw new Error("2タブ目の復元に失敗");
    };

    try {
      await cdp.start({ url: "file:///index.html", width: 600, height: 800, dpr: 1 });
      await cdp.eval("__exit_chrome__", false, { skipAfterReload: true });
      expect(restoreAttempts).toBe(2);
      expect(reconnects).toEqual([{ reloaded: true, restarted: false }]);
      expect(await cdp.eval("1")).toBe(1);
    } finally {
      await cdp.stop();
    }
  });

  test("resize 中に Chrome が再起動したら、新しい DPR でビューポート寸法を計算し直す", async () => {
    const prev = process.env.FAKE_CDP_CRASH_ON_RESIZE;
    process.env.FAKE_CDP_CRASH_ON_RESIZE = "1";
    const cdp = new CdpHost({ chromeBin: fakeChrome, watchIntervalMs: 0, reconnectDelaysMs: [0, 20] });
    try {
      await cdp.start({ url: "file:///index.html", width: 600, height: 800, dpr: 1 });
      await cdp.resize(600, 800, 2);
      const after = await cdp.eval("__stats__");
      expect(after.launchDpr).toBe(2);
      expect(after.lastViewport).toMatchObject({ width: 600, height: 800 });
    } finally {
      await cdp.stop();
      if (prev === undefined) delete process.env.FAKE_CDP_CRASH_ON_RESIZE;
      else process.env.FAKE_CDP_CRASH_ON_RESIZE = prev;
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
      // forcePing: true は直近の受信から 2 秒以内でも必ず応答を確かめて半開きを検知する
      await cdp.checkHealth({ forcePing: true });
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

  test("再接続上限(maxReconnects=0)を超えたとき、プロファイル削除が失敗しても onExit を必ず呼ぶ", async () => {
    const cdp = new CdpHost({ chromeBin: fakeChrome, watchIntervalMs: 0, maxReconnects: 0 });
    const spawned: { pid: number; profile: string }[] = [];
    const exits: string[] = [];
    cdp.onSpawn = (pid, profile) => spawned.push({ pid, profile });
    cdp.onExit = (reason) => exits.push(reason);

    let lockedDir: string | null = null;
    try {
      await cdp.start({ url: "file:///index.html", width: 600, height: 800, dpr: 1 });
      // 削除できない子ディレクトリを作って rmSync の EACCES を再現する
      lockedDir = join(spawned[0].profile, "locked");
      mkdirSync(lockedDir);
      writeFileSync(join(lockedDir, "f"), "x");
      chmodSync(lockedDir, 0o555);

      await expect(cdp.eval("__exit_chrome__")).rejects.toThrow();
      expect(exits).toHaveLength(1);
      expect(exits[0]).toContain("Chrome が終了しました");
    } finally {
      if (lockedDir && existsSync(lockedDir)) chmodSync(lockedDir, 0o755);
      await cdp.stop();
      if (spawned[0]?.profile && existsSync(spawned[0].profile)) rmSync(spawned[0].profile, { recursive: true, force: true });
    }
  });
});
