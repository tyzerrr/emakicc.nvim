import { describe, expect, test } from "bun:test";
import { parseFileRef } from "./fileref";

describe("ファイルの場所の読み取り", () => {
  test("ファイル名だけ、フォルダつき、絶対パスを読む", () => {
    expect(parseFileRef("README.md")).toEqual({ path: "README.md" });
    expect(parseFileRef("host/main.ts")).toEqual({ path: "host/main.ts" });
    expect(parseFileRef("./lua/emakicc/init.lua")).toEqual({ path: "./lua/emakicc/init.lua" });
    expect(parseFileRef("/etc/hosts.conf")).toEqual({ path: "/etc/hosts.conf" });
    expect(parseFileRef("~/dotfiles/nvim/init.lua")).toEqual({ path: "~/dotfiles/nvim/init.lua" });
    expect(parseFileRef("host/claude.test.ts:7")).toEqual({ path: "host/claude.test.ts", line: 7 });
  });

  test("行番号の書き方(:42 / :42:7 / #L42 / #L42-50 / #L42-L50)を読む", () => {
    expect(parseFileRef("host/main.ts:42")).toEqual({ path: "host/main.ts", line: 42 });
    expect(parseFileRef("host/main.ts:42:7")).toEqual({ path: "host/main.ts", line: 42, col: 7 });
    expect(parseFileRef("host/main.ts#L42")).toEqual({ path: "host/main.ts", line: 42 });
    expect(parseFileRef("host/main.ts#L42-50")).toEqual({ path: "host/main.ts", line: 42 });
    expect(parseFileRef("host/main.ts#L42-L50")).toEqual({ path: "host/main.ts", line: 42 });
    expect(parseFileRef("host/main.ts:42-50")).toEqual({ path: "host/main.ts", line: 42 });
  });

  test("このプラグインが入力欄に入れる @ 付きの書き方も読む", () => {
    expect(parseFileRef("@sample.lua#L3-5")).toEqual({ path: "sample.lua", line: 3 });
  });

  test("前後の空白は無視する", () => {
    expect(parseFileRef("  host/main.ts:3 ")).toEqual({ path: "host/main.ts", line: 3 });
  });

  test("ファイルらしくないものは読まない(関数呼び出し・URL・コマンド・文章・知らない拡張子)", () => {
    for (const text of ["console.log", "foo()", "obj.method()", "https://example.com/a.ts", "git status", "make test", "v1.2", "e.g.", "", "ts", "-f.ts", "$HOME/x.ts", "<a.ts>", "x.ts:0"]) {
      expect(parseFileRef(text)).toBeNull();
    }
  });

  test("拡張子のないよく知られたファイル名も読む", () => {
    expect(parseFileRef("Makefile")).toEqual({ path: "Makefile" });
    expect(parseFileRef("docs/Dockerfile:3")).toEqual({ path: "docs/Dockerfile", line: 3 });
  });

  test("日本語を含むフォルダ名や、ハイフン・アンダースコア・@ を含むパスも読む", () => {
    expect(parseFileRef("設計/メモ.md")).toEqual({ path: "設計/メモ.md" });
    expect(parseFileRef("packages/@scope/my-pkg_1/index.ts")).toEqual({ path: "packages/@scope/my-pkg_1/index.ts" });
  });

  test("file:// リンク(localhost や行・列アンカー付き)を読む", () => {
    expect(parseFileRef("file:///Users/araki/app/http.ts:42")).toEqual({ path: "/Users/araki/app/http.ts", line: 42 });
    expect(parseFileRef("file:///Users/araki/app/http.ts:42:7")).toEqual({ path: "/Users/araki/app/http.ts", line: 42, col: 7 });
    expect(parseFileRef("file:///Users/araki/notes.md#L10-L20")).toEqual({ path: "/Users/araki/notes.md", line: 10 });
    expect(parseFileRef("file://localhost/Users/araki/notes.md#L10C5")).toEqual({ path: "/Users/araki/notes.md", line: 10, col: 5 });
    expect(parseFileRef("file:///Users/araki/my dir/file.ts#L3")).toEqual({ path: "/Users/araki/my dir/file.ts", line: 3 });
    expect(parseFileRef("file:///Users/araki/app/2026:12/file.ts:9")).toEqual({ path: "/Users/araki/app/2026:12/file.ts", line: 9 });
    expect(parseFileRef("file://evil.com/etc/passwd")).toBeNull();
    expect(parseFileRef("file:relative/path.ts")).toBeNull();
    expect(parseFileRef("file:///")).toBeNull();
  });

  test("inLink 指定時は空白・括弧・角括弧を含むパスを読み、ドットファイルや go.mod も扱う", () => {
    expect(parseFileRef("docs/my file.md#L2", { inLink: true })).toEqual({ path: "docs/my file.md", line: 2 });
    expect(parseFileRef("app/(auth)/[id]/page.tsx:12", { inLink: true })).toEqual({ path: "app/(auth)/[id]/page.tsx", line: 12 });
    expect(parseFileRef("docs/my file.md")).toBeNull();
    expect(parseFileRef(".gitignore")).toEqual({ path: ".gitignore" });
    expect(parseFileRef("go.mod")).toEqual({ path: "go.mod" });
    expect(parseFileRef("README.MD")).toEqual({ path: "README.MD" });
    expect(parseFileRef("host/main.ts#L12C4")).toEqual({ path: "host/main.ts", line: 12, col: 4 });
  });
});
