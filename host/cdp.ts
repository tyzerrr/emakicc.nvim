// 方式 1: インストール済みの Chrome を画面なしで起動し、DevTools の通信路から画面を受け取る。
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHROME = process.env.EMAKICC_CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

export type Frame = { data: Buffer; format: "png" | "jpeg"; receivedAt: number };

export class CdpHost {
  private proc!: ChildProcess;
  private ws!: WebSocket;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: any) => void }>();
  private profile = mkdtempSync(join(tmpdir(), "emakicc-chrome-"));
  onFrame: (f: Frame) => void = () => {};
  // ページ側からの知らせ(window.emakiccNotify(...)で送られたJSON)
  onNotify: (message: any) => void = () => {};
  private dpr = 1;

  async start(opts: { url: string; width: number; height: number; dpr: number }) {
    this.proc = spawn(CHROME, [
      "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${this.profile}`,
      "--no-first-run", "--no-default-browser-check", "--hide-scrollbars", "--disable-smooth-scrolling",
      // 画面の連続取り出しは、この起動時の倍率でしか高精細にならない(後から倍率だけ変えても等倍の画素数で届く)
      `--force-device-scale-factor=${opts.dpr}`,
      "about:blank",
    ], { stdio: ["ignore", "ignore", "pipe"] });
    const port = await new Promise<string>((resolve, reject) => {
      let buf = "";
      const timer = setTimeout(() => reject(new Error("chrome did not start: " + buf)), 15000);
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
      this.onFrame({ data: Buffer.from(msg.params.data, "base64"), format: this.format, receivedAt });
    } else if (msg.method === "Runtime.bindingCalled" && msg.params.name === "emakiccNotify") {
      try { this.onNotify(JSON.parse(msg.params.payload)); } catch { /* ページが壊れた値を送っても落とさない */ }
    } else if (msg.method === "Page.loadEventFired") {
      this.onLoad();
    }
  }

  send(method: string, params: any = {}): Promise<any> {
    const id = this.nextId++;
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

  resize(width: number, height: number, dpr: number) {
    return this.setViewport(width, height, dpr);
  }

  // x, y は画像の画素での位置。ページには見た目の大きさでの位置として渡す。
  mouse(type: "mousePressed" | "mouseMoved" | "mouseReleased", x: number, y: number, clickCount = 1) {
    const pressed = type !== "mouseReleased";
    return this.send("Input.dispatchMouseEvent", {
      type, x: x / this.dpr, y: y / this.dpr, button: type === "mouseMoved" ? "none" : "left",
      buttons: pressed ? 1 : 0, clickCount: type === "mouseMoved" ? 0 : clickCount,
    });
  }

  get scale() { return this.dpr; }

  private format: "png" | "jpeg" = "png";
  async startScreencast(format: "png" | "jpeg", quality = 80) {
    this.format = format;
    await this.send("Page.startScreencast", { format, quality, everyNthFrame: 1 });
  }
  stopScreencast() { return this.send("Page.stopScreencast"); }

  async eval(expression: string, awaitPromise = false): Promise<any> {
    const r = await this.send("Runtime.evaluate", { expression, awaitPromise, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  }

  async stop() {
    try { this.ws.close(); } catch {}
    this.proc.kill();
    await new Promise((r) => this.proc.once("exit", r));
    rmSync(this.profile, { recursive: true, force: true });
  }
}
