// Claude のやることリスト(会話画面の下に固定して出す)
import type { Task } from "../host/conversation";

const MARK: Record<string, string> = { completed: "☑", in_progress: "◐", pending: "☐" };
const STATUS_LABEL: Record<string, string> = { completed: "完了", in_progress: "着手", pending: "未着手", deleted: "削除" };

export function taskPanel(tasks: Task[]) {
  const rows = tasks.map((t) => {
    const status = t.status in MARK ? t.status : "pending";
    return { status, text: `${MARK[status]} ${t.subject}` };
  });
  const done = rows.filter((r) => r.status === "completed").length;
  // 終わったリストを出し続けると、会話の末尾を隠すだけになる
  return { visible: rows.length > 0 && done < rows.length, title: `やること ${done}/${rows.length} 完了`, rows };
}

export function taskToolSummary(name: string, input: any): string | null {
  if (name === "TaskCreate") return String(input?.subject ?? "");
  if (name === "TaskUpdate") {
    const id = `#${input?.taskId ?? "?"}`;
    if (typeof input?.status === "string") return `${id} → ${STATUS_LABEL[input.status] ?? input.status}`;
    return typeof input?.subject === "string" ? `${id} ${input.subject}` : id;
  }
  if (name === "TodoWrite" && Array.isArray(input?.todos)) return `${input.todos.length} 件`;
  return null;
}
