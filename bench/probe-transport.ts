// Ghostty が画像を受け取る速さを、渡し方ごとに測る（Neovim も Chromium も介さない上限値の計測）。
// 使い方: Ghostty の中で `bun bench/probe-transport.ts <結果の JSON パス>`
import { dlopen, FFIType, ptr } from "bun:ffi";
import { writeFileSync, mkdirSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { gfx, b64, placeholderGrid, TtyReader, stats, ESC } from "./kitty";

const out = process.argv[2] ?? "bench/results/transport.json";
const FRAMES = 60;
const result: any = { startedAt: new Date().toISOString(), env: { TERM: process.env.TERM, TERM_PROGRAM: process.env.TERM_PROGRAM, ver: process.env.TERM_PROGRAM_VERSION } };
const save = () => { mkdirSync(dirname(out), { recursive: true }); writeFileSync(out, JSON.stringify(result, null, 2)); };

const shm = dlopen(join(import.meta.dir, "../native/libemakiccshm.dylib"), {
  emakicc_shm_write: { args: [FFIType.cstring, FFIType.ptr, FFIType.u64], returns: FFIType.i32 },
  emakicc_shm_unlink: { args: [FFIType.cstring], returns: FFIType.i32 },
}).symbols;
const cstr = (s: string) => Buffer.from(s + "\0");

function crc32(buf: Uint8Array): number { return Bun.hash.crc32(buf); }
function png(rgba: Uint8Array, w: number, h: number): Buffer {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) Buffer.from(rgba.buffer, rgba.byteOffset + y * w * 4, w * 4).copy(raw, y * (w * 4 + 1) + 1);
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td) >>> 0);
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw, { level: 1 })), chunk("IEND", Buffer.alloc(0))]);
}

// 会話画面に近い絵（暗い背景に、行ごとに色の違う「文字」の帯）。frame ごとに縦にずらしてスクロールを模す。
function makeFrame(w: number, h: number, shift: number): Uint8Array {
  const a = new Uint8Array(w * h * 4);
  const px = new Uint32Array(a.buffer);
  px.fill(0xff231a16);
  for (let y = 0; y < h; y++) {
    const line = Math.floor((y + shift) / 36);
    if ((y + shift) % 36 > 22) continue;
    const color = 0xff000000 | ((line * 2654435761) >>> 8);
    const len = 200 + ((line * 7919) % (w - 300));
    for (let x = 40; x < len; x++) if (((x * 31 + line * 17) % 11) > 3) px[y * w + x] = color;
  }
  return a;
}

async function main() {
  const tty = new TtyReader();
  const w = (s: string) => process.stdout.write(s);
  w(`${ESC}[2J${ESC}[H${ESC}[?25l`);

  w(`${ESC}[14t`);
  const m = await tty.wait(/\x1b\[4;(\d+);(\d+)t/);
  const cols = process.stdout.columns, rows = process.stdout.rows;
  if (!m) { result.error = "no pixel size response"; save(); process.exit(1); }
  const winH = +m[1], winW = +m[2];
  const cellW = winW / cols, cellH = winH / rows;
  const pc = Math.floor(cols / 2), pr = rows - 1;
  // Retina の広い分割ウィンドウを想定した大きさでも測れるよう、コマの画素数だけ拡大できるようにする
  const scale = Number(process.env.EMAKICC_SCALE ?? 1);
  const fw = Math.round(pc * cellW * scale), fh = Math.round(pr * cellH * scale);
  result.geometry = { cols, rows, winW, winH, cellW, cellH, paneCols: pc, paneRows: pr, frameW: fw, frameH: fh, megapixels: +(fw * fh / 1e6).toFixed(2) };
  save();

  const frames = Array.from({ length: 6 }, (_, i) => makeFrame(fw, fh, i * 12));
  const pngs = frames.map((f) => png(f, fw, fh));
  result.sizes = { rawBytes: frames[0].length, pngBytes: pngs[0].length };

  const ack = (id: number) => tty.wait(new RegExp(`\\x1b_Gi=${id}[^;]*;([^\\x1b]*)\\x1b\\\\`), 3000);

  // 1) 渡し方ごとの対応可否
  const dir = tmpdir();
  const qfile = join(dir, "emakicc-query.rgb"); writeFileSync(qfile, Buffer.from([1, 2, 3]));
  const qtmp = join(dir, "tty-graphics-protocol-emakicc-query.rgb"); writeFileSync(qtmp, Buffer.from([1, 2, 3]));
  const qshm = "/emakicc-query"; shm.emakicc_shm_unlink(cstr(qshm)); shm.emakicc_shm_write(cstr(qshm), ptr(Buffer.from([1, 2, 3])), 3);
  const caps: any = {};
  for (const [name, t, payload] of [["direct", "d", b64(Buffer.from([1, 2, 3]))], ["file", "f", b64(qfile)], ["tempfile", "t", b64(qtmp)], ["shm", "s", b64(qshm)]] as const) {
    w(gfx({ a: "q", i: 31, s: 1, v: 1, f: 24, t }, payload));
    const r = await ack(31);
    caps[name] = r ? r[1] : "timeout";
  }
  shm.emakicc_shm_unlink(cstr(qshm));
  result.capabilities = caps; save();

  const grid = (id: number) => placeholderGrid(id, 1, 1, pc, pr);
  w(grid(1));

  // 2) 1 コマ送ってから読み込み完了の応答が返るまでの時間
  type Mode = { name: string; prep: (i: number, id: number) => string; altIds?: boolean };
  const fpath = (i: number) => join(dir, `emakicc-frame-${i % 2}.bin`);
  let shmSeq = 0;
  const base = (id: number) => ({ a: "T", U: 1, i: id, c: pc, r: pr, q: 0 });
  const modes: Mode[] = [
    { name: "raw+file", prep: (i, id) => { writeFileSync(fpath(i), frames[i % 6]); return gfx({ ...base(id), f: 32, s: fw, v: fh, t: "f" }, b64(fpath(i))); } },
    { name: "raw+tempfile", prep: (i, id) => { const p = join(dir, `tty-graphics-protocol-emakicc-${i}.bin`); writeFileSync(p, frames[i % 6]); return gfx({ ...base(id), f: 32, s: fw, v: fh, t: "t" }, b64(p)); } },
    { name: "raw+shm", prep: (i, id) => { const n = `/emakicc-${process.pid}-${shmSeq++}`; const f = frames[i % 6]; const rc = shm.emakicc_shm_write(cstr(n), ptr(f), f.length); if (rc !== 0) throw new Error("shm " + rc); return gfx({ ...base(id), f: 32, s: fw, v: fh, t: "s" }, b64(n)); } },
    { name: "png+file", prep: (i, id) => { writeFileSync(fpath(i), pngs[i % 6]); return gfx({ ...base(id), f: 100, t: "f" }, b64(fpath(i))); } },
    { name: "raw+file+altIds", altIds: true, prep: (i, id) => { writeFileSync(fpath(i), frames[i % 6]); return gfx({ ...base(id), f: 32, s: fw, v: fh, t: "f" }, b64(fpath(i))) + grid(id); } },
    { name: "png+direct", prep: (i, id) => { const d = pngs[i % 6].toString("base64"); let s = ""; for (let o = 0; o < d.length; o += 4096) { const more = o + 4096 < d.length ? 1 : 0; s += gfx(o === 0 ? { ...base(id), f: 100, t: "d", m: more } : { m: more }, d.slice(o, o + 4096)); } return s; } },
  ];
  result.modes = {};
  for (const mode of modes) {
    const key = mode.name.split("+")[1];
    const cap = caps[key === "file" ? "file" : key];
    if (cap !== undefined && cap !== "OK") { result.modes[mode.name] = { skipped: cap }; continue; }
    const prep: number[] = [], rt: number[] = [], total: number[] = [];
    let errors = 0, firstErr = "";
    const t0 = performance.now();
    for (let i = 0; i < FRAMES; i++) {
      const id = mode.altIds ? 1 + (i % 2) : 1;
      const a = performance.now();
      let cmd: string;
      try { cmd = mode.prep(i, id); } catch (e: any) { errors++; firstErr ||= String(e); continue; }
      const b = performance.now();
      // 応答の対応付けに頼らないよう、直後に端末の状態問い合わせを送り、その返事が来た時点を「処理し終えた」とみなす
      w(cmd + `${ESC}[5n`);
      const r = await ack(id);
      const synced = await tty.wait(/\x1b\[0n/, 3000);
      const c = performance.now();
      if (!synced) { errors++; firstErr ||= "no sync"; break; }
      if (!r || r[1] !== "OK") { errors++; firstErr ||= r ? r[1] : "timeout"; if (!r) break; continue; }
      prep.push(b - a); rt.push(c - b); total.push(c - a);
    }
    const elapsed = performance.now() - t0;
    result.modes[mode.name] = total.length
      ? { prepareMs: stats(prep), ackMs: stats(rt), totalMs: stats(total), fps: +(total.length / (elapsed / 1000)).toFixed(1), errors, firstErr }
      : { errors, firstErr };
    save();
    if (mode.altIds) w(grid(1));
  }

  w(gfx({ a: "d", d: "A", q: 2 }) + `${ESC}[?25h${ESC}[2J${ESC}[H`);
  result.finishedAt = new Date().toISOString();
  save();
  tty.close();
  process.exit(0);
}
main().catch((e) => { result.error = String(e?.stack ?? e); save(); process.exit(1); });
