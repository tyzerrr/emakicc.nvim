local kitty = require("emakicc.kitty")

describe("kitty.command", function()
	it("制御キーをキー名の順に並べ、データをセミコロンの後ろに付ける", function()
		assert.are.equal("\27_Ga=T,f=100,i=1;cGF0aA==\27\\", kitty.command({ i = 1, a = "T", f = 100 }, "cGF0aA=="))
	end)

	it("データがなければセミコロンを付けない", function()
		assert.are.equal("\27_Ga=d,d=A\27\\", kitty.command({ a = "d", d = "A" }))
	end)
end)

describe("kitty.show_file", function()
	it("一時ファイルの画像を、指定したマス数の仮想配置として表示する命令を作る", function()
		local cmd = kitty.show_file({ id = 7, path = "/tmp/x.png", cols = 56, rows = 58 })

		assert.are.equal(
			"\27_GU=1,a=T,c=56,f=100,i=7,q=2,r=58,t=t;" .. vim.base64.encode("/tmp/x.png") .. "\27\\",
			cmd
		)
	end)
end)

describe("kitty.image_id", function()
	it("プロセスが違えば違う ID になる", function()
		assert.are_not.equal(kitty.image_id(1234), kitty.image_id(1235))
	end)

	it("同じプロセスなら同じ ID になる", function()
		assert.are.equal(kitty.image_id(1234), kitty.image_id(1234))
	end)

	it("文字色(24bit)で表せ、他のプラグインが使う小さい番号とぶつからない", function()
		for _, pid in ipairs({ 0, 1, 99999, 0xEFFFFF - 1, 0xEFFFFF, 2 ^ 31 - 1 }) do
			local id = kitty.image_id(pid)
			assert.is_true(id >= 0x100000 and id <= 0xFFFFFF, string.format("pid=%d id=%x", pid, id))
		end
	end)
end)

describe("kitty.placeholder_lines", function()
	local placeholder = vim.fn.nr2char(0x10EEEE)

	it("行数ぶんの行を返し、各行は列数ぶんのマスを占める", function()
		local lines = kitty.placeholder_lines(5, 3)

		assert.are.equal(3, #lines)
		for _, line in ipairs(lines) do
			assert.are.equal(5, vim.api.nvim_strwidth(line))
		end
	end)

	it("各マスは行番号と列番号を結合文字で持つ", function()
		local lines = kitty.placeholder_lines(2, 2)
		local d0, d1 = vim.fn.nr2char(0x0305), vim.fn.nr2char(0x030D)

		assert.are.equal(placeholder .. d0 .. d0 .. placeholder .. d0 .. d1, lines[1])
		assert.are.equal(placeholder .. d1 .. d0 .. placeholder .. d1 .. d1, lines[2])
	end)

	it("結合文字の上限(297列)を超える幅でも、298列目以降は結合文字を省略したプレースホルダで全列を埋める", function()
		local lines = kitty.placeholder_lines(340, 2)
		local d0, d296 = vim.fn.nr2char(0x0305), vim.fn.nr2char(0x1D244)

		assert.are.equal(2, #lines)
		assert.are.equal(340, vim.api.nvim_strwidth(lines[1]))
		assert.are.equal(340, vim.api.nvim_strwidth(lines[2]))
		-- 297列目までは明示的な行・列の結合文字、298列目以降は U+10EEEE のみで自動インクリメントさせる
		assert.is_true(vim.endswith(lines[1], placeholder .. d0 .. d296 .. string.rep(placeholder, 43)))
	end)
end)

describe("kitty.id_color", function()
	it("画像IDを前景色の24bit値として表す", function()
		assert.are.equal("#000007", kitty.id_color(7))
		assert.are.equal("#01e240", kitty.id_color(123456))
	end)
end)
