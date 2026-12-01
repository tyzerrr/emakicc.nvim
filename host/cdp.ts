// 方式 1: インストール済みの Chrome を画面なしで起動し、DevTools の通信路から画面を受け取る。
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHROME = process.env.EMAKICC_CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

export type Frame = { data: Buffer; format: "png" | "jpeg"; receivedAt: number };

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

export class CdpHost {
  private proc!: ChildProcess;
  private ws!: WebSocket;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: any) => void }>();
  private profile = mkdtempSync(join(tmpdir(), "emakicc-chrome-"));
  onFrame: (f: Frame) => void = () => {};
  // ページ側からの知らせ(window.emakiccNotify(...)で送られたJSON)
  onNotify: (message: any) => void = () => {};
  // 止めるように頼んでいないのにChromeが終わったとき
  onExit: (reason: string) => void = () => {};
  // Chromeを起動した直後。ホストが強制終了されたときに呼び出し元(Neovim)が片付けられるよう、プロセスIDと作業用の場所を知らせる。
  onSpawn: (pid: number, profile: string) => void = () => {};
  private dpr = 1;
  private running = false;
  private stopping = false;
  private isNewest = frameOrder();

  async start(opts: { url: string; width: number; height: number; dpr: number }) {
    // 補助のプロセスは本体と別に終わるので、負荷が高いと本体の終了後もしばらく残る。
    // 本体を自分専用のプロセスグループで起動し、補助のプロセスごとまとめて止められるようにする。
    this.proc = spawn(CHROME, chromeArgs({ profile: this.profile, dpr: opts.dpr }), { stdio: ["ignore", "ignore", "pipe"], detached: true });
    this.running = true;
    if (this.proc.pid) this.onSpawn(this.proc.pid, this.profile);
    const port = await new Promise<string>((resolve, reject) => {
      let buf = "";
      const fail = (message: string) => { clearTimeout(timer); reject(new Error(message)); };
      const timer = setTimeout(() => fail(`Chrome が起動しませんでした (${CHROME}): ${buf}`), 15000);
      // 実行ファイルが無いときは error だけが届き、exit は届かない
      this.proc.once("error", (e) => { this.running = false; fail(`Chrome を起動できません (${CHROME}): ${e.message}`); });
      this.proc.once("exit", (code) => {
        this.running = false;
        fail(`Chrome が起動の途中で終了しました (${CHROME}, code ${code}): ${buf}`);
        this.failPending(new Error("Chrome が終了しました"));
        if (!this.stopping) this.onExit(`Chrome が終了しました (code ${code})`);
      });
      this.proc.stderr!.on("data", (d) => {
        buf += d.toString();
        const m = buf.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
        if (m) { clearTimeout(timer); resolve(m[1]); }
      });
    });
    const targets: any[] = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const page = targets.find((t) => t.type === "page");
    this.ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((r, j) => { this.ws.onopen = r; this.ws.onerror = j; });
    this.ws.onmessage = (ev) => this.onMessage(JSON.parse(ev.data as string));
    await this.send("Page.enable");
    this.dpr = opts.dpr;
    await this.send("Runtime.enable");
    await this.send("Runtime.addBinding", { name: "emakiccNotify" });
    await this.setViewport(opts.width, opts.height, opts.dpr);
    const loaded = new Promise<void>((r) => (this.onLoad = r));
    await this.send("Page.navigate", { url: opts.url });
    await loaded;
  }

  private onLoad: () => void = () => {};

  // Chromeが終わると返事は二度と来ない。待っている呼び出しを失敗させて、呼び出し元を止めたままにしない。
  private failPending(error: Error) {
    for (const p of this.pending.values()) p.reject(error);
    this.pending.clear();
  }

  private onMessage(msg: any) {
    if (msg.id) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result);
    } else if (msg.method === "Page.screencastFrame") {
      const receivedAt = performance.now();
      // 受け取りを知らせないと次のコマが送られてこない
      this.send("Page.screencastFrameAck", { sessionId: msg.params.sessionId }).catch(() => {});
      if (!this.isNewest(msg.params.metadata?.timestamp)) return;
      this.onFrame({ data: Buffer.from(msg.params.data, "base64"), format: this.format, receivedAt });
    } else if (msg.method === "Runtime.bindingCalled" && msg.params.name === "emakiccNotify") {
      try { this.onNotify(JSON.parse(msg.params.payload)); } catch { /* ページが壊れた値を送っても落とさない */ }
    } else if (msg.method === "Page.loadEventFired") {
      this.onLoad();
    }
  }

  send(method: string, params: any = {}): Promise<any> {
    const id = this.nextId++;
    if (!this.running || !this.ws || this.ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error("Chrome とつながっていません"));
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  // width, height は倍率 dpr の画面での見た目の大きさ。起動時と倍率が違う画面へ移ったときは、同じ画素数になるよう換算する。
  private setViewport(width: number, height: number, dpr: number) {
    const k = dpr / this.dpr;
    return this.send("Emulation.setDeviceMetricsOverride", { width: Math.round(width * k), height: Math.round(height * k), deviceScaleFactor: 0, mobile: false });
  }

  async resize(width: number, height: number, dpr: number) {
    await this.setViewport(width, height, dpr);
    // 大きさを変えた直後、Chromeが新しい大きさのコマを出さないことがある(次に画面が変わるまで古い大きさのまま)。
    // 取り出しを始め直すと、その時点の画面が必ず1枚届く。
    if (this.casting) {
      await this.send("Page.stopScreencast");
      await this.send("Page.startScreencast", this.casting);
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

  private format: "png" | "jpeg" = "png";
  private casting: { format: "png" | "jpeg"; quality: number; everyNthFrame: number } | null = null;
  async startScreencast(format: "png" | "jpeg", quality = 80) {
    this.format = format;
    this.casting = { format, quality, everyNthFrame: 1 };
    await this.send("Page.startScreencast", this.casting);
  }
  stopScreencast() { this.casting = null; return this.send("Page.stopScreencast"); }

  async eval(expression: string, awaitPromise = false): Promise<any> {
    const r = await this.send("Runtime.evaluate", { expression, awaitPromise, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  }

  async stop() {
    this.stopping = true;
    try { this.ws?.close(); } catch {}
    if (this.running) {
      const exited = new Promise((r) => this.proc.once("exit", r));
      this.proc.kill();
      // 終了の頼みを無視されても、Chromeを残したままにはしない
      const timer = setTimeout(() => this.proc.kill("SIGKILL"), 3000);
      await exited;
      clearTimeout(timer);
    }
    await this.killHelpers();
    // Chromeの本体が終わった後も、補助のプロセスが少しの間動いていて、消した場所を作り直すことがある。
    // 続けて2回「無い」ことを確かめるまで消し直す(ふつうは0.1秒ほどで済む)。
    for (let i = 0, absent = 0; i < 40 && absent < 2; i++) {
      if (existsSync(this.profile)) { rmSync(this.profile, { recursive: true, force: true }); absent = 0; }
      else absent++;
      if (absent < 2) await new Promise((r) => setTimeout(r, 50));
    }
  }

  // 本体が終わった後に残った補助のプロセスを止め、いなくなるまで待つ
  private async killHelpers() {
    const group = this.proc?.pid;
    if (!group) return;
    for (let i = 0; i < 150; i++) {
      try { process.kill(-group, i === 0 ? "SIGKILL" : 0); } catch { return; /* グループにもう誰もいない */ }
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  // ホストが異常終了するときの最後の手段(待たずに止める)
  killNow() {
    this.stopping = true;
    if (this.running) this.proc.kill("SIGKILL");
    if (this.proc?.pid) try { process.kill(-this.proc.pid, "SIGKILL"); } catch {}
    try { rmSync(this.profile, { recursive: true, force: true }); } catch {}
  }
}
