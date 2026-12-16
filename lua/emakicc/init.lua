-- 分割ウィンドウをプレースホルダ文字で埋め、ホストが描いた画面をそこに表示する。
local kitty = require("emakicc.kitty")
local geometry = require("emakicc.geometry")
local terminal = require("emakicc.terminal")
local tabs = require("emakicc.tabs")
local mention = require("emakicc.mention")
local reload = require("emakicc.reload")
local complete = require("emakicc.complete")
local statusline = require("emakicc.statusline")
local uuid = require("emakicc.uuid")
local theme = require("emakicc.theme")
local pinch = require("emakicc.pinch")
local commands = require("emakicc.commands")
local history = require("emakicc.history")
local picker = require("emakicc.picker")
local mcp_picker = require("emakicc.mcp_picker")
local subagent_picker = require("emakicc.subagent_picker")
local image = require("emakicc.image")
local context = require("emakicc.context")

local M = {}
local editor_win

local IMAGE_ID = kitty.image_id(vim.fn.getpid())
local root = vim.fn.fnamemodify(debug.getinfo(1, "S").source:sub(2), ":p:h:h:h")

-- 図をmermaidで書かせるための追加指示。文字で描いた図は画像にできないため。
local DIAGRAM_PROMPT =
	"図(シーケンス図、フローチャート、構成図など)を示すときは、必ず mermaid のコードブロックで書く。文字で描いた図は使わない。"

local state = nil

-- 上矢印でたどれる過去の質問の数
local HISTORY_LIMIT = 100
-- 自分の記録は、読み込みのたびに全部を読むので、長くなりすぎたら新しいほうだけを残す
local HISTORY_KEEP = 1000
local function history_file()
	return vim.fn.stdpath("state") .. "/emakicc/history.jsonl"
end

local function read_lines(path)
	local ok, lines = pcall(vim.fn.readfile, path)
	return ok and lines or {}
end

-- 過去の質問は、初めて上矢印を押したときに読む。Claude Code(画面のある版)で同じディレクトリから送った質問も混ぜる。
-- 画面なしの Claude Code は自分の記録(~/.claude/history.jsonl)に書かないので、emakicc で送った質問は自分で記録する。
local function history_walker()
	if state.history then
		return state.history
	end
	local claude_dir = vim.fn.expand("~/.claude")
	local function read_paste(hash)
		-- 名前は記録から取るので、場所として解釈される文字を含むものは読まない
		if not hash:match("^%x+$") then
			return nil
		end
		local path = claude_dir .. "/paste-cache/" .. hash .. ".txt"
		return vim.uv.fs_stat(path) and table.concat(read_lines(path), "\n") or nil
	end
	local own_lines = read_lines(history_file())
	if #own_lines > HISTORY_KEEP * 2 then
		own_lines = vim.list_slice(own_lines, #own_lines - HISTORY_KEEP + 1)
		pcall(vim.fn.writefile, own_lines, history_file())
	end
	local own = history.parse(own_lines, state.cwd)
	local claude = history.parse(read_lines(claude_dir .. "/history.jsonl"), state.cwd, read_paste)
	state.history = history.walker(history.merge({ own, claude }, HISTORY_LIMIT))
	return state.history
end

local function now_ms()
	local sec, usec = vim.uv.gettimeofday()
	return sec * 1000 + math.floor(usec / 1000)
end

local function record_prompt(text)
	local time = now_ms()
	if state.history then
		history.add(state.history, text, time)
	end
	state.recalled = nil
	local path = history_file()
	vim.fn.mkdir(vim.fs.dirname(path), "p")
	pcall(vim.fn.writefile, { history.encode(state.cwd, text, time) }, path, "a")
end

-- 会話画面のウィンドウの設定
local PANE_WINDOW = {
	number = false,
	relativenumber = false,
	signcolumn = "no",
	foldcolumn = "0",
	statuscolumn = "",
	wrap = false,
	list = false,
	spell = false,
	cursorline = false,
	cursorcolumn = false,
	colorcolumn = "",
	conceallevel = 0,
	winfixwidth = true,
	-- 端末は「前景色の値」を画像IDとして読むので、このウィンドウの文字色をIDにする
	winhighlight = "Normal:EmakiccImage,NormalNC:EmakiccImage,EndOfBuffer:EmakiccImage",
}

-- 入力欄のウィンドウの設定
-- 入力欄の下の statusLine。読むだけの欄なので、編集用の飾りは全部外す。
local STATUS_WINDOW = {
	number = false,
	relativenumber = false,
	signcolumn = "no",
	foldcolumn = "0",
	statuscolumn = "",
	wrap = false,
	list = false,
	spell = false,
	cursorline = false,
	cursorcolumn = false,
	colorcolumn = "",
	winfixheight = true,
	winbar = "",
	winhighlight = "",
}
local STATUS_NS = vim.api.nvim_create_namespace("emakicc.status")

local INPUT_WINDOW = {
	number = false,
	relativenumber = false,
	signcolumn = "no",
	winfixheight = true,
	wrap = true,
	linebreak = true,
	winhighlight = "",
	-- 数行しかない入力欄では、桁の目印やカーソル列の強調は邪魔になるだけ
	cursorcolumn = false,
	colorcolumn = "",
}

-- ウィンドウの設定を、そのウィンドウのいまのバッファにだけ効かせる(:setlocal)。
-- :set と同じ書き方(vim.wo[win])だと、ウィンドウが持つ全体の値まで変わり、そこから分けたウィンドウで別のファイルを開いても画像用の設定が残る。
local function set_local(win, name, value)
	vim.api.nvim_set_option_value(name, value, { win = win, scope = "local" })
end

-- 定義より前から呼ぶので、先に名前だけ用意する
local on_viewer, close_with_last_editor, end_diagram_select, on_resize, ensure_tmux_watch

local function send(msg)
	if state and state.job then
		vim.fn.chansend(state.job, vim.json.encode(msg) .. "\n")
	end
end

local function win_valid()
	return state and state.win and vim.api.nvim_win_is_valid(state.win)
end

-- 会話画面がいま見ているタブページに出ているか(別タブページにある間は画面に見えていない)
local function win_visible()
	return win_valid() and vim.api.nvim_win_get_tabpage(state.win) == vim.api.nvim_get_current_tabpage()
end

local function fullscreen_tab_valid()
	return state and state.fullscreen_tab and vim.api.nvim_tabpage_is_valid(state.fullscreen_tab)
end

-- フルスクリーン用の専用タブページにいる間だけタブラインを隠し、端末の一番上から会話画面を出す
local function sync_showtabline()
	if not state then
		return
	end
	local on_fullscreen = fullscreen_tab_valid() and vim.api.nvim_get_current_tabpage() == state.fullscreen_tab
	if on_fullscreen then
		if state.saved_showtabline == nil then
			state.saved_showtabline = vim.o.showtabline
		end
		if vim.o.showtabline ~= 0 then
			vim.o.showtabline = 0
		end
	elseif state.saved_showtabline ~= nil then
		vim.o.showtabline = state.saved_showtabline
		state.saved_showtabline = nil
	end
end

local function restore_showtabline(target)
	if target and target.saved_showtabline ~= nil then
		vim.o.showtabline = target.saved_showtabline
		target.saved_showtabline = nil
	end
end

local function current_frame()
	local cell = terminal.cell_size() or { width = 8, height = 17 }
	-- 計測用: 手元にない高精細な画面の画素数を再現する
	local scale = state.opts.cell_scale or 1
	cell = { width = cell.width * scale, height = cell.height * scale }
	local total_cols = vim.o.columns
	local dpr = state.opts.dpr or geometry.resolve_dpr(cell, state.dpr_tracker, total_cols)
	state.dpr_tracker = { dpr = dpr, cell = cell, cols = total_cols }
	state.cell = cell
	local user_scale = (state.opts.font_scale or 1) * (state.user_font_scale or 1)
	local zoom = geometry.font_scale(cell, dpr, user_scale)
	return geometry.frame({
		cols = vim.api.nvim_win_get_width(state.win),
		rows = vim.api.nvim_win_get_height(state.win),
		cell_width = cell.width,
		cell_height = cell.height,
		dpr = dpr,
		zoom = zoom,
	})
end

-- 端末は「文字色の値」を画像IDとして読む。この色が消えると画像がまるごと出なくなる。
local function set_image_highlight()
	vim.api.nvim_set_hl(0, "EmakiccImage", { fg = kitty.id_color(IMAGE_ID), bg = "NONE" })
	statusline.define_highlights()
end

-- opts.theme: false ならカラースキームに合わせない。表なら、その色をカラースキームの色より優先する。
local function current_theme()
	if state.opts.theme == false then
		return nil
	end
	return theme.current(type(state.opts.theme) == "table" and state.opts.theme or nil)
end

local function sync_theme()
	if not state then
		return
	end
	local palette = current_theme()
	if palette and not theme.same(state.theme, palette) then
		state.theme = palette
		send({ type = "theme", theme = palette })
	end
end

local function on_colorscheme()
	set_image_highlight()
	-- カラースキームの読み込み後に色を上書きする設定(背景の透過など)が済んでから読む
	vim.schedule(sync_theme)
end

local function fill_placeholders(frame)
	vim.bo[state.buf].modifiable = true
	vim.api.nvim_buf_set_lines(state.buf, 0, -1, false, kitty.placeholder_lines(frame.cols, frame.rows))
	vim.bo[state.buf].modifiable = false
end

-- 入力欄の上に、会話のタブと今の状態を出す。ツールの許可を待っているときは、何を待っているかと答えるキーを出す。
local function status_win_valid()
	return state and state.status_win and vim.api.nvim_win_is_valid(state.status_win)
end

local function close_status_win()
	if status_win_valid() then
		pcall(vim.api.nvim_win_close, state.status_win, true)
	end
	if state then
		state.status_win = nil
	end
end

local function status_buffer()
	if state.status_buf and vim.api.nvim_buf_is_valid(state.status_buf) then
		return state.status_buf
	end
	local buf = vim.api.nvim_create_buf(false, true)
	vim.bo[buf].bufhidden = "hide"
	vim.bo[buf].filetype = "emakicc-status"
	-- 表示するだけの欄に入っても、できることがない。入ろうとしたら入力欄へ戻す。
	vim.api.nvim_create_autocmd("WinEnter", {
		group = "Emakicc",
		buffer = buf,
		callback = function()
			vim.schedule(function()
				if state and state.input_win and vim.api.nvim_win_is_valid(state.input_win) and vim.api.nvim_get_current_buf() == buf then
					vim.api.nvim_set_current_win(state.input_win)
				end
			end)
		end,
	})
	state.status_buf = buf
	return buf
end

-- Claude Code の TUI と同じく、入力欄のすぐ下に statusLine の出力を色付きのまま出す
local function render_footer()
	if not (state and win_valid() and state.input_win and vim.api.nvim_win_is_valid(state.input_win)) then
		return
	end
	local tab = tabs.active(state.tabs)
	local lines = tab and tab.info and tab.info.lines
	if type(lines) ~= "table" or #lines == 0 then
		close_status_win()
		return
	end
	local buf = status_buffer()
	local out = statusline.render(lines)
	vim.bo[buf].modifiable = true
	vim.api.nvim_buf_set_lines(buf, 0, -1, false, out.lines)
	vim.bo[buf].modifiable = false
	vim.api.nvim_buf_clear_namespace(buf, STATUS_NS, 0, -1)
	for _, m in ipairs(out.marks) do
		vim.api.nvim_buf_set_extmark(buf, STATUS_NS, m.row, m.col, { end_col = m.end_col, hl_group = m.group })
	end
	if status_win_valid() then
		if vim.api.nvim_win_get_height(state.status_win) ~= #out.lines then
			vim.api.nvim_win_set_height(state.status_win, #out.lines)
		end
		return
	end
	local win = vim.api.nvim_open_win(buf, false, { split = "below", win = state.input_win, height = #out.lines })
	for name, value in pairs(STATUS_WINDOW) do
		set_local(win, name, value)
	end
	state.status_win = win
	-- 入力欄を分けて作ったので、入力欄の高さを戻す(減った分は会話画面から取る)
	vim.api.nvim_win_set_height(state.input_win, state.opts.input_height or 5)
end

local function status_info(tab)
	local info = tab and tab.info or { model = tab and tab.model or (not tab and state.model or nil) }
	if tab and tab.provider then
		info = vim.tbl_extend("force", info, { provider = tab.provider })
	end
	return statusline.bar(info)
end

local function render_status()
	if not (state and state.input_win and vim.api.nvim_win_is_valid(state.input_win)) then
		return
	end
	local tab = tabs.active(state.tabs)
	local waiting, keys
	if tab then
		waiting, keys = tabs.permission_label(tab)
	end
	local busy_label = tab and tab.interrupting and "%#DiagnosticWarn#中断中…%*" or "%#DiagnosticWarn#応答中…%* %#Comment#(Esc で中断)%*"
	local status = waiting or (tab and tab.busy and busy_label or "待機中")
	local mode_label
	if not waiting then
		if state.diagram_select and state.diagram_select.index ~= nil then
			mode_label = "%#DiagnosticInfo#-- DIAGRAM --%* %#Comment#(y:ソース p:PNG z:拡大 Esc:戻る)%*"
		elseif state.vim_mode == "visual-line" then
			mode_label = "%#Visual#-- VISUAL LINE --%* %#Comment#(y:コピー o:反転 Esc:解除)%*"
		elseif state.vim_mode == "visual-char" then
			mode_label = "%#Visual#-- VISUAL --%* %#Comment#(y:コピー o:反転 Esc:解除)%*"
		end
	end
	if mode_label then
		status = mode_label
	end
	local right = keys and ("%#Comment#" .. keys .. " %*") or status_info(tab)
	-- タブの並びの後は、タブ用の地の色を引きずらない(カラースキームによっては文字が読めない色になる)
	set_local(state.input_win, "winbar", tabs.label(state.tabs) .. "%* " .. status .. "%=" .. right)
	render_footer()
end

local function on_frame(msg)
	-- 隠している間も受領は返す(返さないとホストが次のコマを送れなくなる)
	send({ type = "shown", seq = msg.seq })
	if not win_valid() then
		return
	end
	terminal.write(kitty.show_file({ id = IMAGE_ID, path = msg.path, cols = state.frame.cols, rows = state.frame.rows }))
	state.frames = state.frames + 1
	if terminal.in_tmux() then
		ensure_tmux_watch()
	end
	-- 途中のコマは捨てることがあるので、このコマまでに行った操作はすべてここで画面に反映されたとみなす
	local now = vim.uv.hrtime()
	for key, at in pairs(state.pending_keys) do
		if key <= msg.key then
			state.pending_keys[key] = nil
			table.insert(state.latencies, (now - at) / 1e6)
		end
	end
end

-- 会話の文字をレジスタへ入れる。会話は画像で、Neovim ではヤンクできないので、その代わりにこれを使う。
-- コードや応答は行のまとまりなので、行単位で入れる(p でそのまま行ごと貼り付けられる)。
-- マウスで選んだ文字は文の途中のことが多いので、文字単位で入れる(p で行の途中に貼り付けられる)。
local function copy_to_registers(text, charwise)
	local lines = vim.split(text, "\n", { plain = true })
	for _, name in ipairs({ '"', "0", "+" }) do
		-- クリップボードの提供元がない環境では + に入れられない。ほかのレジスタには入るので続ける。
		pcall(vim.fn.setreg, name, lines, charwise and "v" or "l")
	end
	if charwise then
		vim.notify(("emakicc: %d 文字をコピーしました"):format(vim.fn.strchars(text)))
	else
		vim.notify(("emakicc: %d 行をコピーしました"):format(#lines))
	end
end

-- 古い内容のまま保存すると、Claude の変更を消してしまう。書き換えられたファイルは開き直しておく。
local function reload_files()
	local ok, result = pcall(reload.check)
	if not ok then
		vim.notify("emakicc: ファイルを読み直せませんでした: " .. tostring(result), vim.log.levels.WARN)
		return
	end
	for _, f in ipairs(result.kept) do
		local name = vim.fn.fnamemodify(f.path, ":~:.")
		if f.reason == "deleted" then
			vim.notify("emakicc: " .. name .. " は消されました(バッファの中身は残しています)", vim.log.levels.WARN)
		else
			vim.notify("emakicc: " .. name .. " が書き換えられましたが、未保存の変更があるので読み直していません", vim.log.levels.WARN)
		end
	end
end

-- 中断して取り戻した質問を、入力欄に戻す(直して送り直せるように)
-- removed: ホストが質問を会話から消したか(応答が出始めた後の中断では、会話に残したまま本文だけ戻る)
local function restore_prompt(tab, text, removed)
	if tab and removed then
		tab.prompts = math.max((tab.prompts or 1) - 1, 0)
		-- この質問から付けた見出しは、質問と一緒に取り下げる
		if tab.titled_by == text then
			tab.title, tab.titled_by = nil, nil
		end
		render_status()
	end
	local buf = state.input_buf
	if not (buf and vim.api.nvim_buf_is_valid(buf)) then
		return
	end
	if state.history then
		history.reset(state.history)
	end
	local lines = vim.split(text, "\n", { plain = true })
	local typed = vim.api.nvim_buf_get_lines(buf, 0, -1, false)
	-- 頼んでから届くまでの間に打たれた文字は消さず、戻した質問の後ろに残す
	if table.concat(typed, "\n"):match("%S") then
		vim.list_extend(lines, typed)
	end
	vim.api.nvim_buf_set_lines(buf, 0, -1, false, lines)
	if state.input_win and vim.api.nvim_win_is_valid(state.input_win) then
		vim.api.nvim_win_set_cursor(state.input_win, { #lines, #lines[#lines] })
	end
end

local function on_message(msg)
	if msg.type == "frame" then
		on_frame(msg)
	elseif msg.type == "ready" then
		state.ready = true
		if state.opts.line_numbers == false then
			M.eval("emakicc.setLineNumbers(false)")
		end
		vim.api.nvim_exec_autocmds("User", { pattern = "EmakiccReady" })
	elseif msg.type == "result" then
		local cb = state.callbacks[msg.id]
		state.callbacks[msg.id] = nil
		if cb then
			cb(msg.value, msg.error)
		end
	elseif msg.type == "mcp.auth_completed" then
		mcp_picker.on_auth_completed(msg.tab, msg.name, msg.success == true, msg.error)
	elseif msg.type == "state" then
		local tab = tabs.find_by_id(state.tabs, msg.tab)
		if tab then
			tab.busy = msg.busy
			if not msg.busy then
				tab.interrupting = false
			end
			if type(msg.sessionId) == "string" and msg.sessionId ~= "" then
				tab.session_id = msg.sessionId
			end
			if type(msg.model) == "string" and msg.model ~= "" then
				tab.model = msg.model
			end
			-- 裏のタブで応答が終わったら、タブに完了の印を付ける
			tabs.apply_event(state.tabs, tab, msg.busy and "UserPromptSubmit" or "Stop")
		end
		state.model = msg.model or state.model
		-- ツールの結果の知らせのほかに、フックなどが応答の終わりに書き換えることもある
		if not msg.busy then
			reload_files()
		end
		local active = tabs.active(state.tabs)
		state.busy = active ~= nil and active.busy == true
		render_status()
	elseif msg.type == "restore" then
		if type(msg.text) == "string" then
			restore_prompt(tabs.find_by_id(state.tabs, msg.tab), msg.text, msg.removed == true)
		end
	elseif msg.type == "permission" then
		local tab = tabs.find_by_id(state.tabs, msg.tab)
		if tab then
			local before = tab.permission and tab.permission.count or 0
			tabs.set_permission(state.tabs, tab, { count = msg.count, tool = msg.tool, summary = msg.summary })
			-- 見えていない所で待っていると、会話が止まったまま理由が分からない。気づけるよう知らせる。
			local hidden = not win_visible()
			if msg.count > before and (hidden or tab ~= tabs.active(state.tabs)) then
				vim.notify(
					"emakicc: " .. msg.tool .. " の許可待ちです" .. (hidden and "(:EmakiccToggle で会話画面を開いて答えます)" or "(タブを切り替えて答えます)")
				)
			end
			render_status()
		end
	elseif msg.type == "page" then
		if msg.event == "viewer" then
			on_viewer(msg.open)
		elseif msg.event == "subagent" then
			state.subagent_open = msg.open == true
		elseif msg.event == "vim_mode" and type(msg.mode) == "string" then
			state.vim_mode = msg.mode
			render_status()
		elseif msg.event == "copy" and type(msg.text) == "string" then
			copy_to_registers(msg.text, msg.charwise == true)
		elseif msg.event == "open" and type(msg.path) == "string" then
			M.open_ref({ path = msg.path, line = msg.line, col = msg.col })
		elseif msg.event == "link" and type(msg.url) == "string" and msg.url:match("^https?://") then
			vim.ui.open(msg.url)
		end
	elseif msg.type == "status" then
		local tab = tabs.find_by_id(state.tabs, msg.tab)
		if tab then
			local function value(v)
				return v ~= vim.NIL and v or nil
			end
			tab.info = { mode = value(msg.mode), effort = value(msg.effort), model = value(msg.model), lines = value(msg.lines) }
			if tab == tabs.active(state.tabs) then
				render_status()
			end
		end
	elseif msg.type == "commands" then
		local tab = tabs.find_by_id(state.tabs, msg.tab)
		if tab then
			tab.commands = msg.commands
			tab.models = msg.models
			-- モデル変更などで候補が消えたときに古い候補が残らないよう、毎回置き換える
			tab.modes = type(msg.modes) == "table" and msg.modes or nil
			tab.efforts = type(msg.efforts) == "table" and msg.efforts or (tab.provider ~= "claude" and {} or nil)
		end
	elseif msg.type == "files" then
		reload_files()
	elseif msg.type == "unconsumed" then
		state.unconsumed = state.unconsumed + 1
	elseif msg.type == "chrome" then
		state.chrome = { pid = msg.pid, profile = msg.profile }
	elseif msg.type == "fatal" then
		-- この後ホストは終了する。理由はここで知らせるので、終了の知らせ(on_exit)では重ねて出さない。
		state.fatal = true
		vim.notify("emakicc: " .. msg.message, vim.log.levels.ERROR)
	elseif msg.type == "error" then
		vim.notify("emakicc host: " .. msg.message, vim.log.levels.ERROR)
	end
end

-- jobstartのon_stdoutは行の途中で区切って渡すことがあるので、末尾の欠片を次回に持ち越す
local function on_stdout(_, data)
	-- 閉じた後にホストの最後の出力が届くことがある
	if not state then
		return
	end
	data[1] = state.partial .. data[1]
	state.partial = table.remove(data)
	for _, line in ipairs(data) do
		if line ~= "" then
			local ok, msg = pcall(vim.json.decode, line)
			if ok then
				on_message(msg)
			end
		end
	end
end

function M.scroll(dy)
	if not state then
		return
	end
	state.key = state.key + 1
	state.pending_keys[state.key] = vim.uv.hrtime()
	send({ type = "scroll", dy = dy, key = state.key })
end

-- マウスが会話画面のどこを指しているかを、画像の画素での位置で返す
local function pointer()
	local origin = vim.fn.win_screenpos(state.win)
	return geometry.pointer(
		vim.fn.getmousepos(),
		{ row = origin[1], col = origin[2], cols = state.frame.cols, rows = state.frame.rows },
		state.cell
	)
end

-- トラックパッドは1回の操作で多数のイベントを送ってくる。1つずつ送ると処理が詰まるので、数msぶんをまとめて送る。
local function flush_wheel()
	local w = state and state.wheel
	if not w or (w.dx == 0 and w.dy == 0 and w.zoom == 0) then
		if w then
			w.busy = false
		end
		return
	end
	for _, part in ipairs({ { w.dx, w.dy, false }, { 0, w.zoom, true } }) do
		if part[1] ~= 0 or part[2] ~= 0 then
			state.key = state.key + 1
			state.pending_keys[state.key] = vim.uv.hrtime()
			send({ type = "wheel", dx = part[1], dy = part[2], x = w.x, y = w.y, ctrl = part[3], key = state.key })
		end
	end
	w.dx, w.dy, w.zoom = 0, 0, 0
	vim.defer_fn(flush_wheel, 8)
end

-- 縦横は移動、Ctrlを押しながらは拡大縮小(拡大ビューアを開いているときだけ効く)
local WHEEL_KEYS = {
	["<ScrollWheelDown>"] = { 0, 1 },
	["<ScrollWheelUp>"] = { 0, -1 },
	["<ScrollWheelRight>"] = { 1, 0 },
	["<ScrollWheelLeft>"] = { -1, 0 },
	["<C-ScrollWheelDown>"] = { 0, 1, true },
	["<C-ScrollWheelUp>"] = { 0, -1, true },
}
-- 続けて押したときは、ドラッグや離したときも <2-LeftRelease> のように回数が付いて届く。
-- 2回で単語、3回で段落を選ぶ(ページの文字選択と同じ)。
local MOUSE_KEYS = {
	"<LeftMouse>", "<LeftDrag>", "<LeftRelease>",
	"<2-LeftMouse>", "<2-LeftDrag>", "<2-LeftRelease>",
	"<3-LeftMouse>", "<3-LeftDrag>", "<3-LeftRelease>",
}
local MOUSE_MODES = { "n", "i", "x" }

-- 会話画面の外での操作は、開く前と同じ動きにする。利用者が自分の割り当てを持っていたらそれを、なければ既定の動作を行う。
local function pass_through(key)
	local mode = vim.api.nvim_get_mode().mode:sub(1, 1)
	mode = mode == "i" and "i" or (mode == "v" or mode == "V" or mode == "\22") and "x" or "n"
	local saved = state and state.saved_mouse_maps[mode .. key]
	if not saved then
		return key
	end
	if saved.callback then
		if saved.expr == 1 then
			return saved.callback() or ""
		end
		-- 式として評価している最中はバッファを書き換えられないので、後で実行する
		vim.schedule(saved.callback)
		return ""
	end
	if saved.expr == 1 then
		return vim.api.nvim_eval(saved.rhs)
	end
	return saved.rhs
end

local function on_wheel(key, direction)
	if not win_visible() or picker.is_open() or mcp_picker.is_open() or subagent_picker.is_open() then
		return pass_through(key)
	end
	local p = pointer()
	if not p.inside then
		return pass_through(key)
	end
	local w = state.wheel
	w.x, w.y = p.x, p.y
	if direction[3] then
		-- 拡大縮小は1イベントあたり約3%。トラックパッドは1回の操作で数十イベント送ってくるので、小さくしておく。
		w.zoom = w.zoom + direction[2] * (state.opts.wheel_zoom or 0.03)
	else
		w.dx = w.dx + direction[1] * state.wheel_step
		w.dy = w.dy + direction[2] * state.wheel_step
	end
	if not w.busy then
		w.busy = true
		flush_wheel()
	end
	return ""
end

-- クリックとドラッグをページへ渡す。ボタンを押す、図をつかんで動かす、といった操作はページ側が判断する。
local function on_mouse(key)
	if not win_visible() or picker.is_open() or mcp_picker.is_open() or subagent_picker.is_open() then
		if state then
			state.dragging = false
		end
		return pass_through(key)
	end
	local p = pointer()
	local count, action = key:match("^<(%d)%-(%a+)>$")
	action = action or key:match("^<(%a+)>$")
	if action == "LeftMouse" then
		if not p.inside then
			return pass_through(key)
		end
		state.dragging = true
		state.click_count = tonumber(count) or 1
		send({ type = "mouse", action = "mousePressed", x = p.x, y = p.y, count = state.click_count })
		-- 普通のウィンドウと同じく、クリックしたらそこへフォーカスを移す(以降のキー操作を会話画面に効かせるため)
		vim.schedule(function()
			if win_valid() and vim.api.nvim_get_current_win() ~= state.win then
				vim.cmd("stopinsert")
				vim.api.nvim_set_current_win(state.win)
			end
		end)
		return ""
	end
	-- 会話画面の中で押し始めたドラッグだけを扱う。外で始めたドラッグは通常の範囲選択のまま。
	if not state.dragging then
		return pass_through(key)
	end
	if action == "LeftDrag" then
		send({ type = "mouse", action = "mouseMoved", x = p.x, y = p.y })
	else
		state.dragging = false
		send({ type = "mouse", action = "mouseReleased", x = p.x, y = p.y, count = state.click_count })
	end
	return ""
end

-- マウスのイベントは「今いるウィンドウ」ではなく「マウスの下のウィンドウ」に効くべきなので、
-- バッファ内ではなく全体のマッピングで受け、会話画面の上でなければ元の動作に流す。
local function map_mouse()
	state.saved_mouse_maps = {}
	local function set(key, handler)
		for _, mode in ipairs(MOUSE_MODES) do
			local existing = vim.fn.maparg(key, mode, false, true)
			-- バッファだけの割り当ては、こちらの(全体の)割り当てより先に効くので触らない
			if not vim.tbl_isempty(existing) and existing.buffer ~= 1 then
				state.saved_mouse_maps[mode .. key] = existing
			end
		end
		vim.keymap.set(MOUSE_MODES, key, handler, { expr = true, desc = "emakicc: 会話画面の上ならその中を操作" })
	end
	for key, direction in pairs(WHEEL_KEYS) do
		set(key, function()
			return on_wheel(key, direction)
		end)
	end
	for _, key in ipairs(MOUSE_KEYS) do
		set(key, function()
			return on_mouse(key)
		end)
	end
end

local function unmap_mouse(closing)
	for key in pairs(WHEEL_KEYS) do
		pcall(vim.keymap.del, MOUSE_MODES, key)
	end
	for _, key in ipairs(MOUSE_KEYS) do
		pcall(vim.keymap.del, MOUSE_MODES, key)
	end
	for _, saved in pairs(closing.saved_mouse_maps or {}) do
		vim.fn.mapset(saved)
	end
end

-- トラックパッドのピンチ。端末を通らずに届くので、ホイールと違ってポインタの位置もフォーカスも付いてこない。
local function on_pinch(amount)
	-- ほかのアプリの上でのピンチも届く。Neovim が前面にあるときだけ使う。
	if not (state and state.focused and state.viewer_open and win_visible()) then
		return
	end
	local w = state.wheel
	local p = pointer()
	if p.inside then
		w.x, w.y = p.x, p.y
	else
		w.x, w.y = state.frame.cols * state.cell.width / 2, state.frame.rows * state.cell.height / 2
	end
	w.zoom = w.zoom + pinch.wheel_amount(amount)
	if not w.busy then
		w.busy = true
		flush_wheel()
	end
end

-- ピンチを受け取っている間は、始める前の 'mousemoveevent' の値を持つ
local pinching = nil

-- ピンチを受け取るのは、拡大ビューアが見えている間だけ
local function update_pinch()
	local want = state ~= nil and pinch.enabled(state.opts, vim.fn.has("mac") == 1) and state.viewer_open == true and win_visible() == true
	if want and not pinching then
		pinching = { mousemoveevent = vim.o.mousemoveevent }
		-- ポインタを動かしただけの位置も Neovim に届くようにして、そこを中心に拡大する
		vim.o.mousemoveevent = true
		pinch.start(state.opts, on_pinch)
	elseif not want and pinching then
		vim.o.mousemoveevent = pinching.mousemoveevent
		pinching = nil
		pinch.stop()
	end
end

-- 拡大ビューアを開いている間は分割ウィンドウを全幅にして、図を見る場所を確保する
on_viewer = function(open)
	state.viewer_open = open
	update_pinch()
	if state.opts.viewer_fullwidth == false or state.fullscreen or not win_valid() then
		return
	end
	if open and not state.saved_width then
		state.viewer_widened = true
		M.toggle_width()
	elseif not open and state.viewer_widened then
		state.viewer_widened = false
		if state.saved_width then
			M.toggle_width()
		end
	end
end

function M.eval(expr, cb)
	if not state then
		return
	end
	state.eval_id = state.eval_id + 1
	state.callbacks[state.eval_id] = cb
	send({ type = "eval", expr = expr, id = cb and state.eval_id or nil })
end

-- 許可を待っている間だけ、y(許可) a(今後も許可) n(拒否) で答える。待っていないときは、元のキーの働きのまま。
-- fallbacks: そのキーを押したときの、ふだんの働き(省けばそのキー自身)
local function map_permission_keys(buf, fallbacks)
	for key, decision in pairs({ y = "allow", a = "always", n = "deny" }) do
		vim.keymap.set("n", key, function()
			local tab = state and tabs.active(state.tabs)
			if tab and tab.permission then
				vim.schedule(function()
					M.permit(decision)
				end)
				return ""
			end
			return (fallbacks or {})[key] or key
		end, { buffer = buf, nowait = true, expr = true, desc = "emakicc: 許可の確認に答える" })
	end
end

local function yank_vim_expr(expr)
	M.eval(expr, function(res)
		if type(res) == "table" and type(res.text) == "string" then
			copy_to_registers(res.text, res.charwise == true)
		else
			vim.notify("emakicc: コピーする内容がありません")
		end
	end)
end

local function toggle_visual(kind)
	if not state or state.viewer_open then
		return
	end
	local target = kind == "line" and "visual-line" or "visual-char"
	-- 連続打鍵(Vjy など)でも非同期通知を待たずに判定できるよう、先に状態を更新しておく
	state.vim_mode = (state.vim_mode == target) and "normal" or target
	render_status()
	M.eval(("emakicc.vim.toggleVisual(%s)"):format(vim.json.encode(kind)), function(info)
		if state and type(info) == "table" and type(info.mode) == "string" then
			state.vim_mode = info.mode
			render_status()
		end
	end)
end

local function clear_visual()
	if not state or state.vim_mode == "normal" then
		return false
	end
	state.vim_mode = "normal"
	render_status()
	M.eval("emakicc.vim.clearVisual()")
	return true
end

local function pane_yank()
	local tab = state and tabs.active(state.tabs)
	if tab and tab.permission then
		M.permit("allow")
		return
	end
	if state.vim_mode ~= "normal" then
		state.vim_mode = "normal"
		render_status()
		yank_vim_expr("emakicc.vim.yankSelection()")
		return
	end
	local count1 = vim.v.count
	local digits = ""
	local ok, ch = pcall(vim.fn.getcharstr)
	if not ok or type(ch) ~= "string" then
		return
	end
	while ch:match("^[1-9]$") or (digits ~= "" and ch == "0") do
		digits = digits .. ch
		ok, ch = pcall(vim.fn.getcharstr)
		if not ok or type(ch) ~= "string" then
			return
		end
	end
	local count2 = digits ~= "" and tonumber(digits) or 0
	local total = (count1 > 0 and count1 or 1) * (count2 > 0 and count2 or 1)
	local explicit_count = count1 > 0 and count1 or count2
	if ch == "y" then
		yank_vim_expr(("emakicc.vim.yankLines(%d)"):format(total))
	elseif ch == "m" then
		M.yank_diagram()
	elseif ch == "g" then
		local ok2, ch2 = pcall(vim.fn.getcharstr)
		if ok2 and ch2 == "g" then
			yank_vim_expr(("emakicc.vim.yankMotion('gg', %d)"):format(explicit_count))
		end
	elseif ch == "G" then
		yank_vim_expr(("emakicc.vim.yankMotion('G', %d)"):format(explicit_count))
	elseif ch == "j" or ch == "k" or ch == "{" or ch == "}" or ch == "$" or ch == "0" or ch == "^" or ch == "w" or ch == "b" or ch == "e" then
		yank_vim_expr(("emakicc.vim.yankMotion(%s, %d)"):format(vim.json.encode(ch), total))
	end
end

local function map_keys(buf)
	local function map(lhs, fn, opts)
		vim.keymap.set("n", lhs, fn, vim.tbl_extend("force", { buffer = buf, nowait = true }, opts or {}))
	end
	local function page()
		return state.frame.height
	end
	local function move_line(dir)
		local n = vim.v.count1
		if state.viewer_open then
			M.scroll(dir * 60 * n)
		else
			M.eval(("emakicc.vim.moveLine(%d, %d)"):format(dir, n))
		end
	end
	local function move_col(dir)
		local n = vim.v.count1
		if state.viewer_open then
			M.eval(("emakicc.panX(%d)"):format(dir * 60 * n))
		else
			M.eval(("emakicc.vim.moveCol(%d, %d)"):format(dir, n))
		end
	end
	local function scroll_vp(dy, move_cursor)
		if state.viewer_open then
			M.scroll(dy)
		else
			M.eval(("emakicc.vim.scrollViewport(%s, %s)"):format(tostring(dy), move_cursor and "true" or "false"))
		end
	end
	local function jump_diagram(dir)
		if state.viewer_open then
			return
		end
		M.eval(("emakicc.vim.jumpDiagram(%d, %d)"):format(dir, vim.v.count1), function(res)
			if type(res) == "table" and res.found == false then
				vim.notify("emakicc: 図がありません")
			end
		end)
	end

	map("<S-Tab>", function() M.cycle_mode() end)
	map("j", function() move_line(1) end)
	map("<Down>", function() move_line(1) end)
	map("k", function() move_line(-1) end)
	map("<Up>", function() move_line(-1) end)
	map("h", function() move_col(-1) end)
	map("<Left>", function() move_col(-1) end)
	map("l", function() move_col(1) end)
	map("<Right>", function() move_col(1) end)
	map("w", function() M.eval(("emakicc.vim.word('w', %d)"):format(vim.v.count1)) end)
	map("b", function() M.eval(("emakicc.vim.word('b', %d)"):format(vim.v.count1)) end)
	map("e", function() M.eval(("emakicc.vim.word('e', %d)"):format(vim.v.count1)) end)
	map("0", function() M.eval("emakicc.vim.lineEdge('0')") end)
	map("^", function() M.eval("emakicc.vim.lineEdge('^')") end)
	map("$", function() M.eval("emakicc.vim.lineEdge('$')") end)
	map("<C-e>", function() scroll_vp(20, false) end)
	map("<C-y>", function() scroll_vp(-20, false) end)
	map("<C-d>", function() scroll_vp(page() / 2, true) end)
	map("<C-u>", function() scroll_vp(-page() / 2, true) end)
	map("<C-f>", function() scroll_vp(page(), true) end)
	map("<C-b>", function() scroll_vp(-page(), true) end)
	map("gg", function()
		if state.viewer_open then
			M.eval("emakicc.scrollTo(0)")
		elseif vim.v.count > 0 then
			M.eval(("emakicc.vim.gotoLine(%d)"):format(vim.v.count))
		else
			M.eval("emakicc.vim.gotoTop()")
		end
	end)
	map("G", function()
		if state.viewer_open then
			M.eval("emakicc.bottom()")
		elseif vim.v.count > 0 then
			M.eval(("emakicc.vim.gotoLine(%d)"):format(vim.v.count))
		else
			M.eval("emakicc.vim.gotoBottom()")
		end
	end)
	map("H", function() M.eval("emakicc.vim.viewportJump('H')") end)
	map("M", function() M.eval("emakicc.vim.viewportJump('M')") end)
	map("L", function() M.eval("emakicc.vim.viewportJump('L')") end)
	map("{", function() M.eval(("emakicc.vim.jumpBlock(-1, %d)"):format(vim.v.count1)) end)
	map("}", function() M.eval(("emakicc.vim.jumpBlock(1, %d)"):format(vim.v.count1)) end)
	map("]m", function() jump_diagram(1) end)
	map("[m", function() jump_diagram(-1) end)
	map("zz", function() M.eval("emakicc.vim.scrollAlign('center')") end)
	map("zt", function() M.eval("emakicc.vim.scrollAlign('top')") end)
	map("zb", function() M.eval("emakicc.vim.scrollAlign('bottom')") end)
	map("V", function() toggle_visual("line") end)
	map("v", function() toggle_visual("char") end)
	map("Y", function() yank_vim_expr(("emakicc.vim.yankLines(%d)"):format(vim.v.count1)) end)
	-- 拡大ビューア・ビジュアルモード・サブエージェント表示の順に閉じ、それ以外は会話画面を隠す(会話は続いたまま)。
	map("q", function()
		if state.diagram_select then
			end_diagram_select()
			return
		end
		if clear_visual() then
			return
		end
		M.eval("emakicc.closeViewer()", function(was_open)
			if was_open then
				return
			end
			if not M.close_subagent() then
				M.hide()
			end
		end)
	end)
	-- Q は会話画面を隠すのではなく、今の会話のタブ自体を終了して閉じる
	map("Q", function()
		M.close_tab()
	end)
	-- 図選択・ビジュアルモード・拡大ビューア・サブエージェント表示の順に閉じ、それ以外は応答を中断する。
	map("<Esc>", function()
		if state.diagram_select then
			end_diagram_select()
		elseif clear_visual() then
			return
		elseif state.viewer_open then
			M.eval("emakicc.closeViewer()")
		elseif not M.close_subagent() and not M.interrupt() then
			M.eval("emakicc.closeViewer()")
		end
	end)
	map("<BS>", function()
		M.close_subagent()
	end)
	-- zz / zt / zb と共存させるため z だけは nowait を外す
	map("z", M.toggle_viewer, { nowait = false })
	-- 拡大縮小に + - を使うと、端末側の文字サイズ変更(Cmd/Ctrl と + -)と紛らわしいので文字キーにする
	-- ビジュアルモード中は Vim の o と同じく選択範囲の始点と終点を入れ替える
	map("o", function()
		if state.viewer_open then
			M.eval("emakicc.zoom(0.8)")
		elseif state.vim_mode ~= "normal" then
			M.eval("emakicc.vim.swapVisualEnd()")
		end
	end)
	map("r", function() M.eval("emakicc.fitView()") end)
	map("f", M.toggle_width)
	map("F", M.toggle_fullscreen)
	map("<D-+>", function() M.zoom_font(1) end)
	map("<D-=>", function() M.zoom_font(1) end)
	map("<D-->", function() M.zoom_font(-1) end)
	map("<D-0>", function() M.reset_font() end)
	-- i は、拡大ビューアを開いている間は拡大(in)、それ以外は入力欄へ移る
	map("i", function()
		if state.viewer_open then
			M.eval("emakicc.zoom(1.25)")
		else
			M.focus_input()
		end
	end)
	map("<CR>", M.focus_input)
	map("<C-c>", M.interrupt)
	map("gy", M.yank_code)
	map("gY", M.yank_response)
	map("gf", M.follow)
	map("gd", M.open_diff)
	map("gs", M.open_subagent)
	map("gm", M.select_diagram)
	map("/", function()
		M.search()
	end)
	map("N", function()
		M.search_next(-1)
	end)
	-- n は許可を待っている間は「拒否」。待っていないときは、Vim の n と同じく次の一致へ移る。
	map_permission_keys(buf, {
		a = "<Cmd>lua require('emakicc').focus_input()<CR>",
		n = "<Cmd>lua require('emakicc').search_next(1)<CR>",
	})
	-- y は許可待ち時は「許可」、ビジュアル選択中は選択コピー、通常時は yy/yj/ym 等のヤンクオペレータ
	map("y", pane_yank)
end

-- 端末に送った最新のコマを画像ファイルに保存する(見た目の確認用)
function M.snapshot(path, cb)
	if not state then
		return
	end
	state.eval_id = state.eval_id + 1
	state.callbacks[state.eval_id] = cb or function() end
	send({ type = "snapshot", path = path, id = state.eval_id })
end

-- Claude Code側とemakicc側でそれぞれどれだけ時間がかかったかを、やり取りごとに返す(計測用)
function M.metrics(cb)
	if not state then
		return
	end
	state.eval_id = state.eval_id + 1
	state.callbacks[state.eval_id] = cb
	send({ type = "metrics", id = state.eval_id })
end

function M.prompt(text, opts)
	opts = opts or {}
	text = vim.trim(tostring(text or ""))
	local tab = state and tabs.active(state.tabs)
	if not tab then
		return
	end
	local clean_text, tag_images, used_ids = image.resolve_prompt(text, state.pending_images)
	local images = {}
	local seen = {}
	for _, p in ipairs(opts.images or {}) do
		if type(p) == "string" and p ~= "" and not seen[p] then
			seen[p] = true
			table.insert(images, p)
		end
	end
	for _, p in ipairs(tag_images) do
		if not seen[p] then
			seen[p] = true
			table.insert(images, p)
		end
	end
	if clean_text == "" and #images == 0 then
		return
	end
	if text ~= "" then
		record_prompt(text)
	end
	-- Claude Code の画面なしの実行には無いコマンド。送っても何も起きないので、こちらで実行する。
	local command = #images == 0 and commands.parse(clean_text) or nil
	if command and command.name == "resume" then
		M.resume_session({ query = command.arg, replace_unused = true })
		return
	elseif command and command.name == "mcp" then
		M.mcp_servers()
		return
	elseif command and command.name == "exit" then
		M.close_tab({ force = true })
		return
	end
	for id in pairs(used_ids) do
		state.pending_images[id] = nil
	end
	tab.prompts = (tab.prompts or 0) + 1
	if not tab.title then
		local title_source = clean_text ~= "" and clean_text or "[画像]"
		tab.title = tabs.title_from_prompt(title_source, tab.commands)
		tab.titled_by = tab.title and title_source or nil
	end
	local payload = { type = "prompt", tab = tab.id, text = clean_text }
	if #images > 0 then
		payload.images = images
	end
	local ew = editor_win and editor_win() or nil
	local current_buf = ew and vim.api.nvim_win_is_valid(ew) and vim.api.nvim_win_get_buf(ew) or nil
	local expanded_context = context.expand(clean_text, { cwd = state.cwd, current_buf = current_buf })
	if expanded_context and expanded_context ~= "" then
		payload.context = expanded_context
	end
	tab.busy = true
	tab.interrupting = false
	state.busy = true
	send(payload)
	render_status()
end

-- mode を省くと、Claude Code の Shift+Tab と同じく次のモードにする(順番はホストが決める)
function M.cycle_mode(mode)
	local tab = state and tabs.active(state.tabs)
	if tab then
		send({ type = "mode", tab = tab.id, mode = mode })
	end
end

function M.available_providers()
	return { "claude", "antigravity", "codex" }
end

function M.available_modes()
	local tab = state and tabs.active(state.tabs)
	if tab and type(tab.modes) == "table" and #tab.modes > 0 then
		return vim.tbl_map(function(m)
			return m.id
		end, tab.modes)
	end
	return { "default", "acceptEdits", "plan", "auto", "dontAsk", "bypassPermissions" }
end

-- 応答を中断し、送った質問を入力欄に戻す(間違えて送った質問を直せる)。応答がまだ何も出ていなければ、会話からも消える。
-- 入力欄に打ちかけがあるときは、それを書き換えないよう戻さない。応答を待っていなければ何もせず false を返す。
function M.interrupt()
	local tab = state and tabs.active(state.tabs)
	if not (tab and tab.busy) then
		return false
	end
	local typed = state.input_buf and table.concat(vim.api.nvim_buf_get_lines(state.input_buf, 0, -1, false), "\n") or ""
	tab.interrupting = true
	send({ type = "interrupt", tab = tab.id, restore = not typed:match("%S") })
	render_status()
	return true
end

local function yank_from_page(expr, nothing)
	M.eval(expr, function(text)
		if type(text) == "string" and text ~= "" then
			copy_to_registers(text)
		else
			vim.notify("emakicc: " .. nothing)
		end
	end)
end

-- 画面の中央にいちばん近いコードブロック(mermaid の図ならその元の記述)をレジスタへコピーする
function M.yank_code()
	yank_from_page("emakicc.codeBlock()", "コピーできるコードブロックがありません")
end

-- 直近の応答を markdown のままレジスタへコピーする
function M.yank_response()
	yank_from_page("emakicc.lastResponse()", "コピーできる応答がありません")
end

local diff_seq = 0

-- 編集の前後を、読み取り専用の一時バッファにして並べる
local function show_diff(edit)
	local filetype = vim.filetype.match({ filename = edit.path }) or ""
	diff_seq = diff_seq + 1
	vim.cmd("tabnew")
	local function fill(win, text, label)
		local buf = vim.api.nvim_create_buf(false, true)
		local lines = vim.split(text, "\n", { plain = true })
		if #lines > 1 and lines[#lines] == "" then
			table.remove(lines)
		end
		vim.api.nvim_buf_set_lines(buf, 0, -1, false, lines)
		-- 同じ編集を何度開いても名前がぶつからないよう、開いた順の番号を付ける
		vim.api.nvim_buf_set_name(buf, ("emakicc://%d/%s/%s"):format(diff_seq, label, edit.path))
		vim.bo[buf].buftype = "nofile"
		vim.bo[buf].bufhidden = "wipe"
		vim.bo[buf].filetype = filetype
		vim.bo[buf].modifiable = false
		vim.keymap.set("n", "q", "<Cmd>tabclose<CR>", { buffer = buf, nowait = true, desc = "emakicc: 差分を閉じる" })
		vim.api.nvim_win_set_buf(win, buf)
		vim.api.nvim_win_call(win, function()
			vim.cmd("diffthis")
		end)
	end
	local left = vim.api.nvim_get_current_win()
	local empty = vim.api.nvim_get_current_buf()
	vim.cmd("rightbelow vsplit")
	local right = vim.api.nvim_get_current_win()
	fill(left, edit.before, "before")
	fill(right, edit.after, "after")
	if vim.api.nvim_buf_is_valid(empty) then
		vim.api.nvim_buf_delete(empty, { force = true })
	end
end

-- 前後の全文がない編集(Codex の fileChange 等)は、保存済みハンクを unified diff として読み取り専用タブで開く
local function show_patch(edit)
	diff_seq = diff_seq + 1
	vim.cmd("tabnew")
	local win = vim.api.nvim_get_current_win()
	local empty = vim.api.nvim_get_current_buf()
	local buf = vim.api.nvim_create_buf(false, true)
	local lines = vim.split(edit.patch, "\n", { plain = true })
	if #lines > 1 and lines[#lines] == "" then
		table.remove(lines)
	end
	vim.api.nvim_buf_set_lines(buf, 0, -1, false, lines)
	vim.api.nvim_buf_set_name(buf, ("emakicc://%d/patch/%s"):format(diff_seq, edit.path))
	vim.bo[buf].buftype = "nofile"
	vim.bo[buf].bufhidden = "wipe"
	vim.bo[buf].filetype = "diff"
	vim.bo[buf].modifiable = false
	vim.keymap.set("n", "q", "<Cmd>tabclose<CR>", { buffer = buf, nowait = true, desc = "emakicc: 差分を閉じる" })
	vim.api.nvim_win_set_buf(win, buf)
	if vim.api.nvim_buf_is_valid(empty) then
		vim.api.nvim_buf_delete(empty, { force = true })
	end
end

-- 画面の中央にいちばん近い編集を、Neovim の差分表示(左が前、右が後)で新しいタブページに開く
function M.open_diff()
	if not win_valid() then
		vim.notify("emakicc: 会話画面を開いてから使ってください")
		return
	end
	local tab = tabs.active(state.tabs)
	M.eval("emakicc.nearestDiff()", function(tool)
		if type(tool) ~= "string" or not tab then
			vim.notify("emakicc: 開ける編集がありません")
			return
		end
		state.eval_id = state.eval_id + 1
		state.callbacks[state.eval_id] = function(edit)
			if type(edit) ~= "table" then
				vim.notify("emakicc: 開ける編集がありません")
			elseif type(edit.before) == "string" and type(edit.after) == "string" then
				show_diff(edit)
			elseif type(edit.patch) == "string" and edit.patch ~= "" then
				show_patch(edit)
			else
				vim.notify("emakicc: この編集は元の中身が分からないので、比べて開けません", vim.log.levels.WARN)
			end
		end
		send({ type = "diff", tab = tab.id, tool = tool, id = state.eval_id })
	end)
end

-- サブエージェントの会話表示を閉じて親会話へ戻る。閉じたときは true を返す。
function M.close_subagent()
	local tab = state and tabs.active(state.tabs)
	if not (state and state.subagent_open and tab) then
		return false
	end
	state.subagent_open = false
	send({ type = "subagent.close", tab = tab.id })
	return true
end

-- サブエージェントのセッションを会話画面内に開く。
-- すでに開いていれば親会話へ戻り、複数あるときは Vim ピッカーで選べるようにする。
function M.open_subagent(tool_id)
	if not win_valid() then
		vim.notify("emakicc: 会話画面を開いてから使ってください")
		return
	end
	local tab = tabs.active(state.tabs)
	if not tab then
		return
	end
	if type(tool_id) == "string" and tool_id ~= "" then
		vim.cmd("stopinsert")
		if win_valid() then
			vim.api.nvim_set_current_win(state.win)
		end
		send({ type = "subagent.open", tab = tab.id, tool = tool_id })
		return
	end
	if state.subagent_open then
		M.close_subagent()
		return
	end
	local open_target = function(id)
		if not state then
			return
		end
		vim.cmd("stopinsert")
		if win_valid() then
			vim.api.nvim_set_current_win(state.win)
		end
		send({ type = "subagent.open", tab = tab.id, tool = id })
	end
	M.eval("emakicc.nearestSubagent()", function(nearest)
		if not state then
			return
		end
		state.eval_id = state.eval_id + 1
		state.callbacks[state.eval_id] = function(list)
			if type(list) ~= "table" or #list == 0 then
				vim.notify("emakicc: サブエージェントのセッションがありません")
				return
			end
			if #list == 1 then
				open_target(list[1].id)
				return
			end
			vim.cmd("stopinsert")
			subagent_picker.open({
				items = list,
				initial_id = type(nearest) == "string" and nearest or nil,
				on_select = function(item)
					if item and item.id then
						open_target(item.id)
					end
				end,
			})
		end
		send({ type = "subagents.list", tab = tab.id, id = state.eval_id })
	end)
end

local function report_search(query, result)
	if type(result) ~= "table" or (result.count or 0) == 0 then
		vim.notify("emakicc: 見つかりません: " .. query)
	else
		vim.notify(("emakicc: 検索 %d/%d: %s"):format(result.index, result.count, query))
	end
end

-- 会話の中を探す。query を省くと聞く。一致した所すべてに色を付け、今見ている位置から下の最初の一致へ移る。
function M.search(query)
	if not win_visible() then
		vim.notify("emakicc: 会話画面を開いてから使ってください")
		return
	end
	local function run(q)
		if not q or q == "" then
			return
		end
		state.search_query = q
		M.eval(("emakicc.search(%s)"):format(vim.json.encode(q)), function(result)
			report_search(q, result)
		end)
	end
	if query then
		run(query)
	else
		vim.ui.input({ prompt = "会話を検索: " }, run)
	end
end

-- dir: 1 なら次、-1 なら前の一致へ
function M.search_next(dir)
	if not (state and state.search_query) then
		vim.notify("emakicc: 先に / で検索してください")
		return
	end
	local q = state.search_query
	M.eval(("emakicc.searchNext(%d)"):format(dir), function(result)
		report_search(q, result)
	end)
end

-- ふつうのファイルを表示しているウィンドウか(会話画面・入力欄・フロート、ファイルの一覧やヘルプ・端末などの特別なものは除く)
local function is_editor(win)
	if not vim.api.nvim_win_is_valid(win) or vim.api.nvim_win_get_config(win).relative ~= "" then
		return false
	end
	return vim.bo[vim.api.nvim_win_get_buf(win)].buftype == ""
end

-- 指定したタブページのエディタウィンドウ。そこで最後に使っていたウィンドウを優先する。
local function editor_win_in(tabpage)
	local active = vim.api.nvim_tabpage_get_win(tabpage)
	if is_editor(active) then
		return active
	end
	for _, win in ipairs(vim.api.nvim_tabpage_list_wins(tabpage)) do
		if is_editor(win) then
			return win
		end
	end
end

-- ファイルを開く先のウィンドウ。今いるのがエディタならそこ、そうでなければ直前にいたエディタ、なければ最初のエディタ。
editor_win = function()
	local current = vim.api.nvim_get_current_win()
	if is_editor(current) then
		return current
	end
	local previous = vim.fn.win_getid(vim.fn.winnr("#"))
	if previous ~= 0 and is_editor(previous) then
		return previous
	end
	return editor_win_in(0)
end

-- 会話の中のパスを、ファイルの場所にする。パスは Claude の出力(ツールの引数を含む)なので、文字どおりに扱う。
-- expand() は ` ` の中をシェルで実行し、$VAR や % も置き換えてしまうので使わず、~ だけを自分で置き換える。
local function resolve_path(raw)
	local path = raw
	if path == "~" or vim.startswith(path, "~/") then
		path = vim.env.HOME .. path:sub(2)
	end
	if not vim.startswith(path, "/") then
		path = (state and state.cwd or vim.fn.getcwd()) .. "/" .. path
	end
	return vim.fs.normalize(path, { expand_env = false })
end

-- 分割は元のウィンドウの設定を引き継ぐ。会話画面や入力欄から分けたときは、画像用の設定(文字色の置き換えなど)を、
-- そのウィンドウが持つ全体の値(利用者の設定)に戻す(:setlocal {名前}< と同じ)。
local function reset_window_options(win)
	local names = { winbar = true }
	for name in pairs(PANE_WINDOW) do
		names[name] = true
	end
	for name in pairs(INPUT_WINDOW) do
		names[name] = true
	end
	for name in pairs(names) do
		set_local(win, name, vim.api.nvim_get_option_value(name, { win = win, scope = "global" }))
	end
end

-- 会話に出てきたファイルの場所を、エディタのウィンドウで開く。ref = { path, line?, col? }
function M.open_ref(ref)
	local path = resolve_path(ref.path)
	if not vim.uv.fs_stat(path) then
		vim.notify("emakicc: ファイルが見つかりません: " .. ref.path, vim.log.levels.WARN)
		return
	end
	vim.cmd.stopinsert()
	local win = editor_win()
	if win then
		vim.api.nvim_set_current_win(win)
	elseif state and state.fullscreen then
		-- フルスクリーン中は専用タブを分割せず、元のタブページ(なければ別のタブ)のエディタで開く
		local target_tab, target_win
		if state.origin_tab and state.origin_tab ~= state.fullscreen_tab and vim.api.nvim_tabpage_is_valid(state.origin_tab) then
			target_tab = state.origin_tab
			target_win = editor_win_in(target_tab)
		end
		if not target_win then
			for _, tp in ipairs(vim.api.nvim_list_tabpages()) do
				if tp ~= state.fullscreen_tab then
					local w = editor_win_in(tp)
					if w then
						target_tab, target_win = tp, w
						break
					end
				end
			end
		end
		if target_win then
			vim.api.nvim_set_current_tabpage(target_tab)
			vim.api.nvim_set_current_win(target_win)
		else
			vim.cmd("tabnew")
			reset_window_options(vim.api.nvim_get_current_win())
		end
	else
		-- エディタのウィンドウがなければ(会話画面と入力欄だけなど)、左に作る
		vim.cmd("topleft vsplit")
		reset_window_options(vim.api.nvim_get_current_win())
	end
	local ok, err = pcall(vim.cmd.edit, vim.fn.fnameescape(path))
	if not ok then
		vim.notify("emakicc: " .. tostring(err), vim.log.levels.ERROR)
		return
	end
	if ref.line then
		local line = math.min(ref.line, vim.api.nvim_buf_line_count(0))
		pcall(vim.api.nvim_win_set_cursor, 0, { line, math.max((ref.col or 1) - 1, 0) })
		vim.cmd.normal({ "zz", bang = true })
	end
end

-- 目印の選択中に、一時的に付けたキー割り当てを元に戻し、ページの目印を消す
local function end_hints()
	if not (state and state.hints) then
		return
	end
	local hints = state.hints
	state.hints = nil
	vim.on_key(nil, hints.watcher)
	for buf, saved in pairs(hints.saved) do
		if vim.api.nvim_buf_is_valid(buf) then
			vim.api.nvim_buf_call(buf, function()
				for lhs, original in pairs(saved) do
					pcall(vim.keymap.del, "n", lhs, { buffer = buf })
					-- 元からこのバッファにあった割り当て(<Esc> など)は戻す。利用者のふつうの割り当てには手を付けていない。
					if original.buffer == 1 then
						vim.fn.mapset("n", false, original)
					end
				end
			end)
		end
	end
	M.eval("emakicc.clearHints()")
end

local ESC = vim.keycode("<Esc>")

-- 図の選択モードで一時的に付けたキー割り当てを元に戻し、強調とヒントを消す
end_diagram_select = function()
	if not (state and state.diagram_select) then
		return
	end
	local sel = state.diagram_select
	state.diagram_select = nil
	if sel.watcher then
		vim.on_key(nil, sel.watcher)
	end
	for buf, saved in pairs(sel.saved or {}) do
		if vim.api.nvim_buf_is_valid(buf) then
			vim.api.nvim_buf_call(buf, function()
				for lhs, original in pairs(saved) do
					pcall(vim.keymap.del, "n", lhs, { buffer = buf })
					if original.buffer == 1 then
						vim.fn.mapset("n", false, original)
					end
				end
			end)
		end
	end
	M.eval("emakicc.vim.clearDiagram()")
	render_status()
end

-- 一時的なバッファローカルのキー割り当てを張り、元に戻すための表を返す
local function bind_temp_maps(bindings, allowed_keys, on_cancel)
	local saved_all = {}
	for _, buf in ipairs({ state.buf, state.input_buf }) do
		if buf and vim.api.nvim_buf_is_valid(buf) then
			local saved = {}
			saved_all[buf] = saved
			for lhs, fn in pairs(bindings) do
				vim.api.nvim_buf_call(buf, function()
					saved[lhs] = vim.fn.maparg(lhs, "n", false, true)
				end)
				vim.keymap.set("n", lhs, fn, { buffer = buf, nowait = true })
			end
		end
	end
	local watcher = vim.on_key(function(_, typed)
		if typed and typed ~= "" and not allowed_keys[typed] and typed ~= ESC then
			vim.schedule(on_cancel)
		end
	end)
	return saved_all, watcher
end

local function copy_diagram_png(index)
	M.eval(("emakicc.vim.diagramPng(%s)"):format(index ~= nil and tostring(index) or "undefined"), function(res)
		if type(res) ~= "table" or type(res.base64) ~= "string" or res.base64 == "" then
			vim.notify("emakicc: 図の画像化に失敗しました(描画が完了してから試してください)", vim.log.levels.WARN)
			return
		end
		local ok_dec, bytes = pcall(vim.base64.decode, res.base64)
		if not ok_dec or type(bytes) ~= "string" or #bytes == 0 then
			vim.notify("emakicc: PNG データの変換に失敗しました", vim.log.levels.ERROR)
			return
		end
		local ok, err = image.copy_png_to_clipboard(bytes, { copy_png = state and state.opts and state.opts.copy_png })
		if ok then
			vim.notify("emakicc: 図を PNG 画像としてクリップボードへコピーしました")
		else
			vim.notify("emakicc: " .. (err or "クリップボードへコピーできませんでした"), vim.log.levels.ERROR)
		end
	end)
end

local function enter_diagram_actions(diagram)
	if not state then
		return
	end
	end_diagram_select()
	if win_valid() then
		vim.cmd("stopinsert")
		vim.api.nvim_set_current_win(state.win)
	end
	M.eval(("emakicc.vim.selectDiagram(%d)"):format(diagram.index))
	local idx = diagram.index
	local sel = { index = idx }
	state.diagram_select = sel
	local bindings = {
		y = function()
			end_diagram_select()
			M.eval(("emakicc.vim.diagramSource(%d)"):format(idx), function(src)
				if type(src) == "string" and src ~= "" then
					copy_to_registers(src, false)
				else
					vim.notify("emakicc: 図のソースを取得できませんでした", vim.log.levels.WARN)
				end
			end)
		end,
		p = function()
			end_diagram_select()
			copy_diagram_png(idx)
		end,
		z = function()
			end_diagram_select()
			M.toggle_viewer()
		end,
		["<CR>"] = function()
			end_diagram_select()
			M.toggle_viewer()
		end,
		["<Esc>"] = end_diagram_select,
		q = end_diagram_select,
	}
	local allowed = { y = true, p = true, z = true, ["\r"] = true, q = true }
	-- 遷移元のキー(ヒント文字)を誤ってキャンセル扱いしないよう、監視は次のティックで張る
	local saved_all = {}
	for _, buf in ipairs({ state.buf, state.input_buf }) do
		if buf and vim.api.nvim_buf_is_valid(buf) then
			local saved = {}
			saved_all[buf] = saved
			for lhs, fn in pairs(bindings) do
				vim.api.nvim_buf_call(buf, function()
					saved[lhs] = vim.fn.maparg(lhs, "n", false, true)
				end)
				vim.keymap.set("n", lhs, fn, { buffer = buf, nowait = true })
			end
		end
	end
	sel.saved = saved_all
	vim.schedule(function()
		if state and state.diagram_select == sel then
			sel.watcher = vim.on_key(function(_, typed)
				if typed and typed ~= "" and not allowed[typed] and typed ~= ESC then
					vim.schedule(end_diagram_select)
				end
			end)
		end
	end)
	render_status()
	vim.notify("emakicc: 図を選択中 (y: Mermaidソース / p: PNG画像 / z: 拡大 / Esc: 閉じる)")
end

-- 会話内の図をキーで選び(複数あればヒント表示)、Mermaid ソースや PNG 画像のコピー・拡大を行う
function M.select_diagram()
	if not state then
		return
	end
	if not win_visible() then
		vim.notify("emakicc: 会話画面を開いてから使ってください")
		return
	end
	end_hints()
	end_diagram_select()
	M.eval("emakicc.vim.diagramHints()", function(list)
		if not state or type(list) ~= "table" or #list == 0 then
			vim.notify("emakicc: 図がありません")
			return
		end
		if #list == 1 then
			enter_diagram_actions(list[1])
			return
		end
		local bindings = { ["<Esc>"] = end_diagram_select, q = end_diagram_select }
		local allowed = { q = true }
		for _, d in ipairs(list) do
			allowed[d.label] = true
			bindings[d.label] = function()
				enter_diagram_actions(d)
			end
		end
		local saved_all, watcher = bind_temp_maps(bindings, allowed, end_diagram_select)
		state.diagram_select = { saved = saved_all, watcher = watcher }
		vim.notify("emakicc: 図をヒント文字で選択してください (Esc でキャンセル)")
	end)
end

-- 図の Mermaid ソースを素早くコピーする(1つだけ、またはカーソルが図の上にあれば即コピー、複数ならヒント選択)
function M.yank_diagram()
	if not state then
		return
	end
	if not win_visible() then
		vim.notify("emakicc: 会話画面を開いてから使ってください")
		return
	end
	end_hints()
	end_diagram_select()
	M.eval("({ cur: emakicc.vim.state(), hints: emakicc.vim.diagramHints() })", function(res)
		if not state or type(res) ~= "table" or type(res.hints) ~= "table" or #res.hints == 0 then
			vim.notify("emakicc: 図がありません")
			return
		end
		if type(res.cur) == "table" and res.cur.kind == "diagram" then
			M.eval("emakicc.clearHints()")
			M.eval("emakicc.vim.diagramSource()", function(src)
				if type(src) == "string" and src ~= "" then
					copy_to_registers(src, false)
				end
			end)
			return
		end
		if #res.hints == 1 then
			M.eval("emakicc.clearHints()")
			copy_to_registers(res.hints[1].source or "", false)
			return
		end
		local bindings = { ["<Esc>"] = end_diagram_select, q = end_diagram_select }
		local allowed = { q = true }
		for _, d in ipairs(res.hints) do
			allowed[d.label] = true
			bindings[d.label] = function()
				end_diagram_select()
				copy_to_registers(d.source or "", false)
			end
		end
		local saved_all, watcher = bind_temp_maps(bindings, allowed, end_diagram_select)
		state.diagram_select = { saved = saved_all, watcher = watcher }
		vim.notify("emakicc: コピーする図をヒント文字で選択してください (Esc でキャンセル)")
	end)
end

-- 指定した絶対行番号(1始まり)へ会話画面の Vim カーソルを移動する
function M.goto_line(line)
	if not win_visible() then
		vim.notify("emakicc: 会話画面を開いてから使ってください")
		return
	end
	local n = tonumber(line)
	if not n or n < 1 then
		vim.notify("emakicc: 1 以上の行番号を指定してください", vim.log.levels.WARN)
		return
	end
	M.eval(("emakicc.vim.gotoLine(%d)"):format(math.floor(n)))
end

-- 会話の中で、いま見えているファイルの場所に1文字ずつ目印を出し、押した文字の場所を開く(Vimium のように)。
-- 1つしか見えていなければ、目印なしでそのまま開く。<Esc> か、目印以外のキーでやめる。
function M.follow()
	if not state then
		return
	end
	if not win_visible() then
		vim.notify("emakicc: 会話画面を開いてから使ってください")
		return
	end
	end_hints()
	end_diagram_select()
	M.eval("emakicc.fileRefs()", function(refs)
		if not state or type(refs) ~= "table" or #refs == 0 then
			vim.notify("emakicc: 開けるファイルの場所が見えていません")
			return
		end
		if #refs == 1 then
			M.eval("emakicc.clearHints()")
			M.open_ref(refs[1])
			return
		end
		local labels = {}
		state.hints = { saved = {} }
		for _, buf in ipairs({ state.buf, state.input_buf }) do
			local saved = {}
			state.hints.saved[buf] = saved
			local function set(lhs, fn)
				vim.api.nvim_buf_call(buf, function()
					saved[lhs] = vim.fn.maparg(lhs, "n", false, true)
				end)
				vim.keymap.set("n", lhs, fn, { buffer = buf, nowait = true })
			end
			for _, ref in ipairs(refs) do
				labels[ref.label] = true
				set(ref.label, function()
					end_hints()
					M.open_ref(ref)
				end)
			end
			set("<Esc>", end_hints)
		end
		-- 目印を無視して操作を続けたら、やめる。続けないと d や x などが目印のキーとして奪われたままになる。
		state.hints.watcher = vim.on_key(function(_, typed)
			if typed and typed ~= "" and not labels[typed] and typed ~= ESC then
				vim.schedule(end_hints)
			end
		end)
	end)
end

-- 表示中のタブで待っている、いちばん古い許可の確認に答える。待っていなければ何もしない。
-- decision: "allow"(許可) / "always"(今後も許可) / "deny"(拒否)
function M.permit(decision)
	local tab = state and tabs.active(state.tabs)
	if not (tab and tab.permission) then
		return false
	end
	send({ type = "permission", tab = tab.id, decision = decision })
	return true
end

function M.allow()
	return M.permit("allow")
end

function M.allow_always()
	return M.permit("always")
end

function M.deny()
	return M.permit("deny")
end

-- 横に長い図は狭い分割ウィンドウだと縮んで読めないので、一時的に全幅へ広げられるようにする
function M.toggle_width()
	if not win_valid() or state.fullscreen then
		return
	end
	if state.saved_width then
		vim.api.nvim_win_set_width(state.win, state.saved_width)
		state.saved_width = nil
	else
		state.saved_width = vim.api.nvim_win_get_width(state.win)
		vim.api.nvim_win_set_width(state.win, vim.o.columns)
	end
end

-- 画面の中央にいちばん近い図を拡大ビューアで開く(開いていれば閉じる)
function M.toggle_viewer()
	if not win_valid() then
		return
	end
	if state.fullscreen and fullscreen_tab_valid() and vim.api.nvim_get_current_tabpage() ~= state.fullscreen_tab then
		state.origin_tab = vim.api.nvim_get_current_tabpage()
	end
	vim.cmd("stopinsert")
	vim.api.nvim_set_current_win(state.win)
	M.eval("emakicc.toggleViewer()")
end

function M.focus_input()
	if state and state.input_win and vim.api.nvim_win_is_valid(state.input_win) then
		vim.api.nvim_set_current_win(state.input_win)
		vim.cmd("startinsert!")
	end
end

local function submit_input()
	local buf = state.input_buf
	local text = table.concat(vim.api.nvim_buf_get_lines(buf, 0, -1, false), "\n")
	vim.api.nvim_buf_set_lines(buf, 0, -1, false, {})
	M.prompt(text)
end

-- 補完の一覧が出ているときの Tab は、候補を入れるだけ(Claude Code の TUI と同じ)
local function accept_or(fallback)
	return function()
		if vim.fn.pumvisible() == 1 then
			vim.api.nvim_feedkeys(vim.keycode("<C-y>"), "n", false)
		else
			fallback()
		end
	end
end

-- 補完の一覧が出ているときの Enter は、Claude Code の TUI と同じく、選んでいる候補を入れてそのまま送る。
-- 「入れるだけ」だと、/resume と最後まで打って Enter を押しても何も起きないように見える。
-- ファイル(@)の候補だけは、文の途中に入れるものなので、入れるだけにする(続きを書いてから送る)。
local function submit_or_accept()
	if vim.fn.pumvisible() == 0 then
		return submit_input()
	end
	local row, col = unpack(vim.api.nvim_win_get_cursor(0))
	local ctx = complete.context(vim.api.nvim_get_current_line(), col, row)
	if not ctx or ctx.kind == "file" then
		return vim.api.nvim_feedkeys(vim.keycode("<C-y>"), "n", false)
	end
	-- 候補を入れるキー(Ctrl-Y)を送って待つと、その間に一覧の出し直しが挟まることがある。ここで自分で入れてから送る。
	local info = vim.fn.complete_info({ "selected", "items" })
	local item = info.items[info.selected + 1]
	if item then
		vim.api.nvim_buf_set_text(state.input_buf, row - 1, ctx.start - 1, row - 1, col, { item.word })
	end
	-- /mcp 等は送信時に別ウィンドウ(編集不可)へフォーカスを移すため、先に補完の一覧を閉じる
	vim.fn.complete(1, {})
	submit_input()
end

-- このディレクトリの過去の会話を、新しい順に cb へ渡す
local function list_sessions(cb, provider)
	local active = tabs.active(state.tabs)
	local target = provider or (active and active.provider) or state.opts.provider
	state.eval_id = state.eval_id + 1
	state.callbacks[state.eval_id] = cb
	send({ type = "sessions.list", id = state.eval_id, provider = target })
end

-- 指定セッションの会話履歴プレビュー(Markdown 行配列)をホストから非同期で受け取る
local function preview_session(session_id, provider, cb)
	if not state then
		cb(nil, "ホストが起動していません")
		return
	end
	local active = tabs.active(state.tabs)
	local target = provider or (active and active.provider) or state.opts.provider
	state.eval_id = state.eval_id + 1
	state.callbacks[state.eval_id] = cb
	send({ type = "sessions.preview", id = state.eval_id, provider = target, sessionId = session_id })
end

-- 打った文字が / や @ の続きなら、候補を出し直す
local update_completion
update_completion = function()
	local buf = state and state.input_buf
	if not buf or vim.api.nvim_get_current_buf() ~= buf or vim.fn.mode() ~= "i" then
		return
	end
	-- 上矢印で戻したスラッシュコマンドに一覧を出すと、続けて押した上矢印が一覧の中を動いてしまう。手を加えたら出す。
	if state.recalled and table.concat(vim.api.nvim_buf_get_lines(buf, 0, -1, false), "\n") == state.recalled then
		return
	end
	local row, col = unpack(vim.api.nvim_win_get_cursor(0))
	local ctx = complete.context(vim.api.nvim_get_current_line(), col, row)
	-- 過去の会話の一覧は、/resume の後ろを打ち始めるたびに聞き直す(その間に増えているかもしれない)
	if not ctx or ctx.kind ~= "resume" then
		state.sessions = nil
		state.sessions_provider = nil
	end
	if not ctx then
		-- / や @ まで消したら、前の一覧を残さない
		if vim.fn.pumvisible() == 1 then
			vim.fn.complete(col + 1, {})
		end
		return
	end
	local items
	local active = tabs.active(state.tabs)
	if ctx.kind == "command" then
		items = complete.command_items(commands.with_local(active and active.commands or {}), ctx.query)
	elseif ctx.kind == "resume" then
		local cur_provider = (active and active.provider) or state.opts.provider or "claude"
		if not state.sessions or state.sessions_provider ~= cur_provider then
			-- 一覧はホストが持っている。届いたら、そのときの入力に合わせて出し直す。
			if not state.sessions_pending then
				state.sessions_pending = true
				list_sessions(function(sessions, err)
					state.sessions_pending = false
					if err then
						return
					end
					state.sessions = sessions
					state.sessions_provider = cur_provider
					vim.schedule(update_completion)
				end, cur_provider)
			end
			return
		end
		items = complete.session_items(state.sessions, ctx.query)
	elseif ctx.kind == "model" then
		items = complete.model_items(active and active.models or {}, ctx.query)
	elseif ctx.kind == "effort" then
		items = complete.effort_items(ctx.query, active and active.efforts)
	else
		if not state.files then
			state.files = complete.list_files(state.cwd)
		end
		items = complete.mention_items(state.files, ctx.query, 100)
	end
	vim.fn.complete(ctx.start, items)
end

-- バッファを消している最中に、ほかのバッファやウィンドウを消すことはできない(E937)。消し終わってから全体を閉じる。
local function close_later()
	vim.schedule(M.close)
end

-- 入力欄に過去の質問を入れる。direction が負なら古いほうへ、正なら新しいほうへ。入れるものがなければ false。
local function recall(direction)
	local buf = state.input_buf
	local w = history_walker()
	local text
	if direction < 0 then
		text = history.older(w, table.concat(vim.api.nvim_buf_get_lines(buf, 0, -1, false), "\n"))
	else
		text = history.newer(w)
	end
	if not text then
		return false
	end
	local lines = vim.split(text, "\n", { plain = true })
	state.recalled = text
	vim.api.nvim_buf_set_lines(buf, 0, -1, false, lines)
	-- 古いほうへ進んだら1行目、新しいほうへ戻ったら最後の行に置く(続けて同じ向きに押すと、次の質問へ進む)
	local row = direction < 0 and 1 or #lines
	vim.api.nvim_win_set_cursor(0, { row, #lines[row] })
	return true
end

-- Claude Code と同じく、1行目での上矢印・最後の行での下矢印で過去の質問をたどる。
-- 複数行の途中や、補完の一覧が出ている間は、ふつうの矢印キーの働きのまま。
local function history_key(key, direction)
	return function()
		local row = vim.api.nvim_win_get_cursor(0)[1]
		local edge = row == (direction < 0 and 1 or vim.api.nvim_buf_line_count(0))
		if vim.fn.pumvisible() == 1 or not edge or not recall(direction) then
			vim.api.nvim_feedkeys(vim.keycode(key), "n", false)
		end
	end
end

-- 会話画面の下に置く入力欄。普通のバッファなので、編集の操作はNeovimのまま使える。
local function create_input_buffer()
	local buf = vim.api.nvim_create_buf(false, true)
	vim.bo[buf].bufhidden = "hide"
	vim.bo[buf].filetype = "emakicc-input"
	state.input_buf = buf

	local function map(mode, lhs, fn)
		vim.keymap.set(mode, lhs, fn, { buffer = buf, nowait = true })
	end
	map("n", "<CR>", submit_input)
	map("i", "<CR>", submit_or_accept)
	map("i", "<Tab>", accept_or(function()
		vim.api.nvim_feedkeys(vim.keycode("<Tab>"), "n", false)
	end))
	-- 改行はShift+Enter。Ghosttyの設定でShift+EnterをESC+CR(=Alt+Enter)として送っている場合にも効くよう両方に割り当てる。
	-- 閉じた一覧を出し直す。端末によって Ctrl-Space は NUL(<C-@>)として届く。
	map("i", "<C-Space>", update_completion)
	map("i", "<C-@>", update_completion)
	map("i", "<S-CR>", "<CR>")
	map("i", "<M-CR>", "<CR>")
	map("i", "<C-v>", function() M.paste_image() end)
	map({ "n", "i" }, "<Up>", history_key("<Up>", -1))
	map({ "n", "i" }, "<Down>", history_key("<Down>", 1))
	map("n", "<C-c>", M.interrupt)
	-- Claude Code と同じく Esc でも中断する。挿入モードの Esc はノーマルモードへ抜けるだけにしてある
	-- (送った後にノーマルモードへ戻るたびに応答が止まると困る)。
	map("n", "<Esc>", M.interrupt)
	-- Claude Code と同じく、打っている途中でも切り替えられるようにする
	map({ "n", "i" }, "<S-Tab>", function() M.cycle_mode() end)
	map("n", "<C-d>", function() M.scroll(state.frame.height / 2) end)
	map("n", "<C-u>", function() M.scroll(-state.frame.height / 2) end)
	map("n", "<C-e>", function() M.scroll(60) end)
	map("n", "<C-y>", function() M.scroll(-60) end)
	map("n", "<C-f>", function() M.scroll(state.frame.height) end)
	map("n", "<C-b>", function() M.scroll(-state.frame.height) end)
	map("n", "q", M.hide)
	map("n", "Q", function() M.close_tab() end)
	map("n", "<C-w>f", M.toggle_width)
	map("n", "<C-w>F", M.toggle_fullscreen)
	map("n", "<C-w>z", M.toggle_viewer)
	map({ "n", "i" }, "<D-+>", function() M.zoom_font(1) end)
	map({ "n", "i" }, "<D-=>", function() M.zoom_font(1) end)
	map({ "n", "i" }, "<D-->", function() M.zoom_font(-1) end)
	map({ "n", "i" }, "<D-0>", function() M.reset_font() end)
	map("n", "gy", M.yank_code)
	map("n", "gY", M.yank_response)
	map("n", "gf", M.follow)
	map("n", "gd", M.open_diff)
	map("n", "gs", M.open_subagent)
	map("n", "gm", M.select_diagram)
	map_permission_keys(buf)
	-- 候補はこちらで出すので、ほかの補完プラグイン(blink.cmp などが見る印)は止める。両方の一覧が重なってしまう。
	vim.b[buf].completion = false
	vim.bo[buf].completeopt = "menuone,noinsert"
	vim.api.nvim_create_autocmd("InsertCharPre", {
		group = "Emakicc",
		buffer = buf,
		callback = function()
			-- @ を打つたびにファイルを集め直す(Claude が作ったばかりのファイルも出す)。続けて速く打たれると、
			-- 候補を出す頃にはもう @ の後ろまで打たれているので、打った文字はここで見る。
			if vim.v.char == "@" then
				state.files = nil
			end
			vim.schedule(update_completion)
		end,
	})
	-- 消したときは InsertCharPre が起きないので、文字が減ったのを見て出し直す。
	-- Backspace に割り当てて見張る方法は使えない: nvim-autopairs などが、後からこのバッファの Backspace を割り当て直す。
	-- 一覧が出ている間の変化は TextChangedP、出ていない間は TextChangedI で届く。
	vim.api.nvim_create_autocmd({ "TextChangedI", "TextChangedP" }, {
		group = "Emakicc",
		buffer = buf,
		callback = function()
			local size = vim.api.nvim_buf_get_offset(buf, vim.api.nvim_buf_line_count(buf))
			if size < (state.input_size or 0) then
				vim.schedule(update_completion)
			end
			state.input_size = size
		end,
	})
	vim.api.nvim_create_autocmd("BufWipeout", { group = "Emakicc", buffer = buf, callback = close_later })
end

local function create_pane_buffer()
	local buf = vim.api.nvim_create_buf(false, true)
	vim.bo[buf].bufhidden = "hide"
	vim.bo[buf].filetype = "emakicc"
	state.buf = buf
	map_keys(buf)
	vim.api.nvim_create_autocmd("BufWipeout", { group = "Emakicc", buffer = buf, callback = close_later })
end

-- 同じタブページに左右に並んだ別のウィンドウ(エディタなど)があるか
local function has_side_split(win)
	if not vim.api.nvim_win_is_valid(win) then
		return false
	end
	local tp = vim.api.nvim_win_get_tabpage(win)
	local col = vim.fn.win_screenpos(win)[2]
	for _, w in ipairs(vim.api.nvim_tabpage_list_wins(tp)) do
		if w ~= win and vim.api.nvim_win_get_config(w).relative == "" and vim.fn.win_screenpos(w)[2] ~= col then
			return true
		end
	end
	return false
end

-- <Cmd+> / <Cmd-> や端末リサイズで全体の桁数(vim.o.columns)が変わったとき、
-- winfixwidth で会話画面のマス数が固定されたままだと画面上の幅の割合が崩れるので、比率を保つ。
-- 全体の桁数が変わらない通常のウィンドウ幅変更(:vertical resize 等)では、利用者が変えた比率を覚える。
local function sync_split_width(vim_resized)
	if not state or vim.o.columns <= 0 then
		return
	end
	local cols_changed = vim_resized or (state.last_columns ~= nil and state.last_columns ~= vim.o.columns)
	state.last_columns = vim.o.columns
	if cols_changed then
		local ratio = state.pane_ratio or state.opts.width_percentage or 0.5
		local proportional = math.max(1, math.floor(vim.o.columns * ratio))
		if state.saved_width then
			state.saved_width = proportional
			if win_valid() and not state.fullscreen then
				pcall(vim.api.nvim_win_set_width, state.win, vim.o.columns)
			end
		elseif win_valid() and not state.fullscreen and has_side_split(state.win) then
			if vim.api.nvim_win_get_width(state.win) ~= proportional then
				pcall(vim.api.nvim_win_set_width, state.win, proportional)
			end
		end
	elseif win_visible() and not state.fullscreen and not state.saved_width and has_side_split(state.win) then
		state.pane_ratio = vim.api.nvim_win_get_width(state.win) / vim.o.columns
	end
end

local function stop_tmux_watch(target)
	if target and target.tmux_watch then
		pcall(function()
			target.tmux_watch:stop()
			target.tmux_watch:close()
		end)
		target.tmux_watch = nil
	end
	if target then
		target.tmux_was_detached = false
		target.tmux_checking = false
	end
end

on_resize = function(ev)
	if not state then
		return false
	end
	sync_split_width(ev and ev.event == "VimResized")
	if not win_visible() then
		return false
	end
	local frame = current_frame()
	if vim.deep_equal(frame, state.frame) then
		return false
	end
	state.frame = frame
	state.wheel_step = state.opts.wheel_step or math.floor(3 * frame.height / math.max(1, frame.rows))
	fill_placeholders(frame)
	send({ type = "resize", width = frame.width, height = frame.height, dpr = frame.dpr, zoom = frame.zoom })
	return true
end

-- tmux で別セッションへ切り替えている間はセッションのアタッチ数が 0 になり画像の命令がすべて捨てられる。
-- Neovim が分割の非アクティブペインにいて(あるいは focus-events が off で)復帰時に FocusGained が来ない場合でも最新画面を再送できるよう、
-- セッションのアタッチ状態を非同期で調べ、デタッチ状態を検知したときだけ復帰まで見張って refresh する。
ensure_tmux_watch = function()
	if not (state and terminal.in_tmux() and win_valid()) then
		return
	end
	if state.tmux_watch then
		return
	end
	local owner = state
	local pane = vim.env.TMUX_PANE or ""
	local timer = vim.uv.new_timer()
	state.tmux_watch = timer
	timer:start(250, 500, vim.schedule_wrap(function()
		if state ~= owner or not win_valid() then
			stop_tmux_watch(owner)
			return
		end
		if state.tmux_checking then
			return
		end
		state.tmux_checking = true
		terminal.tmux_session_attached_async(pane, function(attached)
			vim.schedule(function()
				if state ~= owner then
					return
				end
				state.tmux_checking = false
				if not win_valid() then
					stop_tmux_watch(owner)
					return
				end
				if attached == false then
					state.tmux_was_detached = true
				else
					local was_detached = state.tmux_was_detached
					stop_tmux_watch(owner)
					if was_detached and state.ready and win_visible() and not on_resize() then
						send({ type = "refresh" })
					end
				end
			end)
		end)
	end))
end

-- GUI 版 Neovim 等で端末のマス画素数が変わらない環境向けに、会話画面の文字倍率を手動でも調整できるようにする
function M.zoom_font(delta)
	if not state then
		return
	end
	local step = tonumber(delta) or 0
	if step == 0 then
		return
	end
	local cur = state.user_font_scale or 1
	state.user_font_scale = math.max(0.5, math.min(3.0, cur * (1.1 ^ step)))
	on_resize()
end

function M.reset_font()
	if not state then
		return
	end
	state.user_font_scale = 1
	on_resize()
end

-- 会話画面と入力欄のウィンドウを作る。会話そのもの(ホストとClaude)は隠している間も動き続けている。
local function show()
	if win_valid() then
		if state.fullscreen and fullscreen_tab_valid() and vim.api.nvim_get_current_tabpage() ~= state.fullscreen_tab then
			state.origin_tab = vim.api.nvim_get_current_tabpage()
			vim.api.nvim_set_current_tabpage(state.fullscreen_tab)
			sync_showtabline()
		end
		return
	end
	local win
	if state.fullscreen then
		state.origin_tab = vim.api.nvim_get_current_tabpage()
		vim.cmd("tabnew")
		state.fullscreen_tab = vim.api.nvim_get_current_tabpage()
		sync_showtabline()
		win = vim.api.nvim_get_current_win()
		local empty = vim.api.nvim_get_current_buf()
		vim.api.nvim_win_set_buf(win, state.buf)
		if vim.api.nvim_buf_is_valid(empty) and empty ~= state.buf then
			pcall(vim.api.nvim_buf_delete, empty, { force = true })
		end
	else
		local ratio = state.pane_ratio or state.opts.width_percentage or 0.5
		local width = math.max(1, math.floor(vim.o.columns * ratio))
		vim.cmd("botright " .. width .. "vsplit")
		win = vim.api.nvim_get_current_win()
		vim.api.nvim_win_set_buf(win, state.buf)
	end
	for name, value in pairs(PANE_WINDOW) do
		set_local(win, name, value)
	end
	state.win = win

	if state.input_buf then
		vim.cmd("belowright " .. (state.opts.input_height or 5) .. "split")
		local input = vim.api.nvim_get_current_win()
		vim.api.nvim_win_set_buf(input, state.input_buf)
		-- 分割で引き継いだ「文字色=画像ID」の設定を外さないと、入力した文字が読めない色になる
		for name, value in pairs(INPUT_WINDOW) do
			set_local(input, name, value)
		end
		state.input_win = input
	end

	local frame = current_frame()
	local changed = not vim.deep_equal(frame, state.frame)
	state.frame = frame
	-- 他のウィンドウでのホイール(既定で3行)と同じ進み方にする
	state.wheel_step = state.opts.wheel_step or math.floor(3 * frame.height / math.max(1, frame.rows))
	fill_placeholders(frame)
	if state.job then
		if changed then
			send({ type = "resize", width = frame.width, height = frame.height, dpr = frame.dpr, zoom = frame.zoom })
		end
		-- 隠している間のコマは端末に出していないので、最新の画面を送り直してもらう
		send({ type = "refresh" })
	end
	render_status()
	on_resize()
	update_pinch()
end

-- 入力欄で打っている最中にウィンドウを閉じると、移った先のエディタが挿入モードのままになる
local function leave_insert_in_input()
	if state.input_win and vim.api.nvim_get_current_win() == state.input_win then
		vim.cmd("stopinsert")
	end
end

-- これが Neovim 最後の1ウィンドウ(フロート以外)かを調べる
local function is_last_normal_win(target)
	for _, win in ipairs(vim.api.nvim_list_wins()) do
		if win ~= target and vim.api.nvim_win_get_config(win).relative == "" then
			return false
		end
	end
	return true
end

-- ウィンドウを閉じる。Neovim 最後の1ウィンドウは閉じられない(E444)ので、空のバッファへ差し替えて会話画面だけ外す。
local function release_window(win)
	if not vim.api.nvim_win_is_valid(win) then
		return
	end
	if is_last_normal_win(win) then
		local empty = vim.api.nvim_create_buf(true, false)
		vim.api.nvim_win_set_buf(win, empty)
		reset_window_options(win)
	else
		pcall(vim.api.nvim_win_close, win, true)
	end
end

function M.hide()
	picker.close(false)
	mcp_picker.close(false)
	subagent_picker.close()
	if not state then
		return
	end
	stop_tmux_watch(state)
	end_hints()
	end_diagram_select()
	leave_insert_in_input()
	close_status_win()
	local was_fullscreen_tab = state.fullscreen_tab
	local origin = state.origin_tab
	for _, win in ipairs({ state.input_win or -1, state.win or -1 }) do
		release_window(win)
	end
	state.win, state.input_win, state.saved_width, state.viewer_widened = nil, nil, nil, false
	state.fullscreen_tab = nil
	-- フルスクリーン用の専用タブを閉じたら、入る前にいたタブページへ戻す
	if was_fullscreen_tab and origin and origin ~= was_fullscreen_tab and vim.api.nvim_tabpage_is_valid(origin) then
		if vim.api.nvim_get_current_tabpage() ~= origin then
			vim.api.nvim_set_current_tabpage(origin)
		end
	end
	sync_showtabline()
	terminal.write(kitty.delete(IMAGE_ID))
	update_pinch()
end

-- これから閉じるウィンドウのほかに、普通のウィンドウ(会話画面・入力欄・フロート・ターミナル以外)が残るかを調べる
function close_with_last_editor()
	if not state then
		return
	end
	local closing = vim.api.nvim_get_current_win()
	if closing == state.win or closing == state.input_win or closing == state.status_win then
		return
	end
	for _, win in ipairs(vim.api.nvim_list_wins()) do
		local floating = vim.api.nvim_win_get_config(win).relative ~= ""
		local terminal_buf = vim.bo[vim.api.nvim_win_get_buf(win)].buftype == "terminal"
		if win ~= closing and win ~= state.win and win ~= state.input_win and win ~= state.status_win and not floating and not terminal_buf then
			return
		end
	end
	M.close()
end

-- spec.resume: 読み込む元のセッション / spec.fork: 元を書き換えずに分岐する / spec.provider: 使うプロバイダ
local function add_tab(spec)
	spec = spec or {}
	state.tab_seq = state.tab_seq + 1
	local id = tostring(state.tab_seq)
	local provider = spec.provider or state.opts.provider or "claude"
	-- 再開(分岐なし)は元のセッションをそのまま続けるので、新しいIDは付けない
	local continuing = spec.resume ~= nil and not spec.fork
	local session_id = continuing and spec.resume or (provider == "claude" and uuid() or nil)
	tabs.add(state.tabs, {
		id = id,
		provider = provider,
		session_id = session_id,
		forked = spec.fork or nil,
		-- 再開でも引き継ぎでもなく、空のまま始まった会話
		fresh = spec.resume == nil,
		title = spec.title,
		prompts = spec.prompts or 0,
	})
	send({
		type = "session.new",
		tab = id,
		provider = provider,
		sessionId = not continuing and session_id or nil,
		resume = spec.resume,
		fork = spec.fork,
		loadFrom = spec.resume,
	})
	state.busy = false
	render_status()
end

local function select_active_tab()
	local tab = tabs.active(state.tabs)
	if tab then
		send({ type = "session.select", tab = tab.id })
		state.busy = tab.busy == true
	end
	render_status()
end

local defaults = {}

-- 既定の設定を決める。open() に渡した設定はこれより優先される。
function M.setup(opts)
	defaults = opts or {}
end

-- opts.first_tab = false: 最初の会話を作らずに起動だけする(再開するセッションを選ぶ前など)
function M.open(opts)
	if state then
		show()
		return
	end
	opts = vim.tbl_extend("force", defaults, opts or {})
	-- 会話画面は事前にまとめたファイルを読み込む。無いまま開くと、理由の分からない真っ黒な画面になる。
	if not opts.url and not vim.uv.fs_stat(root .. "/web/dist/app.js") then
		vim.notify(
			"emakicc: 会話画面がまだビルドされていません。次を実行してください:\n  cd " .. root .. " && bun install && make web",
			vim.log.levels.ERROR
		)
		return
	end
	-- ウィンドウを作ってから起動に失敗すると、何も映らない会話画面だけが残ってしまう。先に確かめる。
	local bun = opts.bun or "bun"
	if vim.fn.executable(bun) ~= 1 then
		vim.notify("emakicc: bun を実行できません (" .. bun .. ")。bun をインストールするか、設定の bun に場所を指定してください。", vim.log.levels.ERROR)
		return
	end
	-- tmux が画像の命令を通さないと、文字の欄だけが見えて会話画面は何も映らない
	if terminal.in_tmux() then
		local ok, err = terminal.ensure_passthrough(vim.env.TMUX_PANE or "")
		if not ok then
			vim.notify("emakicc: " .. err, vim.log.levels.ERROR)
			return
		end
	end
	local chat = opts.chat ~= false
	state = {
		-- Claude の作業ディレクトリ。会話に出てくる相対パスはここからの場所
		cwd = vim.fn.getcwd(),
		opts = opts,
		fullscreen = opts.fullscreen == true,
		pane_ratio = opts.width_percentage or 0.5,
		last_columns = vim.o.columns,
		user_font_scale = 1,
		tabs = tabs.new(),
		tab_seq = 0,
		partial = "",
		key = 0,
		eval_id = 0,
		callbacks = {},
		pending_keys = {},
		image_seq = 0,
		pending_images = {},
		latencies = {},
		frames = 0,
		unconsumed = 0,
		ready = false,
		busy = false,
		vim_mode = "normal",
		wheel = { dx = 0, dy = 0, zoom = 0, x = 0, y = 0, busy = false },
		dragging = false,
		-- 端末が前面にあるか。開く操作をしたのだから、最初は前面にある。
		focused = true,
	}
	local group = vim.api.nvim_create_augroup("Emakicc", { clear = true })
	pinch.retry()
	set_image_highlight()
	create_pane_buffer()
	if chat then
		create_input_buffer()
	end
	show()
	map_mouse()

	state.theme = current_theme()
	-- 閉じてすぐ開き直すと、前のホストの出力や終了の知らせが、開き直した後に届く。
	-- それを今の会話画面のものとして扱わないよう、このホストを起動した会話画面かどうかを確かめる。
	local owner = state
	state.job = vim.fn.jobstart({ bun, root .. "/host/main.ts" }, {
		on_stdout = function(job, data)
			if state == owner then
				on_stdout(job, data)
			end
		end,
		on_stderr = function(_, data)
			local text = vim.trim(table.concat(data, "\n"))
			if text ~= "" and state == owner then
				vim.schedule(function()
					vim.notify("emakicc host: " .. text, vim.log.levels.WARN)
				end)
			end
		end,
		on_exit = function(_, code)
			if state ~= owner then
				return
			end
			-- 閉じるように頼んでいないのにホストが終わった。何も映らず操作も効かない画面を残さないよう、閉じて知らせる。
			state.job = nil
			vim.schedule(function()
				if state ~= owner then
					return
				end
				local chrome, fatal = owner.chrome, owner.fatal
				M.close()
				-- ホストが強制終了されたときは、ホストが起動したChromeを片付ける者がいない
				if chrome then
					pcall(vim.uv.kill, chrome.pid, "sigkill")
					-- Chrome は自分専用のプロセスグループで動いている。本体が終わっても残る補助のプロセスもまとめて止める。
					pcall(vim.uv.kill, -chrome.pid, "sigkill")
					if vim.fs.basename(chrome.profile):match("^emakicc%-chrome%-") then
						-- 強制終了した直後は、Chromeの補助のプロセスがまだ書き込んでいることがある。落ち着いてからもう一度消す。
						for _, delay in ipairs({ 0, 300, 1500 }) do
							vim.defer_fn(function()
								vim.fn.delete(chrome.profile, "rf")
							end, delay)
						end
					end
				end
				if not fatal then
					vim.notify("emakicc: ホストが終了しました (code " .. tostring(code) .. ")。もう一度開いてください。", vim.log.levels.ERROR)
				end
			end)
		end,
	})
	send({
		type = "open",
		url = opts.url or ("file://" .. root .. "/web/index.html"),
		width = state.frame.width,
		height = state.frame.height,
		dpr = state.frame.dpr,
		zoom = state.frame.zoom,
		theme = state.theme,
		chat = chat and {
			cwd = vim.fn.getcwd(),
			provider = opts.provider,
			providers = opts.providers,
			claude = opts.claude_cmd,
			appendSystemPrompt = opts.append_system_prompt or DIAGRAM_PROMPT,
			permissionMode = opts.permission_mode,
			model = opts.model,
			effort = opts.effort,
			-- 会話はタブごとにこちらから作る
			session = false,
		} or nil,
	})
	if chat then
		if opts.first_tab ~= false then
			add_tab()
		end
		M.focus_input()
	end

	vim.api.nvim_create_autocmd({ "WinResized", "VimResized" }, {
		group = group,
		callback = function(ev)
			on_resize(ev)
		end,
	})
	vim.api.nvim_create_autocmd("TabEnter", {
		group = group,
		callback = function()
			if not state then
				return
			end
			sync_showtabline()
			if win_visible() then
				on_resize()
			end
			update_pinch()
		end,
	})
	vim.api.nvim_create_autocmd("VimLeavePre", { group = group, callback = M.close })
	vim.api.nvim_create_autocmd({ "FocusGained", "FocusLost" }, {
		group = group,
		callback = function(args)
			if state then
				state.focused = args.event == "FocusGained"
				if state.focused then
					stop_tmux_watch(state)
					-- スリープ復帰・別モニター移動・tmux の別セッションやポップアップからの復帰時に、
					-- 疎通確認とサイズ・DPR の再計測を行い、サイズが変わっていなければ捨てられた間の最新コマを再送する
					if state.ready then
						send({ type = "wakeup" })
						if win_visible() and not on_resize() then
							send({ type = "refresh" })
						end
					end
				elseif terminal.in_tmux() then
					ensure_tmux_watch()
				end
			end
		end,
	})
	-- カラースキームを読み込み直すと独自の色は消されるので付け直し、会話画面の色も合わせ直す
	vim.api.nvim_create_autocmd("ColorScheme", { group = group, callback = on_colorscheme })
	-- 会話画面と入力欄は2つで1組。片方だけを手で閉じられたら、もう片方も隠す(会話は残る)。
	vim.api.nvim_create_autocmd("WinClosed", {
		group = group,
		callback = function(args)
			local closed = tonumber(args.match)
			if state and (closed == state.win or closed == state.input_win) then
				vim.schedule(function()
					-- 自分で隠して出し直した後に届くこともある。今の組の片方が実際に欠けているときだけ隠す。
					local function gone(win)
						return win ~= nil and not vim.api.nvim_win_is_valid(win)
					end
					if state and (gone(state.win) or gone(state.input_win)) then
						M.hide()
					end
				end)
			end
		end,
	})
	-- 最後のエディタを :q で閉じたとき、会話画面だけが残ってNeovimが終了できなくなるのを避ける
	vim.api.nvim_create_autocmd("QuitPre", { group = group, callback = close_with_last_editor })
end

-- 端末いっぱいを使うフルスクリーンモードと、通常の分割表示を切り替える。
-- 閉じていればフルスクリーンで開き、隠していればフルスクリーンで出し直す。
function M.toggle_fullscreen()
	if not state then
		M.open({ fullscreen = true })
		return
	end
	if not win_valid() then
		state.fullscreen = true
		show()
		if state.input_buf and #state.tabs.items == 0 then
			add_tab()
		end
		M.focus_input()
		return
	end
	local cur = vim.api.nvim_get_current_win()
	local in_pane = cur == state.win
	local in_input = cur == state.input_win
	local was_insert = in_input and vim.api.nvim_get_mode().mode:sub(1, 1) == "i"
	local target_tab
	if state.fullscreen then
		if fullscreen_tab_valid() and vim.api.nvim_get_current_tabpage() ~= state.fullscreen_tab then
			target_tab = vim.api.nvim_get_current_tabpage()
		elseif state.origin_tab and state.origin_tab ~= state.fullscreen_tab and vim.api.nvim_tabpage_is_valid(state.origin_tab) then
			target_tab = state.origin_tab
		end
	else
		target_tab = vim.api.nvim_get_current_tabpage()
	end
	local next_fullscreen = not state.fullscreen
	M.hide()
	state.fullscreen = next_fullscreen
	if target_tab and vim.api.nvim_tabpage_is_valid(target_tab) then
		vim.api.nvim_set_current_tabpage(target_tab)
	end
	show()
	if in_pane and win_valid() then
		vim.api.nvim_set_current_win(state.win)
	elseif in_input and state.input_win and vim.api.nvim_win_is_valid(state.input_win) then
		vim.api.nvim_set_current_win(state.input_win)
		if was_insert then
			vim.cmd("startinsert!")
		end
	else
		M.focus_input()
	end
end

-- 会話画面を出す・隠す。隠しても会話は続いていて、もう一度出せば続きから使える。
function M.toggle()
	if not state then
		M.open()
	elseif win_visible() then
		M.hide()
	elseif state.fullscreen and fullscreen_tab_valid() and win_valid() then
		-- フルスクリーン用のタブが別にあるときは、作り直さずそのまま移る
		show()
		if state.input_buf and #state.tabs.items == 0 then
			add_tab()
		end
		M.focus_input()
	else
		-- 別のタブページに出ているなら、そちらを片付けて今のタブページに出す
		M.hide()
		show()
		if state.input_buf and #state.tabs.items == 0 then
			add_tab()
		end
		M.focus_input()
	end
end

-- 会話画面が出ていなければ出す(まだ起動していなければ起動する)
local function ensure_visible(open_opts)
	if not state then
		M.open(open_opts)
	else
		show()
	end
end

function M.new_session(provider)
	if not state then
		if provider then
			M.open({ first_tab = false })
			if not state then
				return
			end
			add_tab({ provider = provider })
			select_active_tab()
			M.focus_input()
		else
			M.open()
		end
		return
	end
	show()
	add_tab({ provider = provider })
	select_active_tab()
	M.focus_input()
end

-- 今の会話の文脈を引き継いだ、別の会話を始める。元の会話はそのまま残る。
function M.fork_session()
	local source = state and tabs.active(state.tabs)
	if not source or (source.prompts or 0) == 0 or not source.session_id then
		vim.notify("引き継ぎ元の会話がまだありません", vim.log.levels.WARN)
		return
	end
	show()
	add_tab({ provider = source.provider, resume = source.session_id, fork = true, title = source.title, prompts = source.prompts })
	select_active_tab()
	M.focus_input()
end

-- 過去のセッションを一覧から選んで、新しいタブで続きから再開する。
-- opts.query: 会話の ID か、題名に含まれる言葉(入力欄の /resume の後ろに書いたもの)。1つに決まれば一覧を出さない。
-- opts.replace_unused: 今のタブでまだ何も質問していなければ、空のタブを残さずに置き換える(入力欄の /resume から)。
function M.resume_session(opts)
	opts = opts or {}
	local query = opts.query or ""
	ensure_visible({ first_tab = false })
	if not state then
		return
	end
	local active = tabs.active(state.tabs)
	local provider = opts.provider or (active and active.provider) or state.opts.provider or "claude"
	local origin = opts.replace_unused and active or nil
	local function resume(item)
		if not item or not state then
			return
		end
		show()
		add_tab({ provider = provider, resume = item.id, title = tabs.clean_title(item.title), prompts = item.prompts })
		-- 選んでいる間に質問していたら、そのタブは残す
		if origin and origin.fresh and origin.prompts == 0 and tabs.find_by_id(state.tabs, origin.id) then
			send({ type = "session.close", tab = origin.id })
			tabs.remove(state.tabs, origin)
		end
		select_active_tab()
		M.focus_input()
	end
	list_sessions(function(sessions, err)
		if err then
			return
		end
		if #sessions == 0 then
			vim.notify("このディレクトリには再開できるセッションがありません", vim.log.levels.INFO)
			if state and #state.tabs.items == 0 then
				M.hide()
			end
			return
		end
		local trimmed = vim.trim((tostring(query):gsub("[%z\1-\31]+", " ")))
		if trimmed ~= "" then
			-- 確認なしで即再開するのは、従来どおり ID 完全一致か題名の部分一致が 1 件だけのときに限る
			local direct = commands.find_sessions(sessions, trimmed)
			if #direct == 1 then
				resume(direct[1])
				return
			end
			local matched = picker.filter(sessions, trimmed)
			if #matched == 0 then
				vim.notify("「" .. trimmed .. "」に当てはまるセッションがありません", vim.log.levels.INFO)
				if state and #state.tabs.items == 0 then
					M.hide()
				end
				return
			end
		end
		picker.open({
			sessions = sessions,
			initial_query = trimmed,
			provider = provider,
			fetch_preview = function(item, cb)
				preview_session(item.id, provider, cb)
			end,
			on_select = resume,
			on_cancel = function()
				-- まだタブが1つもない状態から再開を取りやめたら、空の会話画面を残さない
				if state and #state.tabs.items == 0 then
					M.hide()
				end
			end,
		})
	end, provider)
end

-- 今の会話の MCP サーバー一覧と認証ステータスを表示し、未認証サーバーをシステムブラウザで認証する
function M.mcp_servers(opts)
	opts = opts or {}
	ensure_visible()
	if not state then
		return
	end
	picker.close(false)
	local tab = tabs.active(state.tabs)
	if not tab then
		vim.notify("アクティブな会話がありません", vim.log.levels.WARN)
		return
	end
	local tab_id = tab.id
	local provider = tab.provider or state.opts.provider or "claude"
	local function call_host(payload, cb)
		if not state then
			cb(nil, "ホストが起動していません")
			return
		end
		state.eval_id = state.eval_id + 1
		state.callbacks[state.eval_id] = cb
		payload.id = state.eval_id
		payload.tab = tab_id
		send(payload)
	end

	mcp_picker.open({
		tab_id = tab_id,
		provider = provider,
		open_url = opts.open_url or state.opts.open_url,
		poll_interval_ms = opts.poll_interval_ms,
		fetch_list = function(cb)
			call_host({ type = "mcp.list" }, cb)
		end,
		authenticate = function(name, cb)
			call_host({ type = "mcp.auth", name = name }, cb)
		end,
		reconnect = function(name, cb)
			call_host({ type = "mcp.reconnect", name = name }, cb)
		end,
	})
end

local function cycle_tab(delta)
	if not state or #state.tabs.items < 2 then
		return
	end
	tabs.cycle(state.tabs, delta)
	select_active_tab()
end

function M.next_tab()
	cycle_tab(1)
end

function M.prev_tab()
	cycle_tab(-1)
end

-- 実行中の作業も止まるので確認する。会話は保存されているので、あとで再開できる。
function M.close_tab(opts)
	local tab = state and tabs.active(state.tabs)
	if not tab then
		vim.notify("emakicc: 閉じる会話がありません")
		return
	end
	if not (opts and opts.force) then
		local answer = vim.fn.confirm("この会話のタブを閉じますか？(セッションは終了します。会話は「再開」で戻せます)", "&Yes\n&No", 2)
		if answer ~= 1 then
			return
		end
	end
	end_hints()
	end_diagram_select()
	state.vim_mode = "normal"
	state.subagent_open = false
	send({ type = "session.close", tab = tab.id })
	tabs.remove(state.tabs, tab)
	if tabs.active(state.tabs) then
		select_active_tab()
	else
		M.hide()
	end
end

-- 入力欄の末尾に文字列を足して、続けて打てるようにする
function M.add_to_input(text)
	ensure_visible()
	if not state.input_buf then
		return
	end
	local lines = mention.append(vim.api.nvim_buf_get_lines(state.input_buf, 0, -1, false), text)
	vim.api.nvim_buf_set_lines(state.input_buf, 0, -1, false, lines)
	if state.input_win and vim.api.nvim_win_is_valid(state.input_win) then
		vim.api.nvim_win_set_cursor(state.input_win, { #lines, 0 })
	end
	M.focus_input()
end

-- クリップボードの画像(スクリーンショット等)を保存し、[Image #N] タグとして入力欄へ添付する
function M.paste_image(opts)
	opts = opts or {}
	ensure_visible()
	if not state or not state.input_buf then
		return false
	end
	local path, err = image.save_clipboard({
		dir = opts.dir,
		save_clipboard = opts.save_clipboard or state.opts.save_clipboard,
	})
	if not path then
		vim.notify("emakicc: " .. (err or "クリップボードに画像がありません"), vim.log.levels.WARN)
		return false
	end
	state.image_seq = (state.image_seq or 0) + 1
	local id = state.image_seq
	state.pending_images[id] = path
	local tag = image.format_tag(id)
	M.add_to_input(tag .. " ")
	vim.notify("emakicc: 画像を添付しました " .. tag, vim.log.levels.INFO)
	return true
end

-- 選択範囲(ビジュアルモード)か、今のファイル(それ以外)を @メンション として入力欄に入れる
function M.send_selection()
	local file = vim.api.nvim_buf_get_name(0)
	if file == "" or vim.bo.buftype ~= "" then
		vim.notify("保存されているファイルの中で使ってください", vim.log.levels.WARN)
		return
	end
	local first, last
	if vim.fn.mode():match("[vV\22]") then
		first, last = vim.fn.line("v"), vim.fn.line(".")
		if first > last then
			first, last = last, first
		end
		vim.api.nvim_feedkeys(vim.api.nvim_replace_termcodes("<Esc>", true, false, true), "nx", false)
	end
	M.add_to_input(mention.format(file, first, last))
end

function M.close()
	picker.close(false)
	mcp_picker.close(false)
	subagent_picker.close()
	if not state then
		return
	end
	leave_insert_in_input()
	stop_tmux_watch(state)
	local closing = state
	state = nil
	update_pinch()
	pcall(vim.api.nvim_del_augroup_by_name, "Emakicc")
	unmap_mouse(closing)
	if closing.job then
		vim.fn.chansend(closing.job, vim.json.encode({ type = "quit" }) .. "\n")
	end
	terminal.write(kitty.delete(IMAGE_ID))
	for _, win in ipairs({ closing.status_win or -1, closing.input_win or -1, closing.win or -1 }) do
		release_window(win)
	end
	if closing.fullscreen_tab and closing.origin_tab and closing.origin_tab ~= closing.fullscreen_tab and vim.api.nvim_tabpage_is_valid(closing.origin_tab) then
		if vim.api.nvim_get_current_tabpage() ~= closing.origin_tab then
			vim.api.nvim_set_current_tabpage(closing.origin_tab)
		end
	end
	restore_showtabline(closing)
	for _, buf in ipairs({ closing.status_buf or -1, closing.input_buf or -1, closing.buf or -1 }) do
		if vim.api.nvim_buf_is_valid(buf) then
			pcall(vim.api.nvim_buf_delete, buf, { force = true })
		end
	end
end

-- 計測用。操作から端末へ命令を書くまでの時間(ms)などを返す。
function M.stats()
	return state and {
		image_id = IMAGE_ID,
		frame = state.frame,
		frames = state.frames,
		latencies = state.latencies,
		unconsumed = state.unconsumed,
		ready = state.ready,
		busy = state.busy,
		visible = win_valid() == true,
		fullscreen = state.fullscreen == true,
		focused = state.focused,
		pinch = pinch.running(),
		active_tab = (tabs.active(state.tabs) or {}).id,
		commands = #((tabs.active(state.tabs) or {}).commands or {}),
		picker = picker.state(),
		mcp = mcp_picker.state(),
		subagent_open = state.subagent_open == true,
		tabs = vim.tbl_map(function(t)
			return { id = t.id, provider = t.provider, title = t.title, status = t.status, busy = t.busy, forked = t.forked, session_id = t.session_id, prompts = t.prompts }
		end, state.tabs.items),
	}
end

function M.reset_stats()
	if not state then
		return
	end
	state.latencies, state.frames, state.pending_keys = {}, 0, {}
end

return M
