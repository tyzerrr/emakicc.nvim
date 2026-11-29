// Claude Code を画面なしで起動し、1行1イベントのJSONで会話する。
import { spawn, type ChildProcess } from "node:child_process";

export type ClaudeOptions = { cwd: string; bin?: string; resume?: string; appendSystemPrompt?: string };

export class ClaudeSession {
  private proc: ChildProcess | null = null;
  private buf = "";
  private requestSeq = 0;
  onEvent: (event: any) => void = () => {};
  onExit: (code: number | null, stderr: string) => void = () => {};
  onSpawn: () => void = () => {};

  constructor(private opts: ClaudeOptions) {}

  private ensure(): ChildProcess {
    if (this.proc) return this.proc;
    const args = ["-p", "--output-format", "stream-json", "--input-format", "stream-json", "--verbose", "--include-partial-messages"];
    if (this.opts.resume) args.push("--resume", this.opts.resume);
    if (this.opts.appendSystemPrompt) args.push("--append-system-prompt", this.opts.appendSystemPrompt);
    const proc = spawn(this.opts.bin ?? "claude", args, { cwd: this.opts.cwd, stdio: ["pipe", "pipe", "pipe"] });
    let stderr = "";
    proc.stderr!.on("data", (d) => { stderr = (stderr + d.toString()).slice(-4000); });
    proc.stdout!.on("data", (d) => {
      this.buf += d.toString();
      let i;
      while ((i = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, i);
        this.buf = this.buf.slice(i + 1);
        if (!line.trim()) continue;
        try { this.onEvent(JSON.parse(line)); } catch { /* JSONでない行(警告など)は会話に関係しない */ }
      }
    });
    proc.on("exit", (code) => { if (this.proc === proc) this.proc = null; this.onExit(code, stderr); });
    this.proc = proc;
    this.onSpawn();
    return proc;
  }

  start() {
    this.ensure();
  }

  private write(msg: any) {
    this.ensure().stdin!.write(JSON.stringify(msg) + "\n");
  }

  prompt(text: string) {
    this.write({ type: "user", message: { role: "user", content: text } });
  }

  interrupt() {
    if (this.proc) this.write({ type: "control_request", request_id: `wp-${++this.requestSeq}`, request: { subtype: "interrupt" } });
  }

  stop() {
    this.proc?.kill();
    this.proc = null;
  }
}
