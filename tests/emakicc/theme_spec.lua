local theme = require("emakicc.theme")

-- ハイライトグループの定義を表で与える(Neovimの実際の配色に左右されないように)
local function highlights(groups)
	return function(name)
		return groups[name] or {}
	end
end

local tokyonight = {
	Normal = { fg = 0xc0caf5, bg = 0x1a1b26 },
	Comment = { fg = 0x565f89 },
	Function = { fg = 0x7aa2f7 },
	Title = { fg = 0x7aa2f7 },
	Keyword = { fg = 0x9d7cd8 },
	String = { fg = 0x9ece6a },
	Number = { fg = 0xff9e64 },
	Type = { fg = 0x2ac3de },
	["@property"] = { fg = 0x73daca },
	DiagnosticOk = { fg = 0x73daca },
	DiagnosticError = { fg = 0xdb4b4b },
	DiagnosticWarn = { fg = 0xe0af68 },
}

describe("theme.mix", function()
	it("2色を割合で混ぜる", function()
		assert.are.equal("#000000", theme.mix("#000000", "#ffffff", 0))
		assert.are.equal("#808080", theme.mix("#000000", "#ffffff", 0.5))
		assert.are.equal("#ffffff", theme.mix("#000000", "#ffffff", 1))
	end)
end)

describe("theme.palette", function()
	it("カラースキームのハイライトから、会話画面の色を取り出す", function()
		local p = theme.palette(highlights(tokyonight), { background = "dark" })

		assert.are.equal("#1a1b26", p.bg)
		assert.are.equal("#c0caf5", p.fg)
		assert.are.equal("#565f89", p.dim)
		assert.are.equal("#7aa2f7", p.accent)
		assert.are.equal("#7aa2f7", p.heading)
		assert.are.equal("#73daca", p.ok)
		assert.are.equal("#db4b4b", p.err)
		assert.are.equal("#e0af68", p.warn)
	end)

	it("コードの色も、エディタと同じハイライトから取る", function()
		local p = theme.palette(highlights(tokyonight), { background = "dark" })

		assert.are.equal("#9d7cd8", p.syn_keyword)
		assert.are.equal("#9ece6a", p.syn_string)
		assert.are.equal("#565f89", p.syn_comment)
		assert.are.equal("#7aa2f7", p.syn_func)
		assert.are.equal("#ff9e64", p.syn_number)
		assert.are.equal("#73daca", p.syn_attr)
		assert.are.equal("#2ac3de", p.syn_type)
	end)

	it("背景が暗いか明るいかを、背景色の明るさで判断する", function()
		local dark = theme.palette(highlights({ Normal = { fg = 0xffffff, bg = 0x1a1b26 } }), { background = "light" })
		local light = theme.palette(highlights({ Normal = { fg = 0x000000, bg = 0xfafafa } }), { background = "dark" })

		assert.is_true(dark.dark)
		assert.is_false(light.dark)
	end)

	it("枠やコードブロックの地の色は、背景と文字色の間の色にする", function()
		local p = theme.palette(highlights({ Normal = { fg = 0xffffff, bg = 0x000000 } }), { background = "dark" })

		assert.are.equal(theme.mix("#000000", "#ffffff", 0.06), p.card)
		assert.are.equal(theme.mix("#000000", "#ffffff", 0.1), p.user)
		assert.are.equal(theme.mix("#000000", "#ffffff", 0.14), p.line)
		assert.are.equal(theme.mix("#000000", "#ffffff", 0.26), p.border)
	end)

	it("定義のないグループは、代わりのグループの色を使う", function()
		local p = theme.palette(
			highlights({
				Normal = { fg = 0xc0caf5, bg = 0x1a1b26 },
				Statement = { fg = 0x111111 },
				Constant = { fg = 0x222222 },
				Identifier = { fg = 0x333333 },
				ErrorMsg = { fg = 0x444444 },
			}),
			{ background = "dark" }
		)

		assert.are.equal("#111111", p.syn_keyword)
		assert.are.equal("#222222", p.syn_number)
		assert.are.equal("#333333", p.syn_attr)
		assert.are.equal("#444444", p.err)
	end)

	it("代わりもなければ、文字色で描く(見えなくならないように)", function()
		local p = theme.palette(highlights({ Normal = { fg = 0xc0caf5, bg = 0x1a1b26 } }), { background = "dark" })

		assert.are.equal("#c0caf5", p.accent)
		assert.are.equal("#c0caf5", p.syn_string)
		assert.are.equal(theme.mix("#1a1b26", "#c0caf5", 0.5), p.dim)
	end)

	it("背景を透過にしている(Normalに背景色がない)ときは、background の設定に合う色を使う", function()
		local dark = theme.palette(highlights({ Normal = { fg = 0xc0caf5 } }), { background = "dark" })
		local light = theme.palette(highlights({ Normal = { fg = 0x333333 } }), { background = "light" })

		assert.is_true(dark.dark)
		assert.is_false(light.dark)
		assert.are.equal("#c0caf5", dark.fg)
	end)

	it("指定した色は、カラースキームの色より優先する", function()
		local p = theme.palette(highlights(tokyonight), { background = "dark", overrides = { bg = "#000000", accent = "#FF0000" } })

		assert.are.equal("#000000", p.bg)
		assert.are.equal("#ff0000", p.accent)
		-- 背景から作る色は、指定した背景をもとに作り直す
		assert.are.equal(theme.mix("#000000", "#c0caf5", 0.06), p.card)
	end)

	it("#rrggbb でない指定は無視する(図の描画が受け付けないため)", function()
		local p = theme.palette(highlights(tokyonight), { background = "dark", overrides = { bg = "black", fg = 123 } })

		assert.are.equal("#1a1b26", p.bg)
		assert.are.equal("#c0caf5", p.fg)
	end)
end)

describe("theme.same", function()
	it("色がすべて同じなら、送り直さなくてよいと分かる", function()
		local a = theme.palette(highlights(tokyonight), { background = "dark" })
		local b = theme.palette(highlights(tokyonight), { background = "dark" })
		local c = theme.palette(highlights(tokyonight), { background = "dark", overrides = { bg = "#000000" } })

		assert.is_true(theme.same(a, b))
		assert.is_false(theme.same(a, c))
		assert.is_false(theme.same(nil, a))
	end)
end)
