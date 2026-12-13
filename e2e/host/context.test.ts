import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CLEAN, killStrays, startHost, type Host } from "./harness";

afterAll(killStrays);

const FAKE_CODEX = resolve(import.meta.dir, "../fake-codex.ts");

describe("コンテキストメンションの分離送信", () => {
  let h: Host;
  let logDir: string;
  let codexLog: string;

  beforeAll(async () => {
    logDir = mkdtempSync(join(tmpdir(), "emakicc-ctx-e2e-"));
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

  test("Claude タブで context 付き質問を送ると、吹き出しは短い元の文のまま、エージェントへ展開コンテキストが渡る", async () => {
    const tab = await h.tab();
    const from = h.messages.length;
    const ctx = "<git_diff>\n+const answer = 42;\n</git_diff>";
    h.send({ type: "prompt", tab, text: "@diff この変更をレビューして", context: ctx });
    await h.until(() => h.messages.slice(from).some((m) => m.type === "state" && m.tab === tab && m.busy === false), "応答完了");

    // 会話欄のユーザー発言には元の短いテキストだけが表示される
    const bubble = await h.eval<string>(`document.querySelector(".conv:not([hidden]) .item.user")?.textContent ?? ""`);
    expect(bubble).toBe("@diff この変更をレビューして");

    // fake-claude へは展開された <git_diff> が添えて渡されている
    const promptLog = h.claudeLog().find((e) => e.event === "prompt" && String(e.text).includes("@diff"));
    expect(promptLog?.text).toBe(`@diff この変更をレビューして\n\n${ctx}`);
  });

  test("Codex タブでも context が turn/start のテキストへ添えて渡される", async () => {
    const tab = await h.tab({ provider: "codex" });
    const from = h.messages.length;
    const ctx = "<diagnostics>\nsrc/app.ts:1:1 [ERROR] missing\n</diagnostics>";
    h.send({ type: "prompt", tab, text: "@diagnostics 直して", context: ctx });
    await h.until(() => h.messages.slice(from).some((m) => m.type === "state" && m.tab === tab && m.busy === false), "Codex 応答完了");

    const entries = readFileSync(codexLog, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const start = entries.find((e) => e.event === "turn.start" && String(e.text).includes("@diagnostics"));
    expect(start?.text).toBe(`@diagnostics 直して\n\n${ctx}`);
  });
});
