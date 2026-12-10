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

describe("statusline.bar", function()
	it("許可のモードと、Claude の印・モデル・effort を、それぞれの色で並べる", function()
		assert.are.equal(
			"%#EmakiccModeAuto#⏵⏵ auto%*  %#EmakiccClaude#✻%* Opus 5.5 %#EmakiccEffort#Medium%* ",
			statusline.bar({ mode = "auto", effort = "medium", model = "Opus 5.5" })
		)
	end)

	it("モードごとに、Claude Code の TUI と同じ印と名前にする", function()
		local function mode(m)
			return statusline.bar({ mode = m }):match("^%%#(%w+)#(.-)%%%*")
		end
		assert.are.same({ "EmakiccModeAcceptEdits", "⏵⏵ accept edits" }, { mode("acceptEdits") })
		assert.are.same({ "EmakiccModeAcceptEdits", "⏵⏵ accept edits" }, { mode("accept-edits") })
		assert.are.same({ "EmakiccModePlan", "⏸ plan" }, { mode("plan") })
		assert.are.same({ "EmakiccModeBypass", "⏵⏵ bypass permissions" }, { mode("bypassPermissions") })
		assert.are.same({ "EmakiccModeDefault", "default" }, { mode("default") })
		assert.are.same({ "EmakiccModeDefault", "someNew" }, { mode("someNew") })
	end)

	it("Antigravity プロバイダでは青い ✦、Codex プロバイダでは緑の ◈ の印を出す", function()
		assert.are.equal(
			"%#EmakiccModeAcceptEdits#⏵⏵ accept edits%*  %#EmakiccAntigravity#✦%* Gemini 4 Neon %#EmakiccEffort#High%* ",
			statusline.bar({ provider = "antigravity", mode = "accept-edits", effort = "high", model = "Gemini 4 Neon" })
		)
		assert.are.equal(
			"%#EmakiccModeBypass#⏵⏵ full access%*  %#EmakiccCodex#◈%* GPT-6-Luna %#EmakiccEffort#XHigh%* ",
			statusline.bar({ provider = "codex", mode = "full-access", effort = "xhigh", model = "GPT-6-Luna" })
		)
	end)

	it("分からないものは出さない", function()
		assert.are.equal("%#EmakiccClaude#✻%* Opus 5.5 ", statusline.bar({ model = "Opus 5.5" }))
		assert.are.equal("", statusline.bar({}))
	end)

	it("effort の名前は先頭を大文字にする", function()
		assert.are.equal("%#EmakiccClaude#✻%* M %#EmakiccEffort#XHigh%* ", statusline.bar({ model = "M", effort = "xhigh" }))
		assert.are.equal("%#EmakiccClaude#✻%* M %#EmakiccEffort#Max%* ", statusline.bar({ model = "M", effort = "max" }))
	end)

	it("名前に % があっても、winbar の書式として読まれないようにする", function()
		assert.are.equal("%#EmakiccClaude#✻%* 100%% M ", statusline.bar({ model = "100% M" }))
	end)
end)

describe("statusline.define_highlights", function()
	it("Claude の印はオレンジ、ほかはカラースキームの色につなぐ(利用者が上書きできるよう default で)", function()
		vim.api.nvim_set_hl(0, "EmakiccClaude", {})
		vim.api.nvim_set_hl(0, "EmakiccAntigravity", {})
		vim.api.nvim_set_hl(0, "EmakiccCodex", {})
		vim.api.nvim_set_hl(0, "EmakiccModePlan", { fg = "#123456" })
		statusline.define_highlights()

		assert.are.equal(0xd97757, vim.api.nvim_get_hl(0, { name = "EmakiccClaude" }).fg)
		assert.are.equal(0x4285f4, vim.api.nvim_get_hl(0, { name = "EmakiccAntigravity" }).fg)
		assert.are.equal(0x10a37f, vim.api.nvim_get_hl(0, { name = "EmakiccCodex" }).fg)
		assert.are.equal(0x123456, vim.api.nvim_get_hl(0, { name = "EmakiccModePlan" }).fg)
		assert.are.equal("Comment", vim.api.nvim_get_hl(0, { name = "EmakiccEffort" }).link)
	end)
end)
