local reload = require("emakicc.reload")

local dir = vim.fn.tempname()
vim.fn.mkdir(dir, "p")
-- macOS の一時フォルダはリンク(/var → /private/var)で、バッファの名前はリンクをたどった先になる
dir = vim.uv.fs_realpath(dir)

-- 外のプロセス(Claude)が書き換えたのと同じ状態にする。同じ秒の中だと更新時刻が変わらず、変更に気づけないので時刻も進める。
local function rewrite(path, lines)
	vim.fn.writefile(lines, path)
	local t = os.time() + 10
	vim.uv.fs_utime(path, t, t)
end

local function open(name, lines)
	local path = dir .. "/" .. name
	vim.fn.writefile(lines, path)
	vim.cmd.edit(vim.fn.fnameescape(path))
	return path, vim.api.nvim_get_current_buf()
end

local function lines(buf)
	return vim.api.nvim_buf_get_lines(buf, 0, -1, false)
end

describe("reload.check", function()
	before_each(function()
		vim.o.autoread = false
		vim.cmd("silent! %bwipeout!")
	end)

	it("外で書き換えられたファイルを、autoread が切ってあっても確認なしで読み直す", function()
		local path, buf = open("a.txt", { "old" })
		rewrite(path, { "new", "lines" })

		local result = reload.check()

		assert.are.same({ "new", "lines" }, lines(buf))
		assert.are.same({ kept = {} }, result)
	end)

	it("変わっていないファイルには何もしない", function()
		local _, buf = open("b.txt", { "same" })
		vim.api.nvim_buf_set_var(buf, "marker", 1)

		assert.are.same({ kept = {} }, reload.check())
		assert.are.same({ "same" }, lines(buf))
	end)

	it("未保存の変更があるバッファは読み直さず、書き換えられたことを返す", function()
		local path, buf = open("c.txt", { "old" })
		vim.api.nvim_buf_set_lines(buf, 0, -1, false, { "mine" })
		rewrite(path, { "claude" })

		local result = reload.check()

		assert.are.same({ "mine" }, lines(buf))
		assert.are.same({ kept = { { path = path, reason = "changed" } } }, result)
	end)

	it("同じ書き換えを二度は返さない", function()
		local path, buf = open("d.txt", { "old" })
		vim.api.nvim_buf_set_lines(buf, 0, -1, false, { "mine" })
		rewrite(path, { "claude" })
		reload.check()

		assert.are.same({ kept = {} }, reload.check())
	end)

	it("消されたファイルのバッファは中身を残し、消されたことを返す", function()
		local path, buf = open("e.txt", { "keep me" })
		vim.fn.delete(path)

		local result = reload.check()

		assert.are.same({ "keep me" }, lines(buf))
		assert.are.same({ kept = { { path = path, reason = "deleted" } } }, result)
	end)

	it("消されたことも二度は返さない", function()
		local path = open("g.txt", { "keep me" })
		vim.fn.delete(path)
		reload.check()

		assert.are.same({ kept = {} }, reload.check())
	end)

	it("終わったあと、利用者の確認の仕方(FileChangedShell)は元のまま", function()
		local path = open("f.txt", { "old" })
		reload.check()
		rewrite(path, { "new" })

		assert.are.same({}, vim.api.nvim_get_autocmds({ event = "FileChangedShell" }))
	end)
end)
