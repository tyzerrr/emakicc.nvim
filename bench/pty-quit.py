"""最後のエディタを :q で閉じたらNeovimが終了することを確かめる(会話画面だけが残って終了できない、を防ぐ)。"""
import fcntl, os, pty, select, struct, termios, time
pid, fd = pty.fork()
if pid == 0:
    os.environ["TERM"] = "xterm-256color"
    os.execvp("nvim", ["nvim", "-u", "bench/nvim_init.lua", "README.md", "+lua require('webpane').open({ chat = false })"])
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 45, 140, 1120, 765))
def pump(seconds):
    end = time.time() + seconds
    while time.time() < end:
        r, _, _ = select.select([fd], [], [], 0.05)
        if r:
            try: os.read(fd, 65536)
            except OSError: return
def exited():
    try: return os.waitpid(pid, os.WNOHANG)[0] != 0
    except ChildProcessError: return True
pump(4)
os.write(fd, b"\x17h"); pump(0.3)      # 左のエディタへ
os.write(fd, b":q\r"); pump(2.5)
print("nvim exited after :q in the last editor:", exited())
if not exited():
    os.write(fd, b":qa!\r"); pump(1)
