.PHONY: test page
test:
	nvim --headless --noplugin -u tests/minimal_init.lua -c "PlenaryBustedDirectory tests/webpane { minimal_init = 'tests/minimal_init.lua' }"
page:
	bun build bench/page/app.ts --outdir bench/page/dist --target browser --minify
