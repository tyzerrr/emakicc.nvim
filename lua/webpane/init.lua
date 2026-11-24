-- 分割ウィンドウをプレースホルダ文字で埋め、ホストが描いた画面をそこに表示する。
local kitty = require("webpane.kitty")
local geometry = require("webpane.geometry")
local terminal = require("webpane.terminal")

local M = {}

local IMAGE_ID = 0x57500 -- 他のプラグイン(snacks等)が使う小さい番号と衝突しない値
local root = vim.fn.fnamemodify(debug.getinfo(1, "S").source:sub(2), ":p:h:h:h")

local state = nil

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
	return geometry.frame({
		cols = vim.api.nvim_win_get_width(state.win),
		rows = vim.api.nvim_win_get_height(state.win),
		cell_width = cell.width,
		cell_height = cell.height,
		dpr = state.opts.dpr or geometry.guess_dpr(cell.width),
	})
end

local function fill_placeholders(frame)
	vim.bo[state.buf].modifiable = true
	vim.api.nvim_buf_set_lines(state.buf, 0, -1, false, kitty.placeholder_lines(frame.cols, frame.rows))
	vim.bo[state.buf].modifiable = false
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
	map("q", M.close)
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
		colorcolumn = "",
		conceallevel = 0,
		winfixwidth = true,
		-- 端末は「前景色の値」を画像IDとして読むので、このウィンドウの文字色をIDにする
		winhighlight = "Normal:WebpaneImage,NormalNC:WebpaneImage,EndOfBuffer:WebpaneImage",
	}) do
		vim.wo[win][name] = value
	end
	vim.api.nvim_set_hl(0, "WebpaneImage", { fg = kitty.id_color(IMAGE_ID), bg = "NONE" })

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
	}
	state.frame = current_frame()
	fill_placeholders(state.frame)
	map_keys(buf)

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
		url = opts.url or ("file://" .. root .. "/bench/page/index.html"),
		width = state.frame.width,
		height = state.frame.height,
		dpr = state.frame.dpr,
	})

	local group = vim.api.nvim_create_augroup("Webpane", { clear = true })
	vim.api.nvim_create_autocmd({ "WinResized", "VimResized" }, { group = group, callback = on_resize })
	vim.api.nvim_create_autocmd("BufWipeout", { group = group, buffer = buf, callback = M.close })
	vim.api.nvim_create_autocmd("VimLeavePre", { group = group, callback = M.close })
end

function M.close()
	if not state then
		return
	end
	local closing = state
	state = nil
	pcall(vim.api.nvim_del_augroup_by_name, "Webpane")
	if closing.job then
		vim.fn.chansend(closing.job, vim.json.encode({ type = "quit" }) .. "\n")
	end
	terminal.write(kitty.delete(IMAGE_ID))
	if vim.api.nvim_win_is_valid(closing.win) then
		pcall(vim.api.nvim_win_close, closing.win, true)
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
	}
end

function M.reset_stats()
	state.latencies, state.frames, state.pending_keys = {}, 0, {}
end

return M
