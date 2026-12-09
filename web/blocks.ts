// 発言(markdown)を、描画の単位になるブロックに分ける。
// 応答が流れている間は末尾のブロックしか変わらないので、ブロック単位で描き直しを最小にする。
import { type Token } from "marked";
import { markdown } from "./markdown";

export type Block =
  | { kind: "markdown"; raw: string; token: Token }
  // drawable: 書きかけの間に、途中経過として描ける部分(書き終わった行まで)。描けるものがなければnull
  | { kind: "mermaid"; raw: string; code: string; complete: boolean; drawable: string | null };

export type Blocks = Block[] & { links?: Record<string, unknown> };

// 最後の行は途中で切れているかもしれないので捨てる。図の種類の行だけでは何も描けない。
function drawablePart(raw: string): string | null {
  const lines = raw.split("\n").slice(1, -1);
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  return lines.length >= 2 ? lines.join("\n") : null;
}

export function splitBlocks(text: string, streaming: boolean): Blocks {
  const tokens = markdown.lexer(text);
  const blocks: Blocks = [];
  blocks.links = (tokens as any).links;
  tokens.forEach((token, i) => {
    if (token.type === "space") return;
    if (token.type === "code" && token.lang === "mermaid") {
      // 流れている途中の末尾のブロックは、閉じる```が届くまで書きかけ
      const closed = /```\s*$/.test(token.raw.trimEnd()) && token.raw.trimEnd().length > "```mermaid".length;
      const last = i === tokens.length - 1;
      const complete = closed || !streaming || !last;
      blocks.push({ kind: "mermaid", raw: token.raw, code: token.text, complete, drawable: complete ? token.text : drawablePart(token.raw) });
      return;
    }
    blocks.push({ kind: "markdown", raw: token.raw, token });
  });
  return blocks;
}
