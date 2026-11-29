// 画面の取り出し方に依らない計測手順。host が「操作する」「次のコマを待つ」を提供すれば同じ項目を測れる。
import { stats } from "./kitty";

export type Driver = {
  eval(expr: string, awaitPromise?: boolean): Promise<any>;
  // 以降に届いたコマを数える／待つためのフック
  onFrame(cb: (bytes: number) => void): void;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function measure(d: Driver) {
  let frames = 0, bytes = 0;
  let waiter: (() => void) | null = null;
  d.onFrame((n) => { frames++; bytes += n; const w = waiter; waiter = null; w?.(); });
  const nextFrame = (timeout = 1000) => new Promise<boolean>((resolve) => {
    const t = setTimeout(() => { waiter = null; resolve(false); }, timeout);
    waiter = () => { clearTimeout(t); resolve(true); };
  });

  await d.eval("emakicc.ready", true);
  await d.eval("emakicc.scrollTo(0)");
  await sleep(500);
  const out: any = {};

  // 1) 1 回のスクロール操作から、その結果のコマが届くまで
  const lat: number[] = [];
  let missed = 0;
  const max = await d.eval("emakicc.maxScroll()");
  let y = 0, dir = 1;
  for (let i = 0; i < 120; i++) {
    y += dir * 57;
    if (y > max - 100 || y < 0) { dir = -dir; y += dir * 114; }
    const wait = nextFrame();
    const t0 = performance.now();
    d.eval(`emakicc.scrollTo(${y})`);
    (await wait) ? lat.push(performance.now() - t0) : missed++;
    await sleep(20 + (i % 5) * 7);
  }
  out.scrollStepMs = { ...stats(lat), missed };

  // 2) 押しっぱなしのスクロール（16ms ごとに操作）で、1 秒あたり何コマ届くか
  await d.eval("emakicc.scrollTo(0)"); await sleep(300);
  frames = 0; bytes = 0;
  const t0 = performance.now();
  y = 0;
  while (performance.now() - t0 < 3000) { y = (y + 24) % (max - 50); d.eval(`emakicc.scrollTo(${y})`); await sleep(16); }
  const el = (performance.now() - t0) / 1000;
  out.continuousScroll = { fps: +(frames / el).toFixed(1), avgFrameKB: +(bytes / Math.max(1, frames) / 1024).toFixed(0) };

  // 3) 応答が流れてくるとき（120 文字/秒）に、1 秒あたり何コマ届くか
  await sleep(300);
  frames = 0;
  const s0 = performance.now();
  const updates = await d.eval("emakicc.stream(120, 0)", true);
  const sel = (performance.now() - s0) / 1000;
  out.streaming = { seconds: +sel.toFixed(1), pageUpdates: updates, fps: +(frames / sel).toFixed(1) };

  // 4) 何も変わらないときにコマが届かないこと（無駄な仕事をしていないか）
  await sleep(500);
  frames = 0;
  await sleep(2000);
  out.idleFramesIn2s = frames;
  return out;
}
