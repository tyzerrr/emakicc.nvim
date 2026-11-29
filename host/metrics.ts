// 「Claude Code の出力にかかった時間」と「webpane が画面に出すのにかかった時間」を分けて記録する。
// 時刻はすべてミリ秒。純粋なロジックだけを置く。

// visual: 画面の見た目が変わる更新かどうか(未指定は変わるものとして扱う)
export type Update = { recvAt: number; evalAt?: number; shownAt?: number; visual?: boolean };

export type Turn = {
  promptAt: number;
  firstEventAt?: number;
  firstTextAt?: number;
  resultAt?: number;
  // Claude Code 自身が報告する値(最初の文字までの時間と、APIを待った合計)
  reported?: { ttftMs?: number; apiMs?: number };
  updates: Update[];
};

// frameReceivedAt に撮られたコマが端末に出た。それより前にページへの反映が終わっていた更新は、このコマに写っている。
export function markShown(updates: Update[], frameReceivedAt: number, now: number) {
  for (const u of updates) {
    if (u.shownAt === undefined && u.evalAt !== undefined && u.evalAt <= frameReceivedAt) u.shownAt = now;
  }
}

function stats(xs: number[]) {
  if (!xs.length) return { n: 0, p50: null, p95: null, max: null };
  const s = [...xs].sort((a, b) => a - b);
  const q = (p: number) => Math.round(s[Math.min(s.length - 1, Math.floor(p * s.length))] * 10) / 10;
  return { n: s.length, p50: q(0.5), p95: q(0.95), max: q(1) };
}

const diff = (a?: number, b?: number) => (a === undefined || b === undefined ? null : Math.round(a - b));

export function summarize(turn: Turn) {
  const shown = turn.updates.filter((u) => u.shownAt !== undefined);
  // 最初の文字は、その直前から溜めていた更新に含まれて届くことがある
  const firstText = turn.firstTextAt === undefined ? undefined : shown.find((u) => (u.evalAt ?? u.recvAt) >= turn.firstTextAt!);
  const lastShown = shown.length ? Math.max(...shown.map((u) => u.shownAt!)) : undefined;
  const afterResult = diff(lastShown, turn.resultAt);
  const visual = shown.filter((u) => u.visual !== false);
  return {
    claude: {
      firstTextMs: diff(turn.firstTextAt, turn.promptAt),
      totalMs: diff(turn.resultAt, turn.promptAt),
      reportedTtftMs: turn.reported?.ttftMs ?? null,
      reportedApiMs: turn.reported?.apiMs ?? null,
    },
    webpane: {
      firstTextMs: firstText ? diff(firstText.shownAt, firstText.recvAt) : null,
      afterResultMs: afterResult === null ? null : Math.max(0, afterResult),
      updates: turn.updates.length,
      notShown: turn.updates.length - shown.length,
      lagMs: stats(visual.map((u) => u.shownAt! - u.recvAt)),
      pageUpdateMs: stats(visual.map((u) => u.evalAt! - u.recvAt)),
      captureAndShowMs: stats(visual.map((u) => u.shownAt! - u.evalAt!)),
    },
  };
}
