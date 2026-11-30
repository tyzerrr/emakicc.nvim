# emakicc.nvim

[English](README.md)

Neovim の分割ウィンドウの中で、Claude Code を TUI ではなく GUI の見た目で使うためのプラグインです。mermaid の図、表、コードブロックがデスクトップアプリと同じように描かれます。Neovim から出る必要はありません。

![デモ: Neovim から質問し、図が流れながら描かれ、図を拡大し、カラースキームの切り替えに会話画面が追従する様子](docs/demo.gif)

<sub>[高画質の動画](docs/demo.mp4)。このデモは画面の録画ではなく、生成したものです。本物の Neovim を動かして、その画面の内容と端末へ送られた画像を記録し、描き直しています。応答は台本どおりのものです。`make demo-video` で作り直せます。</sub>

名前は「絵巻（emaki）」と Claude Code の「cc」を合わせたものです。絵の入った会話を、巻物のようにスクロールして読み進めます。

> 実験中のプロジェクトです。macOS の Ghostty と Rex で試しています。

## できること

- **応答の描画**: markdown、ハイライトされたコード、表、mermaid の図を描きます。図は受信している途中から描かれ、行が届くたびに育ちます。
- **図の拡大ビューア**: 図を全幅のビューアで開き、トラックパッド、マウス、キーで移動と拡大縮小ができます。今どこを見ているかは全体図で分かります。
- **タブで扱うセッション**: 新しい会話を始める、過去の会話を一覧から選んで再開する、今の会話の文脈を引き継いだ別の会話を始める、ができます。
- **コピー**: コードブロック、図の元の記述、応答全体を、キーかクリックで Neovim のレジスタへコピーできます。
- **許可の確認**: Claude がファイルの書き込みやコマンドの実行の許可を求めてきたら、何をするのかをカードで見せます。キー（`y` / `a` / `n`）かクリックで答えられます。
- **エディタとの連携**: ビジュアルモードの選択範囲を、`@ファイル#L3-5` の形で入力欄に入れられます。
- **カラースキームに合わせた色**: 会話画面、コード、図を、Neovim で使っているカラースキームの色で描きます。開いている間に `:colorscheme` で切り替えても追従します。
- **Neovim のままの入力**: 入力欄は普通のバッファなので、編集のキーがそのまま使えます。会話は `j` / `k` やトラックパッドでスクロールできます。

## 必要なもの

- Neovim 0.12 以降
- kitty graphics protocol と unicode プレースホルダに対応した端末。Ghostty と Rex を対象にしています。tmux の中では試していません。
- [Bun](https://bun.sh)
- Google Chrome。既定のパスは macOS のものです。別の実行ファイルを使うときは `EMAKICC_CHROME` で指定します。
- ログイン済みの [Claude Code](https://claude.com/claude-code) の CLI（`claude`）

## インストール

lazy.nvim の場合:

```lua
{
  "tyzerrr/emakicc.nvim",
  build = "bun install && make web",
  opts = {},
  keys = {
    { "<leader>ac", function() require("emakicc").toggle() end, desc = "Claude Code を出す・隠す" },
    { "<leader>an", function() require("emakicc").new_session() end, desc = "新しい会話" },
    { "<leader>ar", function() require("emakicc").resume_session() end, desc = "過去の会話を再開" },
    { "<leader>ad", function() require("emakicc").fork_session() end, desc = "文脈を引き継いで新しい会話" },
    { "<leader>ax", function() require("emakicc").close_tab() end, desc = "会話のタブを閉じる" },
    { "<leader>af", function() require("emakicc").toggle_width() end, desc = "会話画面の幅を切り替える" },
    { "]a", function() require("emakicc").next_tab() end, desc = "次の会話" },
    { "[a", function() require("emakicc").prev_tab() end, desc = "前の会話" },
    { "<C-l>", function() require("emakicc").send_selection() end, mode = "v", desc = "選択範囲を会話に入れる" },
  },
}
```

リポジトリは今のところ private です。ローカルに clone したものを使うときは、1 行目を `dir = "~/path/to/emakicc.nvim"` に置き換え、`:Lazy build emakicc.nvim` を 1 回実行してください。

`build` は、会話画面を `web/dist` にまとめる処理です。まとめる前に会話画面を開くと、実行すべきコマンドがエラーとして表示されます。

自分の設定を変えずに試すには、リポジトリを clone して、対応している端末の中で `make demo` を実行します。上と同じキーを割り当てた最小の設定で Neovim が起動します。

## 使い方

### セッション

| 関数 | コマンド | 動作 |
|---|---|---|
| `toggle()` | `:EmakiccToggle` | 会話画面を出す・隠す。隠しても会話は動き続けます。 |
| `new_session()` | `:EmakiccNew` | 新しい会話を、新しいタブで始めます。 |
| `resume_session()` | `:EmakiccResume` | このディレクトリの過去の会話を選んで、続きから再開します。 |
| `fork_session()` | `:EmakiccFork` | 今の会話の文脈を引き継いだ、別の会話を始めます。元の会話はそのまま残ります。 |
| `next_tab()` / `prev_tab()` | `:EmakiccNext` / `:EmakiccPrev` | タブを切り替えます。 |
| `close_tab()` | `:EmakiccCloseTab` | 今のタブを閉じます（確認あり）。 |
| `send_selection()` | `:EmakiccSend` | 選択範囲を `@ファイル#L3-5` の形で入力欄に入れます。 |
| `close()` | `:EmakiccClose` | すべて終了します（全部の会話、Chrome、会話画面）。 |

タブは入力欄の上に並びます。裏のタブで応答が終わると ✓ が付きます。再開や引き継ぎで開いたタブには、それまでの会話が表示されます。

一覧に出る過去の会話は、Claude Code が今の作業ディレクトリに対して保存しているものです。

### 入力欄と会話画面

| 場所 | キー | 動作 |
|---|---|---|
| 入力欄 | `Enter` | 送信 |
| 入力欄（挿入） | `Shift+Enter` | 改行 |
| 入力欄（ノーマル） | `<C-d>` `<C-u>` `<C-e>` `<C-y>` | 会話をスクロール |
| 入力欄（ノーマル） | `<C-c>` | 応答を中断 |
| 会話画面 | `j` `k` `<C-d>` `<C-u>` `gg` `G` | スクロール |
| 会話画面 | `i` / `Enter` | 入力欄へ移る |
| 会話画面 | `f` | 全幅と元の幅を切り替える |
| 会話画面の上にマウスがあるとき | トラックパッド / ホイール | スクロール（フォーカスがどこにあっても効く） |
| どちらも | `q` | 会話画面を隠す |

### コピー

会話は画像なので、文字を選択できません。代わりにコピーします。文字は、無名レジスタ、`"0`、`"+`（クリップボードが使える Neovim のとき）に、行単位で入ります。`p` で行ごと貼り付けられます。

| 場所 | キー | コピーするもの |
|---|---|---|
| 入力欄・会話画面（ノーマル） | `gy` | 会話画面の中央にいちばん近いコードブロック。mermaid の図なら、その元の記述。 |
| 入力欄・会話画面（ノーマル） | `gY` | 直近の応答（markdown のまま） |
| コードブロック・図 | **コピー** をクリック | そのブロック |
| どこでも | `:EmakiccYankCode` `:EmakiccYankResponse` | `gy` `gY` と同じ。エディタのウィンドウから使うとき用 |

### 許可の確認

Claude Code は、ツールを使ってよいかをほとんどの場合あなたの設定（`settings.json` の `permissions` と許可のモード）で決めます。設定で決まらないものだけを画面で尋ねます。会話の中のカードに、コマンド、または書き込むファイルと内容を出し、入力欄の上の状態表示に、何を待っているかを出します。

| 場所 | キー | 動作 |
|---|---|---|
| 入力欄・会話画面（ノーマル） | `y` | 今回だけ許可 |
| 入力欄・会話画面（ノーマル） | `a` | 許可して、今後も許可する。何を覚えるか（このセッションの編集すべて、または Claude Code の設定に保存する規則）はカードに書いてあります。 |
| 入力欄・会話画面（ノーマル） | `n` | 拒否。Claude に伝わり、そのまま続きます。 |
| カード | ボタンをクリック | そのカードに答える |
| どこでも | `:EmakiccAllow` `:EmakiccAllowAlways` `:EmakiccDeny` | `y` `a` `n` と同じ。エディタのウィンドウから答えるとき用 |

- 同時に複数の確認が待っているときは、キーでは古いものから答えます。残りの数は状態表示に出ます。
- 待っているものがないときは、`y` `a` `n` はふだんの働きのままです。
- 会話画面を隠している、または別のタブが待っているときは、通知が出て、そのタブに `!` が付きます。答えるまで Claude は先へ進みません。
- `Ctrl-C` で応答を中断すると、待っていた確認は取り下げられます。
- もっと多く尋ねたいときは、`permission_mode = "manual"`（下の設定）にするか、Claude Code の権限設定を絞ってください。

### 図の拡大ビューア

| 操作 | 動作 |
|---|---|
| 図の **⤢** をクリック / 図をダブルクリック / `z` | ビューアを開く。`z` は画面の中央にいちばん近い図を開きます。 |
| ドラッグ / 2 本指スクロール / `h` `j` `k` `l` | 移動 |
| `Ctrl` + スクロール / `i` `o` / ツールバーのボタン | 拡大・縮小。スクロールはポインタの位置を中心に拡大します。 |
| 全体図をクリック | 図のその位置へ移動 |
| `r` / ツールバーのボタン | 全体を表示 |
| `q` / `Esc` / ✕ | ビューアを閉じる |

ビューアを開いている間は会話画面が全幅に広がり、閉じると元の幅に戻ります。拡大は本来の大きさの 3 倍までです。

![全体図の付いた拡大ビューア](docs/viewer-zoomed.png)

## 設定

`setup()`（lazy.nvim では `opts`）に渡します。書いてある値が既定です。

```lua
require("emakicc").setup({
  width_percentage = 0.5,   -- 会話画面の幅（画面全体に対する割合）
  input_height = 5,         -- 入力欄の高さ（行数）
  wheel_step = nil,         -- ホイール 1 回で進む量（ピクセル）。既定は 3 行ぶん
  wheel_zoom = 0.03,        -- Ctrl+スクロール 1 回の拡大率の変化（約 3%）
  viewer_fullwidth = true,  -- 拡大ビューアを開いている間、会話画面を全幅にする
  append_system_prompt = nil, -- Claude への追加の指示。既定は「図は mermaid で書く」
  permission_mode = nil,    -- Claude Code の許可のモード（"manual"、"acceptEdits" など）。nil なら設定に従う
  claude_cmd = "claude",
  bun = "bun",
  dpr = nil,                -- 画面の倍率。nil ならマスの大きさから推し量る
  theme = nil,              -- nil ならカラースキームに合わせる。下の「色」を参照
})
```

### 色

既定では、会話画面の色を今のカラースキームから取り、カラースキームが変わると合わせ直します。

| 会話画面の部分 | ハイライトグループ |
|---|---|
| 背景と文字 | `Normal` |
| 補助的な文字 | `Comment` |
| リンクと図の枠 | `Function` |
| 見出し | `Title` |
| ツールの結果とエラー | `DiagnosticOk`、`DiagnosticError`、`DiagnosticWarn` |
| コード | `Keyword`、`String`、`Comment`、`Function`、`Number`、`@property`、`Type` |

コードブロックの地の色と枠の色は、背景色と文字色を混ぜて作ります。

`Normal` に背景色がない（背景を透過にしている）場合、会話画面は透過にできないので、`'background'` に応じた内蔵の暗い色か明るい色を背景に使います。端末の背景色に合わせたいときは `bg` を指定してください。

```lua
theme = { bg = "#1a1b26" }   -- 一部の色だけ指定する（#rrggbb の形のみ）
theme = false                -- カラースキームに合わせず、内蔵の暗い配色を使う
```

指定できる名前は `bg`、`fg`、`dim`、`accent`、`heading`、`ok`、`err`、`warn`、`card`、`user`、`line`、`border` と、コード用の `syn_keyword`、`syn_string`、`syn_comment`、`syn_func`、`syn_number`、`syn_attr`、`syn_type` です。

## 仕組み

```
Neovim（Lua）                              ホスト（Bun で動く TypeScript）
 入力した文章を送る ─────────────────────▶ `claude -p` を動かし、流れてくるイベントを読む
 キー・ホイール・マウスの操作を送る ──────▶ 画面なしの Chrome の会話画面を更新・操作する
 端末に「この画像を出せ」と書く ◀────────── 変化した画面を 1 コマずつ PNG ファイルに書く
```

- Claude Code は画面なしで動かします（`claude -p --output-format stream-json --include-partial-messages`）。TUI は使いません。
- 会話画面は、unicode プレースホルダのマスで埋めたバッファです。端末はそのマスの位置に画像を描くので、Neovim の再描画や分割に画像が追従します。
- 画像の本体は端末に流しません。ホストが一時ファイルに書き、Neovim はその場所だけを送ります（kitty graphics protocol の `t=t`）。
- 端末に書き込むのは Neovim だけです（`nvim_ui_send`）。

## 速さ

M4 Pro、Ghostty 1.4.0、Neovim 0.12.6 で測りました。遅れは、操作してから Neovim が画像の命令を書くまでの時間です。

| 画像の大きさ | スクロールの遅れ（中央値 / 95%） | 押しっぱなしのスクロール |
|---|---|---|
| 448×969 | 16 ms / 31 ms | 毎秒 58 コマ |
| 896×1938 | 24 ms / 36 ms | 毎秒 56 コマ |
| 1164×2518 | 34 ms / 48 ms | 毎秒 60 コマ |

端末が 1 コマを読み込むのに、さらに 1〜3 ms かかります。画面が変わらない間は何も描き直しません。

待ち時間のほとんどは Claude Code 自身のものです。5 種類の質問で比べたところ、Claude Code が最初の文字を出すまでに 2〜18 秒かかったのに対し、会話画面は更新が届いてから 0.02〜0.06 秒で表示していました。

## 制約

- **Claude は、選択式の質問や計画の承認の依頼をできません。** 許可の確認はできますが、`AskUserQuestion`、`EnterPlanMode`、`ExitPlanMode` のツールはまだ画面がないので、無効にしてあります。
- **会話は画像です。** その文章を Neovim で選択したり検索したりはできません。コードブロックと応答はコピーできます（「コピー」を参照）。
- **マウスの精度は 1 マスです。** 端末はポインタの位置をマス単位で伝えるので、ドラッグでの移動は 1 マスずつになります。
- **狭い会話画面では、横に長い図が小さくなります。** `f` か拡大ビューアを使ってください。
- **Linux と tmux の中では試していません。**

## 開発

```sh
bun install
make test    # 型チェックと単体テスト（Bun と plenary）。数秒で終わる
make e2e     # e2e テスト。4 分ほどかかる
make demo    # 最小の設定で Neovim を起動
make bench   # Ghostty のウィンドウを開いて遅れを測る
make demo-video  # docs/demo.gif と docs/demo.mp4 を作り直す（ffmpeg が必要）
```

`bench/` には、擬似的な端末の中で Neovim を動かすスクリプト（`pty-*.py`）と、実際の設定との衝突を調べるスクリプト（`compat_check.lua`）もあります。

### e2e テスト

e2e テストは、本物のホスト、画面なしの Chrome、会話画面、Neovim を動かします。差し替えるのは次の 2 つだけです。

- **Claude Code** の代わりに `e2e/fake-claude.ts` を使います。本物と同じ引数と stream-json のやり取りで動き、決まった応答を返します。質問に `scenario:<名前>` と書くと応答を選べます（図、ゆっくりした応答、ツールの実行、異常終了など）。
- **端末** の役はテスト自身がします。画像を表示する命令を読み取り、画像ファイルを開いて大きさを確かめ、本物の端末と同じようにそのファイルを消します。

| コマンド | 実行するもの | 確かめる範囲 |
|---|---|---|
| `make e2e-host` | `e2e/host/*.test.ts`（Bun） | ホスト、Chrome、会話画面。テストが Neovim と端末の役をして、コマの画素まで確かめます。 |
| `make e2e-nvim` | `e2e/nvim/*_spec.lua` | 擬似端末の中の Neovim。ウィンドウ、キー、マウス、カラースキーム、大きさの変更、閉じる、終了。 |

spec ファイルごとに、最後にプロセス・画像ファイル・Chrome の作業用の場所が残っていないことを確かめます。

Neovim 側でよく使う指定:

```sh
python3 e2e/nvim/run.py -v e2e/nvim/pane_spec.lua   # 1 ファイルだけ。全テストを一覧で表示
python3 e2e/nvim/run.py --filter "拡大ビューア"        # 名前にこの文字列を含むテストだけ
python3 e2e/nvim/run.py --keep                      # 調査用に一時ディレクトリを残す
```

Neovim 側のテストには `python3`（標準ライブラリのみ）と、macOS か Linux が必要です。
