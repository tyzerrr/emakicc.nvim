import { describe, expect, test } from "bun:test";
import { splitBlocks } from "./blocks";
import { markdown } from "./markdown";

const render = (text: string): string => {
  const blocks = splitBlocks(text, false);
  return blocks
    .map((b) => (b.kind === "markdown" ? markdown.parser(Object.assign([b.token], { links: blocks.links }) as any) : ""))
    .join("");
};

const links = (text: string): { href: string; label: string }[] =>
  [...render(text).matchAll(/<a href="([^"]*)">([^<]*)<\/a>/g)].map((m) => ({ href: m[1], label: m[2] }));

describe("会話の markdown の URL 解析", () => {
  test("URL の直後に日本語や全角の括弧・句読点が続いても、URL だけを切り出す", () => {
    const url = "https://github.com/org/repo/pull/123";
    for (const text of [
      `${url}（draft）`,
      `${url}（baseはhogehogeです）`,
      `${url}（draft、baseはhogehogeです）`,
      `${url}（draft / base: hogehoge）`,
      `${url}を作成しました。`,
      `${url}。baseはhogehogeです。`,
      `${url}、draftです。`,
      `${url}はdraftです`,
      `${url}—draft`,
      `${url}・draft`,
      `${url}【draft】`,
      `（${url}）`,
      `「${url}」`,
      `PR：${url}（draft）`,
    ]) {
      expect(links(text)).toEqual([{ href: url, label: url }]);
    }
  });

  test("URL の直後に空白なしで半角括弧や角括弧の注釈が付いても、URL に取り込まない", () => {
    const url = "https://github.com/org/repo/pull/123";
    for (const text of [
      `${url}(draft)`,
      `${url}(base:main)`,
      `${url}(draft)(base:main)`,
      `${url}(draft).`,
      `${url}(baseはhogehogeです)`,
      `${url}(base: hogehoge)`,
      `${url}[draft]`,
      `[${url}]`,
      `(${url})`,
      `(${url})。draft`,
      `(${url})を作成しました`,
      `|${url}|draft|`,
      `${url}\`（draft）\``,
      `${url}**（draft）**`,
    ]) {
      expect(links(text)).toEqual([{ href: url, label: url }]);
    }
  });

  test("URL の後ろの文はそのまま本文として残る", () => {
    expect(render("PR: https://github.com/org/repo/pull/123（draft、baseはmainです）").trim()).toBe(
      '<p>PR: <a href="https://github.com/org/repo/pull/123">https://github.com/org/repo/pull/123</a>（draft、baseはmainです）</p>',
    );
    expect(render("https://github.com/org/repo/pull/123**（draft）**").trim()).toBe(
      '<p><a href="https://github.com/org/repo/pull/123">https://github.com/org/repo/pull/123</a><strong>（draft）</strong></p>',
    );
  });

  test("URL の中にある正当な括弧・クエリ・フラグメント・ポート・認証情報はそのまま保つ", () => {
    expect(links("https://en.wikipedia.org/wiki/Rust_(programming_language)")).toEqual([
      { href: "https://en.wikipedia.org/wiki/Rust_(programming_language)", label: "https://en.wikipedia.org/wiki/Rust_(programming_language)" },
    ]);
    expect(links("(https://en.wikipedia.org/wiki/Rust_(programming_language))")).toEqual([
      { href: "https://en.wikipedia.org/wiki/Rust_(programming_language)", label: "https://en.wikipedia.org/wiki/Rust_(programming_language)" },
    ]);
    expect(links("https://en.wikipedia.org/wiki/Rust_(programming_language)（参照）")).toEqual([
      { href: "https://en.wikipedia.org/wiki/Rust_(programming_language)", label: "https://en.wikipedia.org/wiki/Rust_(programming_language)" },
    ]);
    expect(links("https://example.com/a(b)/c（注）")).toEqual([
      { href: "https://example.com/a(b)/c", label: "https://example.com/a(b)/c" },
    ]);
    expect(links("https://example.com/a(b(c))")).toEqual([
      { href: "https://example.com/a(b(c))", label: "https://example.com/a(b(c))" },
    ]);
    expect(links("https://github.com/org/repo/pull/123/files#diff-abc123R10（差分）")).toEqual([
      { href: "https://github.com/org/repo/pull/123/files#diff-abc123R10", label: "https://github.com/org/repo/pull/123/files#diff-abc123R10" },
    ]);
    expect(links("https://github.com/org/repo/pull/123?w=1&foo=bar（空白無視）")).toEqual([
      { href: "https://github.com/org/repo/pull/123?w=1&amp;foo=bar", label: "https://github.com/org/repo/pull/123?w=1&amp;foo=bar" },
    ]);
    expect(links("http://localhost:3000/api（ローカル）")).toEqual([
      { href: "http://localhost:3000/api", label: "http://localhost:3000/api" },
    ]);
    expect(links("https://example.com(draft)")).toEqual([
      { href: "https://example.com", label: "https://example.com" },
    ]);
    expect(links("https://user:p!ss@example.com/docs（注）")).toEqual([
      { href: "https://user:p!ss@example.com/docs", label: "https://user:p!ss@example.com/docs" },
    ]);
    expect(links("(https://user:p(a)ss@example.com/docs)")).toEqual([
      { href: "https://user:p(a)ss@example.com/docs", label: "https://user:p(a)ss@example.com/docs" },
    ]);
    expect(links("https://example.com/search?filter[status]=open")).toEqual([
      { href: "https://example.com/search?filter%5Bstatus%5D=open", label: "https://example.com/search?filter[status]=open" },
    ]);
    expect(links("[https://example.com/search?a=1]")).toEqual([
      { href: "https://example.com/search?a=1", label: "https://example.com/search?a=1" },
    ]);
    expect(links("www.example.com/docs（詳細）")).toEqual([
      { href: "http://www.example.com/docs", label: "www.example.com/docs" },
    ]);
    expect(links("https://example.com/a&amp;")).toEqual([
      { href: "https://example.com/a", label: "https://example.com/a" },
    ]);
  });

  test("国際化ドメインやパーセント符号化ホストの途中で ASCII 部分だけを別ホストへのリンクにしない", () => {
    for (const text of [
      "https://sub.日本語.jp/path",
      "https://bücher.example.com/docs",
      "https://café.fr/menu",
      "https://a.café.fr/menu",
      "https://cafe\u0301.fr/menu",
      "https://a.cafe\u0301.fr/menu",
      "https://foo日本語.com/docs",
      "https://example.co.日本語",
      "https://exam%70le.org/docs",
      "https://user@例え.jp/docs",
      "https://foo+bar.example/docs",
    ]) {
      expect(links(text)).toEqual([]);
    }
    // 通常のドメインの後ろに日本語の文が続く場合はリンクにする
    expect(links("https://example.comを作成しました")).toEqual([
      { href: "https://example.com", label: "https://example.com" },
    ]);
    expect(links("https://example.comのREADME.mdを見て")).toEqual([
      { href: "https://example.com", label: "https://example.com" },
    ]);
  });

  test("注釈括弧が大量に連なっても線形時間で外せる", () => {
    const input = "https://github.com/org/repo/pull/123" + "(draft)".repeat(4000);
    const t0 = performance.now();
    expect(links(input)).toEqual([
      { href: "https://github.com/org/repo/pull/123", label: "https://github.com/org/repo/pull/123" },
    ]);
    expect(performance.now() - t0).toBeLessThan(500);
  });

  test("1文に複数の URL があってもそれぞれ正しく切り出す", () => {
    expect(links("https://github.com/org/repo/pull/1（前）とhttps://github.com/org/repo/pull/2（後）")).toEqual([
      { href: "https://github.com/org/repo/pull/1", label: "https://github.com/org/repo/pull/1" },
      { href: "https://github.com/org/repo/pull/2", label: "https://github.com/org/repo/pull/2" },
    ]);
  });

  test("markdown の明示的なリンク・山括弧リンク・メールアドレスはそのまま動く", () => {
    expect(links("[日本語](https://ja.wikipedia.org/wiki/日本語)（注）")).toEqual([
      { href: "https://ja.wikipedia.org/wiki/%E6%97%A5%E6%9C%AC%E8%AA%9E", label: "日本語" },
    ]);
    expect(links("<https://ja.wikipedia.org/wiki/日本語>（注）")).toEqual([
      { href: "https://ja.wikipedia.org/wiki/%E6%97%A5%E6%9C%AC%E8%AA%9E", label: "https://ja.wikipedia.org/wiki/日本語" },
    ]);
    expect(links("user@example.com（連絡先）")).toEqual([
      { href: "mailto:user@example.com", label: "user@example.com" },
    ]);
    expect(links("www.user@example.com（連絡先）")).toEqual([
      { href: "mailto:www.user@example.com", label: "www.user@example.com" },
    ]);
    expect(links("www.first+tag@example.com（連絡先）")).toEqual([
      { href: "mailto:www.first+tag@example.com", label: "www.first+tag@example.com" },
    ]);
    expect(links("[PR][1]\n\n[1]: https://github.com/org/repo/pull/123")).toEqual([
      { href: "https://github.com/org/repo/pull/123", label: "PR" },
    ]);
  });
});
