-- e2eテスト用の最小設定。利用者の設定は読み込まず、このプラグインだけを載せる。
-- Claude Code は決まった応答を返す代役(e2e/fake-claude.ts)に差し替える。
local root = vim.env.EMAKICC_E2E_ROOT
vim.opt.runtimepath:prepend(root)
package.path = root .. "/e2e/nvim/?.lua;" .. package.path
vim.opt.termguicolors = true
vim.opt.swapfile = false
vim.opt.number = true
vim.opt.shadafile = "NONE"
vim.opt.mouse = "a"
vim.opt.more = false
vim.g.mapleader = " "
vim.cmd("runtime plugin/emakicc.lua")

-- ピンチは macOS では既定で有効。本物の補助プログラムは macOS に許可を求めるので、何も出力しない代役(cat)に差し替える。
require("emakicc").setup({ claude_cmd = root .. "/e2e/fake-claude.ts", width_percentage = 0.45, pinch_cmd = { "cat" } })

-- README に載せているのと同じ割り当て
local function emakicc(name)
	return function()
		require("emakicc")[name]()
	end
end
vim.keymap.set("n", "<leader>ac", emakicc("toggle"))
vim.keymap.set("n", "<leader>an", emakicc("new_session"))
vim.keymap.set("n", "<leader>ar", emakicc("resume_session"))
vim.keymap.set("n", "<leader>ad", emakicc("fork_session"))
vim.keymap.set("n", "<leader>ax", emakicc("close_tab"))
vim.keymap.set("n", "<leader>af", emakicc("toggle_width"))
vim.keymap.set("n", "<leader>az", emakicc("toggle_viewer"))
vim.keymap.set("n", "]a", emakicc("next_tab"))
vim.keymap.set("n", "[a", emakicc("prev_tab"))
vim.keymap.set("v", "<C-l>", emakicc("send_selection"))

vim.api.nvim_create_autocmd("VimEnter", {
	once = true,
	callback = function()
		-- 画面の最初の描画が済んでから始める
		vim.defer_fn(function()
			local T = require("e2e")
			local ok, err = xpcall(dofile, debug.traceback, vim.env.EMAKICC_E2E_SPEC)
			if not ok then
				T.abort("specの読み込みに失敗: " .. tostring(err))
				return
			end
			T.run()
		end, 200)
	end,
})
