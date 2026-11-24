// 方式 1: インストール済みの Chrome を画面なしで起動し、DevTools の通信路から画面を受け取る。
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHROME = process.env.WP_CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

export type Frame = { data: Buffer; format: "png" | "jpeg"; receivedAt: number };

export class CdpHost {
  private proc!: ChildProcess;
  private ws!: WebSocket;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: any) => void }>();
  private profile = mkdtempSync(join(tmpdir(), "wp-chrome-"));
  onFrame: (f: Frame) => void = () => {};

  async start(opts: { url: string; width: number; height: number; dpr: number }) {
    this.proc = spawn(CHROME, [
      "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${this.profile}`,
      "--no-first-run", "--no-default-browser-check", "--hide-scrollbars", "--disable-smooth-scrolling",
      "--allow-file-access-from-files", "about:blank",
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
    // 画面の連続取り出しは倍率を無視して等倍の画素数で届く。Retina でにじまないよう、
    // 表示領域を実際の画素数で確保し、ページ側を拡大して同じ見た目にする。
    await this.send("Emulation.setDeviceMetricsOverride", { width: Math.round(opts.width * opts.dpr), height: Math.round(opts.height * opts.dpr), deviceScaleFactor: 1, mobile: false });
    await this.send("Page.addScriptToEvaluateOnNewDocument", { source: `addEventListener("DOMContentLoaded", () => { document.documentElement.style.zoom = "${opts.dpr}"; });` });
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

  resize(width: number, height: number, dpr: number) {
    return Promise.all([
      this.send("Emulation.setDeviceMetricsOverride", { width: Math.round(width * dpr), height: Math.round(height * dpr), deviceScaleFactor: 1, mobile: false }),
      this.eval(`document.documentElement.style.zoom = "${dpr}"`),
    ]);
  }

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
