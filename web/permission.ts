// 許可の確認カードに出す、これから実行しようとしている内容の整形。
export type DetailRow = { sign: "+" | "-" | " "; text: string };
// path は実ファイル参照として開ける対象がある場合だけ設定し、表示専用の見出し(title)と分離する
export type Detail = { title?: string; path?: string; rows: DetailRow[] };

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
  // 管理ネットワーク承認は接続先ホストとプロトコルを必ず明示する
  if (tool === "Network") {
    const proto = typeof i.protocol === "string" && i.protocol ? i.protocol : undefined;
    const host = typeof i.host === "string" && i.host ? i.host : undefined;
    const title = proto && host ? `${proto}://${host}` : host ?? proto ?? "ネットワーク接続";
    const rows: DetailRow[] = [];
    if (proto) rows.push({ sign: " ", text: `protocol: ${proto}` });
    if (host) rows.push({ sign: " ", text: `host: ${host}` });
    if (typeof i.command === "string" && i.command !== "") rows.push(...lines(i.command, " "));
    if (typeof i.reason === "string" && i.reason !== "") rows.push(...lines(i.reason, " "));
    return { title, rows: clip(rows) };
  }
  // 複数ファイルや対象不明のファイル変更承認は、対象パスを省略せずすべて見せる
  if (tool === "FileChange") {
    const files = Array.isArray(i.files) ? i.files.filter((p: unknown): p is string => typeof p === "string" && p !== "") : [];
    const grantRoot = typeof i.grantRoot === "string" && i.grantRoot ? i.grantRoot : undefined;
    const rows: DetailRow[] = files.map((p: string) => ({ sign: " ", text: p }));
    if (i.incomplete === true) rows.push({ sign: " ", text: "一部の対象パスが特定できません" });
    if (grantRoot) rows.push({ sign: " ", text: `grantRoot: ${grantRoot}` });
    if (typeof i.reason === "string" && i.reason !== "") rows.push(...lines(i.reason, " "));
    if (rows.length === 0) rows.push({ sign: " ", text: "対象ファイルが特定できません" });
    const title = files.length > 0
      ? `${files.length} 件のファイル変更`
      : grantRoot
        ? `書き込み許可: ${grantRoot}`
        : "対象ファイル不明";
    return { title, rows };
  }
  // ACP の正規化後などで専用フィールドが欠け、他の引数があるときは汎用 JSON 表示へフォールバックする
  if (tool === "Bash" && typeof i.command === "string" && i.command !== "") return { rows: clip(lines(i.command, " ")) };
  if (tool === "Edit") {
    const rows = [...lines(i.old_string, "-"), ...lines(i.new_string, "+")];
    const path = typeof i.file_path === "string" && i.file_path !== "" ? i.file_path : undefined;
    if (rows.length > 0 || (path && !hasOtherKeys(i, "file_path"))) return { ...(path ? { title: path, path } : {}), rows: clip(rows) };
  }
  if (tool === "Write") {
    const rows = lines(i.content, "+");
    const path = typeof i.file_path === "string" && i.file_path !== "" ? i.file_path : undefined;
    if (rows.length > 0 || (path && !hasOtherKeys(i, "file_path"))) return { ...(path ? { title: path, path } : {}), rows: clip(rows) };
  }
  const path = (tool === "Edit" || tool === "Write") && typeof i.file_path === "string" && i.file_path !== "" ? i.file_path : undefined;
  return { ...(path ? { title: path, path } : {}), rows: Object.keys(i).length ? clip(lines(JSON.stringify(i, null, 2), " ")) : [] };
}
