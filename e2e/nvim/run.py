#!/usr/bin/env python3
"""Neovim の e2e テストを走らせる。

擬似端末の中で本物の Neovim を起動し、その中でテスト(e2e/nvim/*_spec.lua)を実行する。
このスクリプトは端末の役をする: Neovim が書き出した画像の命令(kitty graphics protocol)を読み取り、
画像ファイルを開いて大きさを確かめ、本物の端末と同じようにそのファイルを消す。受け取った命令は
ファイルに記録し、テストから読めるようにする。テストの終了後は、プロセスや一時ファイルが残っていないかを調べる。

使い方: python3 e2e/nvim/run.py [-v] [--keep] [--filter 文字列] [specファイル...]
"""
import argparse, base64, fcntl, glob, json, os, pty, re, select, shutil, signal, struct, subprocess, sys, tempfile, termios, time

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
COLS, ROWS, CELL_W, CELL_H = 160, 48, 8, 17
PLACEHOLDER = "\U0010EEEE".encode()
APC_START, APC_END = b"\x1b_G", b"\x1b\\"
# 画像のID(0x057500)を表す文字色。Neovim は 38;2;R;G;B か 38:2:R:G:B の形で書く。
IMAGE_FG = re.compile(rb"38[;:]2[;:]{1,2}5[;:]117[;:]0")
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
        self.stats["image_fg"] += len(IMAGE_FG.findall(data))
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


def run_spec(spec, args):
    tmp = os.path.realpath(tempfile.mkdtemp(prefix="emk-", dir="/tmp"))
    home, work = os.path.join(tmp, "home"), os.path.join(tmp, "work")
    os.makedirs(home)
    os.makedirs(work)
    with open(os.path.join(work, "sample.lua"), "w") as f:
        f.write(SAMPLE)
    results_path, ctl_path = os.path.join(tmp, "results.json"), os.path.join(tmp, "ctl.jsonl")
    env = {k: v for k, v in os.environ.items() if not k.startswith("XDG_") and k not in ("NVIM", "NVIM_APPNAME", "VIMRUNTIME", "VIM")}
    env.update({
        "HOME": home, "TMPDIR": tmp, "TERM": "xterm-256color", "COLORTERM": "truecolor",
        "FAKE_CLAUDE_LOG": os.path.join(tmp, "claude.log"),
        "EMAKICC_E2E_DIR": tmp, "EMAKICC_E2E_SPEC": os.path.abspath(spec), "EMAKICC_E2E_ROOT": ROOT,
        "EMAKICC_E2E_FILTER": args.filter or "",
    })
    pid, fd = pty.fork()
    if pid == 0:
        os.chdir(work)
        os.execvpe("nvim", ["nvim", "-u", os.path.join(ROOT, "e2e/nvim/init.lua"), "-n", "-i", "NONE", "sample.lua"], env)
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
        # テストからの頼み(端末の大きさを変える、マウスなどの生の入力を送る)
        commands = read_json_lines(ctl_path)
        for command in commands[ctl_done:]:
            if command["op"] == "resize":
                set_winsize(fd, command["cols"], command["rows"], command.get("cell_w", CELL_W), command.get("cell_h", CELL_H))
            elif command["op"] == "write":
                os.write(fd, base64.b64decode(command["data"]))
        ctl_done = len(commands)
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
    tests.append({"name": "終了後に、プロセスや一時ファイルを残さない", "ok": not leaks, "err": "\n".join(leaks)})
    for p in pids:
        if alive(p):
            os.kill(p, signal.SIGKILL)
    for line in processes_using(tmp):
        try:
            os.kill(int(line.split()[0]), signal.SIGKILL)
        except (OSError, ValueError):
            pass

    name = os.path.basename(spec)
    failed = [t for t in tests if not t["ok"]]
    for t in tests:
        if args.verbose or not t["ok"]:
            print(f"  {'ok  ' if t['ok'] else 'FAIL'} {t['name']}" + (f"  ({t['ms']}ms)" if args.verbose and "ms" in t else ""))
            if not t["ok"]:
                print("       " + str(t.get("err", "")).replace("\n", "\n       "))
    print(f"{'ok  ' if not failed else 'FAIL'} {name}: {len(tests) - len(failed)} pass, {len(failed)} fail")
    if failed and args.verbose:
        print("  --- 端末に最後に出ていた文字 ---\n  " + terminal.screen_text().replace("\n", "\n  "))
    if args.keep:
        print(f"  一時ディレクトリ: {tmp}")
    else:
        shutil.rmtree(tmp, ignore_errors=True)
    sys.stdout.flush()
    return len(tests) - len(failed), len(failed)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("specs", nargs="*")
    parser.add_argument("-v", "--verbose", action="store_true")
    parser.add_argument("--keep", action="store_true", help="一時ディレクトリを消さずに残す(調査用)")
    parser.add_argument("--filter", help="名前にこの文字列を含むテストだけを実行する")
    parser.add_argument("--timeout", type=float, default=240, help="specファイル1つあたりの制限時間(秒)")
    args = parser.parse_args()
    specs = args.specs or sorted(glob.glob(os.path.join(ROOT, "e2e/nvim/*_spec.lua")))
    if not os.path.exists(os.path.join(ROOT, "web/dist/app.js")):
        sys.exit("会話画面がビルドされていません。先に make web を実行してください。")
    passed = failed = 0
    for spec in specs:
        p, f = run_spec(spec, args)
        passed, failed = passed + p, failed + f
    print(f"\n{passed} pass, {failed} fail ({len(specs)} files)")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
