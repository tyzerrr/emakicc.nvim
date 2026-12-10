// 方式 1: インストール済みの Chrome を画面なしで起動し、DevTools の通信路から画面を受け取る。
// スリープ復帰やクラッシュで WebSocket / Chrome が切れても、自動で再接続・再起動して復帰する。
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DEFAULT_CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

export type Frame = { data: Buffer; format: "png" | "jpeg"; receivedAt: number };

export type StartOptions = { url: string; width: number; height: number; dpr: number };

export type CdpHostOptions = {
  chromeBin?: string;
  commandTimeoutMs?: number;
  pingTimeoutMs?: number;
  watchIntervalMs?: number;
  sleepJumpMs?: number;
  heartbeatIntervalMs?: number;
  maxReconnects?: number;
  reconnectWindowMs?: number;
  reconnectDelaysMs?: number[];
};

// WebSocket 切断・Chrome 終了・タイムアウトなど、接続の再確立で回復できる失敗をページ側の JS 例外と区別する
export class CdpDisconnectError extends Error {
  // true: 送信後に応答を待っている途中で切れた(実行済みか不明なため、べき等な命令だけ再送する)
  readonly sent: boolean;
  constructor(message: string, sent = false) {
    super(message);
    this.name = "CdpDisconnectError";
    this.sent = sent;
  }
}

export function chromeArgs(opts: { profile: string; dpr: number }): string[] {
  return [
    "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${opts.profile}`,
    "--no-first-run", "--no-default-browser-check", "--hide-scrollbars", "--disable-smooth-scrolling",
    // 使い捨てのプロファイルなので保存する秘密は無い。キーチェーンを使うと、HOME を差し替えた e2e では
    // macOS が「キーチェーンが見つかりません」を起動のたびに出し、普段も鍵の作成で確認が出ることがある。
    "--use-mock-keychain",
    // 画面の連続取り出しは、この起動時の倍率でしか高精細にならない(後から倍率だけ変えても等倍の画素数で届く)
    `--force-device-scale-factor=${opts.dpr}`,
    "about:blank",
  ];
}

// Chrome はコマを並行して画像にするので、撮った順に届くとは限らない。大きいコマほど時間がかかり、
// 幅を狭めた直後は、広かったときのコマが新しいコマの後に届く。それを最新として出すと、古い画面が残る。
// 返す関数は、撮った時刻(timestamp)が、これまでに受け取ったどのコマよりも古くなければ真を返す。
export function frameOrder(): (timestamp: number | undefined) => boolean {
  let newest = -Infinity;
  return (timestamp) => {
    if (timestamp === undefined) return true;
    if (timestamp < newest) return false;
    newest = timestamp;
    return true;
  };
}

function defaultMaxReconnects(): number {
  if (process.env.EMAKICC_MAX_RECONNECTS !== undefined) {
    const n = Number(process.env.EMAKICC_MAX_RECONNECTS);
    if (Number.isFinite(n)) return Math.max(0, Math.floor(n));
  }
  return 3;
}

type PendingCall = {
  resolve: (v: any) => void;
  reject: (e: any) => void;
  timer?: ReturnType<typeof setTimeout>;
  socket: WebSocket;
};

export type SendOptions = {
  timeoutMs?: number;
  // ページの再読込や Chrome 再起動を伴う再接続が起きた後、古い描画命令を送り直さずスキップする(onRestore が最新状態を復元済みのため)
  skipAfterReload?: boolean;
  // 送信後に応答を失った場合でも安全に再適用できるべき等な命令のみ true にする(相対スクロール等の二重適用を防ぐ)
  retryOnDisconnect?: boolean;
};

export class CdpHost {
  private proc: ChildProcess | null = null;
  private ws: WebSocket | null = null;
  private port: string | null = null;
  private profile: string | null = null;
  // 再起動の途中で止まった場合も古いプロファイルを残さないよう、作った場所をすべて覚えておく
  private profiles = new Set<string>();
  private nextId = 1;
  private pending = new Map<number, PendingCall>();
  onFrame: (f: Frame) => void = () => {};
  // ページ側からの知らせ(window.emakiccNotify(...)で送られたJSON)
  onNotify: (message: any) => void = () => {};
  // 再接続でも復旧できなかったときだけ呼ぶ(ホスト側が理由を知らせて終了する)
  onExit: (reason: string) => void = () => {};
  // Chromeを起動した直後。ホストが強制終了されたときに呼び出し元(Neovim)が片付けられるよう、プロセスIDと作業用の場所を知らせる。
  onSpawn: (pid: number, profile: string) => void = () => {};
  // ページ再読込や Chrome 再起動が起きたときに、呼び出し元がテーマや会話履歴を再投入するためのフック
  onRestore: (evalRaw: (expression: string, awaitPromise?: boolean) => Promise<any>) => Promise<void> = async () => {};
  // 再接続が完了したときの通知(テスト・計測用)
  onReconnect: (info: { reloaded: boolean; restarted: boolean }) => void = () => {};

  private dpr = 1;
  private running = false;
  private started = false;
  private stopping = false;
  private exited = false;
  private isNewest = frameOrder();
  private lastStartOpts: StartOptions | null = null;
  private reconnecting: Promise<void> | null = null;
  private reconnectTimestamps: number[] = [];
  private reloadEpoch = 0;
  // ページ再読込や Chrome 再起動後の onRestore が最後まで成功するまで true のまま保ち、部分復元のまま成功扱いにしない
  private needsRestore = false;
  private cancelBackoff: (() => void) | null = null;
  private lastActivityAt = 0;
  private lastWallAt = 0;
  private watchTimer: ReturnType<typeof setInterval> | null = null;
  private healthChecking: Promise<void> | null = null;
  private onLoad: () => void = () => {};
  private cancelLoad: ((err: Error) => void) | null = null;
  private format: "png" | "jpeg" = "png";
  private casting: { format: "png" | "jpeg"; quality: number; everyNthFrame: number } | null = null;

  private readonly chromeBin: string;
  private readonly commandTimeoutMs: number;
  private readonly pingTimeoutMs: number;
  private readonly watchIntervalMs: number;
  private readonly sleepJumpMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly maxReconnects: number;
  private readonly reconnectWindowMs: number;
  private readonly reconnectDelaysMs: number[];

  constructor(opts: CdpHostOptions = {}) {
    this.chromeBin = opts.chromeBin ?? process.env.EMAKICC_CHROME ?? DEFAULT_CHROME;
    this.commandTimeoutMs = opts.commandTimeoutMs ?? 10_000;
    this.pingTimeoutMs = opts.pingTimeoutMs ?? 2_500;
    this.watchIntervalMs = opts.watchIntervalMs ?? 5_000;
    this.sleepJumpMs = opts.sleepJumpMs ?? 15_000;
    this.heartbeatIntervalMs = opts.heartbeatIntervalMs ?? 30_000;
    this.maxReconnects = opts.maxReconnects ?? defaultMaxReconnects();
    this.reconnectWindowMs = opts.reconnectWindowMs ?? 30_000;
    this.reconnectDelaysMs = opts.reconnectDelaysMs ?? [0, 300, 1000];
  }

  private isWsOpen(): boolean {
    return this.running && this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  async start(opts: StartOptions) {
    this.lastStartOpts = { ...opts };
    await this.launchAndConnect(opts);
    this.started = true;
    this.startWatch();
  }

  private async launchAndConnect(opts: StartOptions) {
    const profile = mkdtempSync(join(tmpdir(), "emakicc-chrome-"));
    this.profile = profile;
    this.profiles.add(profile);
    // 補助のプロセスは本体と別に終わるので、負荷が高いと本体の終了後もしばらく残る。
    // 本体を自分専用のプロセスグループで起動し、補助のプロセスごとまとめて止められるようにする。
    const proc = spawn(this.chromeBin, chromeArgs({ profile, dpr: opts.dpr }), { stdio: ["ignore", "ignore", "pipe"], detached: true });
    this.proc = proc;
    this.running = true;
    this.dpr = opts.dpr;
    if (proc.pid) this.onSpawn(proc.pid, profile);
    const port = await new Promise<string>((resolve, reject) => {
      let buf = "";
      let settled = false;
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn();
      };
      const fail = (message: string) => done(() => reject(new Error(message)));
      const timer = setTimeout(() => fail(`Chrome が起動しませんでした (${this.chromeBin}): ${buf}`), 15000);
      // 実行ファイルが無いときは error だけが届き、exit は届かない
      proc.once("error", (e) => {
        if (this.proc === proc) this.running = false;
        fail(`Chrome を起動できません (${this.chromeBin}): ${e.message}`);
      });
      proc.once("exit", (code) => {
        if (this.proc !== proc) return;
        this.running = false;
        this.port = null;
        fail(`Chrome が起動の途中で終了しました (${this.chromeBin}, code ${code}): ${buf}`);
        const reason = `Chrome が終了しました (code ${code})`;
        this.failPending(new CdpDisconnectError(reason, true));
        if (!this.stopping && this.started) {
          this.triggerReconnect(reason).catch(() => {});
        }
      });
      proc.stderr!.on("data", (d) => {
        buf += d.toString();
        const m = buf.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
        if (m) done(() => resolve(m[1]));
      });
    });
    if (this.stopping) return;
    this.port = port;
    await this.connectWebSocket(port, opts, true);
  }

  // 既存の Chrome へ WebSocket を張り直す。ページが生きていれば再読込せず DOM を維持する。
  private async connectWebSocket(port: string, opts: StartOptions, forceNavigate: boolean): Promise<boolean> {
    let targets: any[];
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(3000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      targets = await res.json();
    } catch (e: any) {
      throw new CdpDisconnectError(`Chrome のデバッグポートへ接続できません: ${e?.message ?? e}`);
    }
    if (this.stopping) return false;
    const page = Array.isArray(targets) ? targets.find((t) => t?.type === "page" && typeof t.webSocketDebuggerUrl === "string") : null;
    if (!page) throw new CdpDisconnectError("Chrome のページが見つかりません");

    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { ws.close(); } catch {}
        reject(new CdpDisconnectError("Chrome への WebSocket 接続がタイムアウトしました"));
      }, 5000);
      timer.unref?.();
      ws.onopen = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      ws.onerror = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new CdpDisconnectError("Chrome への WebSocket 接続に失敗しました"));
      };
      ws.onclose = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new CdpDisconnectError("Chrome への WebSocket 接続が閉じられました"));
      };
    });
    if (this.stopping) {
      try { ws.close(); } catch {}
      return false;
    }

    this.closeSocketOnly();
    this.ws = ws;
    this.lastActivityAt = Date.now();
    this.isNewest = frameOrder();

    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      this.lastActivityAt = Date.now();
      let parsed: any;
      try { parsed = JSON.parse(ev.data as string); } catch { return; }
      this.onMessage(parsed);
    };
    const onDrop = (reason: string) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.failPending(new CdpDisconnectError(reason, true));
      if (!this.stopping && this.started && !this.reconnecting) {
        this.triggerReconnect(reason).catch(() => {});
      }
    };
    ws.onclose = () => onDrop("Chrome との WebSocket 接続が切れました");
    ws.onerror = () => onDrop("Chrome との WebSocket 通信でエラーが起きました");

    await this.sendRaw("Page.enable");
    await this.sendRaw("Runtime.enable");
    await this.sendRaw("Runtime.addBinding", { name: "emakiccNotify" });
    await this.setViewportRaw(opts.width, opts.height, opts.dpr);

    let needsNavigate = forceNavigate;
    if (!needsNavigate) {
      const checkExpr = opts.url === "about:blank"
        ? "document.readyState === 'complete'"
        : "document.readyState === 'complete' && (typeof window.emakicc === 'undefined' ? location.href !== 'about:blank' : Boolean(window.emakicc.ready))";
      const alive = await this.evalRaw(checkExpr, false, this.pingTimeoutMs).catch(() => false);
      needsNavigate = !alive;
    }
    if (needsNavigate) {
      const loaded = new Promise<void>((resolve, reject) => {
        const cleanup = () => {
          clearTimeout(timer);
          this.onLoad = () => {};
          this.cancelLoad = null;
        };
        const timer = setTimeout(() => {
          cleanup();
          reject(new CdpDisconnectError("ページの読み込みがタイムアウトしました"));
        }, 15_000);
        timer.unref?.();
        this.onLoad = () => { cleanup(); resolve(); };
        this.cancelLoad = (err) => { cleanup(); reject(err); };
      });
      // sendRaw が失敗したときに loaded が未処理拒否にならないよう先に捕捉しておく
      loaded.catch(() => {});
      await this.sendRaw("Page.navigate", { url: opts.url });
      await loaded;
    }
    return needsNavigate;
  }

  private closeSocketOnly(reason = "Chrome との WebSocket 接続を切り替えました") {
    const old = this.ws;
    this.ws = null;
    if (!old) return;
    old.onmessage = null;
    old.onclose = null;
    old.onerror = null;
    // 旧ソケットに紐づく保留コマンドを拒否し、新しいソケットのコマンドには影響させない
    const err = new CdpDisconnectError(reason, true);
    for (const [id, p] of this.pending) {
      if (p.socket !== old) continue;
      this.pending.delete(id);
      if (p.timer) clearTimeout(p.timer);
      p.reject(err);
    }
    try { old.close(); } catch {}
  }

  // スリープ復帰(壁時計の飛び)や長時間の無通信を検知して疎通確認を走らせる
  private startWatch() {
    this.stopWatch();
    if (this.watchIntervalMs <= 0) return;
    this.lastWallAt = Date.now();
    this.lastActivityAt = Date.now();
    this.watchTimer = setInterval(() => {
      const now = Date.now();
      const elapsed = now - this.lastWallAt;
      this.lastWallAt = now;
      if (this.stopping || !this.started || this.reconnecting) return;
      if (elapsed > this.sleepJumpMs) {
        this.checkHealth({ refreshScreencast: true }).catch(() => {});
      } else if (now - this.lastActivityAt >= this.heartbeatIntervalMs) {
        this.checkHealth().catch(() => {});
      }
    }, this.watchIntervalMs);
    this.watchTimer.unref?.();
  }

  private stopWatch() {
    if (this.watchTimer) {
      clearInterval(this.watchTimer);
      this.watchTimer = null;
    }
  }

  // Chrome との疎通を確かめ、切れていたり応答がなければ自動で再接続する。
  // refreshScreencast: スリープ復帰後など、疎通が生きていても画面の連続取り出しを張り直したいとき。
  // forcePing: フォーカス復帰時など、直近の受信時刻にかかわらず必ず応答を確かめたいとき。
  checkHealth(opts: { refreshScreencast?: boolean; forcePing?: boolean } = {}): Promise<void> {
    if (this.stopping || !this.started) return Promise.resolve();
    if (this.reconnecting) return this.reconnecting.catch(() => {});
    if (this.healthChecking) return this.healthChecking;
    const run = (async () => {
      if (!this.isWsOpen()) {
        await this.triggerReconnect("Chrome との接続が切れています").catch(() => {});
        return;
      }
      if (!opts.refreshScreencast && !opts.forcePing && Date.now() - this.lastActivityAt < 2000) return;
      try {
        await this.sendRaw("Runtime.evaluate", { expression: "1", returnByValue: true }, this.pingTimeoutMs);
        if (opts.refreshScreencast && this.casting && !this.stopping) {
          await this.sendRaw("Page.stopScreencast", {}, this.pingTimeoutMs).catch(() => {});
          await this.sendRaw("Page.startScreencast", this.casting, this.pingTimeoutMs);
        }
      } catch (e: any) {
        if (this.stopping) return;
        const msg = String(e?.message ?? "Chrome から応答がありません");
        this.closeSocketOnly(msg);
        this.failPending(new CdpDisconnectError(msg, true));
        await this.triggerReconnect(msg).catch(() => {});
      }
    })().finally(() => {
      this.healthChecking = null;
    });
    this.healthChecking = run;
    return run;
  }

  private sleepCancellable(ms: number): Promise<void> {
    if (ms <= 0 || this.stopping) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        if (this.cancelBackoff === done) this.cancelBackoff = null;
        resolve();
      };
      const timer = setTimeout(done, ms);
      timer.unref?.();
      this.cancelBackoff = done;
    });
  }

  private triggerReconnect(reason: string): Promise<void> {
    if (this.stopping || this.exited) return Promise.reject(new CdpDisconnectError(reason));
    if (this.reconnecting) return this.reconnecting;
    const p = this.doReconnect(reason).finally(() => {
      if (this.reconnecting === p) this.reconnecting = null;
    });
    // バックグラウンド発火で呼び出し元が await しない場合でも未処理拒否にしない
    p.catch(() => {});
    this.reconnecting = p;
    return p;
  }

  // WebSocket 切断の直後にプロセス終了イベントが届くことがあるため、最終エラー報告の前に少しだけ終了を確認する
  private async resolveFailureReason(fallback: string): Promise<string> {
    if (fallback.includes("Chrome が終了しました")) return fallback;
    const proc = this.proc;
    if (!proc) return fallback;
    if (proc.exitCode !== null || proc.signalCode !== null) {
      return `Chrome が終了しました (code ${proc.exitCode})`;
    }
    const code = await new Promise<number | null | undefined>((resolve) => {
      const onExit = (c: number | null) => { clearTimeout(timer); resolve(c); };
      const timer = setTimeout(() => { proc.off("exit", onExit); resolve(undefined); }, 100);
      timer.unref?.();
      proc.once("exit", onExit);
    });
    return code !== undefined ? `Chrome が終了しました (code ${code})` : fallback;
  }

  private emitFatalExit(reason: string) {
    if (this.stopping || this.exited) return;
    this.exited = true;
    this.stopWatch();
    this.onExit(reason);
  }

  private async doReconnect(reason: string): Promise<void> {
    const opts = this.lastStartOpts;
    if (!opts || this.stopping) return;

    const now = Date.now();
    this.reconnectTimestamps = this.reconnectTimestamps.filter((t) => now - t < this.reconnectWindowMs);

    if (this.maxReconnects <= 0 || this.reconnectTimestamps.length >= this.maxReconnects) {
      const finalReason = await this.resolveFailureReason(reason);
      await this.cleanupCurrentChrome().catch((e) => { process.stderr.write(`emakicc cleanup error: ${String(e?.message ?? e)}\n`); });
      this.emitFatalExit(finalReason);
      throw new CdpDisconnectError(finalReason);
    }

    let lastErr: Error = new CdpDisconnectError(reason);
    while (!this.stopping && this.reconnectTimestamps.length < this.maxReconnects) {
      const attempt = this.reconnectTimestamps.length;
      this.reconnectTimestamps.push(Date.now());
      const delay = this.reconnectDelaysMs[Math.min(attempt, this.reconnectDelaysMs.length - 1)] ?? 0;
      if (delay > 0) await this.sleepCancellable(delay);
      if (this.stopping) return;

      // まず既存 Chrome への WebSocket 再接続を試みる(DOM やスクロール位置を保ったまま最短で復帰できる)
      let tier1Ok = false;
      if (this.running && this.port) {
        try {
          const reloaded = await this.connectWebSocket(this.port, this.lastStartOpts!, false);
          if (this.stopping) return;
          if (reloaded) this.needsRestore = true;
          const restored = this.needsRestore;
          if (this.needsRestore) {
            await this.onRestore((expr, ap) => this.evalRaw(expr, ap));
            if (this.stopping) return;
            this.needsRestore = false;
            this.reloadEpoch++;
          }
          if (this.casting) {
            await this.sendRaw("Page.stopScreencast").catch(() => {});
            await this.sendRaw("Page.startScreencast", this.casting);
          }
          tier1Ok = true;
          this.onReconnect({ reloaded: reloaded || restored, restarted: false });
          return;
        } catch (e: any) {
          lastErr = e instanceof Error ? e : new Error(String(e));
        }
      }
      if (tier1Ok || this.stopping) return;

      // Chrome 自体が落ちているか応答不能なら、古いプロセスとプロファイルを片付けて起動し直す
      try {
        await this.cleanupCurrentChrome().catch((e) => { process.stderr.write(`emakicc cleanup error: ${String(e?.message ?? e)}\n`); });
        if (this.stopping) return;
        await this.launchAndConnect(this.lastStartOpts!);
        if (this.stopping) return;
        this.needsRestore = true;
        await this.onRestore((expr, ap) => this.evalRaw(expr, ap));
        if (this.stopping) return;
        this.needsRestore = false;
        this.reloadEpoch++;
        if (this.casting) {
          await this.sendRaw("Page.startScreencast", this.casting);
        }
        this.onReconnect({ reloaded: true, restarted: true });
        return;
      } catch (e: any) {
        lastErr = e instanceof Error ? e : new Error(String(e));
      }
    }

    if (this.stopping) return;
    const finalReason = await this.resolveFailureReason(reason || lastErr.message);
    await this.cleanupCurrentChrome().catch((e) => { process.stderr.write(`emakicc cleanup error: ${String(e?.message ?? e)}\n`); });
    this.emitFatalExit(finalReason);
    throw new CdpDisconnectError(finalReason);
  }

  // Chromeが終わると返事は二度と来ない。待っている呼び出しを失敗させて、呼び出し元を止めたままにしない。
  private failPending(error: Error) {
    this.cancelLoad?.(error);
    for (const p of this.pending.values()) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(error);
    }
    this.pending.clear();
  }

  private onMessage(msg: any) {
    if (msg.id) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (p.timer) clearTimeout(p.timer);
      msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result);
    } else if (msg.method === "Page.screencastFrame") {
      const receivedAt = performance.now();
      // 受け取りを知らせないと次のコマが送られてこない
      this.sendRaw("Page.screencastFrameAck", { sessionId: msg.params.sessionId }).catch(() => {});
      if (!this.isNewest(msg.params.metadata?.timestamp)) return;
      this.onFrame({ data: Buffer.from(msg.params.data, "base64"), format: this.format, receivedAt });
    } else if (msg.method === "Runtime.bindingCalled" && msg.params.name === "emakiccNotify") {
      try { this.onNotify(JSON.parse(msg.params.payload)); } catch { /* ページが壊れた値を送っても落とさない */ }
    } else if (msg.method === "Page.loadEventFired") {
      this.onLoad();
    } else if (msg.method === "Inspector.targetCrashed" || msg.method === "Inspector.detached") {
      const reason = msg.method === "Inspector.targetCrashed"
        ? "Chrome のページがクラッシュしました"
        : "Chrome の DevTools 接続が切り離されました";
      this.closeSocketOnly(reason);
      this.failPending(new CdpDisconnectError(reason, true));
      if (!this.stopping && this.started && !this.reconnecting) {
        this.triggerReconnect(reason).catch(() => {});
      }
    }
  }

  private sendRaw(method: string, params: any = {}, timeoutMs = this.commandTimeoutMs): Promise<any> {
    const ws = this.ws;
    if (!this.isWsOpen() || !ws) return Promise.reject(new CdpDisconnectError("Chrome とつながっていません", false));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const entry: PendingCall = { resolve, reject, socket: ws };
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          if (!this.pending.delete(id)) return;
          reject(new CdpDisconnectError(`Chrome の応答がタイムアウトしました (${method})`, true));
        }, timeoutMs);
        entry.timer.unref?.();
      }
      this.pending.set(id, entry);
      try {
        ws.send(JSON.stringify({ id, method, params }));
      } catch (e: any) {
        if (entry.timer) clearTimeout(entry.timer);
        this.pending.delete(id);
        reject(new CdpDisconnectError(`Chrome への送信に失敗しました: ${e?.message ?? e}`, false));
      }
    });
  }

  async send(method: string, params: any = {}, opts?: SendOptions): Promise<any> {
    if (this.stopping) throw new CdpDisconnectError("Chrome は終了しています");
    const epochBefore = this.reloadEpoch;
    if (this.reconnecting) {
      await this.reconnecting;
      if (opts?.skipAfterReload && this.reloadEpoch !== epochBefore) return undefined;
    }
    if (this.started && !this.isWsOpen()) {
      await this.triggerReconnect("Chrome とつながっていません");
      if (opts?.skipAfterReload && this.reloadEpoch !== epochBefore) return undefined;
    }
    try {
      return await this.sendRaw(method, params, opts?.timeoutMs);
    } catch (e) {
      if (e instanceof CdpDisconnectError && !this.stopping && this.started) {
        await this.triggerReconnect(e.message);
        if (opts?.skipAfterReload && this.reloadEpoch !== epochBefore) return undefined;
        // 送信前に切れていた場合、またはべき等な命令に限って再接続後に送り直す
        if (!e.sent || opts?.retryOnDisconnect) {
          return await this.sendRaw(method, params, opts?.timeoutMs);
        }
      }
      throw e;
    }
  }

  // width, height は倍率 dpr の画面での見た目の大きさ。起動時と倍率が違う画面へ移ったときは、同じ画素数になるよう換算する。
  private setViewportRaw(width: number, height: number, dpr: number) {
    const k = dpr / this.dpr;
    return this.sendRaw("Emulation.setDeviceMetricsOverride", { width: Math.round(width * k), height: Math.round(height * k), deviceScaleFactor: 0, mobile: false });
  }

  async resize(width: number, height: number, dpr: number) {
    if (this.lastStartOpts) {
      this.lastStartOpts = { ...this.lastStartOpts, width, height, dpr };
    }
    if (this.stopping) throw new CdpDisconnectError("Chrome は終了しています");
    if (this.reconnecting) await this.reconnecting;
    if (this.started && !this.isWsOpen()) await this.triggerReconnect("Chrome とつながっていません");
    try {
      await this.setViewportRaw(width, height, dpr);
    } catch (e) {
      if (e instanceof CdpDisconnectError && !this.stopping && this.started) {
        await this.triggerReconnect(e.message);
        // 再起動で this.dpr が変わっていることがあるため、最新の DPR で計算し直して送る
        await this.setViewportRaw(width, height, dpr);
      } else {
        throw e;
      }
    }
    // 大きさを変えた直後、Chromeが新しい大きさのコマを出さないことがある(次に画面が変わるまで古い大きさのまま)。
    // 取り出しを始め直すと、その時点の画面が必ず1枚届く。
    if (this.casting) {
      await this.send("Page.stopScreencast", {}, { retryOnDisconnect: true }).catch(() => {});
      await this.send("Page.startScreencast", this.casting, { retryOnDisconnect: true });
    }
  }

  // x, y は画像の画素での位置。ページには見た目の大きさでの位置として渡す。
  mouse(type: "mousePressed" | "mouseMoved" | "mouseReleased", x: number, y: number, clickCount = 1) {
    const pressed = type !== "mouseReleased";
    return this.send("Input.dispatchMouseEvent", {
      // 移動は押したままのドラッグとしてしか送らない。ボタンを "none" にすると、Chrome は文字の範囲選択を広げない。
      type, x: x / this.dpr, y: y / this.dpr, button: "left",
      buttons: pressed ? 1 : 0, clickCount: type === "mouseMoved" ? 0 : clickCount,
    });
  }

  get scale() { return this.dpr; }

  async startScreencast(format: "png" | "jpeg", quality = 80) {
    this.format = format;
    this.casting = { format, quality, everyNthFrame: 1 };
    await this.send("Page.startScreencast", this.casting, { retryOnDisconnect: true });
  }
  stopScreencast() { this.casting = null; return this.send("Page.stopScreencast", {}, { retryOnDisconnect: true }); }

  private async evalRaw(expression: string, awaitPromise = false, timeoutMs?: number): Promise<any> {
    const r = await this.sendRaw("Runtime.evaluate", { expression, awaitPromise, returnByValue: true }, timeoutMs);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  }

  async eval(expression: string, awaitPromise = false, opts?: SendOptions): Promise<any> {
    const r = await this.send("Runtime.evaluate", { expression, awaitPromise, returnByValue: true }, opts);
    if (r === undefined) return undefined;
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  }

  private async cleanupCurrentChrome() {
    this.closeSocketOnly();
    const proc = this.proc;
    const profile = this.profile;
    this.proc = null;
    this.profile = null;
    this.port = null;
    const wasRunning = this.running;
    this.running = false;
    if (proc && wasRunning) {
      const exited = new Promise((r) => proc.once("exit", r));
      try { proc.kill(); } catch {}
      // 終了の頼みを無視されても、Chromeを残したままにはしない
      const timer = setTimeout(() => { try { proc.kill("SIGKILL"); } catch {} }, 3000);
      timer.unref?.();
      await exited;
      clearTimeout(timer);
    }
    await this.killHelpers(proc?.pid);
    if (profile) await this.removeProfile(profile);
  }

  private async removeProfile(profile: string) {
    // Chromeの本体が終わった後も、補助のプロセスが少しの間動いていて、消した場所を作り直すことがある。
    // 続けて2回「無い」ことを確かめるまで消し直す(ふつうは0.1秒ほどで済む)。
    let lastErr: unknown;
    for (let i = 0, absent = 0; i < 40 && absent < 2; i++) {
      if (existsSync(profile)) {
        try {
          rmSync(profile, { recursive: true, force: true });
          lastErr = undefined;
        } catch (e) {
          lastErr = e;
        }
        absent = 0;
      } else {
        absent++;
      }
      if (absent < 2) await new Promise((r) => setTimeout(r, 50));
    }
    if (lastErr && existsSync(profile)) {
      process.stderr.write(`emakicc profile cleanup failed (${profile}): ${String((lastErr as any)?.message ?? lastErr)}\n`);
    }
    this.profiles.delete(profile);
  }

  async stop() {
    this.stopping = true;
    this.stopWatch();
    this.cancelBackoff?.();
    this.closeSocketOnly();
    this.failPending(new CdpDisconnectError("stopped"));
    if (this.proc && this.running) {
      try { this.proc.kill(); } catch {}
    }
    if (this.reconnecting) {
      await this.reconnecting.catch(() => {});
    }
    await this.cleanupCurrentChrome();
    for (const p of [...this.profiles]) await this.removeProfile(p);
  }

  // 本体が終わった後に残った補助のプロセスを止め、いなくなるまで待つ
  private async killHelpers(group?: number) {
    if (!group) return;
    for (let i = 0; i < 150; i++) {
      try { process.kill(-group, i === 0 ? "SIGKILL" : 0); } catch { return; /* グループにもう誰もいない */ }
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  // ホストが異常終了するときの最後の手段(待たずに止める)
  killNow() {
    this.stopping = true;
    this.stopWatch();
    this.cancelBackoff?.();
    if (this.proc && this.running) {
      try { this.proc.kill("SIGKILL"); } catch {}
    }
    if (this.proc?.pid) try { process.kill(-this.proc.pid, "SIGKILL"); } catch {}
    for (const p of this.profiles) {
      try { rmSync(p, { recursive: true, force: true }); } catch {}
    }
    this.profiles.clear();
  }
}
