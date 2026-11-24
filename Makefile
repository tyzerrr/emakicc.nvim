.PHONY: test page
test:
	nvim --headless --noplugin -u tests/minimal_init.lua -c "PlenaryBustedDirectory tests/webpane { minimal_init = 'tests/minimal_init.lua' }"
page:
	bun build bench/page/app.ts --outdir bench/page/dist --target browser --minify

.PHONY: demo bench
# 最小設定のNeovimで分割ウィンドウに会話画面を出す(Ghosttyの中で実行する)
demo: page
	nvim -u bench/nvim_init.lua lua/webpane/init.lua "+WebpaneOpen"
# 新しいGhosttyウィンドウを開いて計測し、bench/results/nvim.json に書く
bench: page
	WP_TIMEOUT=60 WP_OUT=bench/results/nvim.json bench/run-nvim-bench.sh
	cat bench/results/nvim.json
