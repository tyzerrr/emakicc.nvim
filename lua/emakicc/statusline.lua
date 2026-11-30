-- 入力欄の下に出す Claude Code の statusLine(色付き)と、上に出す許可のモードの名前
local M = {}

-- xterm の既定の16色。カラースキームが端末の配色(terminal_color_N)を決めていないときに使う。
local XTERM = {
	"#000000", "#cd0000", "#00cd00", "#cdcd00", "#0000ee", "#cd00cd", "#00cdcd", "#e5e5e5",
	"#7f7f7f", "#ff0000", "#00ff00", "#ffff00", "#5c5cff", "#ff00ff", "#00ffff", "#ffffff",
}

function M.color(c)
	if type(c) == "string" then
		return c
	end
	if type(c) ~= "table" or type(c.ansi) ~= "number" then
		return nil
	end
	local n = c.ansi
	if n < 16 then
		return vim.g["terminal_color_" .. n] or XTERM[n + 1]
	end
	if n < 232 then
		local i = n - 16
		local level = function(v)
			return v == 0 and 0 or 55 + v * 40
		end
		return string.format("#%02x%02x%02x", level(math.floor(i / 36)), level(math.floor(i / 6) % 6), level(i % 6))
	end
	local g = 8 + (n - 232) * 10
	return string.format("#%02x%02x%02x", g, g, g)
end

local function group_for(seg)
	local fg, bg = M.color(seg.fg), M.color(seg.bg)
	if not (fg or bg or seg.bold or seg.italic or seg.underline or seg.dim) then
		return nil
	end
	local key = table.concat({ fg or "", bg or "", seg.bold and "b" or "", seg.italic and "i" or "", seg.underline and "u" or "", seg.dim and "d" or "" }, "_")
	local name = "EmakiccStatus_" .. key:gsub("[^%w_]", "")
	-- dim は端末の「薄く」に当たる。Neovim に同じ指定はないので、文字色を変えない範囲で控えめにする(nocombine で他の強調を混ぜない)。
	vim.api.nvim_set_hl(0, name, { fg = fg, bg = bg, bold = seg.bold, italic = seg.italic, underline = seg.underline, nocombine = seg.dim })
	return name
end

-- lines: ホストから届いた行ごとの区切り。返す col はバイト単位(extmark に渡す桁)。
function M.render(lines)
	local out = { lines = {}, marks = {} }
	for row, segs in ipairs(lines or {}) do
		local text = ""
		for _, seg in ipairs(segs) do
			local group = group_for(seg)
			if group and seg.text ~= "" then
				table.insert(out.marks, { row = row - 1, col = #text, end_col = #text + #seg.text, group = group })
			end
			text = text .. seg.text
		end
		table.insert(out.lines, text)
	end
	return out
end

local MODES = { acceptEdits = "accept edits", bypassPermissions = "bypass permissions", dontAsk = "don't ask" }

function M.mode_label(mode)
	return MODES[mode] or mode
end

return M
