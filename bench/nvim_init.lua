-- 実験用の最小設定。ユーザーの設定(dotfiles)は一切読み込まない。
local root = vim.fn.fnamemodify(debug.getinfo(1, "S").source:sub(2), ":p:h:h")
vim.opt.runtimepath:prepend(root)
vim.opt.termguicolors = true
vim.opt.swapfile = false
vim.opt.number = true
vim.opt.shadafile = "NONE"
vim.g.mapleader = " "
vim.cmd("runtime plugin/webpane.lua")
vim.keymap.set("n", "<leader>w", "<cmd>WebpaneOpen<cr>")
vim.keymap.set("n", "<leader>s", function()
	require("webpane").eval("wp.stream(120, " .. math.random(0, 3) .. ")")
end, { desc = "応答が流れてくる様子を再現" })
