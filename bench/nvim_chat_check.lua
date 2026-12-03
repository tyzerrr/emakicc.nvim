-- Ghosttyの中の本物のNeovimで、本物のClaude Codeに質問して応答が表示されるまでを通しで確かめる。
-- 使い方: nvim -u bench/nvim_init.lua "+luafile bench/nvim_chat_check.lua" (EMAKICC_OUT=結果のJSON, EMAKICC_SHOT=保存する画像)
local emakicc = require("emakicc")
local out, shot = vim.env.EMAKICC_OUT, vim.env.EMAKICC_SHOT
local question = vim.env.EMAKICC_QUESTION or "このリポジトリの emakicc.nvim で、キー入力から画面表示までの流れをシーケンス図で説明して。"

local co
local function sleep(ms)
	vim.defer_fn(function() coroutine.resume(co) end, ms)
	coroutine.yield()
end
local function finish(result)
	vim.fn.writefile({ vim.json.encode(result) }, out)
	vim.cmd("qa!")
end

co = coroutine.create(function()
	local ok, err = xpcall(function()
		emakicc.open()
		while not emakicc.stats().ready do sleep(50) end
		local layout = {}
		for _, win in ipairs(vim.api.nvim_list_wins()) do
			table.insert(layout, { ft = vim.bo[vim.api.nvim_win_get_buf(win)].filetype, w = vim.api.nvim_win_get_width(win), h = vim.api.nvim_win_get_height(win) })
		end
		-- 入力欄に打ち込んでEnterで送る、という実際の操作と同じ経路を通す
		local input_focused = vim.bo.filetype == "emakicc-input"
		vim.api.nvim_buf_set_lines(0, 0, -1, false, { question })
		vim.api.nvim_feedkeys(vim.api.nvim_replace_termcodes("<Esc><CR>", true, false, true), "x", false)
		local t0 = vim.uv.hrtime()
		local waited = 0
		while not emakicc.stats().busy and waited < 5000 do sleep(50); waited = waited + 50 end
		local became_busy = emakicc.stats().busy
		while emakicc.stats().busy do sleep(200) end
		sleep(1500)
		local seconds = (vim.uv.hrtime() - t0) / 1e9
		local saved = nil
		emakicc.snapshot(shot, function(v) saved = v end)
		while saved == nil do sleep(50) end
		local metrics = nil
		emakicc.metrics(function(v) metrics = v end)
		while metrics == nil do sleep(50) end
		local s = emakicc.stats()
		finish({ metrics = metrics, layout = layout, inputFocused = input_focused, becameBusy = became_busy, seconds = seconds, imageId = s.image_id, frames = s.frames, unconsumed = s.unconsumed, frame = s.frame, snapshot = saved })
	end, debug.traceback)
	if not ok then finish({ error = err }) end
end)
vim.schedule(function() coroutine.resume(co) end)
