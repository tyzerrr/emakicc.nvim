import { describe, expect, test } from "bun:test";
import { chromeArgs, frameOrder } from "./cdp";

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

describe("コマの順番", () => {
  // Chrome はコマを並行して画像にする。全幅の大きなコマは時間がかかるので、幅を戻した後の小さなコマより後に届くことがある。
  test("すでに受け取ったコマより前に撮られたコマは、後から届いても使わない", () => {
    const isNewest = frameOrder();
    expect(isNewest(10.0)).toBe(true);
    expect(isNewest(10.5)).toBe(true);
    expect(isNewest(10.2)).toBe(false);
    expect(isNewest(10.4)).toBe(false);
    expect(isNewest(10.6)).toBe(true);
  });

  test("撮った時刻が同じコマや、時刻の付いていないコマは使う", () => {
    const isNewest = frameOrder();
    expect(isNewest(10.0)).toBe(true);
    expect(isNewest(10.0)).toBe(true);
    expect(isNewest(undefined)).toBe(true);
    expect(isNewest(9.0)).toBe(false);
  });
});
