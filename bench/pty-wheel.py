"""擬似端末でマウスホイールのイベントを送り、マウスの下のウィンドウだけが動くことを確かめる。"""
import fcntl, json, os, pty, select, struct, termios, time

cols, rows = 140, 45
OUT = "/tmp/emakicc-wheel.json"
pid, fd = pty.fork()
if pid == 0:
    os.environ["TERM"] = "xterm-256color"
    os.environ["COLORTERM"] = "truecolor"
    url = "file://" + os.getcwd() + "/bench/page/index.html"
    os.execvp("nvim", ["nvim", "-u", "bench/nvim_init.lua", "lua/emakicc/init.lua",
                       f"+lua require('emakicc').open({{ chat = false, url = '{url}' }})"])
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, cols * 8, rows * 17))

def pump(seconds):
    end = time.time() + seconds
    while time.time() < end:
        r, _, _ = select.select([fd], [], [], 0.05)
        if r:
            try: os.read(fd, 65536)
            except OSError: return

def lua(expr):
    if os.path.exists(OUT): os.remove(OUT)
    os.write(fd, f":lua vim.fn.writefile({{vim.json.encode({expr})}}, '{OUT}')\r".encode())
    pump(0.4)
    return json.load(open(OUT))

def wheel(col, row, n, down=True):
    for _ in range(n):
        os.write(fd, f"\x1b[<{65 if down else 64};{col};{row}M".encode())
        pump(0.004)  # 出力を読み続けないと、Neovimが端末への書き込みで待たされてしまう

snapshot = "{ s = require('emakicc').stats(), top = vim.fn.line('w0', vim.fn.win_getid(1)), cur = vim.fn.winnr(), y = 0 }"
pump(5)
os.write(fd, b"\x17h")           # フォーカスを左のエディタへ移す
pump(0.3)
a = lua(snapshot)
wheel(110, 10, 30)               # 会話画面の上でホイール
pump(1.0)
b = lua(snapshot)
wheel(10, 10, 10)                # エディタの上でホイール
pump(0.6)
c = lua(snapshot)
os.write(fd, b"i")               # 挿入モード中でも効くか
pump(0.2)
wheel(110, 10, 10)
pump(0.8)
os.write(fd, b"\x1b")
pump(0.2)
d = lua(snapshot)
os.write(fd, b":qa!\r")
pump(1)

print("focus stayed in editor (winnr):", a["cur"], b["cur"], c["cur"], d["cur"])
print("wheel over pane   -> pane frames +%d, scroll msgs %d, editor top %d -> %d" % (b["s"]["frames"] - a["s"]["frames"], len(b["s"]["latencies"]) - len(a["s"]["latencies"]), a["top"], b["top"]))
print("wheel over editor -> pane frames +%d, editor top %d -> %d" % (c["s"]["frames"] - b["s"]["frames"], b["top"], c["top"]))
print("insert mode, over pane -> pane frames +%d, editor top %d -> %d" % (d["s"]["frames"] - c["s"]["frames"], c["top"], d["top"]))
lat = sorted(b["s"]["latencies"][len(a["s"]["latencies"]):])
if lat: print("latency ms p50 %.1f max %.1f" % (lat[len(lat)//2], lat[-1]))
