import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { decodePng, isPng } from "../png";
import { CLEAN, killStrays, startHost, type Host } from "./harness";

afterAll(killStrays);

describe("スクロールとマウス", () => {
  let h: Host;
  let tab: string;
  beforeAll(async () => {
    h = await startHost();
    await h.open();
    tab = await h.tab();
    await h.ask(tab, "scenario:long");
    await h.eval(`document.addEventListener("click", (e) => { window.__clicks = [...(window.__clicks ?? []), [e.clientX, e.clientY, e.detail]]; }); 0`);
  });
  afterAll(async () => { expect(await h.stop()).toEqual(CLEAN); });

  const scrollY = () => h.eval<number>(`scrollY`);
  let key = 100;

  test("キーでのスクロールは、指定した量だけ動く", async () => {
    await h.eval(`emakicc.scrollTo(500)`);

    h.send({ type: "scroll", dy: 60, key: ++key });
    await h.until(async () => (await scrollY()) === 560, "下へ");
    h.send({ type: "scroll", dy: -200, key: ++key });
    await h.until(async () => (await scrollY()) === 360, "上へ");
  });

  test("先頭と末尾より先へは動かない", async () => {
    await h.eval(`emakicc.scrollTo(0)`);
    h.send({ type: "scroll", dy: -500, key: ++key });
    await h.sleep(100);
    expect(await scrollY()).toBe(0);

    h.send({ type: "scroll", dy: 1e7, key: ++key });
    await h.until(async () => (await scrollY()) > 0, "末尾へ");
    expect(await scrollY()).toBe(await h.eval(`emakicc.maxScroll()`));
  });

  test("操作の後に届くコマには、その操作の番号が付いている(操作から表示までの時間を測るため)", async () => {
    await h.eval(`emakicc.scrollTo(0)`);
    await h.settledFrame();
    const from = h.frames.length;
    const mine = ++key;

    h.send({ type: "scroll", dy: 300, key: mine });

    await h.until(() => h.frames.slice(from).some((f) => f.key === mine), "操作を反映したコマ");
  });

  test("ホイールは、会話を縦に動かす", async () => {
    await h.eval(`emakicc.scrollTo(500)`);

    h.send({ type: "wheel", dx: 0, dy: 51, x: 100, y: 100, ctrl: false, key: ++key });

    await h.until(async () => (await scrollY()) === 551, "ホイールでの移動");
  });

  test("Ctrl+ホイールは、拡大ビューアを開いていなければ何もしない", async () => {
    await h.eval(`emakicc.scrollTo(500)`);

    h.send({ type: "wheel", dx: 0, dy: 51, x: 100, y: 100, ctrl: true, key: ++key });
    h.send({ type: "wheel", dx: 0, dy: 1, x: 100, y: 100, ctrl: false, key: ++key });

    await h.until(async () => (await scrollY()) === 501, "Ctrlなしの分だけ動く");
  });

  test("クリックは、画像の中の位置のままページに届く", async () => {
    await h.eval(`window.__clicks = []; 0`);

    h.send({ type: "mouse", action: "mousePressed", x: 123, y: 456, count: 1 });
    h.send({ type: "mouse", action: "mouseReleased", x: 123, y: 456, count: 1 });

    await h.until(() => h.eval<number>(`window.__clicks.length`), "クリック");
    expect(await h.eval(`window.__clicks`)).toEqual([[123, 456, 1]]);
  });

  test("数字でない値が届いても、ページでスクリプトとして実行されない", async () => {
    h.send({ type: "scroll", dy: "0); window.__injected = 1; (0", key: ++key });
    h.send({ type: "wheel", dx: "0); window.__injected = 2; (0", dy: 0, x: 1, y: 1, ctrl: "true); window.__injected = 3; (0" as any, key: ++key });
    await h.sleep(150);

    expect(await h.eval(`String(window.__injected)`)).toBe("undefined");
    expect(await h.eval("1 + 1")).toBe(2);
  });

  test("ページでの実行に失敗したら、失敗の内容を返す", async () => {
    const value = await h.call({ type: "eval", expr: `(() => { throw new Error("わざと") })()` });

    expect(value.error).toContain("わざと");
  });
});

describe("高精細な画面でのマウス", () => {
  test("画像の画素での位置を、ページの見た目の位置に直して渡す", async () => {
    const h = await startHost({ width: 400, height: 500, dpr: 2 });
    await h.open();
    await h.eval(`document.addEventListener("click", (e) => { window.__click = [e.clientX, e.clientY]; }); 0`);

    h.send({ type: "mouse", action: "mousePressed", x: 300, y: 700, count: 1 });
    h.send({ type: "mouse", action: "mouseReleased", x: 300, y: 700, count: 1 });

    await h.until(() => h.eval(`!!window.__click`), "クリック");
    expect(await h.eval(`window.__click`)).toEqual([150, 350]);
    expect(await h.stop()).toEqual(CLEAN);
  });
});

describe("表示領域の大きさ", () => {
  let h: Host;
  beforeAll(async () => { h = await startHost(); await h.open(); });
  afterAll(async () => { expect(await h.stop()).toEqual(CLEAN); });

  const size = async () => { const image = await h.settledFrame(); return [image.width, image.height]; };
  // Chrome は描き直したときにしかコマを送らないので、負荷が高いと新しい大きさのコマは遅れて届く。
  // そのコマが届くまで待ってから、落ち着いた後もその大きさのままかを確かめる。
  const settlesAt = async (width: number, height: number) => {
    await h.until(() => { const f = h.frames.at(-1); if (!f) return false; const img = decodePng(f.data); return img.width === width && img.height === height; }, `${width}x${height} のコマ`, 15000);
    expect(await size()).toEqual([width, height]);
  };

  test("大きさを変えると、その大きさのコマが届く", async () => {
    h.send({ type: "resize", width: 350, height: 420, dpr: 1 });
    await h.until(() => h.eval(`innerWidth === 350 && innerHeight === 420`), "ページの大きさ");

    await settlesAt(350, 420);
  });

  test("何度も続けて変えても、最後の大きさで落ち着く", async () => {
    for (let i = 0; i < 12; i++) h.send({ type: "resize", width: 300 + i * 20, height: 400 + i * 10, dpr: 1 });
    await h.until(() => h.eval(`innerWidth === 520 && innerHeight === 510`), "ページの大きさ");

    await settlesAt(520, 510);
  });

  test("倍率の違う画面へ移っても、端末のマスに合う画素数のコマが届く", async () => {
    // 起動時は等倍。倍率2の画面で 300x400 の見た目 = 600x800 画素
    h.send({ type: "resize", width: 300, height: 400, dpr: 2 });

    await h.until(async () => { const [w, hh] = await size(); return w === 600 && hh === 800; }, "倍率2ぶんの画素数", 15000);
  });

  test("起動の途中で届いた大きさの変更も、取りこぼさない(起動時の大きさで上書きしない)", async () => {
    const late = await startHost({ width: 600, height: 800 });
    const opened = late.open();
    late.send({ type: "resize", width: 500, height: 700, dpr: 1 });
    await opened;

    await late.until(() => late.eval(`innerWidth === 500 && innerHeight === 700`), "後から届いた大きさ");
    await late.until(async () => { const image = await late.settledFrame(); return image.width === 500 && image.height === 700; }, "その大きさのコマ");
    expect(late.messages.filter((m) => m.type === "error")).toEqual([]);
    expect(await late.stop()).toEqual(CLEAN);
  });

  test("狭くしても、横にはみ出してスクロールが必要になることはない", async () => {
    const tab = await h.tab();
    await h.ask(tab, "scenario:markdown");
    await h.ask(tab, "scenario:code");
    await h.ask(tab, "scenario:table");
    await h.ask(tab, "scenario:wide");

    h.send({ type: "resize", width: 260, height: 600, dpr: 1 });
    await h.until(() => h.eval(`innerWidth === 260`), "ページの大きさ");

    expect(await h.eval(`document.documentElement.scrollWidth`)).toBe(260);
  });
});

describe("コマの送り出し", () => {
  test("何も変わらない間は、コマを送らない", async () => {
    const h = await startHost();
    await h.open();
    const tab = await h.tab();
    await h.ask(tab, "こんにちは");
    await h.settledFrame();
    const count = h.frames.length;

    await h.sleep(1200);

    expect(h.frames.length).toBe(count);
    expect(await h.stop()).toEqual(CLEAN);
  });

  test("表示し直しを頼まれたら、画面が変わっていなくても最新のコマを送り直す", async () => {
    const h = await startHost();
    await h.open();
    await h.settledFrame();
    const count = h.frames.length, last = h.frames[count - 1];

    h.send({ type: "refresh" });

    await h.until(() => h.frames.length === count + 1, "送り直したコマ");
    expect(h.frames[count].data.equals(last.data)).toBe(true);
    expect(h.frames[count].existed).toBe(true);
    expect(await h.stop()).toEqual(CLEAN);
  });

  test("端末が表示し終えるまで次のコマを送らず、終えたら最新の1枚だけを送る", async () => {
    const h = await startHost({ autoAck: false });
    await h.open();
    await h.until(() => h.frames.length === 1, "最初のコマ");
    const tab = `slow-terminal`;
    h.send({ type: "session.new", tab, sessionId: crypto.randomUUID() });
    h.send({ type: "session.select", tab });

    h.send({ type: "prompt", tab, text: "scenario:long" });
    await h.until(() => h.messages.some((m) => m.type === "state" && m.tab === tab && m.busy === false), "応答の完了");
    await h.sleep(300);

    // 画面は何十回も変わったが、端末が受け取っていないので1枚も足していない
    expect(h.frames.length).toBe(1);

    h.send({ type: "shown", seq: h.frames[0].seq });
    await h.until(() => h.frames.length === 2, "最新のコマ");
    await h.sleep(300);
    expect(h.frames.length).toBe(2);
    // 届いた1枚は、応答が終わった後の画面
    h.send({ type: "shown", seq: h.frames[1].seq });
    const path = join(h.tmp, "snapshot.png");
    expect(await h.call({ type: "snapshot", path })).toBe(true);
    expect(readFileSync(path).equals(h.frames[1].data)).toBe(true);
    expect(await h.stop()).toEqual(CLEAN);
  });

  test("最新のコマを画像ファイルに保存できる", async () => {
    const h = await startHost({ width: 320, height: 240 });
    await h.open();
    await h.settledFrame();
    const path = join(h.tmp, "shot.png");

    expect(await h.call({ type: "snapshot", path })).toBe(true);

    const data = readFileSync(path);
    expect(isPng(data)).toBe(true);
    expect([decodePng(data).width, decodePng(data).height]).toEqual([320, 240]);
    expect(await h.stop()).toEqual(CLEAN);
  });

  test("端末が読まなかったコマのファイルは、しばらく待ってから片付けて知らせる", async () => {
    const h = await startHost();
    await h.open();
    const tab = await h.tab();
    await h.settledFrame();
    // 端末が読まなかったコマを再現する: ホストが書いたファイルを消さずに「表示した」とだけ返す
    const { writeFileSync } = await import("node:fs");
    const stale = h.frames[h.frames.length - 1];
    writeFileSync(stale.path, stale.data);

    await h.sleep(5200);
    await h.ask(tab, "次のコマを出すための質問");
    await h.settledFrame();

    expect(existsSync(stale.path)).toBe(false);
    expect(h.messages.filter((m) => m.type === "unconsumed").map((m) => m.seq)).toContain(stale.seq);
    expect(await h.stop()).toEqual(CLEAN);
  }, 30000);

  test("端末の処理が遅れていても、読まれる前のコマのファイルは消さない", async () => {
    const h = await startHost();
    await h.open();
    const tab = await h.tab();
    await h.settledFrame();
    const { writeFileSync } = await import("node:fs");
    const recent = h.frames[h.frames.length - 1];
    writeFileSync(recent.path, recent.data);

    await h.ask(tab, "すぐ次のコマを出す");
    await h.settledFrame();

    expect(existsSync(recent.path)).toBe(true);
    expect(await h.stop()).toEqual(CLEAN);
  });
});
