-- 選択範囲の送信・表示の切り替え・新規・再開・引き継ぎ・タブの操作を、Claudeに質問せずに確かめる。
-- 使い方: nvim -u bench/nvim_init.lua README.md "+luafile bench/tabs_check.lua"   (結果は EMAKICC_OUT のJSON)
local out = vim.env.EMAKICC_OUT or "/tmp/emakicc-tabs.json"
local emakicc = require("emakicc")
local result, steps = {}, {}
result.steps = steps

local co
local function sleep(ms)
	vim.defer_fn(function() coroutine.resume(co) end, ms)
	coroutine.yield()
end
local function snap(name, extra)
	local s = emakicc.stats() or {}
	local input
	for _, b in ipairs(vim.api.nvim_list_bufs()) do
		if vim.api.nvim_buf_is_valid(b) and vim.bo[b].filetype == "emakicc-input" then
			input = vim.api.nvim_buf_get_lines(b, 0, -1, false)
		end
	end
	local entry = {
		step = name, visible = s.visible, active = s.active_tab, ft = vim.bo.filetype, mode = vim.api.nvim_get_mode().mode, input = input,
		tabs = vim.tbl_map(function(t) return string.format("%s:%s%s", t.id, t.title or "-", t.forked and "(fork)" or "") end, s.tabs or {}),
		wins = #vim.api.nvim_list_wins(),
	}
	table.insert(steps, vim.tbl_extend("force", entry, extra or {}))
end
local function eval(expr)
	local value, done
	emakicc.eval(expr, function(v) value, done = v, true end)
	local waited = 0
	while not done and waited < 3000 do sleep(50); waited = waited + 50 end
	return value
end
local warnings = {}
local notify = vim.notify
vim.notify = function(msg, level) table.insert(warnings, msg) end

co = coroutine.create(function()
	local ok, err = xpcall(function()
		local editor = vim.api.nvim_get_current_win()
		-- 1) 3〜5行目を選択して <C-l>
		vim.api.nvim_feedkeys(vim.api.nvim_replace_termcodes("3GVjj<C-l>", true, false, true), "mx", false)
		sleep(300)
		snap("select lines 3-5, <C-l>")
		while not emakicc.stats().ready do sleep(100) end
		sleep(500)

		-- 2) 隠す→出す(入力欄に打ちかけた内容と会話は残る)
		vim.cmd("stopinsert")
		emakicc.toggle(); sleep(300); snap("toggle (hide)")
		emakicc.toggle(); sleep(600); snap("toggle (show)", { frames = emakicc.stats().frames })

		-- 3) エディタに戻って、もう1か所を足す
		vim.cmd("stopinsert")
		vim.api.nvim_set_current_win(editor)
		vim.api.nvim_feedkeys(vim.api.nvim_replace_termcodes("10GV<C-l>", true, false, true), "mx", false)
		sleep(300); snap("select line 10, <C-l>")
		vim.cmd("stopinsert")

		-- 4) 新しい会話、タブの行き来
		emakicc.new_session(); sleep(500); snap("new_session")
		emakicc.prev_tab(); sleep(300); snap("prev_tab")
		emakicc.next_tab(); sleep(300); snap("next_tab")

		-- 5) まだ何も聞いていない会話は引き継げない
		emakicc.fork_session(); sleep(300); snap("fork without history", { warnings = vim.deepcopy(warnings) })

		-- 6) 過去のセッションを選んで再開(一覧の先頭を選ぶ)
		local picked
		vim.ui.select = function(items, opts, on_choice)
			picked = { count = #items, first = opts.format_item(items[1]), id = items[1].id }
			on_choice(items[1])
		end
		emakicc.resume_session()
		local waited = 0
		while not picked and waited < 5000 do sleep(100); waited = waited + 100 end
		sleep(1500)
		local s = emakicc.stats()
		local resumed = s.tabs[#s.tabs]
		snap("resume_session", {
			picker = picked,
			resumed_session_matches = picked and resumed.session_id == picked.id,
			items_on_page = eval([[document.querySelectorAll(".conv:not([hidden]) .item").length]]),
		})

		-- 7) 再開した会話(すでにやり取りがある)は引き継げる
		emakicc.fork_session(); sleep(1500)
		s = emakicc.stats()
		local forked = s.tabs[#s.tabs]
		snap("fork resumed session", {
			new_session_id = forked.session_id ~= resumed.session_id,
			items_on_page = eval([[document.querySelectorAll(".conv:not([hidden]) .item").length]]),
		})

		-- 8) タブを閉じる
		emakicc.close_tab({ force = true }); sleep(400); snap("close_tab")
		result.winbar = vim.wo[vim.fn.bufwinid(vim.fn.bufnr("%"))].winbar
		result.warnings = warnings
	end, debug.traceback)
	if not ok then result.error = err end
	vim.fn.writefile({ vim.json.encode(result) }, out)
	vim.cmd("qa!")
end)
vim.schedule(function() coroutine.resume(co) end)
