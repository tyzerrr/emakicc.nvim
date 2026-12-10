-- 過去のセッションを fzf 風のファジー検索と会話履歴プレビュー付きで選ぶフローティングピッカー。
-- 外部プラグインに頼らず、Neovim 標準のフローティングウィンドウと matchfuzzypos だけで動かす。
local M = {}

local NS = vim.api.nvim_create_namespace("emakicc_picker")
local AUGROUP = "EmakiccPicker"
-- Vim の fuzzy_match は 1024 文字を超えると位置情報が壊れるため、十分に短い上限で切る
local MAX_FUZZY_CHARS = 512
local PREVIEW_DEBOUNCE_MS = 30

local active = nil

local function ensure_highlights()
	local links = {
		EmakiccPickerBorder = "FloatBorder",
		EmakiccPickerTitle = "Title",
		EmakiccPickerPromptPrefix = "Special",
		EmakiccPickerSelection = "Visual",
		EmakiccPickerMatch = "Search",
		EmakiccPickerPreviewMatch = "Search",
		EmakiccPickerMeta = "Comment",
		EmakiccPickerSnippet = "Comment",
	}
	for name, target in pairs(links) do
		vim.api.nvim_set_hl(0, name, { link = target, default = true })
	end
end

local function collapse_ws(s)
	return (tostring(s or ""):gsub("[%z\1-\31]+", " "):gsub("%s+", " "):gsub("^%s+", ""):gsub("%s+$", ""))
end

local function clip_chars(s, max_chars)
	if vim.fn.strchars(s) <= max_chars then
		return s
	end
	return vim.fn.strcharpart(s, 0, max_chars)
end

-- 表示幅 max_cols 以内に収まるように切り詰める(全角文字の途中で切らない)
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

-- 0始まりの文字位置の配列から、byte 範囲 { {start_col, end_col}, ... } を作る
local function char_positions_to_byte_ranges(str, positions, max_chars)
	local ranges = {}
	local total_chars = vim.fn.strchars(str)
	local limit = max_chars and math.min(total_chars, max_chars) or total_chars
	for _, pos in ipairs(positions) do
		if type(pos) == "number" and pos >= 0 and pos < limit then
			local b0 = vim.fn.byteidx(str, pos)
			local b1 = vim.fn.byteidx(str, pos + 1)
			if b0 >= 0 and b1 > b0 then
				table.insert(ranges, { b0, b1 })
			end
		end
	end
	return ranges
end

local function fuzzy_match_one(str, token)
	if str == "" then
		return nil
	end
	local clipped = clip_chars(str, MAX_FUZZY_CHARS)
	local res = vim.fn.matchfuzzypos({ clipped }, token)
	if #res[1] == 0 then
		return nil
	end
	return {
		score = res[3][1] or 0,
		positions = res[2][1] or {},
	}
end

local function fuzzy_match_lines(lines, token)
	if not lines or #lines == 0 then
		return nil
	end
	local clipped = {}
	for i, line in ipairs(lines) do
		clipped[i] = clip_chars(tostring(line or ""), MAX_FUZZY_CHARS)
	end
	local res = vim.fn.matchfuzzypos(clipped, token)
	if #res[1] == 0 then
		return nil
	end
	return {
		line = res[1][1],
		score = res[3][1] or 0,
		positions = res[2][1] or {},
	}
end

-- 題名・ID・会話履歴(searchLines)を横断して fzf 風に絞り込み、関連度順に並べる。
-- スペース区切りで複数語を打ったときは AND 検索になり、題名と履歴本文をまたいで当てはまっても見つかる。
function M.filter(sessions, query)
	local trimmed = vim.trim(tostring(query or ""))
	if trimmed == "" then
		local out = {}
		for _, item in ipairs(sessions) do
			table.insert(out, {
				item = item,
				score = 0,
				title_positions = {},
				match_source = nil,
				snippet = nil,
			})
		end
		return out
	end

	local tokens = vim.split(trimmed, "%s+", { trimempty = true })
	local scored = {}

	for idx, item in ipairs(sessions) do
		local title = collapse_ws(item.title or "")
		local id = tostring(item.id or "")
		local history_lines = type(item.searchLines) == "table" and item.searchLines or {}

		local total_score = 0
		local matched_all = true
		local title_pos_set = {}
		local matched_title = false
		local matched_history = false
		local best_snippet = nil

		if id == trimmed then
			total_score = total_score + 100000
		end

		for _, token in ipairs(tokens) do
			local tm = fuzzy_match_one(title, token)
			local im = fuzzy_match_one(id, token)
			local hm = fuzzy_match_lines(history_lines, token)

			if not tm and not im and not hm then
				matched_all = false
				break
			end

			if tm then
				matched_title = true
				total_score = total_score + tm.score + 1000
				for _, p in ipairs(tm.positions) do
					title_pos_set[p] = true
				end
			elseif im then
				total_score = total_score + im.score + 500
			else
				matched_history = true
				total_score = total_score + hm.score
				best_snippet = best_snippet or hm.line
			end

			-- 題名にも当たったが、履歴本文にもより具体的な行があればスニペット候補に覚えておく
			if hm and not best_snippet and not tm then
				best_snippet = hm.line
			end
		end

		if matched_all then
			if #tokens > 1 then
				local full_tm = fuzzy_match_one(title, trimmed)
				if full_tm then
					total_score = total_score + 300
					title_pos_set = {}
					for _, p in ipairs(full_tm.positions) do
						title_pos_set[p] = true
					end
				end
			end

			local title_positions = {}
			for p in pairs(title_pos_set) do
				table.insert(title_positions, p)
			end
			table.sort(title_positions)

			local source = nil
			if matched_history and not matched_title then
				source = "history"
			elseif matched_history then
				source = "both"
			elseif matched_title then
				source = "title"
			else
				source = "id"
			end

			table.insert(scored, {
				item = item,
				score = total_score,
				order = idx,
				title_positions = title_positions,
				match_source = source,
				snippet = best_snippet,
			})
		end
	end

	table.sort(scored, function(a, b)
		if a.score ~= b.score then
			return a.score > b.score
		end
		return a.order < b.order
	end)

	return scored
end

-- Telescope 風の 3 ウィンドウ構成(入力・一覧・プレビュー)の配置を計算する。
-- 画面が狭いときは縦積みに切り替える。
function M.layout(columns, lines)
	local cols = math.max(30, columns or vim.o.columns)
	local rows = math.max(14, (lines or vim.o.lines) - (vim.o.cmdheight or 1))

	local total_w = math.max(28, math.min(math.floor(cols * 0.86), cols - 4))
	local total_h = math.max(12, math.min(math.floor(rows * 0.82), rows - 4))
	local start_col = math.max(0, math.floor((cols - total_w) / 2))
	local start_row = math.max(0, math.floor((rows - total_h) / 2))

	if total_w >= 76 then
		local gap = 1
		local left_outer = math.max(32, math.floor(total_w * 0.44))
		local right_outer = math.max(24, total_w - left_outer - gap)
		local right_col = start_col + left_outer + gap
		local prompt_outer_h = 3
		local results_outer_h = math.max(5, total_h - prompt_outer_h)

		return {
			wide = true,
			prompt = {
				row = start_row,
				col = start_col,
				width = left_outer - 2,
				height = 1,
			},
			results = {
				row = start_row + prompt_outer_h,
				col = start_col,
				width = left_outer - 2,
				height = math.max(3, results_outer_h - 2),
			},
			preview = {
				row = start_row,
				col = right_col,
				width = math.max(20, right_outer - 2),
				height = math.max(6, total_h - 2),
			},
		}
	end

	local prompt_outer_h = 3
	local rem_h = math.max(8, total_h - prompt_outer_h)
	local results_outer_h = math.max(4, math.floor(rem_h * 0.45))
	local preview_outer_h = math.max(4, rem_h - results_outer_h)
	return {
		wide = false,
		prompt = {
			row = start_row,
			col = start_col,
			width = total_w - 2,
			height = 1,
		},
		results = {
			row = start_row + prompt_outer_h,
			col = start_col,
			width = total_w - 2,
			height = math.max(2, results_outer_h - 2),
		},
		preview = {
			row = start_row + prompt_outer_h + results_outer_h,
			col = start_col,
			width = total_w - 2,
			height = math.max(2, preview_outer_h - 2),
		},
	}
end

local function format_meta(item)
	local prompts = tonumber(item.prompts) or 0
	local updated = tonumber(item.updatedAt) or 0
	local date_str = updated > 0 and os.date("%m/%d %H:%M", math.floor(updated / 1000)) or ""
	if date_str ~= "" then
		return string.format("(%d回 %s)", prompts, date_str)
	end
	return string.format("(%d回)", prompts)
end

-- プレビュー本文から検索語に一致する行と強調範囲を探す。
-- まず大文字小文字を無視した部分一致を探し、無ければ matchfuzzypos で最良の行へ寄せる。
function M.find_preview_matches(lines, query)
	local trimmed = vim.trim(tostring(query or ""))
	if trimmed == "" or not lines or #lines == 0 then
		return nil, {}
	end
	local tokens = vim.split(trimmed, "%s+", { trimempty = true })
	local lowered_tokens = vim.tbl_map(function(t)
		return vim.fn.tolower(t)
	end, tokens)

	local highlights = {}
	local first_line = nil
	local best_line = nil
	local best_hits = 0

	for lnum, line in ipairs(lines) do
		local low = vim.fn.tolower(line)
		local hits = 0
		for _, tok in ipairs(lowered_tokens) do
			if tok ~= "" then
				local init = 1
				local matched_tok = false
				while true do
					local s, e = low:find(tok, init, true)
					if not s then
						break
					end
					matched_tok = true
					local col = math.min(#line, s - 1)
					local end_col = math.min(#line, e)
					if end_col > col then
						table.insert(highlights, { line = lnum - 1, col = col, end_col = end_col })
					end
					init = e + 1
				end
				if matched_tok then
					hits = hits + 1
				end
			end
		end
		if hits > 0 then
			first_line = first_line or lnum
			if hits > best_hits then
				best_hits = hits
				best_line = lnum
			end
		end
	end

	if best_line then
		return best_line, highlights
	end

	-- 部分一致がなければ、最初の語に対してファジー一致する最良の行を返す
	local clipped = {}
	for i, line in ipairs(lines) do
		clipped[i] = clip_chars(line, MAX_FUZZY_CHARS)
	end
	local indexed = {}
	for i, line in ipairs(clipped) do
		indexed[i] = { line = line, lnum = i }
	end
	local res = vim.fn.matchfuzzypos(indexed, tokens[1], { key = "line" })
	if #res[1] > 0 then
		local top = res[1][1]
		local lnum = top.lnum
		local ranges = char_positions_to_byte_ranges(lines[lnum], res[2][1] or {})
		for _, r in ipairs(ranges) do
			table.insert(highlights, { line = lnum - 1, col = r[1], end_col = r[2] })
		end
		return lnum, highlights
	end
	return nil, {}
end

-- nvim_buf_set_lines は要素内の改行を拒否するため、改行を含む文字列を複数行へ展開する
local function sanitize_buf_lines(lines)
	local out = {}
	for _, line in ipairs(lines) do
		local s = tostring(line or ""):gsub("\r\n", "\n"):gsub("\r", "\n")
		if s:find("\n", 1, true) then
			for _, part in ipairs(vim.split(s, "\n", { plain = true })) do
				table.insert(out, part)
			end
		else
			table.insert(out, s)
		end
	end
	return out
end

-- プロバイダが履歴プレビューに対応していないときや読み込み失敗時に見せる案内
function M.fallback_preview(item, err)
	local lines = {
		"# " .. collapse_ws(item.title or "(無題)"),
		"",
		"- **ID**: `" .. collapse_ws(item.id or "") .. "`",
		"- **質問数**: " .. tostring(item.prompts or 0) .. "回",
	}
	if type(item.updatedAt) == "number" and item.updatedAt > 0 then
		table.insert(lines, "- **更新日時**: " .. os.date("%Y-%m-%d %H:%M", math.floor(item.updatedAt / 1000)))
	end
	if type(item.searchLines) == "table" and #item.searchLines > 0 then
		table.insert(lines, "")
		table.insert(lines, "## 抜粋")
		table.insert(lines, "")
		for i = 1, math.min(#item.searchLines, 20) do
			for _, part in ipairs(sanitize_buf_lines({ item.searchLines[i] })) do
				table.insert(lines, part)
			end
		end
	end
	if type(err) == "string" and err ~= "" then
		table.insert(lines, "")
		local err_lines = sanitize_buf_lines({ err })
		for i, part in ipairs(err_lines) do
			if i == 1 then
				table.insert(lines, "> プレビューを取得できませんでした: " .. part)
			else
				table.insert(lines, "> " .. part)
			end
		end
	end
	return lines
end

local function make_scratch_buf(filetype)
	local buf = vim.api.nvim_create_buf(false, true)
	vim.bo[buf].buftype = "nofile"
	vim.bo[buf].bufhidden = "wipe"
	vim.bo[buf].swapfile = false
	vim.bo[buf].buflisted = false
	if filetype then
		vim.bo[buf].filetype = filetype
	end
	return buf
end

local function configure_float_win(win, opts)
	local win_opts = {
		number = false,
		relativenumber = false,
		signcolumn = "no",
		foldcolumn = "0",
		spell = false,
		list = false,
		cursorline = opts.cursorline == true,
		wrap = opts.wrap == true,
		linebreak = opts.wrap == true,
		smoothscroll = opts.wrap == true,
		winhighlight = opts.winhighlight or "FloatBorder:EmakiccPickerBorder,FloatTitle:EmakiccPickerTitle",
	}
	if opts.statuscolumn then
		win_opts.statuscolumn = opts.statuscolumn
	end
	-- 他のウィンドウへ設定が漏れないよう、すべて対象フロートのローカルオプションとして設定する
	for name, value in pairs(win_opts) do
		vim.api.nvim_set_option_value(name, value, { win = win, scope = "local" })
	end
end

local function close_timer(t)
	if t then
		pcall(t.stop, t)
		pcall(t.close, t)
	end
end

function M.is_open()
	return active ~= nil and active.prompt_win ~= nil and vim.api.nvim_win_is_valid(active.prompt_win)
end

-- テスト・状態確認用。開いていなければ nil を返す。
function M.state()
	if not M.is_open() then
		return nil
	end
	local entry = active.filtered[active.selected]
	local preview_lines = {}
	local preview_top = 1
	local preview_skipcol = 0
	if active.preview_buf and vim.api.nvim_buf_is_valid(active.preview_buf) then
		preview_lines = vim.api.nvim_buf_get_lines(active.preview_buf, 0, -1, false)
	end
	if active.preview_win and vim.api.nvim_win_is_valid(active.preview_win) then
		local view = vim.api.nvim_win_call(active.preview_win, function()
			return vim.fn.winsaveview()
		end)
		preview_top = view.topline or 1
		preview_skipcol = view.skipcol or 0
	end
	return {
		open = true,
		query = active.query,
		count = #active.filtered,
		total = #active.sessions,
		selected = active.selected,
		selected_id = entry and entry.item.id or nil,
		selected_title = entry and entry.item.title or nil,
		match_source = entry and entry.match_source or nil,
		preview_lines = preview_lines,
		preview_top = preview_top,
		preview_skipcol = preview_skipcol,
		preview_loading = active.preview_loading == true,
	}
end

function M.close(cancelled)
	local p = active
	if not p then
		return
	end
	active = nil
	close_timer(p.debounce_timer)
	pcall(vim.api.nvim_del_augroup_by_name, AUGROUP)
	if vim.api.nvim_get_mode().mode:sub(1, 1) == "i" then
		vim.cmd("stopinsert")
	end
	for _, w in ipairs({ p.prompt_win, p.results_win, p.preview_win }) do
		if w and vim.api.nvim_win_is_valid(w) then
			pcall(vim.api.nvim_win_close, w, true)
		end
	end
	for _, b in ipairs({ p.prompt_buf, p.results_buf, p.preview_buf }) do
		if b and vim.api.nvim_buf_is_valid(b) then
			pcall(vim.api.nvim_buf_delete, b, { force = true })
		end
	end
	if cancelled then
		if p.origin_win and vim.api.nvim_win_is_valid(p.origin_win) then
			pcall(vim.api.nvim_set_current_win, p.origin_win)
			if p.origin_insert then
				vim.schedule(function()
					if p.origin_win and vim.api.nvim_win_is_valid(p.origin_win) and vim.api.nvim_get_current_win() == p.origin_win then
						vim.cmd("startinsert!")
					end
				end)
			end
		end
		if p.on_cancel then
			p.on_cancel()
		end
	end
end

function M.open(opts)
	if active then
		M.close(false)
	end
	ensure_highlights()

	local sessions = opts.sessions or {}
	local initial_query = collapse_ws(opts.initial_query or "")
	local origin_win = vim.api.nvim_get_current_win()
	local origin_insert = vim.api.nvim_get_mode().mode:sub(1, 1) == "i"
	local layout = M.layout(vim.o.columns, vim.o.lines)

	local prompt_buf = make_scratch_buf("emakicc_picker_prompt")
	local results_buf = make_scratch_buf("emakicc_picker_results")
	local preview_buf = make_scratch_buf("markdown")
	vim.bo[results_buf].modifiable = false
	vim.bo[preview_buf].modifiable = false

	local provider_suffix = (opts.provider and opts.provider ~= "") and (" (" .. opts.provider .. ")") or ""
	local prompt_title = " Resume Session" .. provider_suffix .. " "
	local footer_hint = " <C-n/p> 移動  <C-u/d> プレビュー  <CR> 再開  <Esc> 閉じる "

	local results_win = vim.api.nvim_open_win(results_buf, false, {
		relative = "editor",
		row = layout.results.row,
		col = layout.results.col,
		width = layout.results.width,
		height = layout.results.height,
		border = "rounded",
		style = "minimal",
		title = " Results ",
		title_pos = "left",
		zindex = 60,
	})
	local preview_win = vim.api.nvim_open_win(preview_buf, false, {
		relative = "editor",
		row = layout.preview.row,
		col = layout.preview.col,
		width = layout.preview.width,
		height = layout.preview.height,
		border = "rounded",
		style = "minimal",
		title = " Preview ",
		title_pos = "left",
		footer = footer_hint,
		footer_pos = "right",
		zindex = 60,
	})
	local prompt_win = vim.api.nvim_open_win(prompt_buf, true, {
		relative = "editor",
		row = layout.prompt.row,
		col = layout.prompt.col,
		width = layout.prompt.width,
		height = layout.prompt.height,
		border = "rounded",
		style = "minimal",
		title = prompt_title,
		title_pos = "left",
		zindex = 60,
	})

	configure_float_win(prompt_win, {
		wrap = false,
		cursorline = false,
		statuscolumn = "%#EmakiccPickerPromptPrefix#> ",
	})
	configure_float_win(results_win, {
		wrap = false,
		cursorline = true,
		winhighlight = "FloatBorder:EmakiccPickerBorder,FloatTitle:EmakiccPickerTitle,CursorLine:EmakiccPickerSelection",
	})
	configure_float_win(preview_win, {
		wrap = true,
		cursorline = false,
	})

	local p = {
		sessions = sessions,
		filtered = {},
		query = initial_query,
		selected = 1,
		prompt_buf = prompt_buf,
		results_buf = results_buf,
		preview_buf = preview_buf,
		prompt_win = prompt_win,
		results_win = results_win,
		preview_win = preview_win,
		origin_win = origin_win,
		origin_insert = origin_insert,
		fetch_preview = opts.fetch_preview,
		on_select = opts.on_select,
		on_cancel = opts.on_cancel,
		preview_cache = {},
		preview_seq = 0,
		preview_loading = false,
		rendering = false,
		debounce_timer = nil,
		layout = layout,
	}
	active = p

	local function set_preview_content(item, lines, loading)
		if active ~= p or not vim.api.nvim_buf_is_valid(p.preview_buf) or not vim.api.nvim_win_is_valid(p.preview_win) then
			return
		end
		p.preview_loading = loading == true
		local title = item and (" " .. truncate_width(collapse_ws(item.title or ""), math.max(12, p.layout.preview.width - 14)) .. " ") or " Preview "
		pcall(vim.api.nvim_win_set_config, p.preview_win, { title = title, title_pos = "left" })

		local raw_display = (lines and #lines > 0) and lines or { "(履歴がありません)" }
		local display = sanitize_buf_lines(raw_display)
		vim.bo[p.preview_buf].modifiable = true
		vim.api.nvim_buf_set_lines(p.preview_buf, 0, -1, false, display)
		vim.bo[p.preview_buf].modifiable = false
		vim.api.nvim_buf_clear_namespace(p.preview_buf, NS, 0, -1)

		local match_line, hl_ranges = M.find_preview_matches(display, p.query)
		for _, r in ipairs(hl_ranges) do
			pcall(vim.api.nvim_buf_set_extmark, p.preview_buf, NS, r.line, r.col, {
				end_col = r.end_col,
				hl_group = "EmakiccPickerPreviewMatch",
			})
		end

		local target_line = match_line or 1
		target_line = math.max(1, math.min(target_line, #display))
		pcall(vim.api.nvim_win_set_cursor, p.preview_win, { target_line, 0 })
		if match_line then
			vim.api.nvim_win_call(p.preview_win, function()
				vim.cmd("normal! zz")
			end)
		else
			vim.api.nvim_win_call(p.preview_win, function()
				vim.fn.winrestview({ topline = 1, lnum = 1, skipcol = 0 })
			end)
		end
	end

	local function update_preview()
		if active ~= p then
			return
		end
		close_timer(p.debounce_timer)
		p.debounce_timer = nil
		p.preview_seq = p.preview_seq + 1
		local seq = p.preview_seq

		local entry = p.filtered[p.selected]
		if not entry then
			set_preview_content(nil, { "一致するセッションがありません。" }, false)
			return
		end

		local item = entry.item
		local cached = p.preview_cache[item.id]
		if cached then
			set_preview_content(item, cached, false)
			return
		end

		if not p.fetch_preview then
			local fallback = M.fallback_preview(item)
			p.preview_cache[item.id] = fallback
			set_preview_content(item, fallback, false)
			return
		end

		local placeholder = M.fallback_preview(item)
		table.insert(placeholder, "")
		table.insert(placeholder, "_履歴を読み込み中…_")
		set_preview_content(item, placeholder, true)

		local timer = vim.uv.new_timer()
		p.debounce_timer = timer
		timer:start(PREVIEW_DEBOUNCE_MS, 0, vim.schedule_wrap(function()
			close_timer(timer)
			if p.debounce_timer == timer then
				p.debounce_timer = nil
			end
			if active ~= p or p.preview_seq ~= seq then
				return
			end
			p.fetch_preview(item, function(lines, err)
				if active ~= p then
					return
				end
				local has_err = type(err) == "string" and err ~= ""
				local resolved = (type(lines) == "table" and #lines > 0) and lines or M.fallback_preview(item, err)
				-- 一時的な取得失敗をキャッシュすると再試行できなくなり、古い失敗で新しい成功結果も上書きしてしまう
				if not has_err then
					p.preview_cache[item.id] = resolved
				end
				if p.preview_seq == seq then
					set_preview_content(item, resolved, false)
				end
			end)
		end))
	end

	local function render_results()
		if active ~= p or not vim.api.nvim_buf_is_valid(p.results_buf) or not vim.api.nvim_win_is_valid(p.results_win) then
			return
		end
		local count_title = string.format(" Results (%d/%d) ", #p.filtered, #p.sessions)
		pcall(vim.api.nvim_win_set_config, p.results_win, { title = count_title, title_pos = "left" })

		local width = p.layout.results.width
		local lines = {}
		local marks = {}

		if #p.filtered == 0 then
			lines = { "  (一致するセッションがありません)" }
		else
			for i, entry in ipairs(p.filtered) do
				local prefix = (i == p.selected) and "> " or "  "
				local meta = format_meta(entry.item)
				local meta_w = vim.fn.strdisplaywidth(meta)
				local raw_title = collapse_ws(entry.item.title or "(無題)")
				local has_history_hit = (entry.match_source == "history" or entry.match_source == "both") and entry.snippet
				local badge = has_history_hit and "[履歴] " or ""
				local badge_w = vim.fn.strdisplaywidth(badge)
				local title_budget = math.max(8, width - 2 - meta_w - 2 - badge_w)
				local shown_title = truncate_width(raw_title, title_budget)
				local shown_chars = vim.fn.strchars(shown_title)
				if shown_title ~= raw_title then
					shown_chars = math.max(0, shown_chars - 1)
				end

				local line_text = prefix .. badge .. shown_title
				table.insert(lines, line_text)

				local title_byte_offset = #prefix + #badge
				local ranges = char_positions_to_byte_ranges(raw_title, entry.title_positions, shown_chars)
				table.insert(marks, {
					row = i - 1,
					meta = meta,
					badge_end = #badge > 0 and (#prefix + #badge) or nil,
					badge_start = #badge > 0 and #prefix or nil,
					title_offset = title_byte_offset,
					ranges = ranges,
				})
			end
		end

		p.rendering = true
		vim.bo[p.results_buf].modifiable = true
		vim.api.nvim_buf_set_lines(p.results_buf, 0, -1, false, lines)
		vim.bo[p.results_buf].modifiable = false
		vim.api.nvim_buf_clear_namespace(p.results_buf, NS, 0, -1)

		for _, m in ipairs(marks) do
			if m.badge_start and m.badge_end then
				pcall(vim.api.nvim_buf_set_extmark, p.results_buf, NS, m.row, m.badge_start, {
					end_col = m.badge_end,
					hl_group = "EmakiccPickerSnippet",
				})
			end
			for _, r in ipairs(m.ranges) do
				pcall(vim.api.nvim_buf_set_extmark, p.results_buf, NS, m.row, m.title_offset + r[1], {
					end_col = m.title_offset + r[2],
					hl_group = "EmakiccPickerMatch",
				})
			end
			pcall(vim.api.nvim_buf_set_extmark, p.results_buf, NS, m.row, 0, {
				virt_text = { { " " .. m.meta, "EmakiccPickerMeta" } },
				virt_text_pos = "right_align",
			})
		end

		local cur_line = math.max(1, math.min(p.selected, #lines))
		pcall(vim.api.nvim_win_set_cursor, p.results_win, { cur_line, 0 })
		p.rendering = false
	end

	local function read_prompt_line()
		if not vim.api.nvim_buf_is_valid(p.prompt_buf) then
			return ""
		end
		local lines = vim.api.nvim_buf_get_lines(p.prompt_buf, 0, -1, false)
		if #lines > 1 then
			local single = collapse_ws(table.concat(lines, " "))
			vim.api.nvim_buf_set_lines(p.prompt_buf, 0, -1, false, { single })
			if vim.api.nvim_win_is_valid(p.prompt_win) then
				pcall(vim.api.nvim_win_set_cursor, p.prompt_win, { 1, #single })
			end
			return single
		end
		return lines[1] or ""
	end

	local function refresh(new_query)
		if active ~= p then
			return
		end
		p.query = new_query
		p.filtered = M.filter(p.sessions, p.query)
		-- 検索語が変わったら、いちばん関連度の高い先頭候補を選ぶ(fzf / Telescope と同じ)
		p.selected = 1
		render_results()
		update_preview()
	end

	-- 高速な連続入力では TextChangedI が発火する前に <CR> 等が来ることがあるため、操作前に最新の検索語を同期する
	local function sync_prompt()
		if active ~= p then
			return
		end
		local cur_query = read_prompt_line()
		if cur_query ~= p.query then
			refresh(cur_query)
		end
	end

	local function move(delta)
		sync_prompt()
		if active ~= p or #p.filtered == 0 then
			return
		end
		local next_idx = ((p.selected - 1 + delta) % #p.filtered) + 1
		if next_idx ~= p.selected then
			p.selected = next_idx
			render_results()
			update_preview()
		end
	end

	local function jump(idx)
		if active ~= p or #p.filtered == 0 then
			return
		end
		local clamped = math.max(1, math.min(idx, #p.filtered))
		if clamped ~= p.selected then
			p.selected = clamped
			render_results()
			update_preview()
		end
	end

	local function scroll_preview(direction)
		if active ~= p or not vim.api.nvim_win_is_valid(p.preview_win) then
			return
		end
		local h = vim.api.nvim_win_get_height(p.preview_win)
		local step = math.max(3, math.floor(h / 2))
		-- wrap + smoothscroll 下で長い 1 段落も表示行単位でスクロールできるよう <C-e>/<C-y> を使う
		local key = direction > 0 and vim.keycode("<C-e>") or vim.keycode("<C-y>")
		vim.api.nvim_win_call(p.preview_win, function()
			vim.cmd("normal! " .. step .. key)
		end)
	end

	local function confirm()
		sync_prompt()
		if active ~= p then
			return
		end
		local entry = p.filtered[p.selected]
		if not entry then
			return
		end
		local chosen = entry.item
		local on_select = p.on_select
		M.close(false)
		if on_select then
			-- 挿入モードのキー割り当て内で stopinsert した直後に startinsert! しても打ち消されるため、次ティックで実行する
			vim.schedule(function()
				on_select(chosen)
			end)
		end
	end

	local function cancel()
		M.close(true)
	end

	-- 初期クエリを入れてカーソルを末尾へ置く
	if initial_query ~= "" then
		vim.api.nvim_buf_set_lines(prompt_buf, 0, -1, false, { initial_query })
		pcall(vim.api.nvim_win_set_cursor, prompt_win, { 1, #initial_query })
	end

	local map_opts = { silent = true, nowait = true }
	local function bind(buf, modes, lhs, rhs)
		vim.keymap.set(modes, lhs, rhs, vim.tbl_extend("force", map_opts, { buffer = buf }))
	end

	for _, buf in ipairs({ prompt_buf, results_buf, preview_buf }) do
		bind(buf, { "i", "n" }, "<CR>", confirm)
		bind(buf, { "i", "n" }, "<Esc>", cancel)
		bind(buf, { "i", "n" }, "<C-c>", cancel)
		bind(buf, { "i", "n" }, "<C-n>", function() move(1) end)
		bind(buf, { "i", "n" }, "<C-p>", function() move(-1) end)
		bind(buf, { "i", "n" }, "<Down>", function() move(1) end)
		bind(buf, { "i", "n" }, "<Up>", function() move(-1) end)
		bind(buf, { "i", "n" }, "<Tab>", function() move(1) end)
		bind(buf, { "i", "n" }, "<S-Tab>", function() move(-1) end)
		bind(buf, { "i", "n" }, "<C-d>", function() scroll_preview(1) end)
		bind(buf, { "i", "n" }, "<C-u>", function() scroll_preview(-1) end)
		bind(buf, { "i", "n" }, "<PageDown>", function() scroll_preview(1) end)
		bind(buf, { "i", "n" }, "<PageUp>", function() scroll_preview(-1) end)
		bind(buf, "n", "q", cancel)
		bind(buf, "n", "j", function() move(1) end)
		bind(buf, "n", "k", function() move(-1) end)
		bind(buf, "n", "gg", function() jump(1) end)
		bind(buf, "n", "G", function() jump(#p.filtered) end)
	end
	bind(results_buf, { "i", "n" }, "<2-LeftMouse>", function()
		local pos = vim.fn.getmousepos()
		if pos.winid == p.results_win and pos.line >= 1 and pos.line <= #p.filtered then
			jump(pos.line)
			confirm()
		end
	end)

	local group = vim.api.nvim_create_augroup(AUGROUP, { clear = true })
	vim.api.nvim_create_autocmd({ "TextChangedI", "TextChanged" }, {
		group = group,
		buffer = prompt_buf,
		callback = function()
			sync_prompt()
		end,
	})
	-- 結果行をクリックしてカーソルが移ったときも、選択状態とプレビューと確定対象をそろえる
	vim.api.nvim_create_autocmd("CursorMoved", {
		group = group,
		buffer = results_buf,
		callback = function()
			if active ~= p or p.rendering or not vim.api.nvim_win_is_valid(p.results_win) then
				return
			end
			local row = vim.api.nvim_win_get_cursor(p.results_win)[1]
			if row >= 1 and row <= #p.filtered and row ~= p.selected then
				jump(row)
			end
		end,
	})
	vim.api.nvim_create_autocmd("VimResized", {
		group = group,
		callback = function()
			if active ~= p then
				return
			end
			p.layout = M.layout(vim.o.columns, vim.o.lines)
			for name, win in pairs({ prompt = p.prompt_win, results = p.results_win, preview = p.preview_win }) do
				if win and vim.api.nvim_win_is_valid(win) then
					local g = p.layout[name]
					pcall(vim.api.nvim_win_set_config, win, {
						relative = "editor",
						row = g.row,
						col = g.col,
						width = g.width,
						height = g.height,
					})
				end
			end
			render_results()
		end,
	})
	vim.api.nvim_create_autocmd("WinClosed", {
		group = group,
		callback = function(ev)
			if active ~= p then
				return
			end
			local closed = tonumber(ev.match)
			if closed == p.prompt_win or closed == p.results_win or closed == p.preview_win then
				vim.schedule(function()
					if active == p then
						M.close(true)
					end
				end)
			end
		end,
	})

	refresh(initial_query)
	vim.cmd("startinsert!")
end

return M
