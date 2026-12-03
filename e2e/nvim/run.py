#!/usr/bin/env python3
"""Neovim の e2e テストを走らせる。

擬似端末の中で本物の Neovim を起動し、その中でテスト(e2e/nvim/*_spec.lua)を実行する。
このスクリプトは端末の役をする: Neovim が書き出した画像の命令(kitty graphics protocol)を読み取り、
画像ファイルを開いて大きさを確かめ、本物の端末と同じようにそのファイルを消す。受け取った命令は
ファイルに記録し、テストから読めるようにする。テストの終了後は、プロセスや一時ファイルが残っていないかを調べる。

名前が tmux_ で始まるspecファイルは、テスト専用の tmux の中で Neovim を起動する(端末の役は、その tmux の外側でする)。

specファイルは互いに別の一時ディレクトリ(HOME・TMPDIR)で動くので、いくつかを同時に走らせる。結果は終わった順ではなく、
specファイルの順に出す。

使い方: python3 e2e/nvim/run.py [-v] [--keep] [--filter 文字列] [--jobs 数] [specファイル...]
"""
import argparse, base64, concurrent.futures, fcntl, glob, json, os, pty, re, select, shutil, signal, struct, subprocess, sys, tempfile, termios, time

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
COLS, ROWS, CELL_W, CELL_H = 160, 48, 8, 17
PLACEHOLDER = "\U0010EEEE".encode()
APC_START, APC_END = b"\x1b_G", b"\x1b\\"
# 24bit の文字色。Neovim は 38;2;R;G;B か 38:2:R:G:B の形で書く。
# 画像の ID は Neovim のプロセスごとに違うので、受け取った画像の命令の ID と同じ色だけを、画像の ID を表す色として数える。
FG_24BIT = re.compile(rb"38[;:]2[;:]{1,2}(\d+)[;:](\d+)[;:](\d+)")
# 1つの Neovim で走らせるテストの数の目安。これより多いspecファイルは分けて走らせる。
TESTS_PER_SHARD = 12
SAMPLE = "".join(f"local line_{i} = {i}\n" for i in range(1, 41))


def set_winsize(fd, cols, rows, cell_w, cell_h):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, cols * cell_w, rows * cell_h))


def png_size(path):
    try:
        with open(path, "rb") as f:
            head = f.read(24)
    except OSError:
        return None
    if head[:8] != b"\x89PNG\r\n\x1a\n":
        return None
    return list(struct.unpack(">II", head[16:24]))


class Terminal:
    """Neovim の出力から画像の命令を取り出して記録する、端末の代役。"""

    def __init__(self, log_path, stats_path, reply, on_image=None):
        self.reply = reply
        # 画像を受け取るたびに呼ぶ関数(記録用)。端末が画像ファイルを消す前に呼ぶ。
        self.on_image = on_image
        self.buf = bytearray()
        self.log = open(log_path, "a")
        self.stats_path = stats_path
        self.stats = {"placeholders": 0, "image_fg": 0, "commands": 0}
        # 色ごとの回数。画像の命令より先に文字色が届くこともあるので、ID が分かってから数え直す。
        self.fg_counts = {}
        self.image_ids = set()
        self.text = bytearray()
        self.seq = 0

    def feed(self, data):
        self.buf.extend(data)
        while True:
            start = self.buf.find(APC_START)
            if start < 0:
                # 命令の始まりが読み込みの境目で切れているかもしれないので、末尾の数バイトは次回に回す
                keep = len(self.buf) - 3
                if keep > 0:
                    self.plain(bytes(self.buf[:keep]))
                    del self.buf[:keep]
                break
            end = self.buf.find(APC_END, start)
            if end < 0:
                self.plain(bytes(self.buf[:start]))
                del self.buf[:start]
                break
            self.plain(bytes(self.buf[:start]))
            self.command(bytes(self.buf[start + len(APC_START):end]))
            del self.buf[:end + len(APC_END)]
        self.write_stats()

    def plain(self, data):
        # Neovim は起動時に端末へ背景色などを問い合わせる。本物の端末と同じように答える(答えないとエラーになり、起動も遅れる)。
        if b"\x1b]11;?" in data:
            self.reply(b"\x1b]11;rgb:1818/1616/1616\x1b\\")
        if b"\x1b[c" in data:
            self.reply(b"\x1b[?62;22c")
        # 問い合わせの最後に送られてくる「状態を教えて」。これに答えると、Neovim は返事が出そろったと判断する。
        if b"\x1b[5n" in data:
            self.reply(b"\x1b[0n")
        self.stats["placeholders"] += data.count(PLACEHOLDER)
        for r, g, b in FG_24BIT.findall(data):
            color = (int(r) << 16) | (int(g) << 8) | int(b)
            self.fg_counts[color] = self.fg_counts.get(color, 0) + 1
        self.stats["image_fg"] = sum(self.fg_counts.get(i, 0) for i in self.image_ids)
        self.text.extend(data)
        del self.text[:-200000]

    def command(self, body):
        control, _, payload = body.partition(b";")
        record = {"n": self.seq}
        self.seq += 1
        for part in control.decode("ascii", "replace").split(","):
            key, _, value = part.partition("=")
            record[key] = int(value) if value.lstrip("-").isdigit() else value
        if payload:
            path = base64.b64decode(payload).decode("utf-8", "replace")
            record["path"] = path
            record["existed"] = os.path.exists(path)
            record["size"] = png_size(path)
            if self.on_image and record["existed"]:
                self.on_image(path, record)
            # 本物の端末も、t=t で渡された一時ファイルは読んだら消す
            if record.get("t") == "t" and "tty-graphics-protocol" in path and record["existed"]:
                os.unlink(path)
        if record.get("a") == "T" and isinstance(record.get("i"), int):
            self.image_ids.add(record["i"])
            self.stats["image_fg"] = sum(self.fg_counts.get(i, 0) for i in self.image_ids)
        self.stats["commands"] += 1
        record["at"] = time.time()
        self.log.write(json.dumps(record) + "\n")
        self.log.flush()

    def write_stats(self):
        with open(self.stats_path + ".tmp", "w") as f:
            json.dump(self.stats, f)
        os.replace(self.stats_path + ".tmp", self.stats_path)

    def screen_text(self):
        text = self.text.decode("utf-8", "replace")
        text = re.sub("\U0010EEEE[̀-\U0001D244]*", "", text)
        text = re.sub(r"\x1b\][^\x07\x1b]*(\x07|\x1b\\)", "", text)
        text = re.sub(r"\x1b\[[0-9;:?<>=]*[A-Za-z]", "\n", text)
        lines = [l.strip() for l in text.split("\n") if l.strip() and not re.fullmatch(r"[~ ]*", l.strip())]
        return "\n".join(lines[-25:])


def alive(pid):
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def processes_using(tmp):
    out = subprocess.run(["ps", "-axo", "pid=,command="], capture_output=True, text=True).stdout
    return [l.strip() for l in out.split("\n") if tmp in l]


def read_json_lines(path):
    if not os.path.exists(path):
        return []
    out = []
    for line in open(path):
        try:
            out.append(json.loads(line))
        except ValueError:
            pass
    return out


def apply_ctl(fd, ctl_path, done):
    """テストからの頼み(端末の大きさを変える、マウスなどの生の入力を送る)を実行し、済ませた数を返す。"""
    commands = read_json_lines(ctl_path)
    for command in commands[done:]:
        if command["op"] == "resize":
            set_winsize(fd, command["cols"], command["rows"], command.get("cell_w", CELL_W), command.get("cell_h", CELL_H))
        elif command["op"] == "write":
            os.write(fd, base64.b64decode(command["data"]))
    if len(commands) > done:
        # どこまで済ませたかをテストに知らせる。テストは、入力が Neovim に渡ってから次の入力を頼む。
        with open(ctl_path + ".done.tmp", "w") as f:
            f.write(str(len(commands)))
        os.replace(ctl_path + ".done.tmp", ctl_path + ".done")
    return len(commands)


def tmux_command(tmp, command):
    """command を、このテスト専用の tmux(利用者の tmux とは別のソケットと設定)の中で起動するコマンド。

    allow-passthrough は tmux の既定(off)のままにする。有効にするのはプラグインの役目なので、それも確かめる。
    """
    conf = os.path.join(tmp, "tmux.conf")
    with open(conf, "w") as f:
        # 状態の行を消して、Neovim が擬似端末と同じ大きさになるようにする。24bit色を外へ通すのは、画像のIDを文字色で表すため。
        f.write("set -g status off\nset -g default-terminal xterm-256color\nset -as terminal-features ',xterm-256color:RGB'\n")
    # tmux のソケットの場所は長さに上限がある(macOS は 104 バイト)ので、短い一時ディレクトリの下に置く
    return ["tmux", "-S", os.path.join(tmp, "tmux.sock"), "-f", conf, "new-session", "-x", str(COLS), "-y", str(ROWS), *command]


def run_spec(spec, args):
    """specファイル(分けて走らせるときは、そのうちの1組)を実行し、テストの結果などを返す。"""
    started = time.time()
    tmp = os.path.realpath(tempfile.mkdtemp(prefix="emk-", dir="/tmp"))
    home, work = os.path.join(tmp, "home"), os.path.join(tmp, "work")
    os.makedirs(home)
    os.makedirs(work)
    with open(os.path.join(work, "sample.lua"), "w") as f:
        f.write(SAMPLE)
    results_path, ctl_path = os.path.join(tmp, "results.json"), os.path.join(tmp, "ctl.jsonl")
    # TMUX を残すと、tmux の中でテストを走らせたときに、テストの Neovim が利用者の tmux の設定を書き換えてしまう
    env = {k: v for k, v in os.environ.items() if not k.startswith("XDG_") and k not in ("NVIM", "NVIM_APPNAME", "VIMRUNTIME", "VIM", "TMUX", "TMUX_PANE")}
    env.update({
        "HOME": home, "TMPDIR": tmp, "TERM": "xterm-256color", "COLORTERM": "truecolor",
        "FAKE_CLAUDE_LOG": os.path.join(tmp, "claude.log"),
        "EMAKICC_E2E_DIR": tmp, "EMAKICC_E2E_SPEC": os.path.abspath(spec), "EMAKICC_E2E_ROOT": ROOT,
        "EMAKICC_E2E_FILTER": args.filter or "", "EMAKICC_E2E_SHARD": args.shard,
    })
    nvim = ["nvim", "-u", os.path.join(ROOT, "e2e/nvim/init.lua"), "-n", "-i", "NONE", "sample.lua"]
    if os.path.basename(spec).startswith("tmux_"):
        nvim = tmux_command(tmp, nvim)
    pid, fd = pty.fork()
    if pid == 0:
        os.chdir(work)
        os.execvpe(nvim[0], nvim, env)
    set_winsize(fd, COLS, ROWS, CELL_W, CELL_H)
    terminal = Terminal(os.path.join(tmp, "term.jsonl"), os.path.join(tmp, "term-stats.json"), lambda data: os.write(fd, data))
    ctl_done, deadline, exited, timed_out = 0, time.time() + args.timeout, False, False
    while not exited:
        readable, _, _ = select.select([fd], [], [], 0.02)
        if readable:
            try:
                terminal.feed(os.read(fd, 1 << 16))
            except OSError:
                exited = True
        ctl_done = apply_ctl(fd, ctl_path, ctl_done)
        if os.waitpid(pid, os.WNOHANG)[0]:
            exited = True
        if time.time() > deadline:
            timed_out = True
            os.kill(pid, signal.SIGKILL)
            os.waitpid(pid, 0)
            exited = True

    results = {"tests": [], "current": None, "done": False}
    if os.path.exists(results_path):
        results = json.load(open(results_path))
    tests = results["tests"]
    if timed_out:
        tests.append({"name": f"(時間切れ) 実行中だったテスト: {results.get('current')}", "ok": False, "err": f"{args.timeout}秒以内に終わりませんでした"})
    elif not results.get("done"):
        tests.append({"name": f"(異常終了) 実行中だったテスト: {results.get('current')}", "ok": False, "err": "Neovim がテストの途中で終了しました"})

    # 後片付けの確認: Neovim が終わった後に、ホスト・Chrome・Claude・一時ファイルが残っていないこと
    pids = set()
    if os.path.exists(os.path.join(tmp, "pids.txt")):
        pids = {int(l) for l in open(os.path.join(tmp, "pids.txt")).read().split()}
    pids |= {e["pid"] for e in read_json_lines(env["FAKE_CLAUDE_LOG"]) if e.get("event") == "start"}
    leaks = []
    for _ in range(60):
        leaks = [f"プロセス {p}" for p in sorted(pids) if alive(p)] + [f"プロセス {l[:120]}" for l in processes_using(tmp)]
        if not leaks:
            break
        time.sleep(0.05)
    leaks += [f"画像ファイル {os.path.basename(p)}" for p in glob.glob(os.path.join(tmp, "tty-graphics-protocol*"))]
    leaks += [f"Chromeのプロファイル {os.path.basename(p)}" for p in glob.glob(os.path.join(tmp, "emakicc-chrome-*"))]
    for p in pids:
        if alive(p):
            os.kill(p, signal.SIGKILL)
    for line in processes_using(tmp):
        try:
            os.kill(int(line.split()[0]), signal.SIGKILL)
        except (OSError, ValueError):
            pass
    failed = leaks or any(not t["ok"] for t in tests)
    screen = terminal.screen_text() if failed else ""
    if not args.keep:
        shutil.rmtree(tmp, ignore_errors=True)
    return {"tests": tests, "leaks": leaks, "screen": screen, "tmp": tmp, "seconds": time.time() - started}


def report(spec, parts, args):
    """1つのspecファイルの結果(分けて走らせたときは全部の組)をまとめて出力し、(成功の数, 失敗の数) を返す。"""
    # 分けて走らせても、specファイルに書いてある順に出す
    tests = sorted((t for part in parts for t in part["tests"]), key=lambda t: t.get("index", 1 << 30))
    leaks = [leak for part in parts for leak in part["leaks"]]
    tests.append({"name": "終了後に、プロセスや一時ファイルを残さない", "ok": not leaks, "err": "\n".join(leaks)})
    failed = [t for t in tests if not t["ok"]]
    for t in tests:
        if args.verbose or not t["ok"]:
            print(f"  {'ok  ' if t['ok'] else 'FAIL'} {t['name']}" + (f"  ({t['ms']}ms)" if args.verbose and "ms" in t else ""))
            if not t["ok"]:
                print("       " + str(t.get("err", "")).replace("\n", "\n       "))
    seconds = " + ".join(f"{part['seconds']:.1f}s" for part in parts)
    print(f"{'ok  ' if not failed else 'FAIL'} {os.path.basename(spec)}: {len(tests) - len(failed)} pass, {len(failed)} fail" + (f"  ({seconds})" if args.verbose else ""))
    for part in parts:
        if part["screen"] and args.verbose:
            print("  --- 端末に最後に出ていた文字 ---\n  " + part["screen"].replace("\n", "\n  "))
        if args.keep:
            print(f"  一時ディレクトリ: {part['tmp']}")
    sys.stdout.flush()
    return len(tests) - len(failed), len(failed)


def run_in_child(spec, shard, args):
    # 1組ごとに別のプロセスで実行する。擬似端末を作る fork は、スレッドのあるプロセスの中では安全に使えない。
    command = [sys.executable, os.path.abspath(__file__), "--child", "--shard", shard, "--timeout", str(args.timeout), spec]
    command += (["--keep"] if args.keep else []) + (["--filter", args.filter] if args.filter else [])
    done = subprocess.run(command, capture_output=True, text=True)
    try:
        return json.loads(done.stdout.strip().split("\n")[-1])
    except (ValueError, IndexError):
        err = f"ランナーが異常終了しました (code {done.returncode})\n{done.stdout[-2000:]}\n{done.stderr[-2000:]}"
        return {"tests": [{"name": f"(ランナー) {shard}", "ok": False, "err": err}], "leaks": [], "screen": "", "tmp": "", "seconds": 0}


def default_jobs():
    # 1組につき Neovim・ホスト・Chrome(数プロセス)・Claudeの代役が動く。コアの数だけ走らせると
    # 取り合いになって待ち時間切れが出るので、半分にしておく。
    cores = os.cpu_count() or 2
    jobs = max(1, cores // 2)
    # ほかの作業でマシンがすでにひどく混んでいるときは、さらに減らす(Chrome が時間内に起動しないことがあった)
    if os.getloadavg()[0] > cores * 4:
        jobs = max(1, jobs // 2)
    return jobs


def shards_for(spec, jobs):
    """テストの多いspecファイルは、いくつかの Neovim に分けて走らせる(1つだけ長くかかって全体が延びるのを避ける)。"""
    with open(spec, encoding="utf-8") as f:
        count = len(re.findall(r"^\s*T\.it\(", f.read(), re.M))
    return max(1, min(jobs, -(-count // TESTS_PER_SHARD)))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("specs", nargs="*")
    parser.add_argument("-v", "--verbose", action="store_true")
    parser.add_argument("--keep", action="store_true", help="一時ディレクトリを消さずに残す(調査用)")
    parser.add_argument("--filter", help="名前にこの文字列を含むテストだけを実行する")
    parser.add_argument("--timeout", type=float, default=240, help="1組(specファイル、またはそれを分けたもの)あたりの制限時間(秒)")
    parser.add_argument("--jobs", type=int, default=default_jobs(), help="同時に走らせる組の数。1 にすると、分けずに1つずつ順に走らせる")
    parser.add_argument("--print-jobs", action="store_true", help="同時に走らせる数の既定値を出して終わる(Makefile が e2e-host にも同じ数を使う)")
    parser.add_argument("--child", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--shard", default="1/1", help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.print_jobs:
        print(default_jobs())
        return
    specs = args.specs or sorted(glob.glob(os.path.join(ROOT, "e2e/nvim/*_spec.lua")))
    if not os.path.exists(os.path.join(ROOT, "web/dist/app.js")):
        sys.exit("会話画面がビルドされていません。先に make web を実行してください。")
    if args.child:
        print(json.dumps(run_spec(specs[0], args)))
        return
    jobs = max(1, args.jobs)
    passed = failed = 0
    with concurrent.futures.ThreadPoolExecutor(max_workers=jobs) as pool:
        running = {}
        # テストの多いspecから始める(最後に長いものが1つだけ残ると、その分だけ全体が延びる)
        for spec in sorted(specs, key=lambda spec: shards_for(spec, jobs), reverse=True):
            n = shards_for(spec, jobs)
            running[spec] = [pool.submit(run_in_child, spec, f"{k}/{n}", args) for k in range(1, n + 1)]
        for spec in specs:
            p, f = report(spec, [part.result() for part in running[spec]], args)
            passed, failed = passed + p, failed + f
    print(f"\n{passed} pass, {failed} fail ({len(specs)} files)")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
