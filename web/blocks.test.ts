import { describe, expect, test } from "bun:test";
import { splitBlocks } from "./blocks";

const kinds = (text: string, streaming: boolean) => splitBlocks(text, streaming).map((b) => b.kind);

describe("発言をブロックに分ける", () => {
  test("段落や見出しは、ブロックごとに分かれる(変わったブロックだけ描き直せるように)", () => {
    const blocks = splitBlocks("## 見出し\n\n本文です。\n\n- a\n- b\n", false);

    expect(blocks.map((b) => b.kind)).toEqual(["markdown", "markdown", "markdown"]);
    expect(blocks[0].raw.trim()).toBe("## 見出し");
  });

  test("閉じたmermaidのコードブロックは、図として描けるブロックになる", () => {
    const blocks = splitBlocks("前\n\n```mermaid\nsequenceDiagram\n  A->>B: hi\n```\n\n後", true);

    expect(blocks.map((b) => b.kind)).toEqual(["markdown", "mermaid", "markdown"]);
    expect(blocks[1]).toMatchObject({ code: "sequenceDiagram\n  A->>B: hi", complete: true });
  });

  test("書きかけ(まだ閉じていない)のmermaidは、未完成として扱う", () => {
    const blocks = splitBlocks("```mermaid\nsequenceDiagram\n  A->>B: h", true);

    expect(blocks[0]).toMatchObject({ kind: "mermaid", complete: false });
  });

  test("応答が終わっていれば、閉じていないmermaidも完成として扱う", () => {
    const blocks = splitBlocks("```mermaid\nflowchart LR\n  A-->B", false);

    expect(blocks[0]).toMatchObject({ kind: "mermaid", complete: true });
  });

  test("mermaid以外のコードブロックは通常のブロックのまま", () => {
    expect(kinds("```ts\nconst a = 1;\n```", false)).toEqual(["markdown"]);
  });

  test("空の発言はブロックを持たない", () => {
    expect(splitBlocks("", true)).toEqual([]);
  });
});
