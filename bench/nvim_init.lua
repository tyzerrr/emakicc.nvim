-- 実験用の最小設定。ユーザーの設定(dotfiles)は一切読み込まない。
local root = vim.fn.fnamemodify(debug.getinfo(1, "S").source:sub(2), ":p:h:h")
vim.opt.runtimepath:prepend(root)
vim.opt.termguicolors = true
vim.opt.swapfile = false
vim.opt.number = true
vim.opt.shadafile = "NONE"
vim.g.mapleader = " "
vim.cmd("runtime plugin/webpane.lua")

-- claudecode.nvim で使っていたのと同じキーで操作できるようにする
local function wp(name)
	return function()
		require("webpane")[name]()
	end
end
vim.keymap.set("n", "<leader>ac", wp("toggle"), { desc = "会話画面を出す・隠す" })
vim.keymap.set("n", "<leader>an", wp("new_session"), { desc = "新しい会話を始める" })
vim.keymap.set("n", "<leader>ar", wp("resume_session"), { desc = "過去の会話を選んで再開する" })
vim.keymap.set("n", "<leader>ad", wp("fork_session"), { desc = "今の会話の文脈を引き継いで新しい会話を始める" })
vim.keymap.set("n", "<leader>ax", wp("close_tab"), { desc = "今の会話のタブを閉じる" })
vim.keymap.set("n", "<leader>af", wp("toggle_width"), { desc = "会話画面の幅を切り替える" })
vim.keymap.set("n", "]a", wp("next_tab"), { desc = "次の会話" })
vim.keymap.set("n", "[a", wp("prev_tab"), { desc = "前の会話" })
vim.keymap.set("v", "<C-l>", wp("send_selection"), { desc = "選択範囲を会話に入れる" })
