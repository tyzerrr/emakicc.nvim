-- MCP サーバーの一覧と認証ステータスを表示し、未認証サーバーを Vim キー操作で選んで
-- システムブラウザから OAuth 認証を完了させるフローティングピッカー。
local M = {}

local NS = vim.api.nvim_create_namespace("emakicc_mcp_picker")
local AUGROUP = "EmakiccMcpPicker"
local DEFAULT_POLL_MS = 4000
local AUTH_POLL_LIMIT_MS = 120000

local active = nil

local STATUS_ORDER = {
	["needs-auth"] = 1,
	failed = 2,
	pending = 3,
	connected = 4,
	disabled = 5,
	unknown = 6,
}

local function ensure_highlights()
	local links = {
		EmakiccMcpBorder = "FloatBorder",
		EmakiccMcpTitle = "Title",
		EmakiccMcpSelection = "Visual",
		EmakiccMcpOk = "DiagnosticOk",
		EmakiccMcpWarn = "DiagnosticWarn",
		EmakiccMcpInfo = "DiagnosticInfo",
		EmakiccMcpError = "DiagnosticError",
		EmakiccMcpAuth = "Special",
		EmakiccMcpDim = "Comment",
	}
	for name, target in pairs(links) do
		vim.api.nvim_set_hl(0, name, { link = target, default = true })
	end
end

local function collapse_ws(s)
	return (tostring(s or ""):gsub("[%z\1-\31]+", " "):gsub("%s+", " "):gsub("^%s+", ""):gsub("%s+$", ""))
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

function M.status_meta(status, auth_state)
	if auth_state and auth_state.fetching then
		return { icon = "…", label = "準備中", hl = "EmakiccMcpAuth", needs_auth = true }
	end
	if auth_state and auth_state.waiting then
		return { icon = "⏳", label = "認証待ち", hl = "EmakiccMcpAuth", needs_auth = true }
	end
	if status == "needs-auth" then
		return { icon = "●", label = "未認証", hl = "EmakiccMcpWarn", needs_auth = true }
	elseif status == "connected" then
		return { icon = "✓", label = "接続済み", hl = "EmakiccMcpOk", needs_auth = false }
	elseif status == "pending" then
		return { icon = "◌", label = "接続中", hl = "EmakiccMcpInfo", needs_auth = false }
	elseif status == "failed" then
		return { icon = "✗", label = "エラー", hl = "EmakiccMcpError", needs_auth = false }
	elseif status == "disabled" then
		return { icon = "○", label = "無効", hl = "EmakiccMcpDim", needs_auth = false }
	end
	return { icon = "?", label = "不明", hl = "EmakiccMcpDim", needs_auth = false }
end

-- 未認証・エラーを先頭に寄せ、すぐ選んで認証できるようにする
function M.sort_servers(servers)
	local copy = {}
	for i, s in ipairs(servers or {}) do
		copy[i] = s
	end
	table.sort(copy, function(a, b)
		local pa = STATUS_ORDER[a.status or "unknown"] or 99
		local pb = STATUS_ORDER[b.status or "unknown"] or 99
		if pa ~= pb then
			return pa < pb
		end
		return tostring(a.name or ""):lower() < tostring(b.name or ""):lower()
	end)
	return copy
end

-- システムブラウザへ渡す URL は http / https のみ許可する
function M.is_safe_auth_url(url)
	if type(url) ~= "string" then
		return false
	end
	if url:find("[%z\1-\31%s]") then
		return false
	end
	return url:match("^https?://[^%s]+$") ~= nil
end

function M.layout(columns, lines)
	local cols = math.max(40, columns or vim.o.columns)
	local rows = math.max(16, (lines or vim.o.lines) - (vim.o.cmdheight or 1))

	local total_w = math.max(44, math.min(math.floor(cols * 0.72), 96, cols - 4))
	local total_h = math.max(14, math.min(math.floor(rows * 0.72), 28, rows - 4))
	local start_col = math.max(0, math.floor((cols - total_w) / 2))
	local start_row = math.max(0, math.floor((rows - total_h) / 2))

	local detail_outer_h = math.min(8, math.max(6, math.floor(total_h * 0.34)))
	local list_outer_h = math.max(6, total_h - detail_outer_h)

	return {
		list = {
			row = start_row,
			col = start_col,
			width = total_w - 2,
			height = math.max(4, list_outer_h - 2),
		},
		detail = {
			row = start_row + list_outer_h,
			col = start_col,
			width = total_w - 2,
			height = math.max(4, detail_outer_h - 2),
		},
	}
end

function M.detail_lines(server, auth_state, message)
	local lines = {}
	if not server then
		if message and message ~= "" then
			for _, part in ipairs(sanitize_buf_lines({ message })) do
				table.insert(lines, part)
			end
		else
			table.insert(lines, "設定されている MCP サーバーはありません。")
		end
		return lines
	end

	local meta = M.status_meta(server.status, auth_state)
	table.insert(lines, string.format("%s  [%s %s]", collapse_ws(server.name), meta.icon, meta.label))

	local specs = {}
	if type(server.transport) == "string" and server.transport ~= "" then
		table.insert(specs, "transport: " .. server.transport)
	end
	if type(server.scope) == "string" and server.scope ~= "" then
		table.insert(specs, "scope: " .. server.scope)
	end
	if type(server.toolsCount) == "number" then
		table.insert(specs, string.format("tools: %d", server.toolsCount))
	end
	if #specs > 0 then
		table.insert(lines, table.concat(specs, "  |  "))
	end
	if type(server.url) == "string" and server.url ~= "" then
		table.insert(lines, "URL: " .. collapse_ws(server.url))
	end
	if type(server.error) == "string" and server.error ~= "" then
		for i, part in ipairs(sanitize_buf_lines({ server.error })) do
			table.insert(lines, (i == 1 and "エラー: " or "  ") .. part)
		end
	end

	if auth_state and auth_state.fetching then
		table.insert(lines, "認証 URL を取得しています…")
	elseif auth_state and auth_state.waiting then
		table.insert(lines, "システムブラウザで認証を完了してください（戻ると自動更新 / r で手動更新 / y で URL コピー）")
		if auth_state.auth_url then
			table.insert(lines, "認証 URL: " .. collapse_ws(auth_state.auth_url))
		end
	elseif auth_state and auth_state.error then
		for i, part in ipairs(sanitize_buf_lines({ auth_state.error })) do
			table.insert(lines, (i == 1 and "認証エラー: " or "  ") .. part)
		end
	elseif server.status == "needs-auth" then
		table.insert(lines, "Enter または a でシステムブラウザを開いて認証します")
	elseif server.status == "connected" then
		table.insert(lines, "接続済みです（R: 再接続 / a: 再認証 / r: 一覧を更新）")
	elseif server.status == "failed" then
		table.insert(lines, "接続に失敗しました（R: 再接続 / a: 認証を試す）")
	elseif server.status == "disabled" then
		table.insert(lines, "このサーバーは無効になっています")
	end

	if type(message) == "string" and message ~= "" then
		for _, part in ipairs(sanitize_buf_lines({ message })) do
			table.insert(lines, part)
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
	vim.bo[buf].modifiable = false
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
		winhighlight = opts.winhighlight or "FloatBorder:EmakiccMcpBorder,FloatTitle:EmakiccMcpTitle",
	}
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

local function default_open_url(url)
	local ok, cmd_or_err, open_err = pcall(vim.ui.open, url)
	if not ok then
		return false, tostring(cmd_or_err)
	end
	if cmd_or_err == nil and open_err then
		return false, tostring(open_err)
	end
	return true, nil
end

function M.is_open()
	return active ~= nil and active.list_win ~= nil and vim.api.nvim_win_is_valid(active.list_win)
end

-- テスト・状態確認用。開いていなければ nil を返す。
function M.state()
	if not M.is_open() then
		return nil
	end
	local cur = active.servers[active.selected]
	local waiting = {}
	for name, st in pairs(active.auth_states) do
		if st.waiting then
			table.insert(waiting, name)
		end
	end
	table.sort(waiting)
	return {
		open = true,
		loading = active.loading == true,
		count = #active.servers,
		selected = active.selected,
		selected_name = cur and cur.name or nil,
		selected_status = cur and cur.status or nil,
		servers = active.servers,
		auth_waiting = waiting,
		last_auth_url = active.last_auth_url,
		message = active.message,
		error = active.error,
	}
end

function M.close(restore_focus)
	local p = active
	if not p then
		return
	end
	active = nil
	close_timer(p.poll_timer)
	pcall(vim.api.nvim_del_augroup_by_name, AUGROUP)
	for _, w in ipairs({ p.list_win, p.detail_win }) do
		if w and vim.api.nvim_win_is_valid(w) then
			pcall(vim.api.nvim_win_close, w, true)
		end
	end
	for _, b in ipairs({ p.list_buf, p.detail_buf }) do
		if b and vim.api.nvim_buf_is_valid(b) then
			pcall(vim.api.nvim_buf_delete, b, { force = true })
		end
	end
	if restore_focus ~= false and p.origin_win and vim.api.nvim_win_is_valid(p.origin_win) then
		pcall(vim.api.nvim_set_current_win, p.origin_win)
		if p.origin_insert then
			vim.schedule(function()
				if p.origin_win and vim.api.nvim_win_is_valid(p.origin_win) and vim.api.nvim_get_current_win() == p.origin_win then
					vim.cmd("startinsert!")
				end
			end)
		end
	end
end

-- ホストから OAuth 完了通知(Codex 等)が届いたときに呼ばれる
function M.on_auth_completed(tab_id, name, success, err)
	local p = active
	if not p or type(name) ~= "string" then
		return
	end
	if p.tab_id and tab_id and p.tab_id ~= tab_id then
		return
	end
	if success then
		p.auth_states[name] = nil
		p.message = "MCP 「" .. name .. "」の認証が完了しました"
		vim.notify(p.message, vim.log.levels.INFO)
		if p.reconnect then
			p.reconnect(name, function()
				if active == p then
					p.refresh(true)
				end
			end)
		else
			p.refresh(true)
		end
	else
		p.auth_states[name] = { error = (type(err) == "string" and err ~= "") and err or "認証に失敗しました" }
		p.render()
	end
end

function M.open(opts)
	if active then
		M.close(false)
	end
	ensure_highlights()

	local origin_win = vim.api.nvim_get_current_win()
	local origin_insert = vim.api.nvim_get_mode().mode:sub(1, 1) == "i"
	if origin_insert then
		vim.cmd("stopinsert")
	end

	local layout = M.layout(vim.o.columns, vim.o.lines)
	local list_buf = make_scratch_buf("emakicc_mcp_list")
	local detail_buf = make_scratch_buf("emakicc_mcp_detail")

	local provider_suffix = (opts.provider and opts.provider ~= "") and (" (" .. opts.provider .. ")") or ""
	local list_title = " MCP Servers" .. provider_suffix .. " "
	local footer_hint = " j/k 移動  <CR>/a 認証  R 再接続  r 更新  y URLコピー  q/<Esc> 閉じる "

	local detail_win = vim.api.nvim_open_win(detail_buf, false, {
		relative = "editor",
		row = layout.detail.row,
		col = layout.detail.col,
		width = layout.detail.width,
		height = layout.detail.height,
		border = "rounded",
		style = "minimal",
		title = " Details ",
		title_pos = "left",
		footer = footer_hint,
		footer_pos = "right",
		zindex = 60,
	})
	local list_win = vim.api.nvim_open_win(list_buf, true, {
		relative = "editor",
		row = layout.list.row,
		col = layout.list.col,
		width = layout.list.width,
		height = layout.list.height,
		border = "rounded",
		style = "minimal",
		title = list_title,
		title_pos = "left",
		zindex = 60,
	})

	configure_float_win(list_win, {
		wrap = false,
		cursorline = true,
		winhighlight = "FloatBorder:EmakiccMcpBorder,FloatTitle:EmakiccMcpTitle,CursorLine:EmakiccMcpSelection",
	})
	configure_float_win(detail_win, {
		wrap = true,
		cursorline = false,
	})

	local p = {
		tab_id = opts.tab_id,
		provider = opts.provider,
		fetch_list = opts.fetch_list,
		authenticate = opts.authenticate,
		reconnect = opts.reconnect,
		open_url = opts.open_url or default_open_url,
		poll_interval_ms = opts.poll_interval_ms or DEFAULT_POLL_MS,
		list_buf = list_buf,
		detail_buf = detail_buf,
		list_win = list_win,
		detail_win = detail_win,
		origin_win = origin_win,
		origin_insert = origin_insert,
		layout = layout,
		servers = {},
		selected = 1,
		loading = true,
		error = nil,
		message = nil,
		last_auth_url = nil,
		auth_states = {},
		list_seq = 0,
		rendering = false,
		checking_auth = false,
		poll_timer = nil,
	}
	active = p

	local function has_waiting_auth()
		for _, st in pairs(p.auth_states) do
			if st.waiting then
				return true
			end
		end
		return false
	end

	local function stop_poll()
		close_timer(p.poll_timer)
		p.poll_timer = nil
	end

	local function render()
		if active ~= p or not vim.api.nvim_buf_is_valid(p.list_buf) or not vim.api.nvim_win_is_valid(p.list_win) then
			return
		end

		local needs_auth_count = 0
		for _, s in ipairs(p.servers) do
			if s.status == "needs-auth" then
				needs_auth_count = needs_auth_count + 1
			end
		end
		local title = p.loading
			and (" MCP Servers" .. provider_suffix .. " (読み込み中…) ")
			or (needs_auth_count > 0
				and string.format(" MCP Servers%s (%d件 / 未認証 %d) ", provider_suffix, #p.servers, needs_auth_count)
				or string.format(" MCP Servers%s (%d件) ", provider_suffix, #p.servers))
		pcall(vim.api.nvim_win_set_config, p.list_win, { title = title, title_pos = "left" })

		local width = p.layout.list.width
		local lines = {}
		local marks = {}

		if p.loading and #p.servers == 0 then
			lines = { "  MCP サーバーの一覧を取得しています…" }
		elseif p.error and #p.servers == 0 then
			lines = { "  (MCP サーバーの一覧を取得できませんでした)" }
		elseif #p.servers == 0 then
			lines = { "  (設定されている MCP サーバーはありません)" }
		else
			for i, s in ipairs(p.servers) do
				local prefix = (i == p.selected) and "> " or "  "
				local meta = M.status_meta(s.status, p.auth_states[s.name])
				local badge = string.format("[%s %s] ", meta.icon, meta.label)
				local right = ""
				if type(s.toolsCount) == "number" and s.toolsCount > 0 then
					right = string.format("%d tools", s.toolsCount)
				elseif type(s.transport) == "string" and s.transport ~= "" then
					right = s.transport
				end
				local right_w = right ~= "" and (vim.fn.strdisplaywidth(right) + 2) or 0
				local budget = math.max(10, width - 2 - vim.fn.strdisplaywidth(badge) - right_w)
				local name_shown = truncate_width(collapse_ws(s.name), budget)
				table.insert(lines, prefix .. badge .. name_shown)
				table.insert(marks, {
					row = i - 1,
					badge_start = #prefix,
					badge_end = #prefix + #badge,
					hl = meta.hl,
					right = right,
				})
			end
		end

		p.rendering = true
		vim.bo[p.list_buf].modifiable = true
		vim.api.nvim_buf_set_lines(p.list_buf, 0, -1, false, sanitize_buf_lines(lines))
		vim.bo[p.list_buf].modifiable = false
		vim.api.nvim_buf_clear_namespace(p.list_buf, NS, 0, -1)

		for _, m in ipairs(marks) do
			pcall(vim.api.nvim_buf_set_extmark, p.list_buf, NS, m.row, m.badge_start, {
				end_col = m.badge_end,
				hl_group = m.hl,
			})
			if m.right ~= "" then
				pcall(vim.api.nvim_buf_set_extmark, p.list_buf, NS, m.row, 0, {
					virt_text = { { " " .. m.right, "EmakiccMcpDim" } },
					virt_text_pos = "right_align",
				})
			end
		end

		local cur_line = math.max(1, math.min(p.selected, #lines))
		pcall(vim.api.nvim_win_set_cursor, p.list_win, { cur_line, 0 })
		p.rendering = false

		if vim.api.nvim_buf_is_valid(p.detail_buf) then
			local selected_server = p.servers[p.selected]
			local detail_msg = p.error or p.message
			local detail = M.detail_lines(selected_server, selected_server and p.auth_states[selected_server.name] or nil, detail_msg)
			vim.bo[p.detail_buf].modifiable = true
			vim.api.nvim_buf_set_lines(p.detail_buf, 0, -1, false, sanitize_buf_lines(detail))
			vim.bo[p.detail_buf].modifiable = false
		end
	end
	p.render = render

	local function refresh(preserve_message)
		if active ~= p or not p.fetch_list then
			return
		end
		p.loading = true
		p.error = nil
		if not preserve_message then
			p.message = nil
		end
		p.list_seq = p.list_seq + 1
		local seq = p.list_seq
		render()

		local prev_name = p.servers[p.selected] and p.servers[p.selected].name or nil
		p.fetch_list(function(res, err)
			if active ~= p or p.list_seq ~= seq then
				return
			end
			p.loading = false
			if type(err) == "string" and err ~= "" then
				p.error = err
				render()
				return
			end
			local raw_servers = (type(res) == "table" and type(res.servers) == "table") and res.servers or {}
			p.servers = M.sort_servers(raw_servers)

			-- 認証待ちだったサーバーが connected になっていれば完了を知らせる
			for _, s in ipairs(p.servers) do
				local st = p.auth_states[s.name]
				if st and st.waiting and s.status == "connected" then
					p.auth_states[s.name] = nil
					p.message = "MCP 「" .. s.name .. "」の認証が完了しました"
					vim.notify(p.message, vim.log.levels.INFO)
				end
			end
			if not has_waiting_auth() then
				stop_poll()
			end

			p.selected = 1
			if prev_name then
				for i, s in ipairs(p.servers) do
					if s.name == prev_name then
						p.selected = i
						break
					end
				end
			end
			render()
		end)
	end
	p.refresh = refresh

	-- 認証待ちのサーバーを再接続してから一覧を更新する(FocusGained / 手動更新 / ポーリングから呼ぶ)
	local function recheck_waiting(force_reconnect)
		if active ~= p or p.checking_auth then
			return
		end
		local targets = {}
		local now = vim.uv.now()
		for name, st in pairs(p.auth_states) do
			if st.waiting then
				if st.started_at and now - st.started_at > AUTH_POLL_LIMIT_MS then
					p.auth_states[name] = { error = "認証の確認がタイムアウトしました。ブラウザで完了後 r を押してください。" }
				elseif force_reconnect or not st.callback_expected then
					table.insert(targets, name)
				end
			end
		end
		if not has_waiting_auth() then
			stop_poll()
			render()
			return
		end
		if #targets == 0 or not p.reconnect then
			refresh(true)
			return
		end
		p.checking_auth = true
		local remaining = #targets
		for _, name in ipairs(targets) do
			p.reconnect(name, function()
				remaining = remaining - 1
				if remaining == 0 then
					p.checking_auth = false
					if active == p then
						refresh(true)
					end
				end
			end)
		end
	end
	p.recheck_waiting = recheck_waiting

	local function ensure_poll()
		if p.poll_timer or not has_waiting_auth() then
			return
		end
		local timer = vim.uv.new_timer()
		p.poll_timer = timer
		timer:start(p.poll_interval_ms, p.poll_interval_ms, vim.schedule_wrap(function()
			if active ~= p or not has_waiting_auth() then
				stop_poll()
				return
			end
			recheck_waiting(false)
		end))
	end

	local function start_auth(force)
		if active ~= p or p.loading then
			return
		end
		local server = p.servers[p.selected]
		if not server then
			return
		end
		if not force then
			if server.status == "connected" then
				p.message = "「" .. server.name .. "」はすでに接続済みです（再認証は a、再接続は R）"
				render()
				return
			elseif server.status == "disabled" then
				p.message = "「" .. server.name .. "」は無効になっています"
				render()
				return
			end
		end
		if not p.authenticate then
			p.message = "このプロバイダは認証に対応していません"
			render()
			return
		end
		local name = server.name
		if p.auth_states[name] and p.auth_states[name].fetching then
			return
		end
		p.message = nil
		p.auth_states[name] = { fetching = true }
		render()

		p.authenticate(name, function(res, err)
			if active ~= p then
				return
			end
			if type(err) == "string" and err ~= "" then
				p.auth_states[name] = { error = err }
				render()
				return
			end
			local auth_url = type(res) == "table" and res.authUrl or nil
			if not M.is_safe_auth_url(auth_url) then
				-- URL 不要で認証が完了したケースは再接続して状態を取り直す
				p.auth_states[name] = nil
				if p.reconnect then
					p.reconnect(name, function()
						if active == p then
							refresh(false)
						end
					end)
				else
					refresh(false)
				end
				return
			end

			p.last_auth_url = auth_url
			local ok, open_err = p.open_url(auth_url)
			p.auth_states[name] = {
				waiting = true,
				auth_url = auth_url,
				callback_expected = type(res) == "table" and res.callbackExpected == true or false,
				started_at = vim.uv.now(),
			}
			if not ok then
				p.message = "ブラウザを自動で開けませんでした(y で URL をコピーできます): " .. tostring(open_err or "")
			else
				p.message = "システムブラウザで「" .. name .. "」の認証を開きました"
			end
			render()
			ensure_poll()
		end)
	end

	local function reconnect_selected()
		if active ~= p or not p.reconnect then
			return
		end
		local server = p.servers[p.selected]
		if not server then
			return
		end
		local name = server.name
		p.message = "「" .. name .. "」を再接続しています…"
		render()
		p.reconnect(name, function(_ok, err)
			if active ~= p then
				return
			end
			if type(err) == "string" and err ~= "" then
				p.message = "再接続に失敗しました: " .. err
				render()
			else
				p.message = "「" .. name .. "」を再接続しました"
				refresh(true)
			end
		end)
	end

	local function move(delta)
		if active ~= p or #p.servers == 0 then
			return
		end
		local next_idx = ((p.selected - 1 + delta) % #p.servers) + 1
		if next_idx ~= p.selected then
			p.selected = next_idx
			p.message = nil
			render()
		end
	end

	local function jump(idx)
		if active ~= p or #p.servers == 0 then
			return
		end
		local clamped = math.max(1, math.min(idx, #p.servers))
		if clamped ~= p.selected then
			p.selected = clamped
			p.message = nil
			render()
		end
	end

	local function yank_url()
		if active ~= p then
			return
		end
		local server = p.servers[p.selected]
		local st = server and p.auth_states[server.name]
		local url = (st and st.auth_url) or (server and server.url)
		if type(url) == "string" and url ~= "" then
			pcall(vim.fn.setreg, '"', url)
			pcall(vim.fn.setreg, "+", url)
			p.message = "URL をコピーしました: " .. url
		else
			p.message = "コピーできる URL がありません"
		end
		render()
	end

	local map_opts = { silent = true, nowait = true }
	local function bind(buf, lhs, rhs)
		vim.keymap.set("n", lhs, rhs, vim.tbl_extend("force", map_opts, { buffer = buf }))
	end

	for _, buf in ipairs({ list_buf, detail_buf }) do
		bind(buf, "j", function() move(1) end)
		bind(buf, "k", function() move(-1) end)
		bind(buf, "<Down>", function() move(1) end)
		bind(buf, "<Up>", function() move(-1) end)
		bind(buf, "<C-n>", function() move(1) end)
		bind(buf, "<C-p>", function() move(-1) end)
		bind(buf, "gg", function() jump(1) end)
		bind(buf, "G", function() jump(#p.servers) end)
		bind(buf, "<CR>", function() start_auth(false) end)
		bind(buf, "a", function() start_auth(true) end)
		bind(buf, "R", reconnect_selected)
		bind(buf, "r", function()
			if has_waiting_auth() then
				recheck_waiting(true)
			else
				refresh(false)
			end
		end)
		bind(buf, "y", yank_url)
		bind(buf, "q", function() M.close(true) end)
		bind(buf, "<Esc>", function() M.close(true) end)
		bind(buf, "<C-c>", function() M.close(true) end)
	end
	bind(list_buf, "<2-LeftMouse>", function()
		local pos = vim.fn.getmousepos()
		if pos.winid == p.list_win and pos.line >= 1 and pos.line <= #p.servers then
			jump(pos.line)
			start_auth(false)
		end
	end)

	local group = vim.api.nvim_create_augroup(AUGROUP, { clear = true })
	vim.api.nvim_create_autocmd("CursorMoved", {
		group = group,
		buffer = list_buf,
		callback = function()
			if active ~= p or p.rendering or not vim.api.nvim_win_is_valid(p.list_win) then
				return
			end
			local row = vim.api.nvim_win_get_cursor(p.list_win)[1]
			if row >= 1 and row <= #p.servers and row ~= p.selected then
				jump(row)
			end
		end,
	})
	vim.api.nvim_create_autocmd("FocusGained", {
		group = group,
		callback = function()
			if active == p and has_waiting_auth() then
				recheck_waiting(true)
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
			for name, win in pairs({ list = p.list_win, detail = p.detail_win }) do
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
			render()
		end,
	})
	vim.api.nvim_create_autocmd("WinClosed", {
		group = group,
		callback = function(ev)
			if active ~= p then
				return
			end
			local closed = tonumber(ev.match)
			if closed == p.list_win or closed == p.detail_win then
				vim.schedule(function()
					if active == p then
						M.close(true)
					end
				end)
			end
		end,
	})

	refresh(false)
end

return M
