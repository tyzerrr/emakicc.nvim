-- デモ動画の筋書き。擬似端末の中の本物の Neovim を操作し、その間の画面の内容を時刻つきで書き出す。
-- 書き出した内容と、端末へ送られた画像から、demo/render.ts が動画を作る。
local T = require("e2e")
local emakicc = require("emakicc")
local M = {}

local dir = vim.env.EMAKICC_E2E_DIR
local PLACEHOLDER = vim.fn.nr2char(0x10EEEE)

local function now()
	local sec, usec = vim.uv.gettimeofday()
	return sec * 1000 + math.floor(usec / 1000)
end

local log = assert(io.open(dir .. "/screen.jsonl", "a"))
local function write(entry)
	entry.t = now()
	log:write(vim.json.encode(entry) .. "\n")
	log:flush()
end

-- ---- 画面の内容を書き出す ----
local last = ""
local function dump()
	local cols, rows = vim.o.columns, vim.o.lines
	local attrs, index, lines = {}, {}, {}
	for r = 0, rows - 1 do
		local runs, cur = {}, nil
		for c = 0, cols - 1 do
			local cell = vim.api.nvim__inspect_cell(1, r, c)
			local ch, at = cell[1], cell[2]
			local key = table.concat({
				at.foreground or "", at.background or "", at.special or "", at.bold and 1 or 0, at.italic and 1 or 0,
				at.reverse and 1 or 0, (at.underline or at.undercurl) and 1 or 0,
			}, ",")
			local ai = index[key]
			if not ai then
				attrs[#attrs + 1] = {
					fg = at.foreground, bg = at.background, sp = at.special, bold = at.bold or nil, italic = at.italic or nil,
					reverse = at.reverse or nil, underline = (at.underline or at.undercurl) and true or nil, key = key,
				}
				ai = #attrs
				index[key] = ai
			end
			-- 会話画面の位置決めの文字は描かない(その場所には画像を重ねる)
			if ch:find(PLACEHOLDER, 1, true) then
				ch = " "
			end
			if cur and cur.a == ai then
				cur.cells[#cur.cells + 1] = ch
			else
				cur = { a = ai, cells = { ch } }
				runs[#runs + 1] = cur
			end
		end
		lines[#lines + 1] = runs
	end
	local pane
	local wins = T.wins()
	if wins.pane then
		local pos = vim.fn.win_screenpos(wins.pane)
		pane = { row = pos[1] - 1, col = pos[2] - 1, w = vim.api.nvim_win_get_width(wins.pane), h = vim.api.nvim_win_get_height(wins.pane) }
	end
	local palette = require("emakicc.theme").current()
	local mode = vim.api.nvim_get_mode().mode
	-- screenrow() はコマンドラインを使った後に古い位置を返すことがあるので、ウィンドウの中のカーソル位置から求める
	local cursor
	if mode:sub(1, 1) == "c" then
		cursor = { vim.o.lines - 1, vim.fn.getcmdscreenpos() - 1 }
	else
		local pos = vim.fn.screenpos(0, vim.fn.line("."), vim.fn.col("."))
		cursor = { pos.row - 1, (mode:sub(1, 1) == "i" and pos.col or pos.curscol) - 1 }
	end
	local entry = { cols = cols, rows = rows, lines = lines, attrs = attrs, pane = pane or vim.NIL, bg = palette.bg, fg = palette.fg, cursor = cursor, mode = mode }
	local encoded = vim.json.encode(entry)
	if encoded ~= last then
		last = encoded
		write({ screen = entry })
	end
end

-- ---- 筋書きの部品 ----
local function caption(text)
	write({ caption = text or vim.NIL })
end

-- 人が打っているように、1文字ずつ間を空けて送る
local function type_text(text, per_char)
	for _, ch in ipairs(vim.fn.split(text, "\\zs")) do
		vim.api.nvim_input(ch == "<" and "<lt>" or ch)
		T.sleep((per_char or 38) + math.random(0, 30))
	end
end

local function press(keys, pause)
	vim.api.nvim_input(keys)
	T.sleep(pause or 350)
end

function M.run()
	local timer = vim.uv.new_timer()
	timer:start(0, 50, vim.schedule_wrap(function()
		pcall(dump)
	end))
	T.start(function()
		-- ファイルが変わっても同じ関数を見せられるよう、行番号ではなく名前で探す
		local first = vim.fn.search("^export function buildArgs", "cw")
		local last = vim.fn.search("^}", "nW")
		vim.cmd("normal! " .. math.max(first - 3, 1) .. "Gzt")
		T.sleep(600)
		write({ mark = "begin" })
		caption("Space a c — open Claude Code beside the editor")
		T.sleep(900)
		press(" ac", 100)
		T.wait(function() return T.stats() and T.stats().ready and T.stats().frames > 0 end, "準備", 20000)
		T.sleep(1200)

		caption("Ctrl-l — send the selection as context")
		T.normal()
		vim.api.nvim_set_current_win(T.wins().editors[1])
		T.sleep(500)
		press(first .. "G", 250)
		press("V", 250)
		press((last - first) .. "j", 700)
		press("<C-l>", 900)

		caption("Ask in an ordinary Neovim buffer")
		type_text("How does a session start? Draw a sequence diagram.")
		T.sleep(600)
		press("<CR>", 300)
		caption("Markdown, code and mermaid diagrams render as they stream")
		T.wait(function() return T.stats().busy == true end, "応答の開始")
		T.wait(function() return T.stats().busy == false end, "応答の完了", 60000)
		T.sleep(1800)

		caption("k / j — scroll with Vim keys or the trackpad")
		T.normal()
		vim.api.nvim_set_current_win(T.wins().pane)
		T.sleep(300)
		for _ = 1, 7 do
			press("k", 110)
		end
		T.sleep(700)

		caption("z — zoom into a diagram; i / o zoom, h j k l pan")
		press("z", 1400)
		press("i", 450)
		press("i", 450)
		press("i", 700)
		for _ = 1, 5 do
			press("j", 130)
		end
		T.sleep(500)
		for _ = 1, 4 do
			press("l", 130)
		end
		T.sleep(900)
		press("r", 900)
		press("q", 1200)

		caption("The pane follows your colorscheme")
		vim.api.nvim_set_current_win(T.wins().editors[1])
		T.sleep(300)
		press(":", 200)
		type_text("colorscheme " .. vim.g.demo_light, 30)
		T.sleep(400)
		press("<CR>", 2600)
		press(":", 200)
		type_text("colorscheme " .. vim.g.demo_dark, 30)
		T.sleep(400)
		press("<CR>", 2200)
		caption(nil)
		T.sleep(600)
		write({ mark = "end" })
		T.sleep(300)
		timer:stop()
		log:close()
		vim.cmd("qa!")
	end)
end

return M
