// Neovimから届いた配色を、ページのCSSと図(mermaid)の設定に直す。

export type Palette = {
  dark: boolean;
  bg: string; fg: string; dim: string; card: string; line: string; border: string; user: string;
  accent: string; heading: string; ok: string; err: string; warn: string;
  syn_keyword: string; syn_string: string; syn_comment: string; syn_func: string;
  syn_number: string; syn_attr: string; syn_type: string;
};

const HEX = /^#[0-9a-f]{6}$/i;

export function cssVariables(palette: Palette): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const [key, value] of Object.entries(palette)) {
    if (typeof value === "string" && HEX.test(value)) vars["--" + key.replace(/_/g, "-")] = value;
  }
  return vars;
}

type MermaidConfig = { theme: "dark" | "base"; themeVariables?: Record<string, string | boolean> };

export function mermaidConfig(palette: Palette | null): MermaidConfig {
  if (!palette) return { theme: "dark" };
  const p = palette;
  return {
    theme: "base",
    themeVariables: {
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
