"""擬似端末の中でNeovimを動かし、端末へ出力されたバイト列を調べる(画面を見られない環境での動作確認)。"""
import fcntl, os, pty, select, struct, sys, termios, time, re

cols, rows, cw, ch = 120, 40, 8, 17
pid, fd = pty.fork()
if pid == 0:
    os.environ["TERM"] = "xterm-ghostty" if os.path.exists(os.path.expanduser("~/.terminfo")) or True else "xterm-256color"
    os.environ["TERM"] = os.environ.get("EMAKICC_TERM", "xterm-256color")
    os.environ["COLORTERM"] = "truecolor"
    os.execvp("nvim", ["nvim", "-u", "bench/nvim_init.lua", "lua/emakicc/init.lua", "+EmakiccOpen"])
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, cols * cw, rows * ch))

out = bytearray()
def pump(seconds):
    end = time.time() + seconds
    while time.time() < end:
        r, _, _ = select.select([fd], [], [], 0.05)
        if r:
            try: out.extend(os.read(fd, 65536))
            except OSError: return

pump(6)
before = len(re.findall(rb"\x1b_G[^\x1b]*a=T", bytes(out)))
os.write(fd, b"jjjjjjjjjj")
pump(2)
after = len(re.findall(rb"\x1b_G[^\x1b]*a=T", bytes(out)))
os.write(fd, b":vertical resize 40\r")
pump(2)
os.write(fd, b"jj")
pump(1)
last = re.findall(rb"\x1b_G([^;\x1b]*a=T[^;\x1b]*)", bytes(out))[-1].decode()
print("after resize to 40 cols:", last)
os.write(fd, b":lua io.open('/tmp/emakicc-smoke-stats.json','w'):write(vim.json.encode(require('emakicc').stats()))\r")
pump(0.5)
os.write(fd, b":qa!\r")
pump(1.5)

data = bytes(out)
cmds = re.findall(rb"\x1b_G([^;\x1b]*)", data)
print("frames before keys:", before, "after 10x j:", after)
print("sample command:", cmds[0].decode() if cmds else None)
print("placeholder cells:", data.count("\U0010EEEE".encode()))
# 画像の ID は Neovim のプロセスごとに違うので、受け取った命令の ID から色を作って探す
ids = {int(m) for m in re.findall(rb"\x1b_G[^;\x1b]*a=T[^;\x1b]*?i=(\d+)", data)}
colors = {(int(r) << 16) | (int(g) << 8) | int(b) for r, g, b in re.findall(rb"38[;:]2[;:]{1,2}(\d+)[;:](\d+)[;:](\d+)", data)}
print("id color present:", bool(ids & colors), {hex(i) for i in ids})
print("stats:", open("/tmp/emakicc-smoke-stats.json").read()[:400] if os.path.exists("/tmp/emakicc-smoke-stats.json") else None)
