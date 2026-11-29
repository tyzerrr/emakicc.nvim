// 計測とデモに使うダミーの会話画面。実物の会話画面と同じ重さになるよう、markdown・コード・mermaid を本当に描く。
import { marked } from "marked";
import hljs from "highlight.js/lib/common";
import mermaid from "mermaid";

mermaid.initialize({ startOnLoad: false, theme: "dark", securityLevel: "loose", fontFamily: "-apple-system, sans-serif" });

const SEQ = "```mermaid\nsequenceDiagram\n  participant N as Neovim\n  participant H as ホスト\n  participant C as Chromium\n  participant G as Ghostty\n  N->>H: キー入力 (j)\n  H->>C: スクロール\n  C-->>H: 描いた画面\n  H->>N: 画像の場所\n  N->>G: 表示の命令\n  G-->>N: 完了\n```";
const FLOW = "```mermaid\nflowchart LR\n  A[リクエスト] --> B{認証済み?}\n  B -- はい --> C[ハンドラ]\n  B -- いいえ --> D[401 を返す]\n  C --> E[(DB)]\n  C --> F[キャッシュ]\n  E --> G[応答]\n  F --> G\n```";
const CODE = "```ts\nexport async function login(req: Request): Promise<Response> {\n  const { email, password } = await req.json();\n  const user = await db.users.findByEmail(email);\n  if (!user || !(await verify(password, user.hash))) {\n    return new Response(\"unauthorized\", { status: 401 }); // 理由は返さない\n  }\n  const token = await sign({ sub: user.id }, { expiresIn: \"15m\" });\n  return Response.json({ token });\n}\n```";
const TABLE = "| 項目 | 値 | 備考 |\n|---|---|---|\n| アクセストークン | 15 分 | 短くして漏えいの影響を抑える |\n| リフレッシュトークン | 30 日 | 使うたびに入れ替える |\n| 保存先 | Cookie | `HttpOnly` と `Secure` を付ける |";

const QUESTIONS = ["認証の流れをシーケンス図で見せて", "リクエストがどう処理されるか図にして", "ログイン処理のコードを見せて", "トークンの設定を表にまとめて"];
const ANSWERS = [
  `## 認証の流れ\n\nログインからトークンの更新までは次のとおりです。\n\n${SEQ}\n\nポイントは 3 つあります。\n\n- 画面を描くのは **Chromium** で、Neovim は場所を伝えるだけです\n- 画像の本体は端末に流しません\n- キー入力は Neovim が受けて転送します`,
  `## リクエストの処理\n\n${FLOW}\n\n認証に失敗したときは、ハンドラに入る前に \`401\` を返します。キャッシュに当たった場合は DB を読みません。`,
  `## ログイン処理\n\n${CODE}\n\n失敗の理由を返さないのは、メールアドレスが登録済みかどうかを外から探れないようにするためです。`,
  `## トークンの設定\n\n${TABLE}\n\nリフレッシュトークンは使うたびに新しいものと入れ替えます。古いものがもう一度使われたら、盗まれたとみなして全部を無効にします。`,
];

const chat = document.getElementById("chat")!;
let seq = 0;

async function renderInto(el: HTMLElement, md: string) {
  el.innerHTML = marked.parse(md) as string;
  el.querySelectorAll("pre code").forEach((c) => {
    const lang = [...c.classList].find((x) => x.startsWith("language-"))?.slice(9);
    if (lang === "mermaid") return;
    hljs.highlightElement(c as HTMLElement);
  });
  for (const c of el.querySelectorAll("pre code.language-mermaid")) {
    const box = document.createElement("div");
    box.className = "mermaid-box";
    try {
      const { svg } = await mermaid.render(`m${seq++}`, c.textContent ?? "");
      box.innerHTML = svg;
    } catch {
      // 書きかけの図は文法エラーになるので、書き終わるまではソースのまま見せる
      continue;
    }
    c.parentElement!.replaceWith(box);
  }
}

function add(role: "user" | "assistant"): HTMLElement {
  const el = document.createElement("div");
  el.className = `msg ${role}`;
  chat.appendChild(el);
  return el;
}

const emakicc = {
  ready: null as Promise<void> | null,
  scrollBy(dy: number) { window.scrollBy(0, dy); },
  wheel(dx: number, dy: number) { window.scrollBy(dx, dy); },
  scrollTo(y: number) { window.scrollTo(0, y); },
  bottom() { window.scrollTo(0, document.documentElement.scrollHeight); },
  maxScroll() { return document.documentElement.scrollHeight - window.innerHeight; },
  // 応答が少しずつ届く様子を再現する。charsPerSec 文字/秒で末尾に足していき、終わったら解決する。
  stream(charsPerSec = 120, which = 0): Promise<number> {
    add("user").textContent = QUESTIONS[which % 4];
    const el = add("assistant");
    const full = ANSWERS[which % 4];
    let shown = 0, updates = 0, busy = false;
    const t0 = performance.now();
    return new Promise((resolve) => {
      const tick = async () => {
        if (busy) return;
        const want = Math.min(full.length, Math.floor(((performance.now() - t0) / 1000) * charsPerSec));
        if (want === shown) return;
        busy = true;
        shown = want;
        await renderInto(el, full.slice(0, shown));
        updates++;
        emakicc.bottom();
        busy = false;
        if (shown >= full.length) { clearInterval(timer); resolve(updates); }
      };
      const timer = setInterval(tick, 16);
    });
  },
};
(window as any).emakicc = emakicc;

emakicc.ready = (async () => {
  for (let i = 0; i < 16; i++) {
    add("user").textContent = QUESTIONS[i % 4];
    await renderInto(add("assistant"), ANSWERS[i % 4]);
  }
})();
