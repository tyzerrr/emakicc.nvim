// 会話の markdown を読むための設定。
// marked の既定の GFM 自動リンクは空白と < 以外のすべての文字を URL に含めるため、
// 「https://github.com/o/r/pull/123（draft）」や「...を作成しました」のように
// 後ろに日本語や全角記号が続くと、そこまで URL として取り込んでしまう。
// 裸の URL は RFC 3986 の ASCII 文字だけで切り出し、末尾の句読点や注釈の括弧を外す。
import { Marked } from "marked";

const SCHEME_OR_WWW = /^(?:(?:[hH][tT][tT][pP][sS]?|[fF][tT][pP]):\/\/|www\.)/;
const HOST = "[a-zA-Z0-9][a-zA-Z0-9_-]*(?:\\.[a-zA-Z0-9][a-zA-Z0-9_-]*)*\\.?";
// 接続先の直後に / ? # 以外が続く場合(例: https://example.com(draft))はホストまでで切る。
// パスには [ ] を含めない([URL] や URL[draft] を取り込まないため)。クエリ・フラグメントでは許す。
const BARE_URL = new RegExp(
  `^(?:((?:[hH][tT][tT][pP][sS]?|[fF][tT][pP]):\\/\\/)(?:[A-Za-z0-9\\-._~%+:]+@)?(?:\\[[0-9a-fA-F:.]+\\]|${HOST})|(www\\.)${HOST})(?::\\d+)?(?:\\/[A-Za-z0-9\\-._~!$&'()*+,;=:@%/]*)?(?:\\?[A-Za-z0-9\\-._~!$&'()*+,;=:@%/?[\\]]*)?(?:#[A-Za-z0-9\\-._~!$&'()*+,;=:@%/?[\\]]*)?`,
);

// 対になっていない括弧(URL を囲む閉じ括弧や、日本語の手前で切れた開き括弧)の位置で切る
function balance(url: string, open: string, close: string): string {
  const stack: number[] = [];
  for (let i = 0; i < url.length; i++) {
    if (url[i] === open) stack.push(i);
    else if (url[i] === close) {
      if (!stack.length) return url.slice(0, i);
      stack.pop();
    }
  }
  return stack.length ? url.slice(0, stack[0]) : url;
}

function trimBareUrl(raw: string): string {
  let url = raw;
  let prev: string;
  do {
    prev = url;
    // GFM と同じく、末尾の HTML 実体参照と句読点・装飾記号を外す
    url = url.replace(/&[a-zA-Z0-9]+;$/, "");
    url = url.replace(/[?!.,:;*_'"~]+$/, "");
    url = balance(url, "(", ")");
    url = balance(url, "[", "]");
    // パス末尾に空白なしで付いた半角の注釈括弧(例: .../pull/123(draft))を外す。
    // Wikipedia の Rust_(programming_language) のように _ や / に続く括弧や、クエリ・フラグメント内の括弧は残す。
    if (!url.includes("?") && !url.includes("#")) {
      const m = url.match(/^((?:[a-z]+:\/\/|www\.)[^/]+\/.*[^_/(])\([^()]+\)$/i);
      if (m) url = m[1];
    }
  } while (url !== prev);
  return url;
}

export const markdown = new Marked({
  tokenizer: {
    url(src) {
      // メールアドレスなどは marked 既定の解析に任せる
      if (!SCHEME_OR_WWW.test(src)) return false;
      const cap = BARE_URL.exec(src);
      if (!cap) return undefined;
      const text = trimBareUrl(cap[0]);
      const prefix = cap[1] ?? cap[2] ?? "";
      if (text.length <= prefix.length) return undefined;
      const href = cap[2] ? "http://" + text : text;
      return {
        type: "link",
        raw: text,
        text,
        href,
        autolink: true,
        tokens: [{ type: "text", raw: text, text }],
      };
    },
  },
});
