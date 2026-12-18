#!/usr/bin/env bun
// e2eテスト用の、Claude Code の代役。本物と同じ引数と入出力(1行1イベントのJSON)で動き、決まった応答を返す。
// 本物はネットワークと課金が絡み、応答も毎回変わるので、テストではこれに差し替える。
//
// 応答の内容は、質問に含まれる「scenario:<名前>」で選ぶ(なければ質問をそのまま返す)。
// 環境変数: FAKE_CLAUDE_LOG (起動時の引数や受け取った質問を1行ずつ書き出す先)、FAKE_CLAUDE_DELAY_MS (出力の間隔)、
//          FAKE_CLAUDE_REPLIES (質問に合う応答を並べたJSON。[{ "match": 正規表現, "text": 応答, "delay": 間隔ms }]。デモ動画で使う)
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const argv = process.argv.slice(2);
const option = (name: string) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
const DELAY = Number(process.env.FAKE_CLAUDE_DELAY_MS ?? 5);
// /model で変わる
let MODEL = process.env.FAKE_CLAUDE_MODEL ?? "fake-claude-1";
const LAUNCH_MODE = option("--permission-mode") ?? "default";
// 会話の途中で set_permission_mode により変わる
let PERMISSION_MODE = LAUNCH_MODE;
const init = () => {
  log({ event: "init-mode", mode: PERMISSION_MODE });
  emit({ type: "system", subtype: "init", session_id: sessionId, model: MODEL, cwd: process.cwd(), permissionMode: PERMISSION_MODE, claude_code_version: "9.9.9", output_style: "default" });
};

const log = (entry: Record<string, unknown>) => {
  if (process.env.FAKE_CLAUDE_LOG) appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({ pid: process.pid, ...entry }) + "\n");
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const emit = (event: Record<string, unknown>) => process.stdout.write(JSON.stringify(event) + "\n");

// ---- 今の effort の問い合わせ(-p で /effort status だけを聞かれる) ----
// 本物は会話も記録も作らず、すぐに答えて終わる。モデルごとの既定値は本物に合わせて違う値にしている。
if (argv.at(-1) === "/effort status") {
  log({ event: "effort-status", argv });
  const effort = option("--effort");
  const fallback: Record<string, string> = { "fake-claude-1": "medium", "fake-claude-2": "xhigh" };
  const result = effort ? `Current effort level: ${effort} (fake)` : `Effort level: auto (currently ${fallback[option("--model") ?? MODEL] ?? "high"})`;
  process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result, total_cost_usd: 0 }) + "\n");
  process.exit(0);
}

// ---- セッションと会話の記録 ----
const resume = option("--resume");
const fork = argv.includes("--fork-session");
// /clear で新しい会話に切り替わると変わる
let sessionId = resume && !fork ? resume : option("--session-id") ?? crypto.randomUUID();
const transcript = (id: string) => join(homedir(), ".claude", "projects", process.cwd().replace(/[^a-zA-Z0-9]/g, "-"), `${id}.jsonl`);

log({ event: "start", argv, cwd: process.cwd(), sessionId, todoTools: process.env.CLAUDE_CODE_ENABLE_TODO_TOOLS });
if (resume && !existsSync(transcript(resume))) {
  process.stderr.write(`No conversation found with session ID: ${resume}\n`);
  log({ event: "exit", code: 1 });
  process.exit(1);
}
// 本物も、すでに記録のあるIDで新しく始めようとすると断る(続けるには --resume を使う)
if (!resume && option("--session-id") && existsSync(transcript(sessionId))) {
  process.stderr.write(`Error: Session ID ${sessionId} is already in use.\n`);
  log({ event: "exit", code: 1 });
  process.exit(1);
}
if (resume && fork) {
  mkdirSync(dirname(transcript(sessionId)), { recursive: true });
  copyFileSync(transcript(resume), transcript(sessionId));
}

function record(entry: Record<string, unknown>) {
  mkdirSync(dirname(transcript(sessionId)), { recursive: true });
  appendFileSync(transcript(sessionId), JSON.stringify({ isSidechain: false, sessionId, ...entry }) + "\n");
}

function pastPrompts(): string[] {
  if (!existsSync(transcript(sessionId))) return [];
  return readFileSync(transcript(sessionId), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
    .filter((e) => e.type === "user" && typeof e.message?.content === "string").map((e) => e.message.content);
}

// ---- 応答の組み立て ----
type Block =
  | { type: "text"; chunks: string[]; delay?: number }
  | { type: "thinking"; text: string }
  // ask: 実行する前に、本物と同じ形で許可を問い合わせる(答えが届くまで待つ)
  // write: 許可されたら、結果を返す前に本当にファイルを書く(相対パスは作業ディレクトリから)
  // sub: サブエージェントとして、中で動かすツール(本物と同じく parent_tool_use_id を付けて流す)
  // toolUseResult: 本物が結果に添える、ツールごとの詳しい情報(編集なら差分)
  | { type: "tool_use"; name: string; input: unknown; result: string; isError?: boolean; ask?: boolean; write?: { path: string; content: string }; sub?: { name: string; input: unknown; isError?: boolean; toolUseResult?: unknown }[]; toolUseResult?: unknown };
type Reply = { messages: Block[][]; error?: string; crash?: boolean; streamed?: boolean };

const DIAGRAM = [
  "```mermaid\n", "sequenceDiagram\n", "    participant U as ユーザー\n", "    participant A as API\n",
  "    U->>A: ログイン\n", "    alt 成功\n", "        A-->>U: 200\n", "    else 失敗\n", "        A-->>U: 401\n", "    end\n", "```\n",
];

// 用意された応答のうち、質問に合う最初のものを、数語ずつ流す
function scripted(prompt: string): Reply | null {
  if (!process.env.FAKE_CLAUDE_REPLIES) return null;
  const replies: { match: string; text: string; delay?: number }[] = JSON.parse(readFileSync(process.env.FAKE_CLAUDE_REPLIES, "utf8"));
  const found = replies.find((r) => new RegExp(r.match, "i").test(prompt));
  if (!found) return null;
  const words = found.text.split(/(?<=\s)/);
  const chunks: string[] = [];
  for (let i = 0; i < words.length; i += 3) chunks.push(words.slice(i, i + 3).join(""));
  return { messages: [[{ type: "text", chunks, delay: found.delay ?? 40 }]] };
}

function reply(prompt: string, history: string[]): Reply {
  const fromFile = scripted(prompt);
  if (fromFile) return fromFile;
  const scenario = prompt.match(/scenario:([a-z-]+)/)?.[1];
  const text = (...chunks: string[]): Block => ({ type: "text", chunks });
  const command = prompt.match(/^\/([a-z:-]+)/)?.[1];
  if (command) return { messages: [[text(`ran /${command}`)]] };
  switch (scenario) {
    case "diagram":
      return { messages: [[{ type: "text", chunks: ["認証の流れです。\n\n", ...DIAGRAM, "\n以上です。\n"], delay: Number(prompt.match(/delay:(\d+)/)?.[1] ?? DELAY) }]] };
    case "flowchart":
      return { messages: [[text("```mermaid\nflowchart LR\n  A[受付] --> B[検証]\n  B --> C[発行]\n```\n")]] };
    // 区切りのない長い語は、ラベルの幅の上限より長くても途中で折り返さずに枠を広げて描かれる
    case "long-label":
      return { messages: [[text("説明します。\n\n```mermaid\nflowchart LR\n  A[project-C/node_modules/react] --> S[(ストア上の実ファイル 1つだけ)]\n```\n")]] };
    case "wide": {
      const lines = Array.from({ length: 14 }, (_, i) => `  N${i}[サービス${i}] --> N${i + 1}[サービス${i + 1}]\n`);
      return { messages: [[text("```mermaid\nflowchart LR\n", ...lines, "```\n")]] };
    }
    case "broken-diagram":
      return { messages: [[text("```mermaid\nsequenceDiagram\n    これは図ではない ->>> ???\n```\n")]] };
    case "slow":
      return { messages: [[{ type: "text", chunks: Array.from({ length: 50 }, (_, i) => `ゆっくり${i} `), delay: 100 }]] };
    case "late":
      // 最初の文字が出るまで時間がかかる応答(考えている間に相当する)
      return { messages: [[{ type: "text", chunks: ["遅れて出る応答"], delay: Number(prompt.match(/delay:(\d+)/)?.[1] ?? 600) }]] };
    case "long":
      return { messages: [[text(...Array.from({ length: 80 }, (_, i) => `段落 ${i + 1}。これは長い応答の一部です。\n\n`))]] };
    case "code":
      return { messages: [[text("```ts\n// 足し算\nexport function add(a: number, b: number): number {\n  return a + b;\n}\n```\n")]] };
    case "two-codes":
      return { messages: [[text("先に書いたコード:\n\n```ts\nconst a = 1;\n```\n\n", ...Array.from({ length: 30 }, (_, i) => `間の段落 ${i + 1}。\n\n`), "後に書いたコード:\n\n```ts\nconst b = 2;\n```\n")]] };
    case "refs":
      return { messages: [[text(
        "実装は `host/main.ts:42` と `lua/emakicc/init.lua#L10-20` にあります。`README.md` も見てください。`console.log` は対象外です。\n\n",
        "[ドキュメント](https://example.com/docs) と [設計](docs/design.md) を参照。\n\n",
        "```ts\nconst path = \"src/not-a-link.ts:1\";\n```\n\n",
        ...Array.from({ length: 30 }, (_, i) => `間の段落 ${i + 1}。\n\n`),
        "最後は `last/one.ts` です。\n",
      )]] };
    case "tool-evil":
      // ファイル名にシェルのコマンドを仕込んだ、ツールの引数(リポジトリの中の文章から誘導されることがある)
      return { messages: [[{ type: "tool_use", name: "Read", input: { file_path: "evil`touch emakicc-pwned`$(touch emakicc-pwned2).ts" }, result: "x" }], [text("読みました。")]] };
    case "edit-file":
      // 書き換えた後も応答が続く(応答の途中で読み直せるかを確かめる)
      return { messages: [
        [{ type: "tool_use", name: "Write", input: { file_path: "edited.txt", content: "claude wrote this\n" }, result: "File created successfully", write: { path: "edited.txt", content: "claude wrote this\n" } }],
        [{ type: "text", chunks: ["書き", "ました", "。", "続けて", "説明", "します", "。"], delay: 300 }],
      ] };
    case "edit-diff": {
      // 本物と同じ形の編集結果。離れた2か所の書き換えと、長い新規ファイル。
      const original = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
      const created = Array.from({ length: 40 }, (_, i) => `new ${i + 1}`).join("\n") + "\n";
      const patch = [
        { oldStart: 1, oldLines: 3, newStart: 1, newLines: 3, lines: [" line 1", "-line 2", "+LINE 2", " line 3"] },
        { oldStart: 24, oldLines: 3, newStart: 24, newLines: 4, lines: [" line 24", "-line 25", "+LINE 25", "+added", " line 26"] },
      ];
      return { messages: [
        [{ type: "tool_use", name: "Edit", input: { file_path: "notes.txt", old_string: "line 2", new_string: "LINE 2" }, result: "The file notes.txt has been updated.",
          toolUseResult: { filePath: "notes.txt", oldString: "line 2", newString: "LINE 2", originalFile: original, structuredPatch: patch, userModified: false, replaceAll: false } }],
        // 2つの編集を画面の上と下に離す(画面の中央に近いほうを選ぶ動きを確かめる)
        [text(Array.from({ length: 40 }, (_, i) => `説明 ${i + 1}\n\n`).join(""))],
        [{ type: "tool_use", name: "Write", input: { file_path: "made.txt", content: created }, result: "File created successfully at: made.txt",
          toolUseResult: { type: "create", filePath: "made.txt", content: created, structuredPatch: [], originalFile: null } }],
        [text("直しました。")],
      ] };
    }
    case "tasks":
    case "tasks-done": {
      const done = scenario === "tasks-done";
      return { messages: [
        [{ type: "tool_use", name: "TaskCreate", input: { subject: "テストを書く", description: "失敗するテスト" }, result: "Task #1 created successfully: テストを書く" },
         { type: "tool_use", name: "TaskCreate", input: { subject: "実装する" }, result: "Task #2 created successfully: 実装する" },
         { type: "tool_use", name: "TaskCreate", input: { subject: "ドキュメントを直す" }, result: "Task #3 created successfully: ドキュメントを直す" }],
        [{ type: "tool_use", name: "TaskUpdate", input: { taskId: "1", status: "completed" }, result: "Updated task #1 status" },
         { type: "tool_use", name: "TaskUpdate", input: { taskId: "2", status: done ? "completed" : "in_progress" }, result: "Updated task #2 status" },
         ...(done ? [{ type: "tool_use" as const, name: "TaskUpdate", input: { taskId: "3", status: "deleted" }, result: "Updated task #3 status" }] : [])],
        [text("進めています。")],
      ] };
    }
    case "subagent":
      return { messages: [
        [{ type: "tool_use", name: "Agent", input: { description: "README を読む", prompt: "読んで" }, result: "1行目は # Title", sub: [
          { name: "Glob", input: { pattern: "*.md" } },
          ...Array.from({ length: 6 }, (_, i) => ({ name: "Read", input: { file_path: `doc${i + 1}.md` } })),
          { name: "Grep", input: { pattern: "TODO" }, isError: true },
        ] }],
        [text("調べ終わりました。")],
      ] };
    case "subagent-multi":
      return { messages: [
        [
          { type: "tool_use", name: "Agent", input: { description: "フロント調査", subagent_type: "Explore", prompt: "フロントを確認して" }, result: "フロントに問題はありません。", sub: [
            { name: "Read", input: { file_path: "web/app.ts" } },
          ] },
          { type: "tool_use", name: "Agent", input: { description: "バックエンド修正", subagent_type: "general-purpose", prompt: "sample.lua を直して" }, result: "sample.lua を修正しました。", sub: [
            { name: "Edit", input: { file_path: "sample.lua", old_string: "local line_1 = 1", new_string: "local line_1 = 99" }, toolUseResult: { originalFile: "local line_1 = 1\nlocal line_2 = 2\n", structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-local line_1 = 1", "+local line_1 = 99"] }] } },
          ] },
        ],
        [text("2件のサブエージェントが完了しました。")],
      ] };
    case "jp-link":
      return { messages: [[text("[メモ](設計/メモ.md) と [手順](docs/%E6%89%8B%E9%A0%86.md#L3) を参照。\n")]] };
    case "file-links":
      return { messages: [[text(
        "[notes.md](file:///work/notes.md#L3-L5) と [`init.lua:4`](file:///work/sub/init.lua:4) と [`sub.lua:2`](sub/sub.lua#L2) と [my file.md](<file:///work/my dir/my file.md#L2>) と [evil](file://evil.com/etc/passwd) と ![img](file:///work/secret.png) と [`host/main.ts:1`](https://github.com/org/repo/blob/main/host/main.ts#L1)\n",
      )]] };
    case "file-links-cwd": {
      const cwd = process.cwd();
      return { messages: [[text(
        `[notes](file://${cwd}/README.md#L3-L5) と [\`init.lua:4\`](file://${cwd}/sub/init.lua:4) と [my file.md](<file://${cwd}/my dir/my file.md#L2>)\n`,
      )]] };
    }
    case "pr-link":
      return { messages: [[text("PRを作成しました: https://github.com/org/repo/pull/123（draft、baseはmainです） と https://github.com/org/repo/pull/456(draft)\n")]] };
    case "table":
      return { messages: [[text("| 名前 | 値 |\n|---|---|\n| a | 1 |\n| b | 2 |\n")]] };
    case "markdown":
      return { messages: [[text("# 見出し1\n\n## 見出し2\n\n本文と `コード` と [リンク](https://example.com)。\n\n- 項目A\n- 項目B\n\n> 引用\n")]] };
    case "xss":
      return { messages: [[text('前<script>window.__pwned = "script"</script><img src="x" onerror="window.__pwned = \'img\'"><a href="javascript:window.__pwned=1">link</a>後\n')]] };
    case "thinking":
      return { messages: [[{ type: "thinking", text: "考えています" }, text("考えた結果です。")]] };
    case "tool":
      return { messages: [
        [text("ファイルを読みます。"), { type: "tool_use", name: "Read", input: { file_path: "src/auth.ts" }, result: "export const a = 1" }],
        [{ type: "tool_use", name: "Bash", input: { command: "bun test" }, result: "1 fail", isError: true }],
        [text("読み終わりました。")],
      ] };
    case "ask-write":
      return { messages: [
        [text("ファイルを書きます。"), { type: "tool_use", name: "Write", input: { file_path: "/work/a.txt", content: "hi\nthere" }, result: "File created successfully at: /work/a.txt", ask: true }],
        [text("書き終わりました。")],
      ] };
    case "ask-two":
      return { messages: [
        [{ type: "tool_use", name: "Write", input: { file_path: "/work/one.txt", content: "1" }, result: "File created successfully at: /work/one.txt", ask: true },
         { type: "tool_use", name: "Bash", input: { command: "make build" }, result: "built", ask: true }],
        [text("両方終わりました。")],
      ] };
    case "nostream":
      return { messages: [[text("ストリームなしの応答です。")]], streamed: false };
    case "fail":
      return { messages: [[text("途中まで")]], error: "API Error: 529 Overloaded" };
    case "crash":
      return { messages: [[text("落ちる直前")]], crash: true };
    case "history":
      return { messages: [[text(`これまでの質問: ${history.join(" / ")}`)]] };
    case "empty":
      return { messages: [[]] };
    default:
      return { messages: [[text("こたえ: ", prompt.slice(0, Math.ceil(prompt.length / 2)), prompt.slice(Math.ceil(prompt.length / 2)))]] };
  }
}

// ---- 許可の確認 ----
// 「今後も許可」と答えられた後は、同じ会話の間は確認しない(本物も許可の規則を覚える)
let autoAllow = false;
let requestSeq = 0;
const waiters = new Map<string, (response: any) => void>();

async function askPermission(name: string, input: unknown, toolUseId: string): Promise<"allow" | "deny" | "cancel"> {
  if (autoAllow) return "allow";
  const requestId = `fake-req-${process.pid}-${++requestSeq}`;
  const suggestions = [{ type: "setMode", mode: "acceptEdits", destination: "session" }];
  const answer = new Promise<any>((resolve) => waiters.set(requestId, resolve));
  emit({ type: "control_request", request_id: requestId, request: { subtype: "can_use_tool", tool_name: name, display_name: name, input, description: name, permission_suggestions: suggestions, tool_use_id: toolUseId } });
  log({ event: "permission_request", requestId, tool: name });
  const response = await answer;
  waiters.delete(requestId);
  log({ event: "permission_response", requestId, response });
  if (response?.behavior === "cancel") return "cancel";
  if (response?.updatedPermissions?.length) autoAllow = true;
  return response?.behavior === "allow" ? "allow" : "deny";
}

// 本物の initialize の答えと同じ形(内部向けの __ で始まるものも混ざる)
const COMMANDS = [
  { name: "compact", description: "Free up context by summarizing the conversation so far", argumentHint: "<optional custom summarization instructions>", builtin: true },
  { name: "context", description: "Show current context usage", argumentHint: "", builtin: true },
  { name: "clear", description: "Start a new session with empty context", argumentHint: "[name]", aliases: ["reset", "new"], builtin: true },
  { name: "__remote-workflow", description: "internal", argumentHint: "", builtin: true },
  { name: "tdd:red", description: "TDD赤フェーズ - 失敗するテストを書く (user)", argumentHint: "" },
];

async function runSubagent(parent: string, tools: { name: string; input: unknown; isError?: boolean; toolUseResult?: unknown }[], parentInput?: any) {
  const started = Date.now();
  const description = typeof parentInput?.description === "string" && parentInput.description ? parentInput.description : "調べる";
  const subagentType = typeof parentInput?.subagent_type === "string" && parentInput.subagent_type ? parentInput.subagent_type : "general-purpose";
  emit({ type: "system", subtype: "task_started", tool_use_id: parent, description, subagent_type: subagentType, session_id: sessionId });
  emit({ type: "user", message: { role: "user", content: [{ type: "text", text: "サブエージェントへの指示" }] }, parent_tool_use_id: parent, session_id: sessionId });
  for (const [n, t] of tools.entries()) {
    const id = `${parent}-sub-${n}`;
    emit({ type: "assistant", message: { id: `${id}-m`, role: "assistant", model: MODEL, content: [{ type: "tool_use", id, name: t.name, input: t.input }] }, parent_tool_use_id: parent, session_id: sessionId });
    await sleep(DELAY * 10);
    emit({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok", is_error: t.isError === true }] }, parent_tool_use_id: parent, session_id: sessionId, ...(t.toolUseResult !== undefined ? { tool_use_result: t.toolUseResult } : {}) });
    emit({ type: "system", subtype: "task_progress", tool_use_id: parent, description: `${t.name} を実行`, usage: { total_tokens: 100, tool_uses: n + 1, duration_ms: Date.now() - started + 75000 }, last_tool_name: t.name, session_id: sessionId });
  }
}

const MODELS = [
  { value: "default", resolvedModel: "fake-claude-1", displayName: "Default (recommended)", supportsAutoMode: true },
  { value: "fake", resolvedModel: "fake-claude-1", displayName: "Fake 1", supportsAutoMode: true },
  // auto モードに対応していないモデル
  { value: "fake2", resolvedModel: "fake-claude-2", displayName: "Fake 2" },
];
// 本物と同じく、--model には別名(fake2)もモデルのID(fake-claude-2)も渡せる
const launchModel = option("--model");
if (launchModel) MODEL = MODELS.find((m) => m.value === launchModel)?.resolvedModel ?? launchModel;

// ---- 1回のやり取り ----
let interrupted = false;
let messageSeq = 0;
let initialized = false;

const stream = (event: Record<string, unknown>) => emit({ type: "stream_event", event, session_id: sessionId, parent_tool_use_id: null });

async function turn(prompt: string) {
  log({ event: "prompt", text: prompt, sessionId });
  const history = pastPrompts();
  record({ type: "user", message: { role: "user", content: prompt } });
  interrupted = false;
  if (!initialized) {
    initialized = true;
    init();
  }
  const local = prompt.trim().match(/^\/(effort|model) (\S+)$/);
  if (local) {
    let text = `Set effort level to ${local[2]} (this session only)`;
    if (local[1] === "model") {
      // 本物と同じく、答えには ID ではなく表示名を入れる。既定に戻したときは "(default)" を付ける。
      const chosen = MODELS.find((m) => m.value === local[2] || m.resolvedModel === local[2]);
      const label = !chosen ? null : chosen.value === "default" ? `${MODELS.find((m) => m.value !== "default" && m.resolvedModel === chosen.resolvedModel)?.displayName} (default)` : chosen.displayName;
      text = label ? `Set model to \`${label}\` for this session only` : `Model '${local[2]}' not found`;
      if (chosen) {
        MODEL = chosen.resolvedModel;
        // 本物は新しいモデルの init を、次の質問の始まりまで出さない
        initialized = false;
      }
    }
    emit({ type: "assistant", message: { id: `local-${++messageSeq}`, role: "assistant", model: "<synthetic>", content: [{ type: "text", text }] }, session_id: sessionId, parent_tool_use_id: null });
    emit({ type: "result", subtype: "success", is_error: false, result: text, session_id: sessionId, total_cost_usd: 0, duration_api_ms: 0, ttft_ms: 0 });
    return;
  }
  if (prompt.trim() === "/clear") {
    // 本物は、会話を空にした印を出してから、新しいセッションとして続ける
    emit({ type: "conversation_reset", session_id: sessionId });
    sessionId = crypto.randomUUID();
    init();
    emit({ type: "result", subtype: "success", is_error: false, result: "", session_id: sessionId, duration_api_ms: 1, ttft_ms: 1 });
    return;
  }
  const r = reply(prompt, history);
  let last = "";
  for (const blocks of r.messages) {
    if (interrupted) break;
    const id = `msg_fake_${process.pid}_${++messageSeq}`;
    const content: any[] = [];
    if (r.streamed !== false) stream({ type: "message_start", message: { id, role: "assistant", model: MODEL, content: [] } });
    for (const [index, block] of blocks.entries()) {
      if (interrupted) break;
      if (block.type === "text") {
        let sent = "";
        if (r.streamed !== false) stream({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
        for (const chunk of block.chunks) {
          if (interrupted) break;
          await sleep(block.delay ?? DELAY);
          sent += chunk;
          if (r.streamed !== false) stream({ type: "content_block_delta", index, delta: { type: "text_delta", text: chunk } });
        }
        if (r.streamed !== false) stream({ type: "content_block_stop", index });
        content.push({ type: "text", text: sent });
        last = sent;
      } else if (block.type === "thinking") {
        stream({ type: "content_block_start", index, content_block: { type: "thinking", thinking: "" } });
        await sleep(DELAY);
        stream({ type: "content_block_delta", index, delta: { type: "thinking_delta", thinking: block.text } });
        stream({ type: "content_block_stop", index });
        content.push({ type: "thinking", thinking: block.text });
      } else {
        const toolId = `toolu_fake_${process.pid}_${messageSeq}_${index}`;
        const json = JSON.stringify(block.input);
        stream({ type: "content_block_start", index, content_block: { type: "tool_use", id: toolId, name: block.name, input: {} } });
        await sleep(DELAY);
        // 本物も引数を細切れに送ってくる
        stream({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: json.slice(0, 5) } });
        stream({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: json.slice(5) } });
        stream({ type: "content_block_stop", index });
        content.push({ type: "tool_use", id: toolId, name: block.name, input: block.input });
      }
    }
    if (r.crash) {
      process.stderr.write("fake-claude: crashed on purpose\n");
      log({ event: "exit", code: 3 });
      process.exit(3);
    }
    if (r.streamed !== false) stream({ type: "message_stop" });
    // 本物と同じく、使用量と上限の使用率も知らせる(状態表示の材料)
    emit({ type: "rate_limit_event", rate_limit_info: { status: "allowed", unifiedWindows: { seven_day: { utilization: 0.25, resetsAt: 1796479200, status: "allowed" } } }, session_id: sessionId });
    const message = { id, type: "message", role: "assistant", model: MODEL, content, usage: { input_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 990, output_tokens: 0 } };
    emit({ type: "assistant", message, session_id: sessionId, parent_tool_use_id: null });
    record({ type: "assistant", message });
    // 本物は、同じメッセージの中の複数のツールの許可を同時に問い合わせることがある
    const tools = blocks.flatMap((block, index) => (block.type === "tool_use" && !interrupted ? [{ block, index }] : []));
    await sleep(DELAY);
    const outcomes = await Promise.all(tools.map(({ block, index }) => (block.ask ? askPermission(block.name, block.input, content[index].id) : Promise.resolve("allow" as const))));
    for (const [n, { block, index }] of tools.entries()) {
      if (interrupted && outcomes[n] !== "cancel") continue;
      const denied = outcomes[n] !== "allow";
      if (!denied && block.sub) await runSubagent(content[index].id, block.sub, block.input);
      if (!denied && block.write) writeFileSync(block.write.path, block.write.content);
      const text = denied ? "The user doesn't want to proceed with this tool use. The tool use was rejected." : block.result;
      const result = { role: "user", content: [{ type: "tool_result", tool_use_id: content[index].id, content: text, is_error: denied || block.isError === true }] };
      const extra = !denied && block.toolUseResult !== undefined ? block.toolUseResult : undefined;
      emit({ type: "user", message: result, session_id: sessionId, parent_tool_use_id: null, tool_use_result: extra });
      // 記録では同じものが toolUseResult という名前で残る
      record({ type: "user", message: result, toolUseResult: extra });
    }
  }
  const failed = r.error !== undefined && !interrupted;
  if (interrupted) {
    log({ event: "interrupted", sessionId });
    // 本物は、中断されたことを利用者の発言として会話に残し、ターンを「実行中の失敗」として終わらせる
    const note = { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] };
    emit({ type: "user", message: note, session_id: sessionId, parent_tool_use_id: null });
    record({ type: "user", message: note });
  }
  emit({
    type: "result", subtype: failed || interrupted ? "error_during_execution" : "success", is_error: failed || interrupted,
    result: interrupted ? undefined : failed ? r.error : last, terminal_reason: interrupted ? "aborted_streaming" : undefined,
    session_id: sessionId, duration_api_ms: 1, ttft_ms: 1,
    total_cost_usd: 0.5, modelUsage: { [MODEL]: { contextWindow: 10000 } },
  });
}

// テスト用の MCP サーバー状態。FAKE_CLAUDE_MCP_SERVERS があればそれを使う。
type FakeMcpServer = {
  name: string;
  status: string;
  transport?: string;
  scope?: string;
  config?: { type?: string; url?: string };
  tools?: { name: string }[];
  error?: string;
  authUrl?: string;
  callbackExpected?: boolean;
};
const fakeMcpServers: FakeMcpServer[] = process.env.FAKE_CLAUDE_MCP_SERVERS
  ? JSON.parse(process.env.FAKE_CLAUDE_MCP_SERVERS)
  : [
      {
        name: "claude.ai Slack",
        status: "connected",
        transport: "claudeai-proxy",
        scope: "claudeai",
        config: { type: "claudeai-proxy", url: "https://mcp.slack.com/mcp" },
        tools: [{ name: "slack_send_message" }, { name: "slack_search_channels" }],
      },
      {
        name: "claude.ai Gmail",
        status: "needs-auth",
        transport: "claudeai-proxy",
        scope: "claudeai",
        config: { type: "claudeai-proxy", url: "https://gmailmcp.googleapis.com/mcp/v1" },
        authUrl: "https://claude.ai/mock-oauth/gmail",
        callbackExpected: false,
      },
      {
        name: "github-local",
        status: "needs-auth",
        transport: "http",
        scope: "project",
        config: { type: "http", url: "https://mcp.github.example/mcp" },
        authUrl: "https://mcp.github.example/authorize?state=mock123",
        callbackExpected: true,
      },
    ];
const fakeMcpAuthed = new Set<string>();

// 質問は届いた順に1つずつ処理する。中断の要求だけは、処理の途中でも受け付ける。
let queue: Promise<void> = Promise.resolve();
let buf = "";
// 長い行は読み込みの境目で1文字の途中で切れることがある。かたまりごとに文字へ直すと、そこが化ける。
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.type === "control_request" && msg.request?.subtype === "interrupt") {
      log({ event: "interrupt", sessionId });
      interrupted = true;
      // 答えを待っている確認は、本物と同じく取り下げる
      for (const [requestId, resolve] of waiters) {
        emit({ type: "control_cancel_request", request_id: requestId });
        resolve({ behavior: "cancel" });
      }
      emit({ type: "control_response", response: { subtype: "success", request_id: msg.request_id, response: { still_queued: [] } } });
    } else if (msg.type === "control_request" && msg.request?.subtype === "set_permission_mode") {
      // 本物と同じく、起動時に許していなければ bypassPermissions は断り、変えたら status で知らせる
      const mode = msg.request.mode;
      log({ event: "set-permission-mode", mode });
      if (mode === "bypassPermissions" && LAUNCH_MODE !== "bypassPermissions") {
        emit({ type: "control_response", response: { subtype: "error", request_id: msg.request_id, error: "Cannot set permission mode to bypassPermissions because the session was not launched with --dangerously-skip-permissions", error_code: "bypass_not_launched" } });
      } else {
        PERMISSION_MODE = mode;
        emit({ type: "control_response", response: { subtype: "success", request_id: msg.request_id, response: { mode } } });
        emit({ type: "system", subtype: "status", status: null, permissionMode: mode, session_id: sessionId });
      }
    } else if (msg.type === "control_request" && msg.request?.subtype === "initialize") {
      log({ event: "initialize" });
      emit({ type: "control_response", response: { subtype: "success", request_id: msg.request_id, response: { commands: COMMANDS, models: MODELS, current_permission_mode: PERMISSION_MODE } } });
    } else if (msg.type === "control_request" && msg.request?.subtype === "mcp_status") {
      log({ event: "mcp_status" });
      const list = fakeMcpServers.map(({ authUrl: _a, callbackExpected: _c, ...rest }) => rest);
      emit({ type: "control_response", response: { subtype: "success", request_id: msg.request_id, response: { mcpServers: list, connectorsPending: false } } });
    } else if (msg.type === "control_request" && msg.request?.subtype === "mcp_authenticate") {
      const serverName = String(msg.request.serverName ?? "");
      log({ event: "mcp_authenticate", serverName });
      const found = fakeMcpServers.find((s) => s.name === serverName);
      if (!found) {
        emit({ type: "control_response", response: { subtype: "error", request_id: msg.request_id, error: `Server not found: ${serverName}` } });
      } else {
        fakeMcpAuthed.add(serverName);
        emit({
          type: "control_response",
          response: {
            subtype: "success",
            request_id: msg.request_id,
            response: {
              authUrl: found.authUrl ?? `https://auth.example.com/mcp/${encodeURIComponent(serverName)}`,
              requiresUserAction: true,
              callbackExpected: found.callbackExpected === true,
            },
          },
        });
      }
    } else if (msg.type === "control_request" && msg.request?.subtype === "mcp_reconnect") {
      const serverName = String(msg.request.serverName ?? "");
      log({ event: "mcp_reconnect", serverName });
      const found = fakeMcpServers.find((s) => s.name === serverName);
      if (!found) {
        emit({ type: "control_response", response: { subtype: "error", request_id: msg.request_id, error: `Server not found: ${serverName}` } });
      } else {
        if (fakeMcpAuthed.has(serverName)) found.status = "connected";
        emit({ type: "control_response", response: { subtype: "success", request_id: msg.request_id } });
      }
    } else if (msg.type === "control_response") {
      waiters.get(msg.response?.request_id)?.(msg.response?.response);
    } else if (msg.type === "user") {
      const content = msg.message?.content;
      if (Array.isArray(content)) {
        const images = content.filter((b: any) => b?.type === "image");
        const textPart = content.filter((b: any) => b?.type === "text").map((b: any) => String(b.text ?? "")).join("\n");
        if (images.length > 0) {
          log({
            event: "prompt-images",
            count: images.length,
            mediaTypes: images.map((b: any) => b?.source?.media_type ?? ""),
            bytes: images.map((b: any) => (typeof b?.source?.data === "string" ? Buffer.from(b.source.data, "base64").length : 0)),
          });
        }
        const label = images.length > 0 ? (textPart ? `${textPart} [画像${images.length}枚]` : `[画像${images.length}枚]`) : textPart;
        queue = queue.then(() => turn(label));
      } else {
        queue = queue.then(() => turn(typeof content === "string" ? content : JSON.stringify(content)));
      }
    }
  }
});
process.stdin.on("end", () => { log({ event: "exit", code: 0 }); process.exit(0); });
process.on("SIGTERM", () => { log({ event: "exit", signal: "SIGTERM" }); process.exit(143); });
