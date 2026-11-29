"""擬似端末でクリック・ドラッグ・Ctrl+ホイール・キーを送り、Neovim経由で拡大ビューアを操作できることを確かめる。"""
import fcntl, json, os, pty, select, struct, termios, time

cols, rows, cw, ch = 140, 45, 8, 17
OUT = "/tmp/emakicc-viewer.json"
pid, fd = pty.fork()
if pid == 0:
    os.environ["TERM"] = "xterm-256color"
    os.environ["COLORTERM"] = "truecolor"
    os.execvp("nvim", ["nvim", "-u", "bench/nvim_init.lua", "README.md", "+lua require('emakicc').open({ chat = false })", "+luafile bench/pty_helpers.lua"])
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, cols * cw, rows * ch))

def pump(seconds):
    end = time.time() + seconds
    while time.time() < end:
        r, _, _ = select.select([fd], [], [], 0.02)
        if r:
            try: os.read(fd, 65536)
            except OSError: return

def keys(s, wait=0.3):
    os.write(fd, s.encode()); pump(wait)

def lua(expr, wait=0.5):
    if os.path.exists(OUT): os.remove(OUT)
    keys(f":lua {expr}\r", wait)

def read_out():
    for _ in range(30):
        if os.path.exists(OUT): break
        pump(0.1)
    return json.load(open(OUT))

def state():
    lua("EmakiccState('%s')" % OUT)
    return read_out()

def mouse(code, col, row, release=False):
    os.write(fd, f"\x1b[<{code};{col};{row}{'m' if release else 'M'}".encode()); pump(0.03)

def brief(s):
    v = s["v"]
    return {"open": v["open"], "scale": round(v["scale"], 3), "x": round(v["x"]), "y": round(v["y"]), "paneWidth": s["pane"], "focus": s["cur"]}

pump(5)
lua("EmakiccSetDiagram()", 1.5)
keys("\x17h")  # フォーカスを左のエディタへ
results = {"start": brief(state())}

# 拡大ボタンのマスを求めてクリックする(会話画面は71桁目から始まる)
lua("EmakiccExpandButton('%s')" % OUT)
bx, by = read_out()
origin = 71
col, row = origin + int(bx // cw), 1 + int(by // ch)
mouse(0, col, row); mouse(0, col, row, release=True); pump(1.2)
results["click expand button"] = brief(state())

for _ in range(30): mouse(80, 40, 15)                # Ctrl+ホイール上 = 拡大(トラックパッドのひと振りぶん)
pump(0.8); results["ctrl+wheel up x30"] = brief(state())

mouse(0, origin + 60, 20)                            # ドラッグで左上へ
for i in range(1, 9): mouse(32, origin + 60 - i * 4, 20 - i)
mouse(0, origin + 28, 12, release=True); pump(0.6)
results["drag (-32 cols, -8 rows)"] = brief(state())

for _ in range(3): mouse(67, origin + 30, 15)        # 横ホイール(右)
for _ in range(2): mouse(65, origin + 30, 15)        # 縦ホイール(下)
pump(0.6); results["wheel right x3, down x2"] = brief(state())

keys("l"); keys("l"); keys("j"); results["keys l l j"] = brief(state())
keys("i"); results["key i (zoom in)"] = brief(state())
keys("o"); results["key o (zoom out)"] = brief(state())
keys("r"); results["key r (fit)"] = brief(state())
keys("q", 1.0); results["key q (close viewer)"] = brief(state())
keys("z", 1.0); results["key z (open)"] = brief(state())
keys("\x1b", 1.0); results["key Esc (close)"] = brief(state())
keys("i", 0.6); results["key i (viewer closed -> input)"] = brief(state())
keys("\x1b", 0.3)
keys(":qa!\r", 1)
for k, v in results.items(): print(f"{k:28} {json.dumps(v, ensure_ascii=False)}")
