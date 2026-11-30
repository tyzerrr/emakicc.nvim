// Claude Code が受け付けるスラッシュコマンドの一覧(入力欄の補完に使う)
export type Command = { name: string; description: string; argumentHint: string; aliases: string[] };

const str = (v: unknown) => (typeof v === "string" ? v : "");

// initialize の答えは Claude Code の版によって形が変わりうるので、使う項目だけを確かめて取り出す
export function commandList(response: any): Command[] {
  if (!Array.isArray(response?.commands)) return [];
  return response.commands.flatMap((c: any): Command[] => {
    const name = str(c?.name);
    if (!name || name.startsWith("__")) return [];
    return [{ name, description: str(c.description), argumentHint: str(c.argumentHint), aliases: Array.isArray(c.aliases) ? c.aliases.filter((a: unknown) => typeof a === "string") : [] }];
  });
}
