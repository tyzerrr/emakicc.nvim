import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CLEAN, killStrays, startHost, type Host } from "./harness";

afterAll(killStrays);

describe("Claude が書き換えたファイルの知らせ", () => {
  let h: Host;
  beforeAll(async () => { h = await startHost(); await h.open(); });
  afterAll(async () => { expect(await h.stop()).toEqual(CLEAN); });

  const after = (from: number) => h.messages.slice(from);

  test("ツールの結果が届くたびに、応答の途中でも Neovim に知らせる(Bash で書き換えることもあるので、ツールの種類は問わない)", async () => {
    const tab = await h.tab();
    const from = h.messages.length;
    h.send({ type: "prompt", tab, text: "scenario:edit-file" });

    await h.until(() => after(from).some((m) => m.type === "files" && m.tab === tab), "書き換えの知らせ");
    // ファイルはディスクに書かれていて、応答はまだ続いている
    expect(readFileSync(join(h.cwd, "edited.txt"), "utf8")).toBe("claude wrote this\n");
    const i = after(from).findIndex((m) => m.type === "files");
    expect(after(from).slice(0, i).some((m) => m.type === "state" && m.busy === false)).toBe(false);

    await h.until(() => after(from).some((m) => m.type === "state" && m.tab === tab && m.busy === false), "応答の完了");
    expect(after(from).filter((m) => m.type === "files")).toEqual([{ type: "files", tab }]);
  });

  test("ツールを使わない応答では知らせない", async () => {
    const tab = await h.tab();
    const from = h.messages.length;
    await h.ask(tab, "こんにちは");

    expect(after(from).some((m) => m.type === "files")).toBe(false);
  });

  test("許可されなかったツールでも知らせる(断られる前に別のツールが書き換えていることがある)", async () => {
    const tab = await h.tab();
    const from = h.messages.length;
    h.send({ type: "prompt", tab, text: "scenario:ask-write" });
    await h.until(() => after(from).some((m) => m.type === "permission" && m.count === 1), "許可待ち");
    h.send({ type: "permission", tab, decision: "deny" });

    await h.until(() => after(from).some((m) => m.type === "state" && m.tab === tab && m.busy === false), "応答の完了");
    expect(after(from).filter((m) => m.type === "files")).toEqual([{ type: "files", tab }]);
    expect(existsSync(join(h.cwd, "a.txt"))).toBe(false);
  });
});
