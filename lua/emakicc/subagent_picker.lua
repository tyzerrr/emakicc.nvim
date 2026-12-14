-- 現在のタブにあるサブエージェント一覧を表示し、Vim キー操作で選んで会話を開くフローティングピッカー。
local M = {}

local NS = vim.api.nvim_create_namespace("emakicc_subagent_picker")
local AUGROUP = "EmakiccSubagentPicker"

local active = nil

local function ensure_highlights()
	local links = {
		EmakiccSubagentBorder = "FloatBorder",
		EmakiccSubagentTitle = "Title",
		EmakiccSubagentSelection = "Visual",
		EmakiccSubagentRunning = "DiagnosticInfo",
		EmakiccSubagentDone = "DiagnosticOk",
		EmakiccSubagentError = "DiagnosticError",
		EmakiccSubagentDim = "Comment",
	}
	for name, target in pairs(links) do
		vim.api.nvim_set_hl(0, name, { link = target, default = true })
	end
end

local function collapse_ws(s)
	return (tostring(s or ""):gsub("[%z\1-\31]+", " "):gsub("%s+", " "):gsub("^%s+", ""):gsub("%s+$", ""))
end

local function truncate_width(s, max_cols)
	if max_cols <= 0 then
		return ""
	end
	if vim.fn.strdisplaywidth(s) <= max_cols then
		return s
	end
	if max_cols == 1 then
		return "…"
	end
	local target = max_cols - 1
	local chars = vim.fn.strchars(s)
	local lo, hi = 0, chars
	while lo < hi do
		local mid = math.floor((lo + hi + 1) / 2)
		if vim.fn.strdisplaywidth(vim.fn.strcharpart(s, 0, mid)) <= target then
			lo = mid
		else
			hi = mid - 1
		end
	end
	return vim.fn.strcharpart(s, 0, lo) .. "…"
end

function M.status_meta(status)
	if status == "running" then
		return { icon = "…", label = "実行中", hl = "EmakiccSubagentRunning" }
	elseif status == "error" then
		return { icon = "✗", label = "エラー", hl = "EmakiccSubagentError" }
	end
	return { icon = "✓", label = "完了", hl = "EmakiccSubagentDone" }
end

function M.format_row(item, width)
	local meta = M.status_meta(item.status)
	local title = collapse_ws(item.title or item.id or "Subagent")
	local suffix_parts = {}
	if type(item.subagentType) == "string" and item.subagentType ~= "" then
		table.insert(suffix_parts, "[" .. collapse_ws(item.subagentType) .. "]")
	end
	if type(item.toolCount) == "number" and item.toolCount > 0 then
		table.insert(suffix_parts, string.format("ツール %d 回", item.toolCount))
	end
	table.insert(suffix_parts, meta.label)
	local suffix = "  " .. table.concat(suffix_parts, " · ")
	local prefix = " " .. meta.icon .. " "
	local avail = math.max(12, (width or 72) - vim.fn.strdisplaywidth(prefix) - vim.fn.strdisplaywidth(suffix) - 1)
	local text = prefix .. truncate_width(title, avail) .. suffix
	return {
		text = text,
		icon_start = 1,
		icon_end = 1 + #meta.icon,
		icon_hl = meta.hl,
		suffix_start = #text - #suffix,
		suffix_end = #text,
	}
end

function M.is_open()
	return active ~= nil and active.win ~= nil and vim.api.nvim_win_is_valid(active.win)
end

function M.close()
	local st = active
	if not st then
		return
	end
	active = nil
	pcall(vim.api.nvim_del_augroup_by_name, AUGROUP)
	if st.win and vim.api.nvim_win_is_valid(st.win) then
		pcall(vim.api.nvim_win_close, st.win, true)
	end
	if st.buf and vim.api.nvim_buf_is_valid(st.buf) then
		pcall(vim.api.nvim_buf_delete, st.buf, { force = true })
	end
	if st.prev_win and vim.api.nvim_win_is_valid(st.prev_win) then
		pcall(vim.api.nvim_set_current_win, st.prev_win)
	end
	if st.on_close then
		pcall(st.on_close)
	end
end

local function render(st)
	if not (st and st.buf and vim.api.nvim_buf_is_valid(st.buf)) then
		return
	end
	local lines = {}
	local rows = {}
	for _, item in ipairs(st.items) do
		local row = M.format_row(item, st.width)
		table.insert(lines, row.text)
		table.insert(rows, row)
	end
	vim.bo[st.buf].modifiable = true
	vim.api.nvim_buf_set_lines(st.buf, 0, -1, false, lines)
	vim.bo[st.buf].modifiable = false

	vim.api.nvim_buf_clear_namespace(st.buf, NS, 0, -1)
	for i, row in ipairs(rows) do
		local lnum = i - 1
		if i == st.index then
			vim.api.nvim_buf_set_extmark(st.buf, NS, lnum, 0, { line_hl_group = "EmakiccSubagentSelection", priority = 50 })
		end
		vim.api.nvim_buf_set_extmark(st.buf, NS, lnum, row.icon_start, { end_col = row.icon_end, hl_group = row.icon_hl, priority = 100 })
		vim.api.nvim_buf_set_extmark(st.buf, NS, lnum, row.suffix_start, { end_col = row.suffix_end, hl_group = "EmakiccSubagentDim", priority = 80 })
	end
	if st.win and vim.api.nvim_win_is_valid(st.win) and #st.items > 0 then
		pcall(vim.api.nvim_win_set_cursor, st.win, { st.index, 0 })
	end
end

function M.open(opts)
	opts = opts or {}
	local items = opts.items or {}
	if #items == 0 then
		return
	end
	M.close()
	ensure_highlights()

	local initial = #items
	if type(opts.initial_id) == "string" and opts.initial_id ~= "" then
		for i, item in ipairs(items) do
			if item.id == opts.initial_id then
				initial = i
				break
			end
		end
	end

	local cols = vim.o.columns
	local rows_total = vim.o.lines - vim.o.cmdheight
	local width = math.min(math.max(54, math.floor(cols * 0.65)), math.max(30, cols - 4))
	local height = math.min(math.max(3, #items), math.max(3, math.min(14, rows_total - 6)))
	local row = math.max(1, math.floor((rows_total - height) / 2) - 1)
	local col = math.max(0, math.floor((cols - width) / 2))

	local buf = vim.api.nvim_create_buf(false, true)
	vim.bo[buf].buftype = "nofile"
	vim.bo[buf].bufhidden = "wipe"
	vim.bo[buf].swapfile = false
	vim.bo[buf].filetype = "emakicc-subagent-picker"

	local prev_win = vim.api.nvim_get_current_win()
	local win = vim.api.nvim_open_win(buf, true, {
		relative = "editor",
		row = row,
		col = col,
		width = width,
		height = height,
		style = "minimal",
		border = "rounded",
		title = string.format(" サブエージェント (%d件) ", #items),
		title_pos = "center",
		footer = " j/k:移動  Enter:開く  q/Esc:閉じる ",
		footer_pos = "center",
		zindex = 60,
	})
	vim.api.nvim_set_option_value("winhighlight", "Normal:NormalFloat,FloatBorder:EmakiccSubagentBorder,FloatTitle:EmakiccSubagentTitle", { win = win, scope = "local" })
	vim.api.nvim_set_option_value("cursorline", false, { win = win, scope = "local" })
	vim.api.nvim_set_option_value("wrap", false, { win = win, scope = "local" })

	local st = {
		buf = buf,
		win = win,
		prev_win = prev_win,
		items = items,
		index = initial,
		width = width,
		on_select = opts.on_select,
		on_close = opts.on_close,
	}
	active = st
	render(st)

	local function move(delta)
		if not active then
			return
		end
		active.index = math.max(1, math.min(#active.items, active.index + delta))
		render(active)
	end

	local function map(lhs, fn)
		vim.keymap.set("n", lhs, fn, { buffer = buf, nowait = true, silent = true })
	end
	map("j", function() move(1) end)
	map("<Down>", function() move(1) end)
	map("<C-n>", function() move(1) end)
	map("k", function() move(-1) end)
	map("<Up>", function() move(-1) end)
	map("<C-p>", function() move(-1) end)
	map("gg", function()
		if active then
			active.index = 1
			render(active)
		end
	end)
	map("G", function()
		if active then
			active.index = #active.items
			render(active)
		end
	end)
	map("<CR>", function()
		if not active then
			return
		end
		local chosen = active.items[active.index]
		local cb = active.on_select
		M.close()
		if chosen and cb then
			cb(chosen)
		end
	end)
	map("q", M.close)
	map("<Esc>", M.close)

	local group = vim.api.nvim_create_augroup(AUGROUP, { clear = true })
	vim.api.nvim_create_autocmd("CursorMoved", {
		group = group,
		buffer = buf,
		callback = function()
			if not active or not vim.api.nvim_win_is_valid(active.win) then
				return
			end
			local cur = vim.api.nvim_win_get_cursor(active.win)[1]
			if cur >= 1 and cur <= #active.items and cur ~= active.index then
				active.index = cur
				render(active)
			end
		end,
	})
	vim.api.nvim_create_autocmd({ "WinClosed", "BufWipeout" }, {
		group = group,
		buffer = buf,
		callback = function()
			if active and active.buf == buf then
				M.close()
			end
		end,
	})
end

return M
