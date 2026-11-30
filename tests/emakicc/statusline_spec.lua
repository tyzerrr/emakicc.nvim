local statusline = require("emakicc.statusline")

describe("statusline.color", function()
	it("#rrggbb はそのまま、16色は端末の配色(terminal_color_N)を使う", function()
		vim.g.terminal_color_2 = "#00aa00"
		assert.are.equal("#ff0000", statusline.color("#ff0000"))
		assert.are.equal("#00aa00", statusline.color({ ansi = 2 }))
	end)

	it("端末の配色がなければ、xterm の既定の色を使う", function()
		vim.g.terminal_color_1 = nil
		assert.are.equal("#cd0000", statusline.color({ ansi = 1 }))
	end)

	it("256色の色の立方体と灰色の段階を色に直す", function()
		assert.are.equal("#ff0000", statusline.color({ ansi = 196 }))
		assert.are.equal("#080808", statusline.color({ ansi = 232 }))
		assert.is_nil(statusline.color(nil))
	end)
end)

describe("statusline.render", function()
	it("行の文字と、色を付ける範囲(バイト単位)を返す", function()
		local out = statusline.render({
			{ { text = " ~/x ", fg = "#ffffff", bg = "#454758" }, { text = " 日本 " }, { text = "red", fg = { ansi = 1 }, bold = true } },
			{ { text = "2行目" } },
		})
		assert.are.same({ " ~/x  日本 red", "2行目" }, out.lines)
		assert.are.same(2, #out.marks)
		assert.are.same({ row = 0, col = 0, end_col = 5 }, { row = out.marks[1].row, col = out.marks[1].col, end_col = out.marks[1].end_col })
		assert.are.same({ row = 0, col = 13, end_col = 16 }, { row = out.marks[2].row, col = out.marks[2].col, end_col = out.marks[2].end_col })
	end)

	it("同じ見た目には同じハイライトグループを使い、その中身を定義する", function()
		local out = statusline.render({ { { text = "a", fg = "#ff0000", bold = true }, { text = "b" }, { text = "c", fg = "#ff0000", bold = true } } })
		assert.are.equal(out.marks[1].group, out.marks[2].group)
		local hl = vim.api.nvim_get_hl(0, { name = out.marks[1].group })
		assert.are.equal(0xff0000, hl.fg)
		assert.is_true(hl.bold)
	end)
end)

describe("statusline.mode_label", function()
	it("許可のモードを短い名前にする", function()
		assert.are.equal("auto", statusline.mode_label("auto"))
		assert.are.equal("accept edits", statusline.mode_label("acceptEdits"))
		assert.are.equal("bypass permissions", statusline.mode_label("bypassPermissions"))
		assert.are.equal("plan", statusline.mode_label("plan"))
		assert.are.equal("someNew", statusline.mode_label("someNew"))
	end)
end)
