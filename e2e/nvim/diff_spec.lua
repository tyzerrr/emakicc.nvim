-- 編集の差分を、Neovim の差分表示で開く
local T = require("e2e")

local function enter_pane()
	T.normal()
	vim.api.nvim_set_current_win(T.wins().pane)
	T.sleep(40)
end

-- 今のタブページで差分表示になっているウィンドウの、バッファの中身
local function diff_windows()
	local out = {}
	for _, win in ipairs(vim.api.nvim_tabpage_list_wins(0)) do
		if vim.wo[win].diff then
			table.insert(out, vim.api.nvim_buf_get_lines(vim.api.nvim_win_get_buf(win), 0, -1, false))
		end
	end
	return out
end

local function wait_diff()
	T.wait(function()
		return #diff_windows() == 2
	end, "差分表示")
end

T.describe("編集の差分を Neovim で開く", function()
	T.it("会話画面で gd を押すと、画面の中央に近い編集の前後を、新しいタブページで並べて比べる", function()
		T.open()
		T.ask("scenario:edit-diff")
		enter_pane()
		T.keys("gg")
		local page = vim.api.nvim_get_current_tabpage()

		T.keys("gd")
		wait_diff()

		T.ok(vim.api.nvim_get_current_tabpage() ~= page, "新しいタブページ")
		local before, after = unpack(diff_windows())
		T.eq({ "line 1", "line 2", "line 3" }, vim.list_slice(before, 1, 3), "左は編集する前")
		T.eq({ "line 1", "LINE 2", "line 3" }, vim.list_slice(after, 1, 3), "右は編集した後")
		T.eq(31, #after, "後の行数")
		T.eq(false, vim.bo.modifiable, "書き換えられない")

		-- q で閉じて、会話画面に戻る
		T.keys("q")
		T.wait(function()
			return vim.api.nvim_get_current_tabpage() == page
		end, "元のタブページ")
	end)

	T.it("新しく作ったファイルは、空と比べる", function()
		T.open()
		T.ask("scenario:edit-diff")
		enter_pane()
		T.keys("G")

		vim.cmd("EmakiccDiff")
		wait_diff()

		local before, after = unpack(diff_windows())
		T.eq({ "" }, before)
		T.eq("new 1", after[1])
		T.eq(40, #after)
		T.keys("q")
	end)

	T.it("編集がなければ、そう知らせる", function()
		T.open()
		T.ask("こんにちは")

		vim.cmd("EmakiccDiff")

		T.notified("開ける編集がありません")
	end)
end)
