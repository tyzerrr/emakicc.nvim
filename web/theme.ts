// Neovimから届いた配色を、ページのCSSと図(mermaid)の設定に直す。

export type Palette = {
  dark: boolean;
  bg: string; fg: string; dim: string; card: string; line: string; border: string; user: string;
  accent: string; heading: string; ok: string; err: string; warn: string;
  syn_keyword: string; syn_string: string; syn_comment: string; syn_func: string;
  syn_number: string; syn_attr: string; syn_type: string;
};

const HEX = /^#[0-9a-f]{6}$/i;

// 配色が届くまでの色。index.html の :root に書いた既定の色と同じ。
export const DEFAULT_PALETTE: Palette = {
  dark: true,
  bg: "#181616", fg: "#c5c9c5", dim: "#7a8382", card: "#201d1d", line: "#2d2a2a", border: "#45413f", user: "#282727",
  accent: "#8ba4b0", heading: "#e6e9e6", ok: "#87a987", err: "#c4746e", warn: "#e6c384",
  syn_keyword: "#8992a7", syn_string: "#87a987", syn_comment: "#737c73", syn_func: "#8ba4b0",
  syn_number: "#a292a3", syn_attr: "#c4b28a", syn_type: "#8ea4a2",
};

// 届いた配色を今の配色に重ねる。色として読めない値は取り込まない(mermaid は読めない色を渡すと例外を投げる)。
// 表でないものが届いたら null を返す。
export function mergePalette(current: Palette, input: unknown): Palette | null {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return null;
  const next: Palette = { ...current };
  for (const [key, value] of Object.entries(input)) {
    if (!(key in current)) continue;
    if (key === "dark") { if (typeof value === "boolean") next.dark = value; }
    else if (typeof value === "string" && HEX.test(value)) (next as any)[key] = value.toLowerCase();
  }
  return next;
}

export function cssVariables(palette: Palette): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const [key, value] of Object.entries(palette)) {
    if (typeof value === "string" && HEX.test(value)) vars["--" + key.replace(/_/g, "-")] = value;
  }
  return vars;
}

type MermaidConfig = { theme: "dark" | "base"; fontSize?: number; themeVariables?: Record<string, string | boolean> };

export function mermaidConfig(palette: Palette | null, zoom = 1): MermaidConfig {
  const scale = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  const fontVars: Record<string, string> = scale !== 1 ? { fontSize: `${Math.round(16 * scale)}px` } : {};
  if (!palette) {
    return scale !== 1
      ? { theme: "dark", fontSize: Math.round(16 * scale), themeVariables: fontVars }
      : { theme: "dark" };
  }
  const p = palette;
  return {
    theme: "base",
    ...(scale !== 1 ? { fontSize: Math.round(16 * scale) } : {}),
    themeVariables: {
      ...fontVars,
      darkMode: p.dark,
      background: p.bg,
      primaryColor: p.card,
      primaryTextColor: p.fg,
      primaryBorderColor: p.accent,
      secondaryColor: p.user,
      secondaryTextColor: p.fg,
      secondaryBorderColor: p.border,
      tertiaryColor: p.bg,
      tertiaryTextColor: p.fg,
      tertiaryBorderColor: p.line,
      lineColor: p.dim,
      textColor: p.fg,
      titleColor: p.heading,
      mainBkg: p.card,
      nodeBorder: p.accent,
      clusterBkg: p.bg,
      clusterBorder: p.border,
      edgeLabelBackground: p.bg,
      actorBkg: p.card,
      actorBorder: p.accent,
      actorTextColor: p.fg,
      actorLineColor: p.dim,
      signalColor: p.fg,
      signalTextColor: p.fg,
      labelBoxBkgColor: p.card,
      labelBoxBorderColor: p.accent,
      labelTextColor: p.fg,
      loopTextColor: p.fg,
      noteBkgColor: p.user,
      noteTextColor: p.fg,
      noteBorderColor: p.warn,
      activationBkgColor: p.line,
      activationBorderColor: p.accent,
      sequenceNumberColor: p.bg,
    },
  };
}
