-- Claude が書き換えたファイルを、開いているバッファに読み直す
local T = require("e2e")
local emakicc = require("emakicc")

local FILE = "edited.txt"

-- 書き換えられる前の版を開く。同じ秒の中で書き換えられても違いが分かるよう、更新時刻を過去にしておく。
local function open_old()
	vim.fn.writefile({ "old" }, FILE)
	local t = os.time() - 60
	vim.uv.fs_utime(FILE, t, t)
	T.normal()
	vim.cmd("wincmd t")
	vim.cmd.edit(FILE)
	vim.cmd("silent! edit!")
	return vim.api.nvim_get_current_buf()
end

local function lines(buf)
	return vim.api.nvim_buf_get_lines(buf, 0, -1, false)
end

T.describe("書き換えられたファイルの読み直し", function()
	T.it("応答の途中でも、Claude が書き換えたファイルを確認なしで読み直す", function()
		local buf = open_old()
		T.open()
		vim.cmd("wincmd t")

		emakicc.prompt("scenario:edit-file")
		T.wait(function()
			return lines(buf)[1] == "claude wrote this"
		end, "読み直し")
		T.ok(T.stats().busy, "応答はまだ続いている")
		T.eq(false, vim.bo[buf].modified)
		T.idle()
		T.eq({ "claude wrote this" }, lines(buf))
	end)

	T.it("未保存の変更があるバッファは読み直さず、そのことを知らせる", function()
		local buf = open_old()
		vim.api.nvim_buf_set_lines(buf, 0, -1, false, { "mine" })
		T.open()

		T.ask("scenario:edit-file")

		local n = T.notified("edited.txt")
		T.contains(n.msg, "未保存の変更があるので読み直していません")
		T.eq(vim.log.levels.WARN, n.level)
		T.eq({ "mine" }, lines(buf))
		vim.api.nvim_buf_call(buf, function()
			vim.cmd("silent! edit!")
		end)
	end)
end)
