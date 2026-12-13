import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractImageMentions, formatClaudeUserContent, loadImageAttachments } from "./images";
import { buildCodexTurnInput } from "./providers/codex";

// 最小の 1x1 透過 PNG
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

describe("画像添付の抽出と読み込み", () => {
  test("@メンションから画像ファイルパスだけを抽出し、メールアドレスや通常ファイルは除外する", () => {
    const found = extractImageMentions(
      "@shot.png を確認して。docs の @docs/ui-bug.webp と user@example.png と @src/app.ts もある",
    );
    expect(found).toEqual(["shot.png", "docs/ui-bug.webp"]);
  });

  test("明示パスと @メンション画像を重複排除して読み込み、refs からは base64 を省く", () => {
    const dir = mkdtempSync(join(tmpdir(), "emakicc-img-test-"));
    try {
      const a = join(dir, "a.png");
      const b = join(dir, "b.jpg");
      writeFileSync(a, TINY_PNG);
      writeFileSync(b, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));

      const res = loadImageAttachments(dir, [a, "missing.png"], "確認 @a.png @b.jpg @notfound.png");
      expect(res.attachments).toHaveLength(2);
      expect(res.attachments[0]).toEqual({
        path: a,
        mediaType: "image/png",
        name: "a.png",
        data: TINY_PNG.toString("base64"),
      });
      expect(res.attachments[1].mediaType).toBe("image/jpeg");
      expect(res.refs).toEqual([
        { path: a, mediaType: "image/png", name: "a.png" },
        { path: b, mediaType: "image/jpeg", name: "b.jpg" },
      ]);
      expect((res.refs[0] as any).data).toBeUndefined();
      // 明示添付の欠損だけ警告し、テキスト中の存在しない @notfound.png は黙って無視する
      expect(res.warnings).toHaveLength(1);
      expect(res.warnings[0]).toContain("missing.png");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Claude 向けコンテンツ形式へ正しく変換する", () => {
    expect(formatClaudeUserContent("こんにちは", [])).toBe("こんにちは");
    const blocks = formatClaudeUserContent("直して", [
      { path: "/tmp/a.png", mediaType: "image/png", name: "a.png", data: "AAAA" },
    ]);
    expect(blocks).toEqual([
      { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
      { type: "text", text: "直して" },
    ]);
  });

  test("Codex 向け turn/start 入力に localImage を含める", () => {
    const inputs = buildCodexTurnInput("この画面を直して", [], [
      { path: "/tmp/a.png", mediaType: "image/png", name: "a.png", data: "AAAA" },
    ]);
    expect(inputs).toEqual([
      { type: "text", text: "この画面を直して", text_elements: [] },
      { type: "localImage", path: "/tmp/a.png" },
    ]);
  });
});
