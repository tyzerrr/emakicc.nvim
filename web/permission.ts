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

const hasOtherKeys = (obj: Record<string, unknown>, ignore: string) =>
  Object.keys(obj).some((k) => k !== ignore);

export function permissionDetail(tool: string, input: any): Detail {
  const i = input && typeof input === "object" ? input : {};
  // ACP の正規化後などで専用フィールドが欠け、他の引数があるときは汎用 JSON 表示へフォールバックする
  if (tool === "Bash" && typeof i.command === "string" && i.command !== "") return { rows: clip(lines(i.command, " ")) };
  if (tool === "Edit") {
    const rows = [...lines(i.old_string, "-"), ...lines(i.new_string, "+")];
    if (rows.length > 0 || (i.file_path && !hasOtherKeys(i, "file_path"))) return { title: i.file_path, rows: clip(rows) };
  }
  if (tool === "Write") {
    const rows = lines(i.content, "+");
    if (rows.length > 0 || (i.file_path && !hasOtherKeys(i, "file_path"))) return { title: i.file_path, rows: clip(rows) };
  }
  const title = (tool === "Edit" || tool === "Write") && typeof i.file_path === "string" && i.file_path !== "" ? i.file_path : undefined;
  return { ...(title ? { title } : {}), rows: Object.keys(i).length ? clip(lines(JSON.stringify(i, null, 2), " ")) : [] };
}
