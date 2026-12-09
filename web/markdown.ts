// 会話の markdown を読むための設定。
// marked の既定の GFM 自動リンクは空白と < 以外のすべての文字を URL に含めるため、
// 「https://github.com/o/r/pull/123（draft）」や「...を作成しました」のように
// 後ろに日本語や全角記号が続くと、そこまで URL として取り込んでしまう。
// 裸の URL は RFC 3986 の ASCII 文字だけで切り出し、末尾の句読点や注釈の括弧を外す。
import { Marked } from "marked";

const SCHEME_OR_WWW = /^(?:(?:[hH][tT][tT][pP][sS]?|[fF][tT][pP]):\/\/|www\.)/;
const EMAIL = /^[A-Za-z0-9._+-]+@[a-zA-Z0-9-_]+(?:\.[a-zA-Z0-9-_]*[a-zA-Z0-9])+(?![\w-])/;
const HOST = "[a-zA-Z0-9][a-zA-Z0-9_-]*(?:\\.[a-zA-Z0-9][a-zA-Z0-9_-]*)*\\.?";
// RFC 3986 の userinfo(unreserved / pct-encoded / sub-delims / ":")。記号を含むパスワードで手前の語がホスト扱いされないようにする。
const USERINFO = "[A-Za-z0-9\\-._~!$&'()*+,;=:%]+@";
// 接続先の直後に / ? # 以外が続く場合(例: https://example.com(draft))はホストまでで切る。
// パスには [ ] を含めない([URL] や URL[draft] を取り込まないため)。クエリ・フラグメントでは許す。
const BARE_URL = new RegExp(
  `^(?:((?:[hH][tT][tT][pP][sS]?|[fF][tT][pP]):\\/\\/)(?:${USERINFO})?(\\[[0-9a-fA-F:.]+\\]|${HOST})|(www\\.)(${HOST}))((?::\\d+)?(?:\\/[A-Za-z0-9\\-._~!$&'()*+,;=:@%/]*)?(?:\\?[A-Za-z0-9\\-._~!$&'()*+,;=:@%/?[\\]]*)?(?:#[A-Za-z0-9\\-._~!$&'()*+,;=:@%/?[\\]]*)?)`,
);

const TRAILING_PUNCT = new Set("?!.,:;*_'\"~");

// 対になっていない括弧(URL を囲む閉じ括弧や、日本語の手前で切れた開き括弧)の位置で切る
function balance(text: string, open: string, close: string): string {
  const stack: number[] = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === open) stack.push(i);
    else if (text[i] === close) {
      if (!stack.length) return text.slice(0, i);
      stack.pop();
    }
  }
  return stack.length ? text.slice(0, stack[0]) : text;
}

function stripTrailingEntity(url: string, end: number): number {
  if (end < 3 || url[end - 1] !== ";") return end;
  let i = end - 2;
  while (i > 0 && /[a-zA-Z0-9]/.test(url[i])) i--;
  return i < end - 2 && url[i] === "&" ? i : end;
}

// ホストだけで一致が止まった直後に国際化ドメインやパーセント符号化ホストの続き
// (例: sub.日本語.jp, bücher.example.com, cafe\u0301.fr, exam%70le.org)がある場合、
// 手前の ASCII 部分だけを別ホストへのリンクにしない。
function isTruncatedHost(host: string, rest: string): boolean {
  if (/^(?:\p{M}|%[0-9a-fA-F]{2})/u.test(rest)) return true;
  if (host.endsWith(".") && /^[\p{L}\p{N}]/u.test(rest)) return true;
  if (!host.includes(".") && /^[\p{L}\p{N}\p{M}-]+\.[\p{L}\p{N}]/u.test(rest)) return true;
  return /^[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}][\p{L}\p{N}\p{M}-]*\.[\p{L}\p{N}]/u.test(rest);
}

// 末尾から1回の走査で HTML 実体参照・句読点・パス末尾の注釈括弧を外す(連なる注釈で O(n^2) にしないため)
function trimBareUrl(authority: string, suffix: string, prefixLen: number): string {
  // 括弧のバランス調整はパス以降のみに行い、認証情報内の括弧を壊さない
  let rest = balance(suffix, "(", ")");
  const afterBracket = balance(rest, "[", "]");
  if (afterBracket !== rest) rest = balance(afterBracket, "(", ")");
  const url = authority + rest;

  const pathStart = url.indexOf("/", authority.length);
  const queryOrHash = url.search(/[?#]/);

  let end = url.length;
  while (end > prefixLen) {
    const afterEntity = stripTrailingEntity(url, end);
    if (afterEntity !== end) {
      end = afterEntity;
      continue;
    }
    if (TRAILING_PUNCT.has(url[end - 1])) {
      end--;
      continue;
    }
    // パス末尾に空白なしで付いた半角の注釈括弧(例: .../pull/123(draft))を外す。
    // Wikipedia の Rust_(programming_language) のように _ や / に続く括弧や、クエリ・フラグメント内の括弧は残す。
    if (pathStart >= 0 && (queryOrHash < 0 || queryOrHash >= end) && end > pathStart + 1 && url[end - 1] === ")") {
      const open = url.lastIndexOf("(", end - 2);
      if (open > pathStart && open < end - 2 && url.indexOf(")", open + 1) === end - 1) {
        const prev = url[open - 1];
        if (prev !== "_" && prev !== "/" && prev !== "(") {
          end = open;
          continue;
        }
      }
    }
    break;
  }
  return url.slice(0, end);
}

export const markdown = new Marked({
  tokenizer: {
    url(src) {
      // メールアドレスなどは marked 既定の解析に任せる
      if (!SCHEME_OR_WWW.test(src)) return false;
      // www.user@example.com や www.first+tag@example.com を www. の URL として途中で切らない
      if (src.startsWith("www.")) {
        const email = EMAIL.exec(src);
        if (email) {
          return {
            type: "link",
            raw: email[0],
            text: email[0],
            href: "mailto:" + email[0],
            autolink: true,
            tokens: [{ type: "text", raw: email[0], text: email[0] }],
          };
        }
      }
      const cap = BARE_URL.exec(src);
      if (!cap) return undefined;
      const prefix = cap[1] ?? cap[3] ?? "";
      const host = cap[2] ?? cap[4] ?? "";
      const suffix = cap[5] ?? "";
      const rest = src.slice(cap[0].length);
      if (cap[3] && !suffix && rest.startsWith("@")) return undefined;
      if (!suffix && isTruncatedHost(host, rest)) return undefined;
      const authority = cap[0].slice(0, cap[0].length - suffix.length);
      const text = trimBareUrl(authority, suffix, prefix.length);
      if (text.length <= prefix.length) return undefined;
      const href = cap[3] ? "http://" + text : text;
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
