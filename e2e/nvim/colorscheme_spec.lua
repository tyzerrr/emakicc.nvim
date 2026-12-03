-- Neovim のカラースキームに、会話画面の色を合わせる
local T = require("e2e")
local emakicc = require("emakicc")

local IMAGE_ID = require("emakicc.kitty").image_id(vim.fn.getpid())

local function rgb(hex)
	return string.format("rgb(%d, %d, %d)", tonumber(hex:sub(2, 3), 16), tonumber(hex:sub(4, 5), 16), tonumber(hex:sub(6, 7), 16))
end

local function hl(name, attr)
	return string.format("#%06x", vim.api.nvim_get_hl(0, { name = name, link = false })[attr])
end

local function page_colors()
	return T.page([[({ bg: getComputedStyle(document.documentElement).backgroundColor, fg: getComputedStyle(document.body).color })]])
end

-- エディタのウィンドウ(色の差し替えがない)で読んだ、今のカラースキームの色
local function scheme_colors()
	return vim.api.nvim_win_call(T.wins().editors[1], function()
		return { bg = rgb(hl("Normal", "bg")), fg = rgb(hl("Normal", "fg")) }
	end)
end

local function wait_colors(expected, label)
	T.wait(function()
		return vim.deep_equal(expected, page_colors())
	end, label)
end

T.describe("カラースキーム", function()
	T.it("開いたときのカラースキームの背景と文字の色で描く", function()
		vim.cmd("colorscheme habamax")

		T.open()

		T.eq({ bg = rgb("#1c1c1c"), fg = rgb("#c7c7c7") }, page_colors(), "ページの色")
	end)

	T.it("端末へ送る最初の画像から、その色になっている", function()
		vim.cmd("colorscheme habamax")
		local before = #T.term()

		T.open()
		local path = vim.env.EMAKICC_E2E_DIR .. "/first.png"
		local saved
		emakicc.snapshot(path, function(ok) saved = ok end)
		T.wait(function() return saved end, "画像の保存")

		-- 開いてから届いた画像は、すべて同じ(カラースキームの色の)1枚
		local images = vim.tbl_filter(function(c) return c.a == "T" end, vim.list_slice(T.term(), before + 1))
		T.eq(1, #images, "色が切り替わる途中の画像を送っていない")
	end)

	T.it("開いている間に :colorscheme で切り替えると、追従する", function()
		vim.cmd("colorscheme habamax")
		T.open()

		vim.cmd("colorscheme morning")
		wait_colors({ bg = rgb("#e4e4e4"), fg = rgb("#000000") }, "明るい配色")

		vim.cmd("colorscheme habamax")
		wait_colors({ bg = rgb("#1c1c1c"), fg = rgb("#c7c7c7") }, "暗い配色")
	end)

	T.it("カーソルが会話画面にあるときに切り替えても、正しい色を読む", function()
		vim.cmd("colorscheme habamax")
		T.open()
		T.normal()
		vim.api.nvim_set_current_win(T.wins().pane)
		T.sleep(100)

		vim.cmd("colorscheme morning")

		wait_colors({ bg = rgb("#e4e4e4"), fg = rgb("#000000") }, "明るい配色")
		T.eq(IMAGE_ID, vim.api.nvim_get_hl(0, { name = "EmakiccImage" }).fg, "画像を見分ける色は付け直されている")
	end)

	T.it("会話画面にいるときに開き直しても、会話画面用に差し替えた色を拾わない", function()
		vim.cmd("colorscheme habamax")
		T.open()
		T.normal()
		vim.api.nvim_set_current_win(T.wins().pane)
		T.sleep(100)

		vim.cmd("doautocmd ColorScheme")
		T.sleep(400)

		T.eq({ bg = rgb("#1c1c1c"), fg = rgb("#c7c7c7") }, page_colors(), "ページの色")
	end)

	T.it("どのウィンドウも色を差し替えている配置でも、正しい色を読む", function()
		vim.cmd("colorscheme habamax")
		T.open()
		T.normal()
		vim.wo[T.wins().editors[1]].winhighlight = "Normal:EmakiccImage"
		vim.wo[T.wins().input].winhighlight = "Normal:EmakiccImage"
		vim.cmd("redraw")
		local wins = #vim.api.nvim_list_wins()

		vim.cmd("colorscheme morning")

		wait_colors({ bg = rgb("#e4e4e4"), fg = rgb("#000000") }, "明るい配色")
		T.eq(wins, #vim.api.nvim_list_wins(), "色を読むための一時的なウィンドウを残さない")
		vim.wo[T.wins().editors[1]].winhighlight = ""
	end)

	T.it("背景を透過にしている(Normal に背景色がない)ときは、内蔵の暗い色を背景にする", function()
		vim.cmd("colorscheme habamax")
		T.open()

		vim.api.nvim_set_hl(0, "Normal", { fg = "#c7c7c7", bg = "none" })
		vim.cmd("doautocmd ColorScheme")

		wait_colors({ bg = rgb("#181616"), fg = rgb("#c7c7c7") }, "内蔵の背景色")
	end)

	T.it("カラースキームを読み込んだ直後に色を上書きする設定(ColorScheme の自動コマンド)も反映する", function()
		local id = vim.api.nvim_create_autocmd("ColorScheme", {
			callback = function()
				vim.api.nvim_set_hl(0, "Normal", { fg = "#abcdef", bg = "#123456" })
			end,
		})
		T.open()

		vim.cmd("colorscheme habamax")

		wait_colors({ bg = rgb("#123456"), fg = rgb("#abcdef") }, "上書き後の色")
		vim.api.nvim_del_autocmd(id)
	end)

	T.it(":set background=light にも追従する", function()
		vim.cmd("colorscheme default")
		T.open()
		local dark = page_colors()

		vim.o.background = "light"
		T.wait(function() return not vim.deep_equal(dark, page_colors()) end, "色の変化")

		T.eq(scheme_colors(), page_colors(), "明るい配色の色")
		vim.o.background = "dark"
		wait_colors(dark, "暗い配色に戻る")
	end)

	T.it("コードと図の色も、カラースキームの色になる", function()
		vim.cmd("colorscheme habamax")
		T.open()
		T.ask("scenario:code")
		T.ask("scenario:flowchart")
		local probe = [[({
			keyword: getComputedStyle(document.querySelector(".conv:not([hidden]) .hljs-keyword")).color,
			comment: getComputedStyle(document.querySelector(".conv:not([hidden]) .hljs-comment")).color,
			node: getComputedStyle(document.querySelector(".conv:not([hidden]) .diagram svg .node rect")).fill,
			label: getComputedStyle(document.querySelector(".conv:not([hidden]) .diagram svg .nodeLabel")).color,
		})]]
		local theme = require("emakicc.theme")
		local function expected()
			local p = vim.api.nvim_win_call(T.wins().editors[1], function() return theme.current() end)
			return { keyword = rgb(p.syn_keyword), comment = rgb(p.syn_comment), node = rgb(p.card), label = rgb(p.fg) }
		end

		T.eq(expected(), T.page(probe), "habamax の色")

		vim.cmd("colorscheme morning")
		T.wait(function() return vim.deep_equal(expected(), T.page(probe)) end, "morning の色(描き済みの図も描き直す)")
	end)

	T.it("何度も続けて切り替えても、最後のカラースキームの色で落ち着く", function()
		T.open()
		T.ask("scenario:flowchart")

		for _, name in ipairs({ "habamax", "morning", "slate", "shine", "habamax", "morning" }) do
			vim.cmd("colorscheme " .. name)
		end

		wait_colors({ bg = rgb("#e4e4e4"), fg = rgb("#000000") }, "最後の配色")
		T.sleep(500)
		T.eq({ bg = rgb("#e4e4e4"), fg = rgb("#000000") }, page_colors(), "後から古い配色に戻らない")
	end)

	T.it("会話画面を隠している間に切り替えても、出したときにはその色になっている", function()
		vim.cmd("colorscheme habamax")
		T.open()
		emakicc.hide()

		vim.cmd("colorscheme morning")
		T.sleep(300)
		emakicc.toggle()
		T.wait(function() return T.wins().pane end, "出し直す")

		wait_colors({ bg = rgb("#e4e4e4"), fg = rgb("#000000") }, "明るい配色")
		T.contains(vim.wo[T.wins().pane].winhighlight, "Normal:EmakiccImage", "画像を見分ける色の設定")
		T.eq(IMAGE_ID, vim.api.nvim_get_hl(0, { name = "EmakiccImage" }).fg, "画像を見分ける色")
	end)

	T.it("色が変わらない切り替え(同じカラースキームの読み込み直し)では、画像を送り直さない", function()
		vim.cmd("colorscheme habamax")
		T.open()
		T.sleep(600)
		local frames = T.stats().frames

		vim.cmd("colorscheme habamax")
		T.sleep(800)

		T.eq(frames, T.stats().frames, "端末へ送った画像の数")
	end)

	T.it("カラースキームを切り替えても、読んでいる位置は動かない", function()
		vim.cmd("colorscheme habamax")
		T.open()
		T.ask("scenario:long")
		T.ask("scenario:flowchart")
		T.page("emakicc.scrollTo(400)")

		vim.cmd("colorscheme morning")
		wait_colors({ bg = rgb("#e4e4e4"), fg = rgb("#000000") }, "明るい配色")
		T.sleep(300)

		T.eq(400, T.page("scrollY"), "スクロール位置")
	end)
end)

T.describe("カラースキーム: 設定", function()
	T.it("theme = false なら、カラースキームに合わせず内蔵の暗い配色を使い続ける", function()
		vim.cmd("colorscheme morning")

		T.open({ theme = false })
		T.eq({ bg = rgb("#181616"), fg = rgb("#c5c9c5") }, page_colors(), "開いたとき")
		vim.cmd("colorscheme habamax")
		T.sleep(500)

		T.eq({ bg = rgb("#181616"), fg = rgb("#c5c9c5") }, page_colors(), "切り替えた後")
	end)

	T.it("theme に色を指定すると、その色だけカラースキームより優先する", function()
		vim.cmd("colorscheme habamax")

		T.open({ theme = { bg = "#101820" } })
		T.eq({ bg = rgb("#101820"), fg = rgb("#c7c7c7") }, page_colors(), "開いたとき")
		vim.cmd("colorscheme morning")

		wait_colors({ bg = rgb("#101820"), fg = rgb("#000000") }, "切り替えても指定した色は保つ")
	end)

	T.it("theme の指定が色として読めないときは、その指定だけ無視する", function()
		vim.cmd("colorscheme habamax")

		T.open({ theme = { bg = "black", fg = "#fff", accent = 12 } })

		T.eq({ bg = rgb("#1c1c1c"), fg = rgb("#c7c7c7") }, page_colors(), "カラースキームの色")
	end)

	T.it("setup() で決めた theme を、開くときに使う", function()
		vim.cmd("colorscheme habamax")
		emakicc.setup({ claude_cmd = vim.env.EMAKICC_E2E_ROOT .. "/e2e/fake-claude.ts", theme = { bg = "#202020" } })

		T.open()

		T.eq(rgb("#202020"), page_colors().bg, "背景")
	end)
end)

T.describe("カラースキーム: 会話画面を閉じているとき", function()
	T.it("閉じた後に切り替えても、エラーにならない", function()
		T.open()
		emakicc.close()
		T.normal()

		vim.cmd("colorscheme habamax")
		vim.cmd("colorscheme morning")
		T.sleep(300)

		T.eq(nil, T.stats(), "閉じたまま")
	end)

	T.it("切り替えた後に開くと、そのカラースキームの色で始まる", function()
		T.open()
		emakicc.close()
		T.normal()
		vim.cmd("colorscheme morning")

		T.open()

		T.eq({ bg = rgb("#e4e4e4"), fg = rgb("#000000") }, page_colors(), "ページの色")
	end)
end)
