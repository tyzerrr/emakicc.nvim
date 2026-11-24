#!/bin/sh
# Ghosttyの中の本物のNeovimで計測する。WP_CELL_SCALE で画素数を増やせる。
exec bench/run-in-ghostty.sh /tmp/wp-done-nvim "WP_CELL_SCALE=${WP_CELL_SCALE:-1}" "WP_OUT=${WP_OUT:-bench/results/nvim.json}" "$(which nvim)" -u bench/nvim_init.lua lua/webpane/init.lua "'+luafile bench/nvim_bench.lua'"
