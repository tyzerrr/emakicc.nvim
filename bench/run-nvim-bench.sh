#!/bin/sh
# Ghosttyの中の本物のNeovimで計測する。EMAKICC_CELL_SCALE で画素数を増やせる。
exec bench/run-in-ghostty.sh /tmp/emakicc-done-nvim "EMAKICC_CELL_SCALE=${EMAKICC_CELL_SCALE:-1}" "EMAKICC_OUT=${EMAKICC_OUT:-bench/results/nvim.json}" "$(which nvim)" -u bench/nvim_init.lua lua/emakicc/init.lua "'+luafile bench/nvim_bench.lua'"
