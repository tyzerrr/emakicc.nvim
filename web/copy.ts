// 会話の文章をNeovimのレジスタへ取り出すための、画面に依存しない部分。
import type { Item } from "../host/conversation";

// 最後の質問より後の、Claudeの文章をつなげたもの(markdownのまま)。ツールの表示は含めない。
export function lastResponse(items: Item[]): string | null {
  let from = items.length;
  while (from > 0 && items[from - 1].kind !== "user") from--;
  const texts = items.slice(from).flatMap((i) => (i.kind === "text" && i.text ? [i.text.replace(/\n+$/, "")] : []));
  return texts.length ? texts.join("\n\n") : null;
}

// 描画されたコードの文字列から、ブロックの終わりの改行だけを落とす(貼り付けたときに余計な空行を出さないため)
export function codeText(raw: string): string {
  return raw.replace(/\n+$/, "");
}
