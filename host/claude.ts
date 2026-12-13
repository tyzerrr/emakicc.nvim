// Claude Code を画面なしで起動し、1行1イベントのJSONで会話する。
import { spawn, type ChildProcess } from "node:child_process";
import { formatClaudeUserContent, type ImageAttachment } from "./images";

export type ClaudeOptions = {
  cwd: string;
  bin?: string;
  // 新しい会話に割り当てるID。再開(分岐なし)のときは付けない。
  sessionId?: string;
  // 読み込む元のセッション。fork が真なら、元を書き換えずに別のセッションとして続ける。
  resume?: string;
  fork?: boolean;
  appendSystemPrompt?: string;
  // Claude Code の許可のモード。指定しなければ、ユーザーの設定(settings.json)に従う。
  permissionMode?: string;
  // モデル(別名でもIDでも)と effort。指定しなければ、ユーザーの設定とモデルの既定に従う。
  model?: string;
  effort?: string;
};

const INTERACTIVE_TOOLS = ["AskUserQuestion", "EnterPlanMode", "ExitPlanMode"];

export function buildArgs(opts: ClaudeOptions): string[] {
  const args = ["-p", "--output-format", "stream-json", "--input-format", "stream-json", "--verbose", "--include-partial-messages"];
  // 設定で決まらないツールの使用は、断らずに問い合わせてもらう(画面で答える)。付けないと自動で拒否される。
  // 同時に、答える画面のない対話のツール(質問フォーム・計画の承認)は使えなくする。stdio を指定するとこれらが有効になり、Claude が使うと答えられないまま止まる。
  args.push("--permission-prompt-tool", "stdio", "--disallowedTools", INTERACTIVE_TOOLS.join(","));
  if (opts.resume) args.push("--resume", opts.resume);
  if (opts.resume && opts.fork) args.push("--fork-session");
  if (opts.sessionId && (!opts.resume || opts.fork)) args.push("--session-id", opts.sessionId);
  if (opts.appendSystemPrompt) args.push("--append-system-prompt", opts.appendSystemPrompt);
  if (opts.permissionMode) args.push("--permission-mode", opts.permissionMode);
  if (opts.model) args.push("--model", opts.model);
  if (opts.effort) args.push("--effort", opts.effort);
  return args;
}

// 一度応答したセッションを起動し直すときの設定。同じIDで新しく始めると「使用中」として断られるので、続きとして起動する。
// sessionId は Claude Code が知らせてきた、このセッションのID(まだ応答していなければ undefined)。
export function restartOptions(opts: ClaudeOptions, sessionId: string | undefined): ClaudeOptions {
  if (!sessionId) return opts;
  return { ...opts, resume: sessionId, fork: undefined, sessionId: undefined };
}

export class ClaudeSession {
  private proc: ChildProcess | null = null;
  // 応答が1つでも届いたセッションのID(記録がディスクにあり、続きから起動できる)
  private established: string | undefined;
  private buf = "";
  private requestSeq = 0;
  onEvent: (event: any) => void = () => {};
  onExit: (code: number | null, stderr: string) => void = () => {};
  onSpawn: () => void = () => {};
  // initialize の答え(使えるスラッシュコマンドなど)
  onInitialize: (response: any) => void = () => {};
  private initializeId: string | undefined;
  private initWaiters: { resolve: () => void; reject: (err: Error) => void }[] = [];
  private initialized = false;
  private pendingControls = new Map<string, { resolve: (res: any) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  // 会話の途中で選んだモード。落ちて起動し直すと起動時のモードに戻るので、送り直すために覚えておく。
  // 起動の引数を変えないのは、bypassPermissions を許して起動したことを失わないため。
  private mode: string | undefined;

  constructor(private opts: ClaudeOptions) {}

  private rejectPending(message: string) {
    const err = new Error(message);
    this.initialized = false;
    for (const w of this.initWaiters.splice(0)) w.reject(err);
    for (const [id, p] of this.pendingControls) {
      clearTimeout(p.timer);
      this.pendingControls.delete(id);
      p.reject(err);
    }
  }

  private ensure(): ChildProcess {
    if (this.proc) return this.proc;
    this.initialized = false;
    const bin = this.opts.bin ?? "claude";
    const proc = spawn(bin, buildArgs(restartOptions(this.opts, this.established)), {
      cwd: this.opts.cwd, stdio: ["pipe", "pipe", "pipe"],
      // やることリストのツールは、-p では既定で無効になっている(TUI では使える)
      env: { ...process.env, CLAUDE_CODE_ENABLE_TODO_TOOLS: process.env.CLAUDE_CODE_ENABLE_TODO_TOOLS ?? "1" },
    });
    let stderr = "";
    // 実行ファイルが無いときは exit ではなく error が届く。受け取らないとホストごと落ちる。
    proc.once("error", (e) => {
      if (this.proc === proc) {
        this.proc = null;
        this.rejectPending(`${bin} を起動できません: ${e.message}`);
      }
      this.onExit(null, `${bin} を起動できません: ${e.message}`);
    });
    // 終了したプロセスへ書き込んだときの失敗は、終了の知らせ(exit)のほうで扱う
    proc.stdin!.on("error", () => {});
    proc.stderr!.on("data", (d) => { stderr = (stderr + d.toString()).slice(-4000); });
    // 長い行は読み込みの境目で1文字の途中で切れることがある。かたまりごとに文字へ直すと、そこが化ける。
    proc.stdout!.setEncoding("utf8");
    proc.stdout!.on("data", (d) => {
      this.buf += d;
      let i;
      while ((i = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, i);
        this.buf = this.buf.slice(i + 1);
        if (!line.trim()) continue;
        let event: any;
        try { event = JSON.parse(line); } catch { continue; /* JSONでない行(警告など)は会話に関係しない */ }
        if ((event.type === "assistant" || event.type === "result") && typeof event.session_id === "string") this.established = event.session_id;
        if (event.type === "control_response" && event.response?.request_id === this.initializeId) {
          this.initialized = true;
          for (const w of this.initWaiters.splice(0)) w.resolve();
          this.onInitialize(event.response?.response);
          continue;
        }
        if (event.type === "control_response" && typeof event.response?.request_id === "string") {
          const pending = this.pendingControls.get(event.response.request_id);
          if (pending) {
            this.pendingControls.delete(event.response.request_id);
            clearTimeout(pending.timer);
            if (event.response.subtype === "error") {
              pending.reject(new Error(String(event.response.error ?? "control_request failed")));
            } else {
              pending.resolve(event.response.response);
            }
            continue;
          }
        }
        this.onEvent(event);
      }
    });
    proc.on("exit", (code) => {
      if (this.proc === proc) {
        this.proc = null;
        this.rejectPending(stderr.trim() || `claude が終了しました (code ${code})`);
      }
      this.onExit(code, stderr);
    });
    this.proc = proc;
    // コマンドの一覧は、TUI と違って聞かないと届かない。最初の質問より前に補完で使いたいので、起動したらすぐ聞く。
    this.initializeId = `emakicc-${++this.requestSeq}`;
    proc.stdin!.write(JSON.stringify({ type: "control_request", request_id: this.initializeId, request: { subtype: "initialize" } }) + "\n");
    if (this.mode && this.mode !== this.opts.permissionMode) {
      proc.stdin!.write(JSON.stringify(this.modeRequest(this.mode)) + "\n");
    }
    this.onSpawn();
    return proc;
  }

  start() {
    this.ensure();
  }

  private waitInitialized(timeoutMs: number): Promise<void> {
    this.ensure();
    if (this.initialized) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve: () => { clearTimeout(timer); resolve(); },
        reject: (err: Error) => { clearTimeout(timer); reject(err); },
      };
      const timer = setTimeout(() => {
        const idx = this.initWaiters.indexOf(waiter);
        if (idx >= 0) this.initWaiters.splice(idx, 1);
        reject(new Error("Claude Code の初期化がタイムアウトしました"));
      }, timeoutMs);
      this.initWaiters.push(waiter);
    });
  }

  // Claude Code に control_request を送り、対応する control_response を待つ
  async controlRequest(request: Record<string, unknown>, timeoutMs = 15000): Promise<any> {
    const deadline = Date.now() + timeoutMs;
    await this.waitInitialized(Math.max(1000, timeoutMs));
    const remaining = Math.max(500, deadline - Date.now());
    const id = `emakicc-${++this.requestSeq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingControls.delete(id);
        reject(new Error(`Claude control_request (${String(request.subtype ?? "unknown")}) がタイムアウトしました`));
      }, remaining);
      this.pendingControls.set(id, { resolve, reject, timer });
      this.write({ type: "control_request", request_id: id, request });
    });
  }

  private write(msg: any) {
    const stdin = this.ensure().stdin;
    if (stdin?.writable) stdin.write(JSON.stringify(msg) + "\n");
  }

  prompt(text: string, images?: ImageAttachment[]) {
    const content = formatClaudeUserContent(text, images ?? []);
    this.write({ type: "user", message: { role: "user", content } });
  }

  // 許可の確認(control_request)への答え
  respond(requestId: string, response: unknown) {
    this.write({ type: "control_response", response: { subtype: "success", request_id: requestId, response } });
  }

  private modeRequest(mode: string) {
    return { type: "control_request", request_id: `emakicc-${++this.requestSeq}`, request: { subtype: "set_permission_mode", mode } };
  }

  // 返す ID で、断られたとき(control_response の error)を見分ける
  setPermissionMode(mode: string): string {
    this.mode = mode;
    const request = this.modeRequest(mode);
    this.write(request);
    return request.request_id;
  }

  interrupt() {
    if (this.proc) this.write({ type: "control_request", request_id: `emakicc-${++this.requestSeq}`, request: { subtype: "interrupt" } });
  }

  stop() {
    this.rejectPending("Claude Code を終了しました");
    this.proc?.kill();
    this.proc = null;
  }
}
