-- 擬似端末でのテストから呼ぶ補助関数。打ち込むコマンドを短くするために置く。
local emakicc = require("emakicc")

local function pane_win()
	for _, win in ipairs(vim.api.nvim_list_wins()) do
		if vim.bo[vim.api.nvim_win_get_buf(win)].filetype == "emakicc" then
			return win
		end
	end
end

local function write(out, value)
	vim.fn.writefile({ vim.json.encode(value) }, out)
end

function _G.EmakiccState(out)
	local pane = pane_win()
	emakicc.eval("emakicc.viewerState()", function(v)
		write(out, { v = v, pane = pane and vim.api.nvim_win_get_width(pane) or 0, cur = vim.bo.filetype })
	end)
end

function _G.EmakiccSetDiagram()
	local lines = { "flowchart LR" }
	for i = 0, 13 do
		table.insert(lines, string.format("  A%d[サービス%d] --> A%d[サービス%d]", i, i, i + 1, i + 1))
	end
	local text = "## 図\n\n```mermaid\n" .. table.concat(lines, "\n") .. "\n```\n"
	emakicc.eval("emakicc.set(0, " .. vim.json.encode({ kind = "text", streaming = false, text = text }) .. ")")
end

function _G.EmakiccExpandButton(out)
	emakicc.eval(
		"(() => { const r = document.querySelector('.expand').getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()",
		function(v)
			write(out, v)
		end
	)
end
