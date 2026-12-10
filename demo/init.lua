-- デモ動画の撮影用の設定。利用者の設定は読み込まない。
local root = vim.env.EMAKICC_E2E_ROOT
vim.opt.runtimepath:prepend(root)
package.path = root .. "/e2e/nvim/?.lua;" .. root .. "/demo/?.lua;" .. package.path
-- 見栄えのために tokyonight を使う(手元に入っていれば)。なければ内蔵のカラースキームで撮る。
local colors = vim.env.EMAKICC_DEMO_COLORS
if colors and colors ~= "" then
	vim.opt.runtimepath:append(colors)
end
vim.opt.termguicolors = true
vim.opt.swapfile = false
vim.opt.number = true
vim.opt.cursorline = true
-- 折り返すと、長い行が何行にも分かれてコードの形が読み取れなくなる
vim.opt.wrap = false
vim.opt.shadafile = "NONE"
vim.opt.mouse = "a"
vim.opt.more = false
vim.opt.showmode = false
vim.opt.laststatus = 3
vim.opt.fillchars = { eob = " " }
vim.g.mapleader = " "
vim.cmd("runtime plugin/emakicc.lua")
vim.g.demo_dark = pcall(vim.cmd.colorscheme, "tokyonight-moon") and "tokyonight-moon" or "habamax"
vim.g.demo_light = vim.g.demo_dark == "tokyonight-moon" and "tokyonight-day" or "shine"
if vim.g.demo_dark == "habamax" then
	vim.cmd.colorscheme("habamax")
end

-- 撮影中に、ピンチを受け取る本物の補助プログラム(macOS に許可を求める)を動かさない
require("emakicc").setup({ claude_cmd = root .. "/e2e/fake-claude.ts", width_percentage = 0.5, pinch_zoom = false })

local function emakicc(name)
	return function()
		require("emakicc")[name]()
	end
end
vim.keymap.set("n", "<leader>ac", emakicc("toggle"))
vim.keymap.set("n", "<leader>az", emakicc("toggle_viewer"))
vim.keymap.set("v", "<C-l>", emakicc("send_selection"))

vim.api.nvim_create_autocmd("VimEnter", {
	once = true,
	callback = function()
		vim.defer_fn(function()
			require("script").run()
		end, 300)
	end,
})
