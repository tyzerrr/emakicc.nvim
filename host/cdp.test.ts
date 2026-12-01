import { describe, expect, test } from "bun:test";
import { chromeArgs } from "./cdp";

describe("Chrome の起動オプション", () => {
  // e2e は HOME を空の仮の場所に差し替えて起動する。キーチェーンを使うと macOS が
  // 「キーチェーンが見つかりません」をテストのたびに出し、操作できなくなる。
  test("macOS のキーチェーンを使わない", () => {
    expect(chromeArgs({ profile: "/tmp/p", dpr: 2 })).toContain("--use-mock-keychain");
  });

  test("作業用のプロファイルと倍率を渡し、空のページで起動する", () => {
    const args = chromeArgs({ profile: "/tmp/p", dpr: 2 });
    expect(args).toContain("--headless=new");
    expect(args).toContain("--user-data-dir=/tmp/p");
    expect(args).toContain("--force-device-scale-factor=2");
    expect(args.at(-1)).toBe("about:blank");
  });
});
