// 発言(markdown)を、描画の単位になるブロックに分ける。
// 応答が流れている間は末尾のブロックしか変わらないので、ブロック単位で描き直しを最小にする。
import { marked, type Token } from "marked";

export type Block =
  | { kind: "markdown"; raw: string; token: Token }
  | { kind: "mermaid"; raw: string; code: string; complete: boolean };

export type Blocks = Block[] & { links?: Record<string, unknown> };

export function splitBlocks(text: string, streaming: boolean): Blocks {
  const tokens = marked.lexer(text);
  const blocks: Blocks = [];
  blocks.links = (tokens as any).links;
  tokens.forEach((token, i) => {
    if (token.type === "space") return;
    if (token.type === "code" && token.lang === "mermaid") {
      // 流れている途中の末尾のブロックは、閉じる```が届くまで書きかけ
      const closed = /```\s*$/.test(token.raw.trimEnd()) && token.raw.trimEnd().length > "```mermaid".length;
      const last = i === tokens.length - 1;
      blocks.push({ kind: "mermaid", raw: token.raw, code: token.text, complete: closed || !streaming || !last });
      return;
    }
    blocks.push({ kind: "markdown", raw: token.raw, token });
  });
  return blocks;
}
