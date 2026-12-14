-- 会話画面のハイブリッド行番号・Vim ナビゲーション・ヤンク・図選択＆コピーの E2E
local T = require("e2e")
local emakicc = require("emakicc")

local function enter_pane()
	T.normal()
	vim.api.nvim_set_current_win(T.wins().pane)
	T.sleep(40)
end

local function vim_state()
	return T.page("emakicc.vim.state()")
end

local function gutter()
	return T.page("emakicc.vim.gutter()")
end

T.describe("会話画面の Vim リードオンリー操作", function()
	T.it("ハイブリッド行番号を表示し、count 付きモーション・行ジャンプ・ビジュアルヤンクができる", function()
		T.open()
		T.ask("scenario:code")
		enter_pane()

		-- 先頭へ移動して行番号と移動を確かめる
		T.keys("gg")
		T.wait(function() return vim_state().line == 1 end, "1行目")

		T.keys("2j")
		T.wait(function() return vim_state().line == 3 end, "3行目へ")

		local g = gutter()
		T.eq("2", g[1].label, "1行目は相対2")
		T.eq("1", g[2].label, "2行目は相対1")
		T.eq("3", g[3].label, "3行目は絶対3")
		T.eq(true, g[3].isCursor, "3行目が現在行")
		T.eq("1", g[4].label, "4行目は相対1")

		-- yy / 2yy で行コピー
		T.keys("2G")
		T.wait(function() return vim_state().line == 2 end, "2G で2行目")
		T.keys("2yy")
		T.wait(function()
			return vim.fn.getreg('"'):find("export function add", 1, true) ~= nil
		end, "2yy で2行コピー")
		T.eq("// 足し算\nexport function add(a: number, b: number): number {\n", vim.fn.getreg('"'), "2yy の内容")

		-- V (行ビジュアル) + j + y で選択コピー
		T.keys("3G")
		T.wait(function() return vim_state().line == 3 end, "3行目")
		T.keys("V")
		T.wait(function() return vim_state().mode == "visual-line" end, "VISUAL LINE")
		T.contains(T.winbar(), "-- VISUAL LINE --", "winbar にモード表示")
		T.keys("j")
		T.wait(function() return vim_state().line == 4 end, "4行目まで選択")
		T.keys("y")
		T.wait(function() return vim_state().mode == "normal" end, "ヤンク後に NORMAL へ戻る")
		T.eq("export function add(a: number, b: number): number {\n  return a + b;\n", vim.fn.getreg('"'), "V+j+y の内容")

		-- v (文字ビジュアル) + e + y で単語コピー
		T.keys("3G")
		T.wait(function() return vim_state().line == 3 end, "3行目")
		T.keys("0ve")
		T.wait(function() return vim_state().mode == "visual-char" and vim_state().col == 5 end, "単語末尾まで選択")
		T.keys("y")
		T.wait(function() return vim_state().mode == "normal" end, "ヤンク完了")
		T.eq("export", vim.fn.getreg('"'), "v+e+y の内容")
		T.eq("v", vim.fn.getregtype('"'), "文字単位レジスタ")

		-- :EmakiccGoto で絶対行ジャンプ
		vim.cmd("EmakiccGoto 4")
		T.wait(function() return vim_state().line == 4 end, ":EmakiccGoto 4")

		-- Visual 中の Esc は応答中断ではなく選択解除だけ行う
		T.keys("V")
		T.wait(function() return vim_state().mode == "visual-line" end, "再度 VISUAL")
		T.keys("<Esc>")
		T.wait(function() return vim_state().mode == "normal" end, "Esc で VISUAL 解除")
	end)

	T.it("gm で図を選択して Mermaid ソースや PNG 画像をコピーでき、]m / [m と ym も動く", function()
		local copied_png = nil
		T.open({
			copy_png = function(bytes)
				copied_png = bytes
				return true
			end,
		})
		T.ask("scenario:flowchart")
		T.ask("scenario:diagram delay:0")
		T.wait(function()
			return T.page("document.querySelectorAll('.conv:not([hidden]) .diagram-box.drawn').length") == 2
		end, "2つの図の描画完了")
		enter_pane()

		-- ]m / [m で図の間をジャンプ
		T.keys("gg")
		T.wait(function() return vim_state().line == 1 end, "先頭")
		T.keys("]m")
		T.wait(function() return vim_state().kind == "diagram" end, "1つ目の図へ")
		local first_line = vim_state().line
		T.keys("]m")
		T.wait(function() return vim_state().kind == "diagram" and vim_state().line > first_line end, "2つ目の図へ")
		T.keys("[m")
		T.wait(function() return vim_state().line == first_line end, "1つ目の図へ戻る")

		-- ym でカーソル上の図の Mermaid ソースを即コピー
		T.keys("ym")
		T.wait(function()
			return vim.fn.getreg('"'):find("flowchart LR", 1, true) ~= nil
		end, "ym でソースコピー")

		-- gm -> s (2つ目の図を選択) -> y で Mermaid ソースコピー
		T.keys("gm", 200)
		T.wait(function() return T.page("document.querySelectorAll('#hints .hint').length") >= 1 end, "図ヒントが出る")
		T.keys("s", 200)
		T.wait(function() return T.winbar():find("-- DIAGRAM --", 1, true) ~= nil end, "図アクションモード")
		T.keys("y", 200)
		T.wait(function()
			return vim.fn.getreg('"'):find("sequenceDiagram", 1, true) ~= nil
		end, "2つ目の図のソースをコピー")

		-- gm -> a -> p で PNG 画像をクリップボードへコピー
		T.keys("gm", 200)
		T.wait(function() return T.page("document.querySelectorAll('#hints .hint').length") >= 1 end, "再度ヒント表示")
		T.keys("a", 200)
		T.wait(function() return T.winbar():find("-- DIAGRAM --", 1, true) ~= nil end, "1つ目の図を選択")
		T.keys("p", 200)
		T.wait(function() return copied_png ~= nil end, "PNG コピー実行")
		T.eq("\137PNG", copied_png:sub(1, 4), "PNG ヘッダが一致")
	end)
end)
