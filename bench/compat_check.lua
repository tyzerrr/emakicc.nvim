-- ユーザーの本物の設定で起動したNeovimに読み込ませ、emakiccと既存の設定・プラグインがぶつからないかを調べる。
-- 使い方: nvim <ファイル> "+luafile bench/compat_check.lua"   (結果は環境変数 EMAKICC_OUT のJSON)
local out = vim.env.EMAKICC_OUT or "/tmp/emakicc-compat.json"
local root = vim.fn.getcwd()
local result = { steps = {} }

local co
local function sleep(ms)
	vim.defer_fn(function() coroutine.resume(co) end, ms)
	coroutine.yield()
end
local function finish()
	vim.fn.writefile({ vim.json.encode(result) }, out)
	vim.cmd("qa!")
end
local function win_of(ft)
	for _, win in ipairs(vim.api.nvim_list_wins()) do
		if vim.bo[vim.api.nvim_win_get_buf(win)].filetype == ft then
			return win
		end
	end
end
local function describe_map(lhs, mode, buf)
	local m = vim.api.nvim_buf_call(buf, function() return vim.fn.maparg(lhs, mode, false, true) end)
	if vim.tbl_isempty(m) then
		return nil
	end
	-- Luaの関数で定義されたマッピングは、定義元を debug.getinfo で調べる
	local source = m.callback and debug.getinfo(m.callback, "S").short_src or nil
	return { buffer = m.buffer, desc = m.desc, rhs = m.rhs, expr = m.expr, source = source and vim.fn.fnamemodify(source, ":~") }
end
local function foreign_extmarks(buf)
	local found = {}
	for name, ns in pairs(vim.api.nvim_get_namespaces()) do
		local n = #vim.api.nvim_buf_get_extmarks(buf, ns, 0, -1, {})
		if n > 0 then
			found[name] = n
		end
	end
	return found
end

co = coroutine.create(function()
	local ok, err = xpcall(function()
		sleep(2500) -- VeryLazyのプラグインが読み込まれるのを待つ
		result.before = {
			mouse = vim.o.mouse,
			termguicolors = vim.o.termguicolors,
			wheel_maps = { n = vim.fn.maparg("<ScrollWheelDown>", "n"), i = vim.fn.maparg("<ScrollWheelDown>", "i") },
			left_mouse_map = vim.fn.maparg("<LeftMouse>", "n"),
			claudecode = pcall(require, "claudecode"),
		}
		vim.opt.runtimepath:prepend(root)
		vim.cmd("runtime plugin/emakicc.lua")
		local emakicc = require("emakicc")
		emakicc.open()
		local waited = 0
		while not emakicc.stats().ready and waited < 15000 do sleep(100); waited = waited + 100 end
		sleep(1500)
		local pane, input = win_of("emakicc"), win_of("emakicc-input")
		local pbuf, ibuf = vim.api.nvim_win_get_buf(pane), vim.api.nvim_win_get_buf(input)
		result.ready = emakicc.stats().ready
		result.frames = emakicc.stats().frames

		-- 会話画面のウィンドウ: 画像のマスを別の色や文字で上書きするものがないか
		local opts = {}
		for _, name in ipairs({ "number", "relativenumber", "signcolumn", "cursorline", "cursorcolumn", "colorcolumn", "foldcolumn", "statuscolumn", "winbar", "list", "wrap" }) do
			opts[name] = vim.wo[pane][name]
		end
		result.pane = {
			options = opts,
			extmarks_from_other_plugins = foreign_extmarks(pbuf),
			hl_before = vim.api.nvim_get_hl(0, { name = "EmakiccImage" }),
			cursor_column_hl = vim.api.nvim_get_hl(0, { name = "CursorColumn", link = false }),
		}

		-- カラースキームを読み込み直しても画像のIDを載せた色が残るか
		vim.cmd.colorscheme(vim.g.colors_name or "default")
		sleep(300)
		result.pane.hl_after_colorscheme = vim.api.nvim_get_hl(0, { name = "EmakiccImage" })

		-- 入力欄: Enterで送信できるか(挿入モードに入ったときに他のプラグインがEnterを奪わないか)
		vim.api.nvim_set_current_win(input)
		vim.cmd("startinsert")
		sleep(800)
		result.input = {
			cr_insert = describe_map("<CR>", "i", ibuf),
			cr_normal = describe_map("<CR>", "n", ibuf),
			extmarks_from_other_plugins = foreign_extmarks(ibuf),
			mode = vim.api.nvim_get_mode().mode,
		}
		-- 実際にEnterを押したときにemakiccの送信が呼ばれるか(Claudeは呼ばず、送信関数を差し替えて確かめる)
		local sent = nil
		local original = emakicc.prompt
		emakicc.prompt = function(text) sent = text end
		vim.api.nvim_buf_set_lines(ibuf, 0, -1, false, { "hello (test)" })
		vim.api.nvim_feedkeys(vim.api.nvim_replace_termcodes("<CR>", true, false, true), "mx", false)
		sleep(300)
		emakicc.prompt = original
		result.input.enter_called_send = sent
		result.input.buffer_after_enter = vim.api.nvim_buf_get_lines(ibuf, 0, -1, false)
		vim.cmd("stopinsert")

		-- マウス: 既存のマッピングを壊していないか、閉じたら元に戻るか
		result.mouse_maps_while_open = { wheel = vim.fn.maparg("<ScrollWheelDown>", "n", false, true).desc, left = vim.fn.maparg("<LeftMouse>", "n", false, true).desc }

		-- claudecode.nvim と同時に開けるか
		if result.before.claudecode then
			local cc_ok, cc_err = pcall(vim.cmd, "ClaudeCode")
			sleep(2500)
			local wins = {}
			for _, win in ipairs(vim.api.nvim_list_wins()) do
				local b = vim.api.nvim_win_get_buf(win)
				table.insert(wins, { ft = vim.bo[b].filetype, bt = vim.bo[b].buftype, w = vim.api.nvim_win_get_width(win), h = vim.api.nvim_win_get_height(win), floating = vim.api.nvim_win_get_config(win).relative ~= "" })
			end
			local server = require("claudecode.server.init")
			result.claudecode = {
				opened = cc_ok, error = not cc_ok and tostring(cc_err) or nil, windows = wins,
				port = server.state and server.state.port,
				clients = server.state and vim.tbl_count(server.state.clients or {}),
				pane_frame_after = emakicc.stats().frame,
				frames_after = emakicc.stats().frames,
			}
		end

		emakicc.close()
		sleep(500)
		result.after_close = { wheel = vim.fn.maparg("<ScrollWheelDown>", "n"), left = vim.fn.maparg("<LeftMouse>", "n"), windows = #vim.api.nvim_list_wins() }
		result.messages = vim.split(vim.fn.execute("messages"), "\n", { trimempty = true })
	end, debug.traceback)
	if not ok then
		result.error = err
	end
	finish()
end)
vim.schedule(function() coroutine.resume(co) end)
