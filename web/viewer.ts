// 図の拡大表示の計算。画面にも要素にも依存しない純粋なロジックだけを置く。

// scale: 拡大率 / x, y: 図の左上が、表示領域の左上からどれだけ離れているか(px)
export type View = { scale: number; x: number; y: number };
export type Size = { w: number; h: number };

export function fit(content: Size, stage: Size, padding = 24): View {
  const scale = Math.min((stage.w - 2 * padding) / content.w, (stage.h - 2 * padding) / content.h);
  return { scale, x: (stage.w - content.w * scale) / 2, y: (stage.h - content.h * scale) / 2 };
}

export function zoomLimits(content: Size, stage: Size): { min: number; max: number } {
  const fitted = fit(content, stage).scale;
  return { min: fitted * 0.5, max: Math.max(fitted * 12, 4) };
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
