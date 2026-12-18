// 会話の中のファイルの場所(`host/main.ts:42` や `file:///abs/path.ts#L42` など)を読み取る。画面に依存しない。
export type FileRef = { path: string; line?: number; col?: number };
export type ParseFileRefOptions = {
  // markdown のリンク先(<a href>)など、ファイル参照として明示された文字列でのみ空白や括弧を許す
  inLink?: boolean;
};

// 文章の中の `a.b` のような語をファイルと取り違えないよう、拡張子は知られたものだけを受け付ける
const EXTENSIONS = new Set(
  "lua ts tsx js jsx mjs cjs mts cts json jsonc md mdx py pyi go rs c h cc cpp hpp java kt swift rb php sh bash zsh fish toml yaml yml nix css scss sass less html vue svelte astro prisma txt vim sql lock conf cfg ini env xml csv graphql proto tf tfvars hcl mod sum work diff patch rst adoc org tex dart zig scala clj ex exs hs cs".split(" "),
);
const BARE_NAMES = new Set(["Makefile", "Dockerfile", "Containerfile", "LICENSE", "README", "Gemfile", "Rakefile", "Procfile", "Justfile", "justfile"]);
const DOTFILES = new Set([".gitignore", ".gitattributes", ".gitmodules", ".gitconfig", ".editorconfig", ".env", ".envrc", ".npmrc", ".nvmrc", ".prettierrc", ".eslintrc", ".zshrc", ".bashrc", ".zshenv", ".zprofile", ".vimrc"]);

// 先頭の ./ ~/ / @ の後に、空白や記号を含まないパス。日本語など文字としてのものは通す。
// 各部分の先頭が - のものは、ファイルではなくコマンドのオプションに見えるので通さない。
const SEGMENT = "[\\p{L}\\p{N}_@.][\\p{L}\\p{N}_@.\\-]*";
const PATH = new RegExp(`^@?((?:~/|\\.{1,2}/|/)?${SEGMENT}(?:/${SEGMENT})*)$`, "u");
// markdown の <a href> では空白や Next.js の [id] / (auth) を含むパスも受け付ける。
// : # ? など位置指定やクエリの区切りが壊れた形で残っているものは弾く。
const LINK_SEGMENT = "[\\p{L}\\p{N}_@. ()\\[\\]+,~\\-]*[\\p{L}\\p{N}_@.()\\[\\]+,~\\-]+";
const LINK_PATH = new RegExp(`^@?((?:~/|\\.{1,2}/|/)?${LINK_SEGMENT}(?:/${LINK_SEGMENT})*)$`, "u");
// :42 :42:7 :42-50 #L42 #L42C7 #L42-50 #L42-L50
const POSITION_TAIL = /(?::(\d+)(?::(\d+))?(?:-\d+)?|#L(\d+)(?:C(\d+)|-L?\d+)?)$/;

function isKnownFileName(name: string): boolean {
  if (BARE_NAMES.has(name) || DOTFILES.has(name)) return true;
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return false;
  const ext = name.slice(dot + 1).toLowerCase();
  return EXTENSIONS.has(ext);
}

export function parseFileRef(text: string, opts: ParseFileRefOptions = {}): FileRef | null {
  let input = text.trim();
  if (!input || /[\x00-\x1f\x7f]/.test(input)) return null;

  let isFileUrl = false;
  if (/^file:/i.test(input)) {
    const fileMatch = input.match(/^file:\/\/(?:localhost)?(\/.*)$/i);
    if (!fileMatch) return null;
    input = fileMatch[1];
    isFileUrl = true;
  }

  const pos = input.match(POSITION_TAIL);
  const head = pos ? input.slice(0, pos.index) : input;

  let line: number | undefined;
  let col: number | undefined;
  if (pos) {
    line = Number(pos[1] ?? pos[3]);
    if (line < 1) return null;
    const rawCol = pos[2] ?? pos[4];
    if (rawCol !== undefined) {
      const parsedCol = Number(rawCol);
      if (parsedCol >= 1) col = parsedCol;
    }
  }

  let path: string;
  if (isFileUrl) {
    if (head.length < 2 || !head.startsWith("/")) return null;
    path = head;
  } else {
    const match = head.match(opts.inLink ? LINK_PATH : PATH);
    if (!match) return null;
    path = match[1];
    const name = path.slice(path.lastIndexOf("/") + 1);
    if (!isKnownFileName(name)) return null;
  }

  const ref: FileRef = { path };
  if (line !== undefined) ref.line = line;
  if (col !== undefined) ref.col = col;
  return ref;
}
