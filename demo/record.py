#!/usr/bin/env python3
"""デモ動画の素材を記録する。

擬似端末の中で本物の Neovim を動かし、demo/script.lua の筋書きどおりに操作する。
このスクリプトは端末の役をして(e2e/nvim/run.py と同じ部品)、端末へ送られた画像を時刻つきで保存する。
Neovim の画面の内容は script.lua が時刻つきで書き出す。両方を demo/render.ts が重ねて動画にする。

使い方: python3 demo/record.py   (出力は demo/out/)
"""
import base64, json, os, pty, select, shutil, signal, sys, tempfile, time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "e2e", "nvim"))
from run import Terminal, set_winsize, read_json_lines  # noqa: E402

# 高精細な画面の端末を再現する(1マス 16x34 画素)。会話画面は2倍の解像度で描かれる。
COLS, ROWS, CELL_W, CELL_H = 130, 36, 16, 34
OUT = os.path.join(ROOT, "demo", "out")
TIMEOUT = 180


def main():
    shutil.rmtree(OUT, ignore_errors=True)
    os.makedirs(os.path.join(OUT, "frames"))
    tmp = os.path.realpath(tempfile.mkdtemp(prefix="emk-", dir="/tmp"))
    home = os.path.join(tmp, "home")
    os.makedirs(home)
    colors = os.path.expanduser("~/.local/share/nvim/lazy/tokyonight.nvim")
    env = {k: v for k, v in os.environ.items() if not k.startswith("XDG_") and k not in ("NVIM", "NVIM_APPNAME", "VIMRUNTIME", "VIM")}
    env.update({
        "HOME": home, "TMPDIR": tmp, "TERM": "xterm-256color", "COLORTERM": "truecolor",
        "FAKE_CLAUDE_LOG": os.path.join(tmp, "claude.log"),
        "FAKE_CLAUDE_REPLIES": os.path.join(ROOT, "demo", "replies.json"),
        # 応答は台本どおりのものなので、本物のモデル名は出さない
        "FAKE_CLAUDE_MODEL": "scripted demo",
        "EMAKICC_E2E_DIR": OUT, "EMAKICC_E2E_ROOT": ROOT,
        "EMAKICC_DEMO_COLORS": colors if os.path.isdir(colors) else "",
    })
    pid, fd = pty.fork()
    if pid == 0:
        os.chdir(ROOT)
        os.execvpe("nvim", ["nvim", "-u", os.path.join(ROOT, "demo/init.lua"), "-n", "-i", "NONE", "host/claude.ts"], env)
    set_winsize(fd, COLS, ROWS, CELL_W, CELL_H)

    def save(path, record):
        shutil.copyfile(path, os.path.join(OUT, "frames", f"{record['n']}.png"))

    terminal = Terminal(os.path.join(OUT, "term.jsonl"), os.path.join(OUT, "term-stats.json"), lambda data: os.write(fd, data), save)
    ctl_path, ctl_done, deadline, exited = os.path.join(OUT, "ctl.jsonl"), 0, time.time() + TIMEOUT, False
    while not exited:
        readable, _, _ = select.select([fd], [], [], 0.01)
        if readable:
            try:
                terminal.feed(os.read(fd, 1 << 16))
            except OSError:
                exited = True
        commands = read_json_lines(ctl_path)
        for command in commands[ctl_done:]:
            if command["op"] == "write":
                os.write(fd, base64.b64decode(command["data"]))
        ctl_done = len(commands)
        if os.waitpid(pid, os.WNOHANG)[0]:
            exited = True
        if time.time() > deadline:
            os.kill(pid, signal.SIGKILL)
            sys.exit("時間内に終わりませんでした")
    shutil.rmtree(tmp, ignore_errors=True)
    if os.path.exists(os.path.join(OUT, "error.txt")):
        sys.exit("筋書きの途中で失敗しました:\n" + open(os.path.join(OUT, "error.txt")).read())
    with open(os.path.join(OUT, "meta.json"), "w") as f:
        json.dump({"cols": COLS, "rows": ROWS, "cell_w": CELL_W, "cell_h": CELL_H}, f)
    screens = sum(1 for _ in open(os.path.join(OUT, "screen.jsonl")))
    images = len(os.listdir(os.path.join(OUT, "frames")))
    print(f"記録しました: 画面の内容 {screens} 件、会話画面の画像 {images} 枚 → {OUT}")


if __name__ == "__main__":
    main()
