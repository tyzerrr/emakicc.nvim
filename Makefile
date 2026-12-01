.PHONY: test e2e e2e-host e2e-nvim web bench-page demo demo-video bench

# e2eテストを同時にいくつ走らせるか。1つにつき Chrome などが数プロセス動くので、コアの数の半分にしておく
# (コアの数だけ走らせると取り合いになり、待ち時間切れが出る)。make e2e E2E_JOBS=1 で1つずつ順に走らせる。
E2E_JOBS ?= $(shell python3 -c "import os; print(max(1, (os.cpu_count() or 2) // 2))")

# 単体テスト(数秒で終わる)
test:
	bunx tsc
	bun test ./host ./web
	nvim --headless --noplugin -u tests/minimal_init.lua -c "PlenaryBustedDirectory tests/emakicc { minimal_init = 'tests/minimal_init.lua' }"

# e2eテスト。本物のホスト・Chrome・会話画面・Neovim を動かす。Claude Code だけは決まった応答を返す代役に差し替える。
e2e: e2e-host e2e-nvim

# ホストまで: テストが Neovim と端末の役をして、端末へ送られる画像の中身まで確かめる
# テストファイルごとに別のホスト・Chrome を使うので、ファイル単位で同時に走らせる
e2e-host: web
	bun test ./e2e --timeout 60000 --parallel=$(E2E_JOBS)

# Neovim まで: 擬似端末の中で本物の Neovim を動かし、キー・マウス・端末への出力を確かめる
e2e-nvim: web
	python3 e2e/nvim/run.py --jobs $(E2E_JOBS)

# 会話画面(本物のClaude Codeの応答を描くページ)
web:
	bun build web/app.ts --outdir web/dist --target browser --minify

# 計測用のダミーの会話画面
bench-page:
	bun build bench/page/app.ts --outdir bench/page/dist --target browser --minify

# 最小設定のNeovimで、Claude Codeと会話できる分割ウィンドウを開く(Ghosttyの中で実行する)
demo: web
	nvim -u bench/nvim_init.lua README.md "+EmakiccOpen"

# README に載せているデモ動画(docs/demo.gif と docs/demo.mp4)を作り直す。ffmpeg が必要。
# 擬似端末の中の本物の Neovim を筋書き(demo/script.lua)どおりに動かして記録し、その記録から描き直す。
demo-video: web
	python3 demo/record.py
	bun demo/render.ts

# 新しいGhosttyウィンドウを開いて速さを計測し、bench/results/nvim.json に書く
bench: bench-page
	EMAKICC_TIMEOUT=60 EMAKICC_OUT=bench/results/nvim.json bench/run-nvim-bench.sh
	cat bench/results/nvim.json
