import { describe, expect, test } from "bun:test";
import { permissionDetail } from "./permission";

describe("許可の確認に出す、実行しようとしている内容", () => {
  test("コマンドは、そのまま全文を見せる(確認の対象そのものなので省かない)", () => {
    const d = permissionDetail("Bash", { command: "make test && make e2e\nrm -rf build" });

    expect(d.title).toBeUndefined();
    expect(d.rows).toEqual([{ sign: " ", text: "make test && make e2e" }, { sign: " ", text: "rm -rf build" }]);
  });

  test("編集は、ファイルの場所と、消える行・加わる行を見せる", () => {
    const d = permissionDetail("Edit", { file_path: "/p/a.ts", old_string: "a\nb", new_string: "c" });

    expect(d.title).toBe("/p/a.ts");
    expect(d.rows).toEqual([{ sign: "-", text: "a" }, { sign: "-", text: "b" }, { sign: "+", text: "c" }]);
  });

  test("新しく書くファイルは、先頭の数行だけ見せて、残りの行数を添える", () => {
    const content = Array.from({ length: 30 }, (_, i) => `line${i}`).join("\n");

    const d = permissionDetail("Write", { file_path: "/p/new.txt", content });

    expect(d.title).toBe("/p/new.txt");
    expect(d.rows).toHaveLength(13);
    expect(d.rows[0]).toEqual({ sign: "+", text: "line0" });
    expect(d.rows[12]).toEqual({ sign: " ", text: "… 残り 18 行" });
  });

  test("知らないツールは、引数をJSONで見せる", () => {
    const d = permissionDetail("WebFetch", { url: "https://example.com" });

    expect(d.rows.map((r) => r.text).join("\n")).toContain('"url": "https://example.com"');
  });

  test("引数が空や想定外の形でも落ちない", () => {
    expect(permissionDetail("Bash", {}).rows).toEqual([]);
    expect(permissionDetail("Edit", { file_path: "/p/a" }).rows).toEqual([]);
    expect(permissionDetail("Write", null).rows).toEqual([]);
  });

  test("Bash/Edit/Write でも専用フィールドがなければ、汎用の引数表示へフォールバックし対象ファイルの title も維持する", () => {
    expect(permissionDetail("Bash", { description: "npm test" }).rows.map((r) => r.text).join("\n")).toContain('"description": "npm test"');
    const edit = permissionDetail("Edit", { file_path: "/repo/a.ts", instruction: "replace foo" });
    expect(edit.title).toBe("/repo/a.ts");
    expect(edit.path).toBe("/repo/a.ts");
    expect(edit.rows.map((r) => r.text).join("\n")).toContain('"instruction": "replace foo"');
    const write = permissionDetail("Write", { file_path: "/repo/a.ts", text: "hello" });
    expect(write.title).toBe("/repo/a.ts");
    expect(write.path).toBe("/repo/a.ts");
    expect(write.rows.map((r) => r.text).join("\n")).toContain('"text": "hello"');
  });

  test("Network 承認は接続先ホストとプロトコルを明示し、見出しをファイル参照にしない", () => {
    const d = permissionDetail("Network", { protocol: "https", host: "api.example.com", command: "curl https://api.example.com" });
    expect(d.title).toBe("https://api.example.com");
    expect(d.path).toBeUndefined();
    expect(d.rows.map((r) => r.text)).toContain("protocol: https");
    expect(d.rows.map((r) => r.text)).toContain("host: api.example.com");
    expect(d.rows.map((r) => r.text)).toContain("curl https://api.example.com");
  });

  test("FileChange 承認は複数ファイルの全パスや対象不明を隠さず表示し、見出しをファイル参照にしない", () => {
    const multi = permissionDetail("FileChange", { files: ["a.ts", "b.ts", "c.ts"], reason: "Apply patch" });
    expect(multi.title).toBe("3 件のファイル変更");
    expect(multi.path).toBeUndefined();
    expect(multi.rows.map((r) => r.text)).toEqual(["a.ts", "b.ts", "c.ts", "Apply patch"]);

    const unknown = permissionDetail("FileChange", {});
    expect(unknown.title).toBe("対象ファイル不明");
    expect(unknown.path).toBeUndefined();
    expect(unknown.rows.map((r) => r.text)).toEqual(["対象ファイルが特定できません"]);
  });
});
