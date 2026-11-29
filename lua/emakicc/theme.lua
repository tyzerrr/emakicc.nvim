-- Neovimのカラースキームから、会話画面で使う色を決める。
local M = {}

-- 背景を透過にしていてカラースキームから背景色が分からないときの色
local FALLBACK = {
	dark = { bg = "#181616", fg = "#c5c9c5" },
	light = { bg = "#ffffff", fg = "#1f2328" },
}

-- 色ごとに、先に書いたハイライトグループから順に探す
local SOURCES = {
	accent = { "Function", "Directory" },
	heading = { "Title" },
	ok = { "DiagnosticOk", "String" },
	err = { "DiagnosticError", "ErrorMsg" },
	warn = { "DiagnosticWarn", "WarningMsg" },
	syn_keyword = { "Keyword", "Statement" },
	syn_string = { "String" },
	syn_comment = { "Comment" },
	syn_func = { "Function" },
	syn_number = { "Number", "Constant" },
	syn_attr = { "@property", "Identifier" },
	syn_type = { "Type" },
}

-- 背景から文字色へ、どれだけ寄せた色にするか
local SURFACES = { card = 0.06, user = 0.1, line = 0.14, border = 0.26 }

local function channels(hex)
	return tonumber(hex:sub(2, 3), 16), tonumber(hex:sub(4, 5), 16), tonumber(hex:sub(6, 7), 16)
end

local function hex(n)
	return string.format("#%06x", n)
end

-- 図の描画(mermaid)は #rrggbb の形しか色として扱わない
local function valid(value)
	return type(value) == "string" and value:match("^#%x%x%x%x%x%x$") ~= nil
end

function M.mix(a, b, t)
	local ar, ag, ab = channels(a)
	local br, bg, bb = channels(b)
	local function blend(x, y)
		return math.floor(x + (y - x) * t + 0.5)
	end
	return string.format("#%02x%02x%02x", blend(ar, br), blend(ag, bg), blend(ab, bb))
end

local function is_dark(color)
	local r, g, b = channels(color)
	return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255 < 0.5
end

-- lookup(name) はハイライトグループの定義 { fg = 数値, bg = 数値 } を返す関数。
-- opts.background は 'background' の値、opts.overrides は利用者が指定した色。
function M.palette(lookup, opts)
	opts = opts or {}
	local overrides = {}
	for key, value in pairs(opts.overrides or {}) do
		if valid(value) then
			overrides[key] = value:lower()
		end
	end

	local function color(groups, attr)
		for _, name in ipairs(groups) do
			local value = (lookup(name) or {})[attr]
			if value then
				return hex(value)
			end
		end
	end

	local fallback = FALLBACK[opts.background == "light" and "light" or "dark"]
	local p = {}
	p.bg = overrides.bg or color({ "Normal" }, "bg") or fallback.bg
	p.fg = overrides.fg or color({ "Normal" }, "fg") or fallback.fg
	p.dark = is_dark(p.bg)
	p.dim = overrides.dim or color({ "Comment" }, "fg") or M.mix(p.bg, p.fg, 0.5)
	for key, groups in pairs(SOURCES) do
		p[key] = overrides[key] or color(groups, "fg") or p.fg
	end
	for key, ratio in pairs(SURFACES) do
		p[key] = overrides[key] or M.mix(p.bg, p.fg, ratio)
	end
	return p
end

function M.same(a, b)
	if not (a and b) then
		return false
	end
	for key, value in pairs(a) do
		if b[key] ~= value then
			return false
		end
	end
	for key in pairs(b) do
		if a[key] == nil then
			return false
		end
	end
	return true
end

-- 'winhighlight' などで色を差し替えたウィンドウ(会話画面そのものがそう)にいる間は、
-- Normal などを調べても差し替え後の色が返る。差し替えのないウィンドウに移って読む。
local function in_plain_window(fn)
	local wins = vim.api.nvim_list_wins()
	table.insert(wins, 1, vim.api.nvim_get_current_win())
	for _, win in ipairs(wins) do
		if vim.api.nvim_get_hl_ns({ winid = win }) <= 0 then
			return vim.api.nvim_win_call(win, fn)
		end
	end
	-- どのウィンドウも差し替えているときは、読むためだけの見えないウィンドウを使う
	local buf = vim.api.nvim_create_buf(false, true)
	local win = vim.api.nvim_open_win(buf, false, { relative = "editor", row = 0, col = 0, width = 1, height = 1, hide = true, focusable = false, noautocmd = true })
	vim.wo[win].winhighlight = ""
	local ok, result = pcall(vim.api.nvim_win_call, win, fn)
	vim.api.nvim_win_close(win, true)
	vim.api.nvim_buf_delete(buf, { force = true })
	if not ok then
		error(result, 0)
	end
	return result
end

-- いま有効なカラースキームでの配色
function M.current(overrides)
	return in_plain_window(function()
		return M.palette(function(name)
			local ok, hl = pcall(vim.api.nvim_get_hl, 0, { name = name, link = false, create = false })
			return ok and hl or {}
		end, { background = vim.o.background, overrides = overrides })
	end)
end

return M
