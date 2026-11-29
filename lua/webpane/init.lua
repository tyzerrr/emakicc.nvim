-- 分割ウィンドウをプレースホルダ文字で埋め、ホストが描いた画面をそこに表示する。
local kitty = require("webpane.kitty")
local geometry = require("webpane.geometry")
local terminal = require("webpane.terminal")

local M = {}

local IMAGE_ID = 0x57500 -- 他のプラグイン(snacks等)が使う小さい番号と衝突しない値
local root = vim.fn.fnamemodify(debug.getinfo(1, "S").source:sub(2), ":p:h:h:h")

-- 図をmermaidで書かせるための追加指示。文字で描いた図は画像にできないため。
local DIAGRAM_PROMPT =
	"図(シーケンス図、フローチャート、構成図など)を示すときは、必ず mermaid のコードブロックで書く。文字で描いた図は使わない。"

local state = nil
-- 定義より前から呼ぶので、先に名前だけ用意する
local on_viewer, close_with_last_editor

local function send(msg)
	if state and state.job then
		vim.fn.chansend(state.job, vim.json.encode(msg) .. "\n")
	end
end

local function win_valid()
	return state and state.win and vim.api.nvim_win_is_valid(state.win)
end

local function current_frame()
	local cell = terminal.cell_size() or { width = 8, height = 17 }
	-- 計測用: 手元にない高精細な画面の画素数を再現する
	local scale = state.opts.cell_scale or 1
	cell = { width = cell.width * scale, height = cell.height * scale }
	state.cell = cell
	return geometry.frame({
		cols = vim.api.nvim_win_get_width(state.win),
		rows = vim.api.nvim_win_get_height(state.win),
		cell_width = cell.width,
		cell_height = cell.height,
		dpr = state.opts.dpr or geometry.guess_dpr(cell.width),
	})
end

-- 端末は「文字色の値」を画像IDとして読む。この色が消えると画像がまるごと出なくなる。
local function set_image_highlight()
	vim.api.nvim_set_hl(0, "WebpaneImage", { fg = kitty.id_color(IMAGE_ID), bg = "NONE" })
end

local function fill_placeholders(frame)
	vim.bo[state.buf].modifiable = true
	vim.api.nvim_buf_set_lines(state.buf, 0, -1, false, kitty.placeholder_lines(frame.cols, frame.rows))
	vim.bo[state.buf].modifiable = false
end

local function render_status()
	if not (state and state.input_win and vim.api.nvim_win_is_valid(state.input_win)) then
		return
	end
	local status = state.busy and "%#DiagnosticWarn#応答中…%*" or "待機中"
	local model = state.model and ("  " .. state.model) or ""
	vim.wo[state.input_win].winbar = " Claude Code  " .. status .. "%=%#Comment#" .. model .. "  Enter:送信  C-c:中断 %*"
end

local function on_frame(msg)
	if not win_valid() then
		return
	end
	terminal.write(kitty.show_file({ id = IMAGE_ID, path = msg.path, cols = state.frame.cols, rows = state.frame.rows }))
	send({ type = "shown", seq = msg.seq })
	state.frames = state.frames + 1
	-- 途中のコマは捨てることがあるので、このコマまでに行った操作はすべてここで画面に反映されたとみなす
	local now = vim.uv.hrtime()
	for key, at in pairs(state.pending_keys) do
		if key <= msg.key then
			state.pending_keys[key] = nil
			table.insert(state.latencies, (now - at) / 1e6)
		end
	end
end

local function on_message(msg)
	if msg.type == "frame" then
		on_frame(msg)
	elseif msg.type == "ready" then
		state.ready = true
		vim.api.nvim_exec_autocmds("User", { pattern = "WebpaneReady" })
	elseif msg.type == "result" then
		local cb = state.callbacks[msg.id]
		state.callbacks[msg.id] = nil
		if cb then
			cb(msg.value)
		end
	elseif msg.type == "state" then
		state.busy, state.model = msg.busy, msg.model
		render_status()
	elseif msg.type == "page" then
		if msg.event == "viewer" then
			on_viewer(msg.open)
		end
	elseif msg.type == "unconsumed" then
		state.unconsumed = state.unconsumed + 1
	elseif msg.type == "error" then
		vim.notify("webpane host: " .. msg.message, vim.log.levels.ERROR)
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
local MOUSE_KEYS = { "<LeftMouse>", "<2-LeftMouse>", "<LeftDrag>", "<LeftRelease>" }
local MOUSE_MODES = { "n", "i", "x" }

local function on_wheel(key, direction)
	if not win_valid() then
		return key
	end
	local p = pointer()
	if not p.inside then
		return key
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
	if not win_valid() then
		return key
	end
	local p = pointer()
	if key == "<LeftMouse>" or key == "<2-LeftMouse>" then
		if not p.inside then
			return key
		end
		state.dragging = true
		state.click_count = key == "<2-LeftMouse>" and 2 or 1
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
		return key
	end
	if key == "<LeftDrag>" then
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
			if not vim.tbl_isempty(existing) then
				table.insert(state.saved_mouse_maps, existing)
			end
		end
		vim.keymap.set(MOUSE_MODES, key, handler, { expr = true, desc = "webpane: 会話画面の上ならその中を操作" })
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
	for _, saved in ipairs(closing.saved_mouse_maps or {}) do
		vim.fn.mapset(saved)
	end
end

-- 拡大ビューアを開いている間は分割ウィンドウを全幅にして、図を見る場所を確保する
on_viewer = function(open)
	state.viewer_open = open
	if state.opts.viewer_fullwidth == false or not win_valid() then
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
	state.eval_id = state.eval_id + 1
	state.callbacks[state.eval_id] = cb
	send({ type = "eval", expr = expr, id = cb and state.eval_id or nil })
end

local function map_keys(buf)
	local function map(lhs, fn)
		vim.keymap.set("n", lhs, fn, { buffer = buf, nowait = true })
	end
	local function page()
		return state.frame.height
	end
	map("j", function() M.scroll(60) end)
	map("k", function() M.scroll(-60) end)
	map("<C-e>", function() M.scroll(20) end)
	map("<C-y>", function() M.scroll(-20) end)
	map("<C-d>", function() M.scroll(page() / 2) end)
	map("<C-u>", function() M.scroll(-page() / 2) end)
	map("<C-f>", function() M.scroll(page()) end)
	map("<C-b>", function() M.scroll(-page()) end)
	map("gg", function() M.eval("wp.scrollTo(0)") end)
	map("G", function() M.eval("wp.bottom()") end)
	-- 拡大ビューアが開いていればそれを閉じ、開いていなければ会話画面を閉じる
	map("q", function()
		M.eval("wp.closeViewer()", function(was_open)
			if not was_open then
				M.close()
			end
		end)
	end)
	map("<Esc>", function() M.eval("wp.closeViewer()") end)
	map("z", M.toggle_viewer)
	map("h", function() M.eval("wp.panX(-60)") end)
	map("l", function() M.eval("wp.panX(60)") end)
	-- 拡大縮小に + - を使うと、端末側の文字サイズ変更(Cmd/Ctrl と + -)と紛らわしいので文字キーにする
	map("o", function() M.eval("wp.zoom(0.8)") end)
	map("r", function() M.eval("wp.fitView()") end)
	map("f", M.toggle_width)
	-- i は、拡大ビューアを開いている間は拡大(in)、それ以外は入力欄へ移る
	map("i", function()
		if state.viewer_open then
			M.eval("wp.zoom(1.25)")
		else
			M.focus_input()
		end
	end)
	map("a", M.focus_input)
	map("<CR>", M.focus_input)
	map("<C-c>", M.interrupt)
end

-- 端末に送った最新のコマを画像ファイルに保存する(見た目の確認用)
function M.snapshot(path, cb)
	state.eval_id = state.eval_id + 1
	state.callbacks[state.eval_id] = cb or function() end
	send({ type = "snapshot", path = path, id = state.eval_id })
end

-- Claude Code側とwebpane側でそれぞれどれだけ時間がかかったかを、やり取りごとに返す(計測用)
function M.metrics(cb)
	state.eval_id = state.eval_id + 1
	state.callbacks[state.eval_id] = cb
	send({ type = "metrics", id = state.eval_id })
end

function M.prompt(text)
	text = vim.trim(text)
	if state and text ~= "" then
		send({ type = "prompt", text = text })
	end
end

function M.interrupt()
	send({ type = "interrupt" })
end

-- 横に長い図は狭い分割ウィンドウだと縮んで読めないので、一時的に全幅へ広げられるようにする
function M.toggle_width()
	if not win_valid() then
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
	vim.cmd("stopinsert")
	vim.api.nvim_set_current_win(state.win)
	M.eval("wp.toggleViewer()")
end

function M.focus_input()
	if state and state.input_win and vim.api.nvim_win_is_valid(state.input_win) then
		vim.api.nvim_set_current_win(state.input_win)
		vim.cmd("startinsert!")
	end
end

local function submit_input()
	local buf = state.input_buf
	M.prompt(table.concat(vim.api.nvim_buf_get_lines(buf, 0, -1, false), "\n"))
	vim.api.nvim_buf_set_lines(buf, 0, -1, false, {})
end

-- 会話画面の下に置く入力欄。普通のバッファなので、編集の操作はNeovimのまま使える。
local function open_input()
	local buf = vim.api.nvim_create_buf(false, true)
	vim.bo[buf].bufhidden = "wipe"
	vim.bo[buf].filetype = "webpane-input"
	vim.api.nvim_set_current_win(state.win)
	vim.cmd("belowright " .. (state.opts.input_height or 5) .. "split")
	local win = vim.api.nvim_get_current_win()
	vim.api.nvim_win_set_buf(win, buf)
	-- 分割で引き継いだ「文字色=画像ID」の設定を外さないと、入力した文字が読めない色になる
	for name, value in pairs({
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
	}) do
		vim.wo[win][name] = value
	end
	state.input_buf, state.input_win = buf, win

	local function map(mode, lhs, fn)
		vim.keymap.set(mode, lhs, fn, { buffer = buf, nowait = true })
	end
	map({ "n", "i" }, "<CR>", submit_input)
	-- 改行はShift+Enter。Ghosttyの設定でShift+EnterをESC+CR(=Alt+Enter)として送っている場合にも効くよう両方に割り当てる。
	map("i", "<S-CR>", "<CR>")
	map("i", "<M-CR>", "<CR>")
	map("n", "<C-c>", M.interrupt)
	map("n", "<C-d>", function() M.scroll(state.frame.height / 2) end)
	map("n", "<C-u>", function() M.scroll(-state.frame.height / 2) end)
	map("n", "<C-e>", function() M.scroll(60) end)
	map("n", "<C-y>", function() M.scroll(-60) end)
	map("n", "<C-f>", function() M.scroll(state.frame.height) end)
	map("n", "<C-b>", function() M.scroll(-state.frame.height) end)
	map("n", "q", M.close)
	map("n", "<C-w>f", M.toggle_width)
	map("n", "<C-w>z", M.toggle_viewer)
	vim.api.nvim_create_autocmd("BufWipeout", { group = "Webpane", buffer = buf, callback = M.close })
	render_status()
end

local function on_resize()
	if not win_valid() then
		return
	end
	local frame = current_frame()
	if vim.deep_equal(frame, state.frame) then
		return
	end
	state.frame = frame
	fill_placeholders(frame)
	send({ type = "resize", width = frame.width, height = frame.height, dpr = frame.dpr })
end

-- これから閉じるウィンドウのほかに、普通のウィンドウ(会話画面・入力欄・フロート・ターミナル以外)が残るかを調べる
function close_with_last_editor()
	if not state then
		return
	end
	local closing = vim.api.nvim_get_current_win()
	if closing == state.win or closing == state.input_win then
		return
	end
	for _, win in ipairs(vim.api.nvim_list_wins()) do
		local floating = vim.api.nvim_win_get_config(win).relative ~= ""
		local terminal_buf = vim.bo[vim.api.nvim_win_get_buf(win)].buftype == "terminal"
		if win ~= closing and win ~= state.win and win ~= state.input_win and not floating and not terminal_buf then
			return
		end
	end
	M.close()
end

function M.open(opts)
	if state then
		return
	end
	opts = opts or {}
	local buf = vim.api.nvim_create_buf(false, true)
	vim.bo[buf].bufhidden = "wipe"
	vim.bo[buf].filetype = "webpane"

	local width = math.floor(vim.o.columns * (opts.width_percentage or 0.5))
	vim.cmd("botright " .. width .. "vsplit")
	local win = vim.api.nvim_get_current_win()
	vim.api.nvim_win_set_buf(win, buf)
	for name, value in pairs({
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
		winhighlight = "Normal:WebpaneImage,NormalNC:WebpaneImage,EndOfBuffer:WebpaneImage",
	}) do
		vim.wo[win][name] = value
	end
	set_image_highlight()

	state = {
		opts = opts,
		buf = buf,
		win = win,
		partial = "",
		key = 0,
		eval_id = 0,
		callbacks = {},
		pending_keys = {},
		latencies = {},
		frames = 0,
		unconsumed = 0,
		ready = false,
		busy = false,
		wheel = { dx = 0, dy = 0, zoom = 0, x = 0, y = 0, busy = false },
		dragging = false,
	}
	local group = vim.api.nvim_create_augroup("Webpane", { clear = true })
	local chat = opts.chat ~= false
	if chat then
		open_input()
	end
	state.frame = current_frame()
	-- 他のウィンドウでのホイール(既定で3行)と同じ進み方にする
	state.wheel_step = opts.wheel_step or math.floor(3 * state.frame.height / state.frame.rows)
	fill_placeholders(state.frame)
	map_keys(buf)
	map_mouse()

	state.job = vim.fn.jobstart({ opts.bun or "bun", root .. "/host/main.ts" }, {
		on_stdout = on_stdout,
		on_stderr = function(_, data)
			local text = vim.trim(table.concat(data, "\n"))
			if text ~= "" then
				vim.schedule(function()
					vim.notify("webpane host: " .. text, vim.log.levels.WARN)
				end)
			end
		end,
		on_exit = function()
			if state then
				state.job = nil
			end
		end,
	})
	send({
		type = "open",
		url = opts.url or ("file://" .. root .. "/web/index.html"),
		width = state.frame.width,
		height = state.frame.height,
		dpr = state.frame.dpr,
		chat = chat and {
			cwd = vim.fn.getcwd(),
			claude = opts.claude_cmd,
			resume = opts.resume,
			appendSystemPrompt = opts.append_system_prompt or DIAGRAM_PROMPT,
		} or nil,
	})
	if chat then
		M.focus_input()
	end

	vim.api.nvim_create_autocmd({ "WinResized", "VimResized" }, { group = group, callback = on_resize })
	vim.api.nvim_create_autocmd("BufWipeout", { group = group, buffer = buf, callback = M.close })
	vim.api.nvim_create_autocmd("VimLeavePre", { group = group, callback = M.close })
	-- カラースキームを読み込み直すと独自の色は消されるので、付け直す
	vim.api.nvim_create_autocmd("ColorScheme", { group = group, callback = set_image_highlight })
	-- 最後のエディタを :q で閉じたとき、会話画面だけが残ってNeovimが終了できなくなるのを避ける
	vim.api.nvim_create_autocmd("QuitPre", { group = group, callback = close_with_last_editor })
end

function M.close()
	if not state then
		return
	end
	local closing = state
	state = nil
	pcall(vim.api.nvim_del_augroup_by_name, "Webpane")
	unmap_mouse(closing)
	if closing.job then
		vim.fn.chansend(closing.job, vim.json.encode({ type = "quit" }) .. "\n")
	end
	terminal.write(kitty.delete(IMAGE_ID))
	for _, win in ipairs({ closing.input_win or -1, closing.win }) do
		if vim.api.nvim_win_is_valid(win) then
			pcall(vim.api.nvim_win_close, win, true)
		end
	end
end

-- 計測用。操作から端末へ命令を書くまでの時間(ms)などを返す。
function M.stats()
	return state and {
		frame = state.frame,
		frames = state.frames,
		latencies = state.latencies,
		unconsumed = state.unconsumed,
		ready = state.ready,
		busy = state.busy,
	}
end

function M.reset_stats()
	state.latencies, state.frames, state.pending_keys = {}, 0, {}
end

return M
