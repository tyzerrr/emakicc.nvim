// 会話の中の検索。ページの文字を探し、一致した位置を順に巡る。
export type Match = { node: number; start: number; end: number };

// 大文字を含むときだけ大文字と小文字を区別する(Vim の smartcase と同じ)
export function findMatches(texts: string[], query: string): Match[] {
  if (!query) return [];
  const sensitive = query !== query.toLowerCase();
  const q = sensitive ? query : query.toLowerCase();
  const out: Match[] = [];
  texts.forEach((raw, node) => {
    const text = sensitive ? raw : raw.toLowerCase();
    for (let i = text.indexOf(q); i >= 0; i = text.indexOf(q, i + q.length)) out.push({ node, start: i, end: i + q.length });
  });
  return out;
}

// tops: 一致した位置のページ上の高さ(上から順)。from: 今見ている位置。
// 最初の一致は、今見ている位置から下で最初のもの。端まで行ったら反対の端から続ける。
export function firstIndex(tops: number[], from: number): number {
  if (!tops.length) return -1;
  const i = tops.findIndex((t) => t >= from);
  return i < 0 ? 0 : i;
}

export function step(count: number, current: number, dir: 1 | -1): number {
  if (count === 0) return -1;
  return (current + dir + count) % count;
}
