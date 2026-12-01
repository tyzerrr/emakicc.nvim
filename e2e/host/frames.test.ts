import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { decodePng, isPng } from "../png";
import { CLEAN, killStrays, startHost } from "./harness";

afterAll(killStrays);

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
    // 本番では5秒待つ。テストでは待つ時間だけを短くして、同じ流れを確かめる。
    const h = await startHost({ env: { EMAKICC_UNREAD_GRACE_MS: "600" } });
    await h.open();
    const tab = await h.tab();
    await h.settledFrame();
    // 端末が読まなかったコマを再現する: ホストが書いたファイルを消さずに「表示した」とだけ返す
    const stale = h.frames[h.frames.length - 1];
    writeFileSync(stale.path, stale.data);

    await h.sleep(800);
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
    const recent = h.frames[h.frames.length - 1];
    writeFileSync(recent.path, recent.data);

    await h.ask(tab, "すぐ次のコマを出す");
    await h.settledFrame();

    expect(existsSync(recent.path)).toBe(true);
    expect(await h.stop()).toEqual(CLEAN);
  });
});
