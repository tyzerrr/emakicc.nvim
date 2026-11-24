// 方式 1 の計測。使い方: bun bench/bench-cdp.ts <幅> <高さ> <倍率>
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { CdpHost } from "../host/cdp";
import { measure } from "./measure";

const [w, h, dpr] = [Number(process.argv[2] ?? 448), Number(process.argv[3] ?? 986), Number(process.argv[4] ?? 1)];
const url = "file://" + join(import.meta.dir, "page/index.html");
const result: any = { method: "cdp", css: { w, h, dpr }, pixels: { w: w * dpr, h: h * dpr, megapixels: +((w * dpr * h * dpr) / 1e6).toFixed(2) } };

for (const format of ["png", "jpeg"] as const) {
  const host = new CdpHost();
  await host.start({ url, width: w, height: h, dpr });
  let cb: (n: number) => void = () => {};
  host.onFrame = (f) => cb(f.data.length);
  await host.startScreencast(format);
  result[format] = await measure({ eval: (e, a) => host.eval(e, a), onFrame: (c) => (cb = c) });
  await host.stop();
}
mkdirSync("bench/results", { recursive: true });
writeFileSync(`bench/results/cdp-${w * dpr}x${h * dpr}.json`, JSON.stringify(result, null, 2));
console.log(JSON.stringify(result));
