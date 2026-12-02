-- 実験用の最小設定。ユーザーの設定(dotfiles)は一切読み込まない。
local root = vim.fn.fnamemodify(debug.getinfo(1, "S").source:sub(2), ":p:h:h")
vim.opt.runtimepath:prepend(root)
vim.opt.termguicolors = true
vim.opt.swapfile = false
vim.opt.number = true
vim.opt.shadafile = "NONE"
vim.g.mapleader = " "
vim.cmd("runtime plugin/emakicc.lua")

-- lazy.nvim で入れたときと同じキーにする(プラグイン同梱の定義 lazy.lua を、そのまま割り当てる)
for _, key in ipairs(dofile(root .. "/lazy.lua").keys) do
	vim.keymap.set(key.mode or "n", key[1], key[2], { desc = key.desc })
end
