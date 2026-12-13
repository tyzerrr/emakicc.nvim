import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CLEAN, killStrays, startHost, type Host } from "./harness";

afterAll(killStrays);

const FAKE_CODEX = resolve(import.meta.dir, "../fake-codex.ts");
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

describe("画像添付の送信とサムネイル表示", () => {
  let h: Host;
  let logDir: string;
  let codexLog: string;

  beforeAll(async () => {
    logDir = mkdtempSync(join(tmpdir(), "emakicc-img-e2e-"));
    codexLog = join(logDir, "codex.log");
    h = await startHost({
      chat: {
        providers: {
          codex: { cmd: "bun", args: [FAKE_CODEX] },
        },
      },
      env: { FAKE_CODEX_LOG: codexLog },
    });
    await h.open();
  });

  afterAll(async () => {
    expect(await h.stop()).toEqual(CLEAN);
    rmSync(logDir, { recursive: true, force: true });
  });

  test("Claude タブで明示添付と @画像メンションを送ると、サムネイル描画と base64 image ブロック送信が行われる", async () => {
    const pasted = join(h.cwd, "pasted.png");
    const mentioned = join(h.cwd, "mentioned.png");
    writeFileSync(pasted, TINY_PNG);
    writeFileSync(mentioned, TINY_PNG);

    const tab = await h.tab();
    const from = h.messages.length;
    h.send({ type: "prompt", tab, text: "崩れを直して @mentioned.png", images: [pasted] });
    await h.until(() => h.messages.slice(from).some((m) => m.type === "state" && m.tab === tab && m.busy === false), "応答完了");

    // fake-claude が 2 枚の PNG 画像ブロックを受信している
    const imgLog = h.claudeLog().find((e) => e.event === "prompt-images");
    expect(imgLog).toMatchObject({
      count: 2,
      mediaTypes: ["image/png", "image/png"],
      bytes: [TINY_PNG.length, TINY_PNG.length],
    });

    // 会話画面の .item.user に 2 枚のサムネイルが実際に読み込まれている
    let thumbs: { alt: string; ok: boolean }[] = [];
    await h.until(async () => {
      thumbs = await h.eval<{ alt: string; ok: boolean }[]>(
        `[...document.querySelectorAll(".conv:not([hidden]) .item.user .attachment img")].map(i => ({ alt: i.alt, ok: i.complete && i.naturalWidth === 1 }))`,
      );
      return thumbs.length === 2 && thumbs.every((t) => t.ok);
    }, "サムネイル画像の読み込み完了");
    expect(thumbs).toEqual([
      { alt: "pasted.png", ok: true },
      { alt: "mentioned.png", ok: true },
    ]);
  });

  test("Codex タブで画像を添付すると turn/start の input に localImage が含まれる", async () => {
    const shot = join(h.cwd, "codex-shot.png");
    writeFileSync(shot, TINY_PNG);

    const tab = await h.tab({ provider: "codex" });
    const from = h.messages.length;
    h.send({ type: "prompt", tab, text: "確認して", images: [shot] });
    await h.until(() => h.messages.slice(from).some((m) => m.type === "state" && m.tab === tab && m.busy === false), "Codex 応答完了");

    const entries = readFileSync(codexLog, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const start = entries.find((e) => e.event === "turn.start" && e.text === "確認して");
    expect(start?.input).toEqual([
      { type: "text", text: "確認して", text_elements: [] },
      { type: "localImage", path: shot },
    ]);
  });
});
