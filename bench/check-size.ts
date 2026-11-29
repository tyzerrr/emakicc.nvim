// 届くコマの実際の画素数を確かめる（倍率の指定が効いているかの確認）。
import { join } from "node:path";
import { writeFileSync } from "node:fs";
import { CdpHost } from "../host/cdp";
const [w, h, dpr] = [Number(process.argv[2]), Number(process.argv[3]), Number(process.argv[4])];
const host = new CdpHost();
await host.start({ url: "file://" + join(import.meta.dir, "page/index.html"), width: w, height: h, dpr });
let got: Buffer | null = null;
host.onFrame = (f) => { got ??= f.data; };
await host.startScreencast("png");
await host.eval("emakicc.ready", true);
await host.eval("emakicc.scrollTo(300)");
await new Promise((r) => setTimeout(r, 800));
if (got) { const b = got as Buffer; console.log("frame", b.readUInt32BE(16), "x", b.readUInt32BE(20), "bytes", b.length); writeFileSync(process.argv[5] ?? "/dev/null", b); }
const shot = await host.send("Page.captureScreenshot", { format: "png", optimizeForSpeed: true });
const sb = Buffer.from(shot.data, "base64"); console.log("screenshot", sb.readUInt32BE(16), "x", sb.readUInt32BE(20));
await host.stop();
