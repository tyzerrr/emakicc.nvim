-- @diagnostics / @diff / @buffers の特別なコンテキストメンションを収集・展開する。
local M = {}

M.MENTIONS = {
	{ name = "diagnostics", menu = "LSP の診断(エラー・警告)一覧を添付" },
	{ name = "diff", menu = "未コミットの git diff を添付" },
	{ name = "buffers", menu = "開いているバッファ一覧を添付" },
}

local MENTION_SET = {}
for _, item in ipairs(M.MENTIONS) do
	MENTION_SET[item.name] = true
end

local SEVERITY_LABEL = {
	[vim.diagnostic.severity.ERROR] = "ERROR",
	[vim.diagnostic.severity.WARN] = "WARN",
	[vim.diagnostic.severity.INFO] = "INFO",
	[vim.diagnostic.severity.HINT] = "HINT",
}

local DEFAULT_DIAG_MAX_ITEMS = 80
local DEFAULT_DIAG_MAX_CHARS = 12000
local DEFAULT_DIFF_MAX_LINES = 300
local DEFAULT_DIFF_MAX_CHARS = 16000
local DEFAULT_BUF_MAX_ITEMS = 50
local MAX_UNTRACKED_FILES = 30

local function strip_trailing_slash(p)
	if type(p) ~= "string" then
		return ""
	end
	return p:gsub("/+$", "")
end

local function relpath(path, cwd)
	if type(path) ~= "string" or path == "" then
		return "[No Name]"
	end
	if type(cwd) == "string" and cwd ~= "" then
		local base = strip_trailing_slash(cwd)
		if base ~= "" and vim.startswith(path, base .. "/") then
			return path:sub(#base + 2)
		end
		local real_base = strip_trailing_slash(vim.uv.fs_realpath(base) or "")
		local real_path = vim.uv.fs_realpath(path) or ""
		if real_base ~= "" and real_path ~= "" and vim.startswith(real_path, real_base .. "/") then
			return real_path:sub(#real_base + 2)
		end
	end
	return path
end

local function is_emakicc_buf(buf)
	if not buf or not vim.api.nvim_buf_is_valid(buf) then
		return false
	end
	local ft = vim.bo[buf].filetype or ""
	return vim.startswith(ft, "emakicc")
end

-- 質問文に含まれる特別なコンテキストメンション(@diagnostics / @diff / @buffers)を出現順・重複なしで返す。
-- `@diff_spec.lua` や `me@diff` のようなファイル名・メールアドレスの一部は対象外にする。
function M.find_mentions(text)
	if type(text) ~= "string" or text == "" then
		return {}
	end
	local found, seen = {}, {}
	local idx = 1
	while idx <= #text do
		local at = text:find("@", idx, true)
		if not at then
			break
		end
		local prev = at > 1 and text:sub(at - 1, at - 1) or ""
		if prev == "" or prev:match("%s") then
			local name = text:match("^([a-z]+)", at + 1)
			if name and MENTION_SET[name] then
				local after = text:sub(at + 1 + #name, at + 1 + #name)
				-- 後ろにファイルパスや識別子の一部が続く場合(@diff.lua, @diff_spec, @diff/a)はファイル扱い
				if after == "" or not after:match("[%w_%-/.]") then
					if not seen[name] then
						seen[name] = true
						table.insert(found, name)
					end
				end
			end
		end
		idx = at + 1
	end
	return found
end

function M.collect_diagnostics(opts)
	opts = opts or {}
	local cwd = opts.cwd or vim.fn.getcwd()
	local max_items = opts.max_items or DEFAULT_DIAG_MAX_ITEMS
	local max_chars = opts.max_chars or DEFAULT_DIAG_MAX_CHARS

	local raw = opts.diagnostics
	if raw == nil then
		raw = vim.diagnostic.get()
	end

	local entries = {}
	for _, d in ipairs(raw or {}) do
		local path = d.filename
		if not path and d.bufnr then
			if is_emakicc_buf(d.bufnr) then
				goto continue
			end
			if vim.api.nvim_buf_is_valid(d.bufnr) then
				path = vim.api.nvim_buf_get_name(d.bufnr)
			end
		end
		local display = relpath(path or "", cwd)
		local sev = tonumber(d.severity) or vim.diagnostic.severity.ERROR
		local lnum = (tonumber(d.lnum) or 0) + 1
		local col = (tonumber(d.col) or 0) + 1
		local msg = vim.trim(tostring(d.message or ""):gsub("%s+", " "))
		local src = type(d.source) == "string" and vim.trim(d.source) ~= "" and ("(" .. vim.trim(d.source) .. ") ") or ""
		table.insert(entries, {
			severity = sev,
			path = display,
			lnum = lnum,
			col = col,
			line = string.format("%s:%d:%d [%s] %s%s", display, lnum, col, SEVERITY_LABEL[sev] or "INFO", src, msg),
		})
		::continue::
	end

	if #entries == 0 then
		return "<diagnostics>\n(LSP の診断エラー・警告はありません)\n</diagnostics>"
	end

	table.sort(entries, function(a, b)
		if a.severity ~= b.severity then
			return a.severity < b.severity
		end
		if a.path ~= b.path then
			return a.path < b.path
		end
		if a.lnum ~= b.lnum then
			return a.lnum < b.lnum
		end
		return a.col < b.col
	end)

	local lines = {}
	local total_chars = 0
	local omitted = 0
	for i, e in ipairs(entries) do
		if i > max_items or (total_chars > 0 and total_chars + #e.line + 1 > max_chars) then
			omitted = #entries - #lines
			break
		end
		table.insert(lines, e.line)
		total_chars = total_chars + #e.line + 1
	end
	if omitted > 0 then
		table.insert(lines, string.format("... 他 %d 件の診断を省略", omitted))
	end

	return "<diagnostics>\n" .. table.concat(lines, "\n") .. "\n</diagnostics>"
end

local function default_run(args, cwd)
	return vim.system(args, { cwd = cwd, text = true }):wait(5000)
end

local function trim_lines_and_chars(text, max_lines, max_chars)
	local lines = vim.split(text, "\n", { plain = true })
	local out = {}
	local chars = 0
	local omitted = 0
	for i, line in ipairs(lines) do
		if #line > max_chars then
			line = vim.fn.strcharpart(line, 0, math.max(1, math.floor(max_chars / 2))) .. "…"
		end
		if i > max_lines or (chars > 0 and chars + #line + 1 > max_chars) then
			omitted = #lines - #out
			break
		end
		table.insert(out, line)
		chars = chars + #line + 1
	end
	if omitted > 0 then
		table.insert(out, string.format("... (以降 %d 行を省略)", omitted))
	end
	return table.concat(out, "\n")
end

function M.collect_diff(opts)
	opts = opts or {}
	local cwd = opts.cwd or vim.fn.getcwd()
	local run = opts.run or default_run
	local max_lines = opts.max_lines or DEFAULT_DIFF_MAX_LINES
	local max_chars = opts.max_chars or DEFAULT_DIFF_MAX_CHARS

	local check = run({ "git", "rev-parse", "--is-inside-work-tree" }, cwd)
	if not check or check.code ~= 0 or vim.trim(check.stdout or "") ~= "true" then
		return "<git_diff>\n(git リポジトリではありません)\n</git_diff>"
	end

	local sections = {}
	local staged = run({ "git", "diff", "--cached", "--no-color" }, cwd)
	if staged and staged.code == 0 and vim.trim(staged.stdout or "") ~= "" then
		table.insert(sections, "# Staged changes\n" .. vim.trim(staged.stdout))
	end

	local unstaged = run({ "git", "diff", "--no-color" }, cwd)
	if unstaged and unstaged.code == 0 and vim.trim(unstaged.stdout or "") ~= "" then
		table.insert(sections, "# Unstaged changes\n" .. vim.trim(unstaged.stdout))
	end

	local untracked = run({ "git", "-c", "core.quotepath=false", "ls-files", "--others", "--exclude-standard" }, cwd)
	if untracked and untracked.code == 0 and vim.trim(untracked.stdout or "") ~= "" then
		local files = vim.tbl_filter(function(f)
			return f ~= ""
		end, vim.split(untracked.stdout, "\n", { plain = true }))
		if #files > 0 then
			local list = {}
			for i = 1, math.min(#files, MAX_UNTRACKED_FILES) do
				table.insert(list, "- " .. files[i])
			end
			if #files > MAX_UNTRACKED_FILES then
				table.insert(list, string.format("... 他 %d ファイル", #files - MAX_UNTRACKED_FILES))
			end
			table.insert(sections, "# Untracked files\n" .. table.concat(list, "\n"))
		end
	end

	if #sections == 0 then
		return "<git_diff>\n(未コミットの変更はありません)\n</git_diff>"
	end

	local body = trim_lines_and_chars(table.concat(sections, "\n\n"), max_lines, max_chars)
	return "<git_diff>\n" .. body .. "\n</git_diff>"
end

function M.collect_buffers(opts)
	opts = opts or {}
	local cwd = opts.cwd or vim.fn.getcwd()
	local max_items = opts.max_items or DEFAULT_BUF_MAX_ITEMS
	local current_buf = opts.current_buf

	local items = {}
	if opts.buffers ~= nil then
		for _, b in ipairs(opts.buffers) do
			table.insert(items, {
				path = relpath(b.name or "", cwd),
				modified = b.modified == true,
				filetype = b.filetype or "",
				lines = tonumber(b.lines) or 0,
				current = b.current == true or (current_buf ~= nil and b.bufnr == current_buf),
			})
		end
	else
		for _, bufnr in ipairs(vim.api.nvim_list_bufs()) do
			if vim.api.nvim_buf_is_valid(bufnr) and vim.bo[bufnr].buflisted and not is_emakicc_buf(bufnr) then
				local name = vim.api.nvim_buf_get_name(bufnr)
				local bt = vim.bo[bufnr].buftype or ""
				if bt == "" and (name ~= "" or vim.bo[bufnr].modified) then
					local line_count = vim.api.nvim_buf_is_loaded(bufnr) and vim.api.nvim_buf_line_count(bufnr) or 0
					table.insert(items, {
						path = relpath(name, cwd),
						modified = vim.bo[bufnr].modified == true,
						filetype = vim.bo[bufnr].filetype or "",
						lines = line_count,
						current = current_buf ~= nil and bufnr == current_buf,
					})
				end
			end
		end
	end

	if #items == 0 then
		return "<open_buffers>\n(開いているファイルバッファはありません)\n</open_buffers>"
	end

	table.sort(items, function(a, b)
		if a.current ~= b.current then
			return a.current
		end
		if a.modified ~= b.modified then
			return a.modified
		end
		return a.path < b.path
	end)

	local lines = {}
	for i = 1, math.min(#items, max_items) do
		local it = items[i]
		local meta = {}
		if it.filetype ~= "" then
			table.insert(meta, it.filetype)
		end
		if it.lines > 0 then
			table.insert(meta, string.format("%d lines", it.lines))
		end
		if it.current then
			table.insert(meta, "current")
		end
		local suffix = #meta > 0 and (" (" .. table.concat(meta, ", ") .. ")") or ""
		local mod = it.modified and " [+]" or ""
		table.insert(lines, string.format("- %s%s%s", it.path, mod, suffix))
	end
	if #items > max_items then
		table.insert(lines, string.format("... 他 %d バッファを省略", #items - max_items))
	end

	return "<open_buffers>\n" .. table.concat(lines, "\n") .. "\n</open_buffers>"
end

-- 質問文に含まれる特別なコンテキストメンションをすべて展開し、エージェントへ添える文字列と展開した種別一覧を返す
function M.expand(text, opts)
	local kinds = M.find_mentions(text)
	if #kinds == 0 then
		return nil, {}
	end
	opts = opts or {}
	local parts = {}
	for _, kind in ipairs(kinds) do
		if kind == "diagnostics" then
			table.insert(parts, M.collect_diagnostics(opts))
		elseif kind == "diff" then
			table.insert(parts, M.collect_diff(opts))
		elseif kind == "buffers" then
			table.insert(parts, M.collect_buffers(opts))
		end
	end
	return table.concat(parts, "\n\n"), kinds
end

return M
