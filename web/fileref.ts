// 会話の中のファイルの場所(`host/main.ts:42` など)を読み取る。画面に依存しない。
export type FileRef = { path: string; line?: number; col?: number };

// 文章の中の `a.b` のような語をファイルと取り違えないよう、拡張子は知られたものだけを受け付ける
const EXTENSIONS = new Set(
  "lua ts tsx js jsx mjs cjs json jsonc md mdx py go rs c h cc cpp hpp java kt swift rb php sh bash zsh fish toml yaml yml nix css scss html vue svelte txt vim sql lock conf cfg ini env xml csv graphql proto tf".split(" "),
);
const BARE_NAMES = new Set(["Makefile", "Dockerfile", "LICENSE", "README", "Gemfile", "Rakefile", "Procfile"]);

// 先頭の ./ ~/ / @ の後に、空白や記号を含まないパス。日本語など文字としてのものは通す。
// 各部分の先頭が - のものは、ファイルではなくコマンドのオプションに見えるので通さない。
const SEGMENT = "[\\p{L}\\p{N}_@.][\\p{L}\\p{N}_@.\\-]*";
const PATH = new RegExp(`^@?((?:~/|\\.{1,2}/|/)?${SEGMENT}(?:/${SEGMENT})*)$`, "u");
// :42 :42:7 :42-50 #L42 #L42-50 #L42-L50
const POSITION = /^(?::(\d+)(?::(\d+))?(?:-\d+)?|#L(\d+)(?:-L?\d+)?)$/;

export function parseFileRef(text: string): FileRef | null {
  const trimmed = text.trim();
  const split = trimmed.match(/^(.*?)((?::\d|#L\d).*)?$/s);
  if (!split) return null;
  const [, head, tail] = split;
  const match = head.match(PATH);
  if (!match) return null;
  const path = match[1];
  const name = path.slice(path.lastIndexOf("/") + 1);
  const ext = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1) : "";
  if (!(ext ? EXTENSIONS.has(ext) && name.length > ext.length + 1 : BARE_NAMES.has(name))) return null;
  if (!tail) return { path };
  const pos = tail.match(POSITION);
  if (!pos) return null;
  const line = Number(pos[1] ?? pos[3]);
  if (line < 1) return null;
  return pos[2] ? { path, line, col: Number(pos[2]) } : { path, line };
}
