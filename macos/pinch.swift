// トラックパッドのピンチ(2本指でつまむ・広げる)を、標準出力に1行ずつ書き出す。lua/emakicc/pinch.lua が起動する。
//
// 端末はピンチを中のプログラムに渡さない。そこで macOS に、画面全体のジェスチャーを見るだけの監視を置く。
// この監視には、起動元の端末アプリへの「入力監視」の許可が要る(許可がいらない NSEvent の全体監視には、ピンチは届かない)。
// 見るのはジェスチャーだけで、キー入力は受け取らない。
//
// 出力: "ready"(監視を始めた) / "m <量>"(今の大きさの (1 + 量) 倍にする)
// 終了コード: 2 = 許可がない / 3 = 監視を作れなかった
import AppKit

setvbuf(stdout, nil, _IOLBF, 0)

if !CGPreflightListenEventAccess() {
    // まだ尋ねたことがなければ、macOS が許可を求める画面を出す
    _ = CGRequestListenEventAccess()
    exit(2)
}

// NSEventTypeGesture(29) と NSEventTypeMagnify(30)。CGEventType には名前が無い。
let mask: CGEventMask = (1 << 29) | (1 << 30)
guard let tap = CGEvent.tapCreate(
    tap: .cgSessionEventTap, place: .tailAppendEventTap, options: .listenOnly, eventsOfInterest: mask,
    callback: { _, _, cg, _ in
        if let e = NSEvent(cgEvent: cg), e.type == .magnify, e.magnification != 0 {
            print(String(format: "m %.5f", e.magnification))
        }
        return Unmanaged.passUnretained(cg)
    }, userInfo: nil)
else { exit(3) }
CFRunLoopAddSource(CFRunLoopGetMain(), CFMachPortCreateRunLoopSource(nil, tap, 0), .commonModes)

// 起動元(Neovim)が終わると標準入力が閉じる。監視を残したまま動き続けない。
DispatchQueue.global().async {
    while readLine() != nil {}
    exit(0)
}

print("ready")
let app = NSApplication.shared
// Dock にもメニューバーにも出さない
app.setActivationPolicy(.accessory)
app.run()
