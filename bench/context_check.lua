-- 本物のClaude Codeで、選択範囲(@メンション)が伝わること、引き継ぎと再開で文脈が残ることを確かめる。
-- 使い方: nvim -u bench/nvim_init.lua README.md "+luafile bench/context_check.lua"   (結果は EMAKICC_OUT のJSON)
local out = vim.env.EMAKICC_OUT or "/tmp/emakicc-context.json"
local emakicc = require("emakicc")
local result = {}

local co
local function sleep(ms)
	vim.defer_fn(function() coroutine.resume(co) end, ms)
	coroutine.yield()
end
local function eval(expr)
	local value, done
	emakicc.eval(expr, function(v) value, done = v, true end)
	local waited = 0
	while not done and waited < 5000 do sleep(50); waited = waited + 50 end
	return value
end
-- 入力欄に打ってEnter、という実際の操作と同じ経路で質問し、表示された最後の応答を返す
local function ask(text)
	local input = vim.fn.bufnr("%")
	local lines = vim.api.nvim_buf_get_lines(input, 0, -1, false)
	lines[#lines] = lines[#lines] .. text
	vim.api.nvim_buf_set_lines(input, 0, -1, false, lines)
	vim.api.nvim_feedkeys(vim.api.nvim_replace_termcodes("<Esc><CR>", true, false, true), "mx", false)
	local waited = 0
	while not emakicc.stats().busy and waited < 8000 do sleep(100); waited = waited + 100 end
	while emakicc.stats().busy and waited < 120000 do sleep(250); waited = waited + 250 end
	sleep(800)
	return eval([[(() => { const t = [...document.querySelectorAll(".conv:not([hidden]) .item.text")]; return t.length ? t[t.length - 1].innerText : null; })()]])
end

co = coroutine.create(function()
	local ok, err = xpcall(function()
		-- 1) 1〜3行目を選択して <C-l>、続けて質問する
		vim.api.nvim_feedkeys(vim.api.nvim_replace_termcodes("1GVjj<C-l>", true, false, true), "mx", false)
		while not emakicc.stats().ready do sleep(100) end
		sleep(500)
		result.mention = {
			sent = vim.api.nvim_buf_get_lines(0, 0, -1, false)[1],
			answer = ask("この範囲にある最初の見出しを、そのまま1行で答えて。ツールは使わないで。それと合言葉は「みかん42」です。覚えておいて。"),
		}
		local source = emakicc.stats().tabs[1]

		-- 2) 文脈を引き継いだ新しい会話で、合言葉を覚えているか
		emakicc.fork_session()
		sleep(1500)
		local forked = emakicc.stats().tabs[2]
		result.fork = {
			history_items = eval([[document.querySelectorAll(".conv:not([hidden]) .item").length]]),
			answer = ask("合言葉は何でしたか？合言葉だけ答えて。"),
			separate_session = forked.session_id ~= source.session_id,
		}

		-- 3) 引き継いだ会話を閉じてから、一覧から選んで再開する
		emakicc.close_tab({ force = true })
		sleep(1500)
		local listed
		vim.ui.select = function(items, _, on_choice)
			for i, item in ipairs(items) do
				if item.id == forked.session_id then
					listed = { position = i, title = item.title, prompts = item.prompts }
					return on_choice(item)
				end
			end
			listed = { position = 0 }
			on_choice(nil)
		end
		emakicc.resume_session()
		local waited = 0
		while not listed and waited < 5000 do sleep(100); waited = waited + 100 end
		sleep(1500)
		result.resume = {
			listed = listed,
			history_items = eval([[document.querySelectorAll(".conv:not([hidden]) .item").length]]),
			answer = listed.position > 0 and ask("もう一度、合言葉だけ答えて。") or nil,
		}
		result.tabs = vim.tbl_map(function(t) return { id = t.id, title = t.title, forked = t.forked, prompts = t.prompts } end, emakicc.stats().tabs)
	end, debug.traceback)
	if not ok then result.error = err end
	vim.fn.writefile({ vim.json.encode(result) }, out)
	vim.cmd("qa!")
end)
vim.schedule(function() coroutine.resume(co) end)
