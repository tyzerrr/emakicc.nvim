// Neovimのターミナルバッファの中から画像の命令が外の端末まで届くかを調べる。
// 使い方: Neovimの :terminal の中で `bun bench/term-probe.ts <結果の JSON パス>`
import { writeFileSync } from "node:fs";
import { gfx, TtyReader, ESC } from "./kitty";
const tty = new TtyReader();
process.stdout.write(gfx({ a: "q", i: 31, s: 1, v: 1, f: 24, t: "d" }, "AAAA") + `${ESC}[c`);
const g = await tty.wait(/\x1b_Gi=31[^\x1b]*\x1b\\/, 1500);
const da = await tty.wait(/\x1b\[\?[\d;]*c/, 1500);
writeFileSync(process.argv[2], JSON.stringify({ graphicsResponse: g ? g[0].replace(/\x1b/g, "ESC") : null, deviceAttributesResponse: !!da }));
tty.close();
process.exit(0);
