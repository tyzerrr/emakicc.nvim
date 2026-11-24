-- ユーザー設定を読み込まず、このプラグインとplenaryだけをruntimepathに載せる。
local root = vim.fn.fnamemodify(debug.getinfo(1, "S").source:sub(2), ":p:h:h")
vim.opt.runtimepath:prepend(root)
vim.opt.runtimepath:append(vim.fn.stdpath("data") .. "/lazy/plenary.nvim")
vim.opt.swapfile = false
vim.cmd("runtime plugin/plenary.vim")
