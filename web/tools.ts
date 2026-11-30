// ツールの行に出す短い説明と、サブエージェントの途中経過
import type { Child, Progress } from "../host/conversation";
import { taskToolSummary } from "./tasks";

export function toolSummary(name: string, input: any): string {
  input = input ?? {};
  const task = taskToolSummary(name, input);
  if (task !== null) return task;
  const v = input.command ?? input.file_path ?? input.pattern ?? input.path ?? input.url ?? input.query ?? input.description ?? input.prompt;
  return typeof v === "string" ? v : Object.keys(input).length ? JSON.stringify(input) : "";
}

const MARK = { done: "✓", error: "✗", running: "…" } as const;
// 長く動くサブエージェントは数十のツールを使う。全部並べると会話が埋もれるので、直近だけにする。
const RECENT = 5;

function duration(seconds: number): string {
  return seconds >= 60 ? `${Math.floor(seconds / 60)}分${seconds % 60}秒` : `${seconds}秒`;
}

export function subagentView(children: Child[], progress: Progress | undefined) {
  const recent = children.slice(-RECENT);
  const parts = [
    progress?.description,
    progress?.toolUses !== undefined ? `ツール ${progress.toolUses} 回` : undefined,
    progress?.seconds !== undefined ? duration(progress.seconds) : undefined,
  ].filter((p): p is string => !!p);
  return {
    rows: recent.map((c) => ({ mark: MARK[c.status] ?? "…", name: c.name, summary: toolSummary(c.name, c.input), status: c.status })),
    more: children.length - recent.length,
    footer: parts.length ? parts.join(" · ") : null,
  };
}
