// 図の拡大表示の計算。画面にも要素にも依存しない純粋なロジックだけを置く。

// scale: 拡大率 / x, y: 図の左上が、表示領域の左上からどれだけ離れているか(px)
export type View = { scale: number; x: number; y: number };
export type Size = { w: number; h: number };

export function fit(content: Size, stage: Size, padding = 24): View {
  const scale = Math.min((stage.w - 2 * padding) / content.w, (stage.h - 2 * padding) / content.h);
  return { scale, x: (stage.w - content.w * scale) / 2, y: (stage.h - content.h * scale) / 2 };
}

// 等倍(1)が、会話の中に描かれるときの本来の大きさ。その3倍を超えると線と余白ばかりになり、図を見失う。
const MAX_SCALE = 3;

export function zoomLimits(content: Size, stage: Size): { min: number; max: number } {
  const fitted = fit(content, stage).scale;
  return { min: fitted * 0.5, max: Math.max(MAX_SCALE, fitted) };
}

// スクロールの量(上が負)を拡大率の変化に直す。トラックパッドは慣性で大量に送ってくるので、1回の変化に上限を付ける。
export function wheelZoomFactor(amount: number): number {
  return Math.min(2, Math.max(0.5, Math.exp(-amount)));
}

// 今見えている範囲を、図全体に対する割合(0〜1)で返す
export function visibleRect(v: View, content: Size, stage: Size): { x: number; y: number; w: number; h: number } {
  const clamp = (n: number) => Math.min(1, Math.max(0, n));
  const left = clamp(-v.x / (content.w * v.scale)), top = clamp(-v.y / (content.h * v.scale));
  const right = clamp((stage.w - v.x) / (content.w * v.scale)), bottom = clamp((stage.h - v.y) / (content.h * v.scale));
  return { x: left, y: top, w: right - left, h: bottom - top };
}

// 図の中の位置(割合 fx, fy)が、表示領域の中央に来るようにする
export function centerOn(v: View, content: Size, stage: Size, fx: number, fy: number): View {
  return { scale: v.scale, x: stage.w / 2 - fx * content.w * v.scale, y: stage.h / 2 - fy * content.h * v.scale };
}

// (px, py) にある図の点を動かさずに拡大縮小する
export function zoomAt(v: View, factor: number, px: number, py: number, limits: { min: number; max: number }): View {
  const scale = Math.min(limits.max, Math.max(limits.min, v.scale * factor));
  if (scale === v.scale) return v;
  const k = scale / v.scale;
  return { scale, x: px - (px - v.x) * k, y: py - (py - v.y) * k };
}

// 図を見失わないよう、少なくとも margin ぶんは表示領域に残す
export function pan(v: View, dx: number, dy: number, content: Size, stage: Size, margin = 48): View {
  const clamp = (value: number, size: number, limit: number) => Math.min(limit - margin, Math.max(margin - size, value));
  return {
    scale: v.scale,
    x: clamp(v.x + dx, content.w * v.scale, stage.w),
    y: clamp(v.y + dy, content.h * v.scale, stage.h),
  };
}
