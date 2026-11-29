// 配色を切り替えながら、端末へ送られるコマを画像として保存する(Neovimと端末は介さない)。
// 使い方: bun bench/verify-theme.ts <保存先ディレクトリ> <配色の一覧>
// 配色の一覧は1行に「名前 JSON」。JSON が null の行は、配色を渡さないとき(既定の色)の確認で、1行目にだけ置ける。
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const [outDir, listPath] = process.argv.slice(2);
const themes = readFileSync(listPath, "utf8").split("\n").filter((l) => l.trim()).map((line) => {
  const i = line.indexOf(" ");
  return { name: line.slice(0, i), palette: JSON.parse(line.slice(i + 1)) };
});

const TEXT = [
  "## 認証の流れ",
  "",
  "ログインは `POST /login` で始まります。詳しくは[設計メモ](https://example.com)を参照してください。",
  "",
  "```mermaid",
  "sequenceDiagram",
  "    participant U as ユーザー",
  "    participant A as API",
  "    participant D as DB",
  "    U->>A: POST /login",
  "    activate A",
  "    A->>D: ユーザーを検索",
  "    D-->>A: ハッシュ",
  "    Note over A,D: パスワードを照合",
  "    alt 一致",
  "        A-->>U: 200 トークン",
  "    else 不一致",
  "        A-->>U: 401",
  "    end",
  "    deactivate A",
  "```",
  "",
  "```ts",
  "// トークンを検証する",
  "export async function verify(token: string): Promise<User | null> {",
  "  const payload = jwt.decode(token, { complete: true });",
  "  if (payload.exp < 1700000000) return null;",
  "  return { id: payload.sub, name: \"araki\" };",
  "}",
  "```",
  "",
  "| 状態 | 意味 |",
  "|---|---|",
  "| 200 | 成功 |",
  "| 401 | 失敗 |",
  "",
  "> 補足: トークンの期限は1時間です。",
  "",
  "```mermaid",
  "flowchart LR",
  "    A[受付] --> B{検証}",
  "    B -->|OK| C[発行]",
  "    B -->|NG| D[拒否]",
  "    subgraph 保存",
  "      C --> E[(DB)]",
  "    end",
  "```",
].join("\n");

const ITEMS = [
  { kind: "user", text: "認証の流れを図で説明して" },
  { kind: "tool", id: "t1", name: "Read", input: { file_path: "src/auth.ts" }, status: "done" },
  { kind: "tool", id: "t2", name: "Bash", input: { command: "bun test auth" }, status: "error", result: "1 fail" },
  { kind: "text", text: TEXT, streaming: false },
];

const root = join(import.meta.dir, "..");
const host = spawn("bun", [join(root, "host/main.ts")], { stdio: ["pipe", "pipe", "inherit"] });
const send = (m: any) => host.stdin.write(JSON.stringify(m) + "\n");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let id = 0;
const waiters = new Map<number, (value: any) => void>();
const call = (m: any) => new Promise<any>((r) => { waiters.set(++id, r); send({ ...m, id }); });

async function run() {
  await call({ type: "eval", expr: ITEMS.map((item, i) => `emakicc.set(${i}, ${JSON.stringify(item)})`).join(";") + ";0" });
  for (const [i, t] of themes.entries()) {
    if (i > 0) send({ type: "theme", theme: t.palette });
    await sleep(2500);
    for (const [part, y] of [["top", 0], ["bottom", 1e6]] as const) {
      await call({ type: "eval", expr: `emakicc.scrollTo(${y})` });
      await sleep(400);
      await call({ type: "snapshot", path: join(outDir, `${t.name}-${part}.png`) });
    }
    const colors = await call({ type: "eval", expr: `JSON.stringify({ bg: getComputedStyle(document.documentElement).backgroundColor, diagrams: document.querySelectorAll(".diagram-box.drawn").length })` });
    console.log(t.name, colors);
  }
  send({ type: "quit" });
}

let buf = "";
host.stdout.on("data", (d) => {
  buf += d.toString();
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const msg = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (msg.type === "frame") send({ type: "shown", seq: msg.seq });
    else if (msg.type === "ready") run();
    else if (msg.type === "result") { waiters.get(msg.id)?.(msg.value); waiters.delete(msg.id); }
    else if (msg.type === "error") console.error("host error:", msg.message);
  }
});
host.on("exit", () => process.exit(0));
send({ type: "open", url: "file://" + join(root, "web/index.html"), width: 760, height: 1100, dpr: 1, theme: themes[0].palette ?? undefined });
