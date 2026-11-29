"""擬似端末の中でNeovimを動かし、最後に画面へ出た文字を表示する(画面を見られない環境でのデバッグ用)。
使い方: python3 bench/pty-run.py <秒数> <nvimの引数...>"""
import fcntl, os, pty, re, select, struct, sys, termios, time

seconds, args = float(sys.argv[1]), sys.argv[2:]
cols, rows = 140, 45
pid, fd = pty.fork()
if pid == 0:
    os.environ["TERM"] = "xterm-256color"
    os.environ["COLORTERM"] = "truecolor"
    os.execvp("nvim", ["nvim", *args])
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, cols * 8, rows * 17))
out = bytearray()
end = time.time() + seconds
while time.time() < end:
    r, _, _ = select.select([fd], [], [], 0.1)
    if r:
        try:
            out.extend(os.read(fd, 65536))
        except OSError:
            break
    if os.waitpid(pid, os.WNOHANG)[0]:
        break
text = out.decode("utf-8", "replace")
text = re.sub(r"\x1b_G.*?\x1b\\", "", text, flags=re.S)
text = re.sub(r"\U0010EEEE[̀-\U0001D244]*", "", text)
text = re.sub(r"\x1b\[[0-9;:?<>=]*[A-Za-z]", "\n", text)
lines = [l.strip() for l in text.split("\n") if l.strip() and not re.fullmatch(r"[~ ]*", l.strip())]
print("\n".join(lines[-40:]))
