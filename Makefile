.PHONY: test web bench-page demo bench

test:
	bunx tsc
	bun test
	nvim --headless --noplugin -u tests/minimal_init.lua -c "PlenaryBustedDirectory tests/emakicc { minimal_init = 'tests/minimal_init.lua' }"

# 会話画面(本物のClaude Codeの応答を描くページ)
web:
	bun build web/app.ts --outdir web/dist --target browser --minify

# 計測用のダミーの会話画面
bench-page:
	bun build bench/page/app.ts --outdir bench/page/dist --target browser --minify

# 最小設定のNeovimで、Claude Codeと会話できる分割ウィンドウを開く(Ghosttyの中で実行する)
demo: web
	nvim -u bench/nvim_init.lua README.md "+EmakiccOpen"

# 新しいGhosttyウィンドウを開いて速さを計測し、bench/results/nvim.json に書く
bench: bench-page
	EMAKICC_TIMEOUT=60 EMAKICC_OUT=bench/results/nvim.json bench/run-nvim-bench.sh
	cat bench/results/nvim.json
