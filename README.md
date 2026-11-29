# emakicc.nvim

Neovim の分割ウィンドウの中で、Claude Code を GUI の見た目で使うためのプラグインです（実験中）。
ターミナルの TUI では読みにくい図（mermaid など）を、Neovim から出ずに、描画された図として読めます。

名前は「絵巻（emaki）」と Claude Code（cc）から付けました。絵と文章が一緒に流れていく巻物のように、図の入った会話を読み進められることを目指しています。

![本物の Claude Code の応答に含まれるシーケンス図](docs/chat.png)

## 仕組み

```
Neovim（Lua）                         ホスト（TypeScript / Bun）
 入力欄の文章を送る ───────────────────▶ claude を画面なしで動かし、応答を少しずつ受け取る
 キー入力（スクロールなど）を送る ───────▶ 画面なしの Chrome の会話画面を更新・操作する
 「この画像を出せ」と Ghostty に書く ◀──── 変化した画面を PNG で一時ファイルに書き、場所を知らせる
```

- Claude Code は `claude -p --output-format stream-json --include-partial-messages` で動かします。TUI は使いません。
- 画像の本体は端末に流しません。一時ファイルに書き、Ghostty に直接読ませます（kitty graphics protocol の `t=t`）。
- 端末に書き込むのは Neovim だけです（`nvim_ui_send`）。
- 表示位置は unicode プレースホルダで決めるので、Neovim の再描画やフロートの重なりに追従します。
- 図を mermaid で書かせるために、Claude への追加指示（`--append-system-prompt`）を 1 文付けています。

## 試し方

Ghostty の中で実行します。Bun、Google Chrome、Claude Code が必要です。

```sh
bun install
make demo
```

開くと下の入力欄にカーソルが入ります。

| 場所 | キー | 動作 |
|---|---|---|
| 入力欄（挿入・ノーマル） | `Enter` | 送信 |
| 入力欄（挿入） | `Shift+Enter` | 改行 |
| 入力欄（ノーマル） | `<C-d>` / `<C-u>` / `<C-e>` / `<C-y>` | 会話をスクロール |
| 入力欄（ノーマル） | `<C-c>` | 応答を中断 |
| 入力欄（ノーマル） | `<C-w>f` | 全幅と元の幅を切り替える |
| 会話画面 | `j` / `k`、`<C-d>` / `<C-u>`、`gg` / `G` | スクロール |
| 会話画面 | `f` | 全幅と元の幅を切り替える（横に長い図を読むとき） |
| 会話画面の上にマウスがあるとき | トラックパッド / ホイール | 会話をスクロール（フォーカスがどこにあっても効く） |
| 会話画面 | `i` / `Enter` | 入力欄へ移る |
| どちらも | `q` | 会話画面を隠す（会話は続いたまま。もう一度出せば続きから使える） |

### セッションの操作

claudecode.nvim で使っていた操作を、同じ考え方で使えます。キーは自分で割り当てます（下は `make demo` の設定で入るもの）。

| キー（`make demo`） | 関数 / コマンド | 動作 |
|---|---|---|
| `<leader>ac` | `toggle()` / `:EmakiccToggle` | 会話画面を出す・隠す |
| `<leader>an` | `new_session()` / `:EmakiccNew` | 新しい会話をタブで始める |
| `<leader>ar` | `resume_session()` / `:EmakiccResume` | このディレクトリの過去の会話を一覧から選び、続きから再開する |
| `<leader>ad` | `fork_session()` / `:EmakiccFork` | 今の会話の文脈を引き継いだ、別の会話を始める（元の会話は残る） |
| `]a` / `[a` | `next_tab()` / `prev_tab()` | 会話のタブを切り替える |
| `<leader>ax` | `close_tab()` / `:EmakiccCloseTab` | 今の会話のタブを閉じる（確認あり） |
| ビジュアルモードで `<C-l>` | `send_selection()` / `:EmakiccSend` | 選択範囲を `@ファイル#L3-5` の形で入力欄に入れる |

タブは入力欄の上に並びます。裏のタブで応答が終わると ✓ が付きます。再開や引き継ぎで開いたタブには、それまでの会話が表示されます。

lazy.nvim での設定例:

```lua
{
  dir = "~/ghq/github.com/tyzerrr/emakicc.nvim",
  build = "bun install && make web",
  keys = {
    { "<leader>ac", function() require("emakicc").toggle() end, desc = "会話画面を出す・隠す" },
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

### 図を拡大して見る

図の右上の「⤢ 拡大」をクリックするか、会話画面で `z` を押すと、図だけを大きく表示するビューアが開きます。開いている間は分割ウィンドウが全幅に広がり、閉じると元の幅に戻ります。

| 操作 | 動作 |
|---|---|
| 図の右上の「⤢ 拡大」をクリック / 図をダブルクリック / `z` | ビューアを開く（`z` は画面中央にいちばん近い図） |
| ドラッグ / 2 本指スクロール / `h` `j` `k` `l` | 図を動かす |
| `Ctrl` + スクロール / `i` `o` / ツールバーの ＋ − | 拡大（in）・縮小（out）。スクロールはポインタの位置が中心 |
| 左下の全体図をクリック | その位置へ移動（黄色い枠が今見えている範囲） |
| ダブルクリック | その位置を中心に拡大 |
| `r` / ツールバーの「全体」 | 全体を表示 |
| `q` / `Esc` / ツールバーの ✕ | ビューアを閉じる |
| 入力欄（ノーマル）で `<C-w>z` | ビューアを開く |

![全体表示](docs/viewer-open.png)
![拡大したところ](docs/viewer-zoomed.png)

拡大は等倍の 3 倍までです。`+` `-` は端末側の文字サイズ変更と紛らわしいので使っていません。対象の端末は Ghostty と Rex です。Rex では、画像の受け渡し（一時ファイル・共有メモリなど）に対応していることを `bench/probe-transport.ts` で確かめました。

端末はマウスの位置をマス単位でしか伝えないので、ドラッグでの移動は 1 マスぶん（等倍の画面で横 8px、縦 17px 前後）ずつになります。

ツールの実行は、あなたの Claude Code の権限設定にそのまま従います。許可を尋ねる画面はまだありません。

## 計測結果（M4 Pro、Ghostty 1.4.0、Neovim 0.12.6、Chrome を画面なしで起動）

Ghostty の中の Neovim で、ダミーの長い会話を分割ウィンドウに表示して測りました（`make bench`）。
遅れは「操作してから、Neovim が Ghostty に表示の命令を書くまで」の時間です。

| 画像の大きさ | 1 回のスクロールの遅れ（中央値 / 95%） | 押しっぱなしのスクロール | 応答が流れるとき | 待機中 |
|---|---|---|---|---|
| 448×969（0.43 MP、等倍の画面） | 16 ms / 31 ms | 58 コマ/秒 | 32 コマ/秒 | 0 コマ、CPU 0% |
| 896×1938（1.74 MP） | 24 ms / 36 ms | 56 コマ/秒 | 31 コマ/秒 | 0 コマ、CPU 0% |
| 1164×2518（2.93 MP、Retina の半画面相当） | 34 ms / 48 ms | 60 コマ/秒 | 30 コマ/秒 | 0 コマ、CPU 0.4% |

- Ghostty が画像を読み込む時間は 1 コマ 1〜3 ms でした（`bench/e2e-ghostty.ts`）。上の遅れには含まれていません。
- 応答が流れている間、Neovim のメインループが待たされた時間は最大 2 ms 未満でした。エディタ側の入力は遅れません。
- 書き出した一時ファイルは全部 Ghostty が読み取りました（読み残し 0）。

## 待ち時間の内訳（Claude Code と emakicc のどちらが遅いか）

質問を送ってから画面に出るまでを、「Claude Code が出力するまで」と「届いた出力を emakicc が画面に出すまで」に分けて測りました（`bun bench/latency.ts`）。

| 質問の種類 | Claude Code: 最初の文字まで | Claude Code: 完了まで | emakicc: 届いてから画面に出るまで（中央値 / 95% / 最大） |
|---|---|---|---|
| 短い答え | 4.8 秒 | 4.9 秒 | 24 ms / 24 ms / 24 ms |
| 長い文章（800 字） | 3.4 秒 | 12.6 秒 | 27 ms / 37 ms / 46 ms |
| シーケンス図 | 2.4 秒 | 16.1 秒 | 30 ms / 49 ms / 90 ms |
| 図 2 つ＋コード＋表 | 17.9 秒 | 65.1 秒 | 30 ms / 56 ms / 198 ms |
| ファイルを読んで要約 | 11.0 秒 | 11.3 秒 | 41 ms / 44 ms / 44 ms |

- 待ち時間のほとんどは Claude Code 側です。emakicc が足しているのは 1 回の更新あたり 0.02〜0.06 秒です。
- この表は Neovim と端末を介さず、コマの受領を 4 ms 後に返して測っています。Ghostty の中の Neovim で「図 2 つ＋コード＋表」を 1 回測ったときは、Claude Code の最初の文字まで 38.5 秒、emakicc は中央値 17 ms / 95% 35 ms / 最大 452 ms でした。
- Claude Code の時間は実行のたびに大きく変わります（同じ質問でも 18 秒と 38 秒）。
- mermaid の図 1 回の描画は中央値 22 ms、最大 91 ms でした。

## 分かったこと

- Chrome の画面の連続取り出し（`Page.startScreencast`）は、後から指定した倍率を無視します。起動時に `--force-device-scale-factor` で倍率を渡すと、高精細な画素数で届きます。
- Ghostty は共有メモリ・一時ファイル・通常ファイルのどの渡し方にも対応しています。速さの差は小さいので、一番単純な一時ファイルを使っています。
- Neovim のターミナルバッファ（`:terminal`）は画像の命令を外の端末に渡しません（`bench/term-probe.ts`）。そのため Neovim 自身が描く方式が必要です。
- 狭い分割ウィンドウでは、横に長い図が縮んで読みにくくなります。全幅への切り替えで対処しています。
- 図は、ブロックを全部受信するのを待たず、書き終わった行までを先に描いて育てていきます。待っている間は「考え中」「出力中」「○○ を実行中」と経過秒数を出します。

## まだないもの

- ツール実行の許可を尋ねる画面
- 会話の文章のヤンクや検索（画面は画像なので、Neovim の操作がそのままでは効きません）
- tmux の中での動作確認

## テスト

```sh
make test
```
