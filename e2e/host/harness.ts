// ホストのe2eテストの土台。本物のホスト・Chrome・会話画面を動かし、テストは Neovim と端末の役をする。
// 差し替えるのは Claude Code だけ(e2e/fake-claude.ts)。
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { decodePng, isPng, type Image } from "../png";

export const ROOT = join(import.meta.dir, "..", "..");
export const FAKE_CLAUDE = join(ROOT, "e2e/fake-claude.ts");

export type FrameRecord = { seq: number; path: string; key: number; existed: boolean; data: Buffer };
export type HostOptions = {
  width?: number; height?: number; dpr?: number;
  theme?: Record<string, unknown>;
  // false: 会話なしで開く / 省略: 偽のClaudeと会話できる状態で開く
  chat?: false | Record<string, unknown>;
  // false: コマを受け取っても「表示した」と返事をしない(表示が追いつかない端末の再現)
  autoAck?: boolean;
  env?: Record<string, string>;
  url?: string;
};

export type Host = Awaited<ReturnType<typeof startHost>>;

// テストが途中で失敗して stop() まで届かなかったホストを、最後にまとめて片付けるための一覧
const live = new Set<{ tmp: string; proc: ChildProcess }>();

export function killStrays() {
  for (const h of live) {
    h.proc.kill("SIGKILL");
    for (const line of leftoverProcesses(h.tmp)) spawnSync("kill", ["-9", line.split(" ")[0]]);
    rmSync(h.tmp, { recursive: true, force: true });
  }
  live.clear();
}

export async function startHost(options: HostOptions = {}) {
  // macOSの /tmp はリンクなので、プロセス一覧と突き合わせられるよう実体の場所にしておく
  const tmp = realpathSync(mkdtempSync("/tmp/emk-"));
  const home = join(tmp, "home"), cwd = join(tmp, "work"), claudeLog = join(tmp, "claude.log");
  mkdirSync(home);
  mkdirSync(cwd);
  const proc: ChildProcess = spawn("bun", [join(ROOT, "host/main.ts")], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, HOME: home, TMPDIR: tmp, FAKE_CLAUDE_LOG: claudeLog, ...options.env },
  });
  const entry = { tmp, proc };
  live.add(entry);
  const messages: any[] = [];
  const frames: FrameRecord[] = [];
  const waiters = new Map<number, (value: any) => void>();
  let stderr = "", exit: { code: number | null } | null = null, id = 0, tabSeq = 0;
  let autoAck = options.autoAck !== false;

  const send = (msg: Record<string, unknown>) => { proc.stdin!.write(JSON.stringify(msg) + "\n"); };

  let buf = "";
  // 長い行は読み込みの境目で1文字の途中で切れることがある。かたまりごとに文字へ直すと、そこが化ける。
  proc.stdout!.setEncoding("utf8");
  proc.stdout!.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const msg = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      messages.push(msg);
      if (msg.type === "frame") {
        // 端末と同じく、読んだ一時ファイルは消す
        const existed = existsSync(msg.path);
        const data = existed ? readFileSync(msg.path) : Buffer.alloc(0);
        if (existed) unlinkSync(msg.path);
        frames.push({ seq: msg.seq, path: msg.path, key: msg.key, existed, data });
        if (autoAck) send({ type: "shown", seq: msg.seq });
      } else if (msg.type === "result") {
        waiters.get(msg.id)?.(msg.value);
        waiters.delete(msg.id);
      }
    }
  });
  proc.stderr!.on("data", (d) => { stderr += d.toString(); });
  proc.on("exit", (code) => { exit = { code }; });

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  // 条件が成り立つまで待つ。成り立たなければ、何を待っていたかと、そのときの状況を添えて失敗させる。
  async function until<T>(check: () => T | Promise<T>, label: string, timeout = 10000): Promise<NonNullable<T>> {
    const deadline = Date.now() + timeout;
    let last: unknown;
    for (;;) {
      try { last = await check(); } catch (e) { last = e; }
      if (last && !(last instanceof Error)) return last as NonNullable<T>;
      if (Date.now() > deadline) {
        const errors = messages.filter((m) => m.type === "error").map((m) => m.message);
        throw new Error(`待ち時間切れ: ${label}\n最後の値: ${last instanceof Error ? last.message : JSON.stringify(last)}\nホストのエラー: ${JSON.stringify(errors)}\nstderr: ${stderr.slice(-800)}`);
      }
      if (exit) {
        // 終了の理由(Chrome が起動しなかった、など)は stderr ではなくメッセージで届く
        const fatal = messages.filter((m) => m.type === "fatal").map((m) => m.message);
        throw new Error(`ホストが終了しました (code ${exit.code}) : ${label}\n理由: ${JSON.stringify(fatal)}\nstderr: ${stderr.slice(-800)}`);
      }
      await sleep(15);
    }
  }

  function call<T = any>(msg: Record<string, unknown>, timeout = 10000): Promise<T> {
    return new Promise((resolve, reject) => {
      const n = ++id;
      const timer = setTimeout(() => { waiters.delete(n); reject(new Error(`返事がありません: ${JSON.stringify(msg).slice(0, 200)}\nstderr: ${stderr.slice(-400)}`)); }, timeout);
      waiters.set(n, (value) => { clearTimeout(timer); resolve(value); });
      send({ ...msg, id: n });
    });
  }

  async function evaluate<T = any>(expr: string): Promise<T> {
    const value = await call<any>({ type: "eval", expr });
    if (value && typeof value === "object" && typeof value.error === "string") throw new Error(`ページでの実行に失敗: ${value.error}\n${expr}`);
    return value;
  }

  const host = {
    tmp, home, cwd, proc, messages, frames,
    send, until, sleep, call,
    eval: evaluate,
    get stderr() { return stderr; },
    get exited() { return exit; },
    setAutoAck(value: boolean) { autoAck = value; },

    async open(extra: Record<string, unknown> = {}) {
      const chat = options.chat === false ? undefined : { cwd, claude: FAKE_CLAUDE, session: false, ...(options.chat ?? {}) };
      send({
        type: "open", url: options.url ?? "file://" + join(ROOT, "web/index.html"),
        width: options.width ?? 600, height: options.height ?? 800, dpr: options.dpr ?? 1,
        theme: options.theme, chat, ...extra,
      });
      await until(() => messages.some((m) => m.type === "ready"), "ホストの準備完了", 20000);
    },

    // 新しい会話(タブ)を作って表示する。テストごとに別のタブを使えば、互いの会話が混ざらない。
    async tab(spec: Record<string, unknown> = {}): Promise<string> {
      const tab = `t${++tabSeq}`;
      send({ type: "session.new", tab, sessionId: spec.resume && !spec.fork ? undefined : crypto.randomUUID(), ...spec });
      send({ type: "session.select", tab });
      await until(() => evaluate(`document.querySelectorAll(".conv:not([hidden])").length === 1 && emakicc.maxScroll() >= 0`), `タブ ${tab} の表示`);
      return tab;
    },

    // 質問して、応答が終わるまで待つ
    async ask(tab: string, text: string, timeout = 15000) {
      const from = messages.length;
      send({ type: "prompt", tab, text });
      await until(() => messages.slice(from).some((m) => m.type === "state" && m.tab === tab && m.busy === false), `応答の完了: ${text}`, timeout);
      await host.idle(tab);
    },

    // ページへの反映(図の描画を含む)が落ち着くまで待つ
    async idle(tab: string) {
      await until(() => evaluate(`!document.body.classList.contains("busy") && document.querySelectorAll(".diagram.pending").length === 0`), `タブ ${tab} の描画完了`);
    },

    // 表示中の会話の中身を、種類と文字で返す
    items(): Promise<{ cls: string; text: string }[]> {
      return evaluate(`[...document.querySelectorAll(".conv:not([hidden]) > .item")].map((el) => ({ cls: el.className, text: el.classList.contains("user") ? el.textContent : el.textContent.trim() }))`);
    },

    claudeLog(): any[] {
      if (!existsSync(claudeLog)) return [];
      return readFileSync(claudeLog, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    },

    // 画面が変わらなくなるまで待って、最後のコマを返す
    async settledFrame(quiet = 400): Promise<Image> {
      let count = -1;
      await until(async () => {
        if (frames.length === count && count > 0) return true;
        count = frames.length;
        await sleep(quiet);
        return false;
      }, "画面が落ち着く", 15000);
      const last = frames[frames.length - 1];
      if (!isPng(last.data)) throw new Error("最後のコマがPNGではありません");
      return decodePng(last.data);
    },

    // 過去のセッションの記録を、Claude Code が保存する場所に置く
    writeTranscript(sessionId: string, entries: Record<string, unknown>[], mtimeMs?: number) {
      const dir = join(home, ".claude", "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
      mkdirSync(dir, { recursive: true });
      const path = join(dir, `${sessionId}.jsonl`);
      writeFileSync(path, entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
      if (mtimeMs) spawnSync("touch", ["-t", touchTime(mtimeMs), path]);
      return path;
    },

    // 終了させて、後片付けの漏れ(残ったプロセス・一時ファイル)を返す
    async stop(how: "quit" | "stdin-end" | "sigterm" = "quit") {
      if (!exit) {
        if (how === "quit") send({ type: "quit" });
        else if (how === "stdin-end") proc.stdin!.end();
        else proc.kill("SIGTERM");
      }
      const deadline = Date.now() + 10000;
      while (!exit && Date.now() < deadline) await sleep(20);
      const hung = !exit;
      if (hung) proc.kill("SIGKILL");
      // 子プロセスの終了は少し遅れて反映されることがある
      const claudePids: number[] = [...new Set(host.claudeLog().filter((e) => e.event === "start").map((e) => e.pid as number))];
      let processes: string[] = [];
      for (let i = 0; i < 40; i++) {
        processes = [...leftoverProcesses(tmp), ...claudePids.filter(alive).map((pid) => `${pid} fake-claude`)];
        if (!processes.length) break;
        await sleep(50);
      }
      const leftovers = {
        hung, code: exit ? (exit as { code: number | null }).code : null, processes,
        frameFiles: readdirSync(tmp).filter((f) => f.startsWith("tty-graphics-protocol")),
        chromeProfiles: readdirSync(tmp).filter((f) => f.startsWith("emakicc-chrome-")),
      };
      for (const line of processes) spawnSync("kill", ["-9", line.split(" ")[0]]);
      rmSync(tmp, { recursive: true, force: true });
      live.delete(entry);
      return leftovers;
    },
  };
  return host;
}

const touchTime = (ms: number) => {
  const d = new Date(ms), p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}.${p(d.getSeconds())}`;
};

// この一時ディレクトリを使って動いているプロセス(ホストが起動したChromeや偽のClaude)を探す
export function leftoverProcesses(tmp: string): string[] {
  const out = spawnSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" }).stdout;
  return out.split("\n").map((l) => l.trim()).filter((l) => l.includes(tmp));
}

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

export const CLEAN = { hung: false, code: 0, processes: [], frameFiles: [], chromeProfiles: [] };
