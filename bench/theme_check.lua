-- カラースキームを切り替えたとき、会話画面と図の色が追従することを、Claudeに質問せずに確かめる。
-- 使い方: nvim -u bench/nvim_init.lua "+luafile bench/theme_check.lua"   (結果は EMAKICC_OUT のJSON)
-- EMAKICC_THEME=false で、カラースキームに合わせない設定の確認になる。
local out = vim.env.EMAKICC_OUT or "/tmp/emakicc-theme.json"
local emakicc = require("emakicc")
local steps = {}

local co
local function sleep(ms)
	vim.defer_fn(function() coroutine.resume(co) end, ms)
	coroutine.yield()
end
local function eval(expr)
	local value, done
	emakicc.eval(expr, function(v) value, done = v, true end)
	local waited = 0
	while not done and waited < 3000 do sleep(50); waited = waited + 50 end
	return value
end
local PAGE = [[JSON.stringify({
  bg: getComputedStyle(document.documentElement).backgroundColor,
  fg: getComputedStyle(document.body).color,
  node: (() => { const r = document.querySelector(".diagram svg .node rect"); return r && getComputedStyle(r).fill; })(),
})]]
local function snap(name)
	local page = vim.json.decode(eval(PAGE))
	local palette = require("emakicc.theme").current()
	local image = vim.api.nvim_get_hl(0, { name = "EmakiccImage" })
	table.insert(steps, {
		step = name, colors_name = vim.g.colors_name, background = vim.o.background,
		-- 会話画面のウィンドウにいるときの配色(色を差し替えたウィンドウの中からでも正しく読めること)
		palette = { bg = palette.bg, fg = palette.fg, in_pane = vim.bo.filetype == "emakicc" },
		page = page, frames = emakicc.stats().frames, image_hl = image.fg ~= nil,
	})
end

co = coroutine.create(function()
	local ok, err = xpcall(function()
		vim.cmd.colorscheme("habamax")
		local opts = { chat = false }
		if vim.env.EMAKICC_THEME == "false" then opts.theme = false end
		emakicc.open(opts)
		while not emakicc.stats().ready do sleep(100) end
		local text = "```mermaid\nflowchart LR\n  A[受付] --> B[検証]\n```\n"
		eval("emakicc.set(0, " .. vim.json.encode({ kind = "text", streaming = false, text = text }) .. ")")
		sleep(1500); snap("habamax (暗い)")

		vim.cmd.colorscheme("morning")
		sleep(1500); snap("morning (明るい)")

		vim.cmd.colorscheme("habamax")
		-- 背景を透過にする設定を再現する
		vim.api.nvim_set_hl(0, "Normal", { fg = "#c7c7c7", bg = "none" })
		vim.cmd("doautocmd ColorScheme")
		sleep(1500); snap("habamax + 背景なし")

		-- 差し替えのないウィンドウが1つもない配置でも読める
		vim.cmd.colorscheme("habamax")
		for _, win in ipairs(vim.api.nvim_list_wins()) do
			if vim.bo[vim.api.nvim_win_get_buf(win)].filetype ~= "emakicc" then
				vim.wo[win].winhighlight = "Normal:EmakiccImage"
			end
		end
		vim.cmd("redraw")
		vim.cmd.colorscheme("morning")
		sleep(1500); snap("morning (全ウィンドウで色を差し替え)")
	end, debug.traceback)
	vim.fn.writefile({ vim.json.encode({ ok = ok, err = err, steps = steps }) }, out)
	vim.cmd("qa!")
end)
coroutine.resume(co)
