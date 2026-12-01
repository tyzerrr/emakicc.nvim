import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { hexToRgb } from "../png";
import { CLEAN, killStrays, startHost, type Host } from "./harness";

afterAll(killStrays);

const VISIBLE = ".conv:not([hidden])";
const rgb = (hex: string) => { const [r, g, b] = hexToRgb(hex); return `rgb(${r}, ${g}, ${b})`; };

const DARK = {
  dark: true, bg: "#222436", fg: "#c8d3f5", dim: "#636da6", card: "#2c2f41", line: "#393d51", border: "#4d5268", user: "#333649",
  accent: "#82aaff", heading: "#c099ff", ok: "#b3f6c0", err: "#c53b53", warn: "#ffc777",
  syn_keyword: "#86e1fc", syn_string: "#c3e88d", syn_comment: "#636da7", syn_func: "#82aafe", syn_number: "#ff966c", syn_attr: "#4fd6be", syn_type: "#65bcff",
};
const LIGHT = {
  dark: false, bg: "#e1e2e7", fg: "#3760bf", dim: "#848cb5", card: "#d7dae5", line: "#c9d0e1", border: "#b5c0dd", user: "#d0d5e3",
  accent: "#2e7de9", heading: "#9854f1", ok: "#005523", err: "#c64343", warn: "#8c6c3e",
  syn_keyword: "#007197", syn_string: "#587539", syn_comment: "#848cb6", syn_func: "#2e7dea", syn_number: "#b15c00", syn_attr: "#387068", syn_type: "#188092",
};

describe("配色", () => {
  let h: Host;
  beforeAll(async () => { h = await startHost({ theme: DARK }); await h.open(); });
  afterAll(async () => { expect(await h.stop()).toEqual(CLEAN); });

  const style = (selector: string, property: string) =>
    h.eval<string>(`getComputedStyle(document.querySelector(${JSON.stringify(selector)}))[${JSON.stringify(property)}]`);
  const setTheme = async (theme: Record<string, unknown>) => {
    h.send({ type: "theme", theme });
    await h.until(async () => typeof theme.bg !== "string" || !/^#[0-9a-f]{6}$/i.test(theme.bg) || (await style("html", "backgroundColor")) === rgb(theme.bg), "配色の反映");
    await h.until(() => h.eval(`document.querySelectorAll(".diagram.pending").length === 0`), "図の描き直し");
  };
  // 図の中の四角(参加者や箱)と文字の色
  const diagramColors = (root = VISIBLE) => h.eval<{ box: string; text: string }>(`(() => {
    const svg = document.querySelector(${JSON.stringify(root)} + " .diagram svg");
    const box = svg.querySelector("rect.actor, .node rect");
    // シーケンス図の文字の色は tspan に、フローチャートの文字の色はラベルの color に付く
    const actor = svg.querySelector("text.actor > tspan");
    return { box: getComputedStyle(box).fill, text: actor ? getComputedStyle(actor).fill : getComputedStyle(svg.querySelector(".nodeLabel")).color };
  })()`);

  test("背景・文字・質問の吹き出し・補助の文字が、渡した配色になる", async () => {
    await setTheme(DARK);
    const tab = await h.tab();
    await h.ask(tab, "scenario:markdown");

    expect(await style("html", "backgroundColor")).toBe(rgb(DARK.bg));
    expect(await style("body", "color")).toBe(rgb(DARK.fg));
    expect(await style(`${VISIBLE} .user`, "backgroundColor")).toBe(rgb(DARK.user));
    expect(await style(`${VISIBLE} h1`, "color")).toBe(rgb(DARK.heading));
    expect(await style(`${VISIBLE} a`, "color")).toBe(rgb(DARK.accent));
    expect(await style(`${VISIBLE} blockquote`, "color")).toBe(rgb(DARK.dim));
    expect(await style(`${VISIBLE} p code`, "backgroundColor")).toBe(rgb(DARK.card));
  });

  test("端末へ送るコマの背景も、その配色になっている", async () => {
    await setTheme(LIGHT);

    const image = await h.settledFrame();

    expect(image.pixel(3, 3)).toEqual(hexToRgb(LIGHT.bg));
    await setTheme(DARK);
    expect((await h.settledFrame()).pixel(3, 3)).toEqual(hexToRgb(DARK.bg));
  });

  test("コードの色分けが、配色のコード用の色になる", async () => {
    await setTheme(DARK);
    const tab = await h.tab();
    await h.ask(tab, "scenario:code");

    expect(await style(`${VISIBLE} pre`, "backgroundColor")).toBe(rgb(DARK.card));
    expect(await style(`${VISIBLE} .hljs-keyword`, "color")).toBe(rgb(DARK.syn_keyword));
    expect(await style(`${VISIBLE} .hljs-comment`, "color")).toBe(rgb(DARK.syn_comment));
    expect(await style(`${VISIBLE} .hljs-title`, "color")).toBe(rgb(DARK.syn_func));
    expect(await style(`${VISIBLE} .hljs-number, ${VISIBLE} .hljs-built_in`, "color")).toBeTruthy();
  });

  test("ツールの成否とエラーの色が、配色の成功・失敗の色になる", async () => {
    await setTheme(DARK);
    const tab = await h.tab();
    await h.ask(tab, "scenario:tool");
    await h.ask(tab, "scenario:fail");

    expect(await style(`${VISIBLE} .tool.done .mark`, "color")).toBe(rgb(DARK.ok));
    expect(await style(`${VISIBLE} .tool.error .mark`, "color")).toBe(rgb(DARK.err));
    expect(await style(`${VISIBLE} .item.error`, "color")).toBe(rgb(DARK.err));
  });

  test("図の箱と文字が、配色の色で描かれる", async () => {
    await setTheme(DARK);
    const tab = await h.tab();
    await h.ask(tab, "scenario:diagram");

    expect(await diagramColors()).toEqual({ box: rgb(DARK.card), text: rgb(DARK.fg) });
  });

  test("配色を変えると、すでに描いた図も新しい色で描き直す", async () => {
    await setTheme(DARK);
    const tab = await h.tab();
    await h.ask(tab, "scenario:diagram");
    await h.ask(tab, "scenario:flowchart");

    await setTheme(LIGHT);

    const colors = await h.eval<string[]>(`[...document.querySelectorAll("${VISIBLE} .diagram svg")].map((svg) => getComputedStyle(svg.querySelector("rect.actor, .node rect")).fill)`);
    expect(colors).toEqual([rgb(LIGHT.card), rgb(LIGHT.card)]);
    expect(await diagramColors()).toEqual({ box: rgb(LIGHT.card), text: rgb(LIGHT.fg) });
    expect(await h.eval(`document.querySelectorAll("${VISIBLE} .diagram-box.drawn").length`)).toBe(2);
  });

  test("裏に隠れている会話の図も描き直す", async () => {
    await setTheme(DARK);
    const back = await h.tab();
    await h.ask(back, "scenario:flowchart");
    const front = await h.tab();
    await h.ask(front, "scenario:diagram");

    await setTheme(LIGHT);
    h.send({ type: "session.select", tab: back });
    await h.until(() => h.eval(`document.querySelectorAll("${VISIBLE} .node").length > 0`), "裏の会話へ切り替え");

    expect(await diagramColors()).toEqual({ box: rgb(LIGHT.card), text: rgb(LIGHT.fg) });
  });

  test("配色を変えた後に描く図は、新しい配色で描く", async () => {
    await setTheme(LIGHT);
    const tab = await h.tab();

    await h.ask(tab, "scenario:flowchart");

    expect(await diagramColors()).toEqual({ box: rgb(LIGHT.card), text: rgb(LIGHT.fg) });
  });

  test("図を受信している最中に配色が変わっても、最後は新しい配色の完成した図になる", async () => {
    await setTheme(DARK);
    const tab = await h.tab();
    h.send({ type: "prompt", tab, text: "scenario:diagram delay:120" });
    await h.until(() => h.eval(`!!document.querySelector("${VISIBLE} .diagram > svg")`), "途中の図");

    h.send({ type: "theme", theme: LIGHT });
    await h.idle(tab);
    await h.until(async () => (await diagramColors()).box === rgb(LIGHT.card), "新しい配色の図");

    expect(await h.eval(`document.querySelector("${VISIBLE} .diagram svg").textContent`)).toContain("401");
    expect(await h.eval(`document.querySelectorAll("${VISIBLE} .diagram-box.drawn .diagram > svg").length`)).toBe(1);
  });

  test("何度も続けて配色を変えても、最後に渡した配色で落ち着く", async () => {
    const tab = await h.tab();
    await h.ask(tab, "scenario:diagram");

    for (let i = 0; i < 6; i++) h.send({ type: "theme", theme: i % 2 ? DARK : LIGHT });
    h.send({ type: "theme", theme: LIGHT });
    // 途中の配色にも同じ明るい配色があるので、色を見るだけでは最後まで反映されたか分からない。
    // ホストは配色の変更を届いた順に処理するので、同じ列に並ぶ問い合わせの返事を待てば、全部が済んでいる。
    await h.call({ type: "sessions.list" });
    await h.until(() => h.eval(`document.querySelectorAll(".diagram.pending").length === 0`), "図の描き直し");
    await h.until(async () => (await diagramColors()).box === rgb(LIGHT.card), "最後の配色の図");

    expect(await style("html", "backgroundColor")).toBe(rgb(LIGHT.bg));
    expect(await diagramColors()).toEqual({ box: rgb(LIGHT.card), text: rgb(LIGHT.fg) });
    expect(h.messages.filter((m) => m.type === "error")).toEqual([]);
  });

  test("読んでいる位置は、配色を変えても動かない", async () => {
    await setTheme(DARK);
    const tab = await h.tab();
    await h.ask(tab, "scenario:long");
    await h.ask(tab, "scenario:diagram");
    await h.eval(`emakicc.scrollTo(300)`);

    await setTheme(LIGHT);

    expect(await h.eval(`scrollY`)).toBe(300);
  });

  test("末尾を見ているときは、配色を変えた後も末尾が見えている", async () => {
    await setTheme(DARK);
    const tab = await h.tab();
    await h.ask(tab, "scenario:long");
    await h.ask(tab, "scenario:diagram");

    await setTheme(LIGHT);

    const [y, max] = await h.eval<[number, number]>(`[scrollY, emakicc.maxScroll()]`);
    expect(max - y).toBeLessThanOrEqual(1);
  });

  test("拡大ビューアを開いていたら閉じる(古い色の図を残さない)", async () => {
    await setTheme(DARK);
    const tab = await h.tab();
    await h.ask(tab, "scenario:flowchart");
    expect(await h.eval(`emakicc.toggleViewer()`)).toBe(true);
    const from = h.messages.length;

    await setTheme(LIGHT);

    expect(await h.eval(`emakicc.viewerState().open`)).toBe(false);
    expect(h.messages.slice(from).filter((m) => m.type === "page")).toEqual([{ type: "page", event: "viewer", open: false }]);
  });

  test("拡大ビューアの背景と操作ボタンも配色に合う", async () => {
    await setTheme(LIGHT);
    const tab = await h.tab();
    await h.ask(tab, "scenario:flowchart");
    await h.eval(`emakicc.toggleViewer()`);

    expect(await style("#viewer", "backgroundColor")).toBe(rgb(LIGHT.bg));
    expect(await style("#viewer .bar button", "color")).toBe(rgb(LIGHT.fg));
    expect(await style("#viewer .bar button", "backgroundColor")).toBe(rgb(LIGHT.line));
    await h.eval(`emakicc.closeViewer()`);
  });

  test("色として読めない値は無視し、ほかの色だけを反映する", async () => {
    await setTheme(DARK);

    h.send({ type: "theme", theme: { ...LIGHT, bg: "red; } body { display:none", fg: "#12345", accent: 42, heading: null } });
    await h.until(async () => (await h.eval(`getComputedStyle(document.documentElement).getPropertyValue("--dim").trim()`)) === LIGHT.dim, "ほかの色の反映");

    expect(await style("html", "backgroundColor")).toBe(rgb(DARK.bg));
    expect(await style("body", "color")).toBe(rgb(DARK.fg));
    expect(await style("body", "display")).toBe("block");
    expect(h.messages.filter((m) => m.type === "error")).toEqual([]);
  });

  test("配色として表でないものが届いても、動き続ける", async () => {
    for (const theme of [null, "dark", 3, []]) h.send({ type: "theme", theme });

    expect(await h.eval("1 + 1")).toBe(2);
    await setTheme(DARK);
    expect(await style("html", "backgroundColor")).toBe(rgb(DARK.bg));
  });
});

describe("配色: 起動との前後", () => {
  test("準備ができる前に届いた配色の変更も、取りこぼさない", async () => {
    const h = await startHost({ theme: DARK });
    const opened = h.open();
    h.send({ type: "theme", theme: LIGHT });
    await opened;

    await h.until(async () => (await h.eval(`getComputedStyle(document.documentElement).backgroundColor`)) === rgb(LIGHT.bg), "後から届いた配色");

    expect(await h.stop()).toEqual(CLEAN);
  });

  test("配色に対応していないページ(計測用のダミー画面など)を開いていても、エラーにしない", async () => {
    const h = await startHost({ theme: DARK, chat: false, url: "data:text/html,<body>dummy</body>" });
    await h.open();

    h.send({ type: "theme", theme: LIGHT });

    expect(await h.eval("document.body.textContent")).toBe("dummy");
    expect(h.messages.filter((m) => m.type === "error")).toEqual([]);
    expect(await h.stop()).toEqual(CLEAN);
  });
});
