import { describe, expect, test } from "bun:test";
import { subagentView, toolSummary } from "./tools";

describe("ツールの行の説明", () => {
  test("よく使う引数を1つ選んで出す", () => {
    expect(toolSummary("Bash", { command: "bun test" })).toBe("bun test");
    expect(toolSummary("Read", { file_path: "a.ts" })).toBe("a.ts");
    expect(toolSummary("TaskCreate", { subject: "A", description: "詳細" })).toBe("A");
    expect(toolSummary("X", {})).toBe("");
  });
});

describe("サブエージェントの途中経過", () => {
  const child = (n: number, status = "done") => ({ id: `c${n}`, name: "Read", input: { file_path: `f${n}.ts` }, status: status as any });

  test("中で動いたツールを、状態の印と説明付きで並べる", () => {
    expect(subagentView([child(1), child(2, "running"), child(3, "error")], undefined)).toEqual({
      rows: [
        { mark: "✓", name: "Read", summary: "f1.ts", status: "done" },
        { mark: "…", name: "Read", summary: "f2.ts", status: "running" },
        { mark: "✗", name: "Read", summary: "f3.ts", status: "error" },
      ],
      more: 0,
      footer: null,
    });
  });

  test("多いときは直近の5件だけ出し、残りの数を添える", () => {
    const view = subagentView([1, 2, 3, 4, 5, 6, 7].map((n) => child(n)), undefined);
    expect(view.rows.map((r) => r.summary)).toEqual(["f3.ts", "f4.ts", "f5.ts", "f6.ts", "f7.ts"]);
    expect(view.more).toBe(2);
  });

  test("進み具合は、今していること・ツールの回数・経過時間をつなげる", () => {
    expect(subagentView([], { description: "Reading README.md", toolUses: 3, seconds: 75 }).footer).toBe("Reading README.md · ツール 3 回 · 1分15秒");
    expect(subagentView([], { seconds: 30 }).footer).toBe("30秒");
    expect(subagentView([], {}).footer).toBeNull();
  });
});
