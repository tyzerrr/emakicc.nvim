// 許可の確認カードに出す、これから実行しようとしている内容の整形。
export type DetailRow = { sign: "+" | "-" | " "; text: string };
export type Detail = { title?: string; rows: DetailRow[] };

const MAX_ROWS = 12;

const lines = (text: unknown, sign: DetailRow["sign"]): DetailRow[] =>
  typeof text === "string" && text !== "" ? text.split("\n").map((t) => ({ sign, text: t })) : [];

// 長いものは先頭だけにして、省いた行数を添える(カードが画面を占領しないように)
function clip(rows: DetailRow[]): DetailRow[] {
  if (rows.length <= MAX_ROWS) return rows;
  return [...rows.slice(0, MAX_ROWS), { sign: " ", text: `… 残り ${rows.length - MAX_ROWS} 行` }];
}

export function permissionDetail(tool: string, input: any): Detail {
  const i = input && typeof input === "object" ? input : {};
  // ACP の正規化後などで専用フィールド(command 等)が欠けているときは、汎用の JSON 表示へフォールバックして内容が消えないようにする
  if (tool === "Bash" && typeof i.command === "string" && i.command !== "") return { rows: clip(lines(i.command, " ")) };
  if (tool === "Edit" && (i.file_path || i.old_string || i.new_string)) return { title: i.file_path, rows: clip([...lines(i.old_string, "-"), ...lines(i.new_string, "+")]) };
  if (tool === "Write" && (i.file_path || i.content)) return { title: i.file_path, rows: clip(lines(i.content, "+")) };
  return { rows: Object.keys(i).length ? clip(lines(JSON.stringify(i, null, 2), " ")) : [] };
}
