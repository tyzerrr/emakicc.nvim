import { describe, expect, test } from "bun:test";
import { taskPanel, taskToolSummary } from "./tasks";

describe("やることリストの表示", () => {
  test("見出しに完了数を出し、状態ごとの印を付ける", () => {
    expect(taskPanel([
      { id: "1", subject: "A", status: "completed" },
      { id: "2", subject: "B", status: "in_progress" },
      { id: "3", subject: "C", status: "pending" },
    ])).toEqual({
      visible: true,
      title: "やること 1/3 完了",
      rows: [{ status: "completed", text: "☑ A" }, { status: "in_progress", text: "◐ B" }, { status: "pending", text: "☐ C" }],
    });
  });

  test("空か、全部終わっていれば出さない", () => {
    expect(taskPanel([]).visible).toBe(false);
    expect(taskPanel([{ id: "1", subject: "A", status: "completed" }]).visible).toBe(false);
  });

  test("知らない状態は未着手として扱う", () => {
    expect(taskPanel([{ id: "1", subject: "A", status: "blocked" }]).rows[0]).toEqual({ status: "pending", text: "☐ A" });
  });
});

describe("リストのツールの行の説明", () => {
  test("追加は題名、変更は番号と新しい状態", () => {
    expect(taskToolSummary("TaskCreate", { subject: "A", description: "詳細" })).toBe("A");
    expect(taskToolSummary("TaskUpdate", { taskId: "1", status: "completed" })).toBe("#1 → 完了");
    expect(taskToolSummary("TaskUpdate", { taskId: "2", status: "in_progress" })).toBe("#2 → 着手");
    expect(taskToolSummary("TaskUpdate", { taskId: "3", status: "deleted" })).toBe("#3 → 削除");
    expect(taskToolSummary("TaskUpdate", { taskId: "4", subject: "新しい題名" })).toBe("#4 新しい題名");
    expect(taskToolSummary("TodoWrite", { todos: [{}, {}] })).toBe("2 件");
  });

  test("リストのツールでなければ null", () => {
    expect(taskToolSummary("Read", { file_path: "a" })).toBeNull();
  });
});
