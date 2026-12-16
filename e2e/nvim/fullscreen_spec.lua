-- フルスクリーンモード: 端末いっぱいに会話画面と入力欄を表示し、分割表示と切り替える
local T = require("e2e")
local emakicc = require("emakicc")

local PLACEHOLDER = vim.fn.nr2char(0x10EEEE)

local function enter_pane()
	T.normal()
	vim.api.nvim_set_current_win(T.wins().pane)
	T.sleep(40)
end

local function wait_image_matches_pane(cell_w, cell_h, label)
	return T.wait(function()
		local pane = T.wins().pane
		if not pane then
			return false
		end
		local cols, rows = vim.api.nvim_win_get_width(pane), vim.api.nvim_win_get_height(pane)
		local t = T.term()
		local last = t[#t]
		return last and last.a == "T" and last.c == cols and last.r == rows and vim.deep_equal(last.size, { cols * cell_w, rows * cell_h }) and { cols = cols, rows = rows }
	end, label)
end

local function placeholder_grid()
	local pane = T.wins().pane
	local lines = vim.api.nvim_buf_get_lines(vim.api.nvim_win_get_buf(pane), 0, -1, false)
	return { rows = #lines, cols = select(2, lines[1]:gsub(PLACEHOLDER, "")) }
end

local function viewer()
	return T.page("emakicc.viewerState()")
end

T.describe("フルスクリーンモードで開く", function()
	T.it("fullscreen = true で端末の一番上から全幅いっぱいに開き、画像もその大きさになる", function()
		local origin_tab = vim.api.nvim_get_current_tabpage()
		local origin_win = vim.api.nvim_get_current_win()
		vim.o.showtabline = 1

		T.open({ fullscreen = true })

		local wins = T.wins()
		T.eq(true, T.stats().fullscreen, "フルスクリーン状態")
		T.ok(vim.api.nvim_get_current_tabpage() ~= origin_tab, "専用のタブページ")
		T.eq({}, wins.editors, "フルスクリーンのタブにはエディタを置かない")
		T.eq(vim.o.columns, vim.api.nvim_win_get_width(wins.pane), "会話画面は端末の全幅")
		T.eq(vim.o.columns, vim.api.nvim_win_get_width(wins.input), "入力欄も端末の全幅")
		T.eq({ 1, 1 }, vim.fn.win_screenpos(wins.pane), "タブラインを出さず、端末の1行目1列目から始まる")
		T.eq(0, vim.o.showtabline, "フルスクリーン中はタブラインを隠す")
		T.eq(wins.input, vim.api.nvim_get_current_win(), "入力欄にいる")
		T.eq("i", vim.api.nvim_get_mode().mode, "挿入モード")

		local size = wait_image_matches_pane(8, 17, "全幅の画像")
		T.eq(vim.o.columns, size.cols, "画像のマス幅")
		T.eq(size, placeholder_grid(), "位置決めの文字も全幅")
		T.eq({ size.cols * 8, size.rows * 17 }, T.page("[innerWidth, innerHeight]"), "ページの大きさ")
		T.ok(vim.api.nvim_win_is_valid(origin_win), "元のタブのエディタは残っている")
	end)

	T.it("閉じている状態から :EmakiccFullscreen と <leader>aF で直接フルスクリーン起動できる", function()
		vim.cmd("EmakiccFullscreen")
		T.wait(function() return T.stats() and T.stats().ready and T.stats().frames > 0 end, "準備", 20000)

		T.eq(true, T.stats().fullscreen, "コマンドでフルスクリーン起動")
		T.eq(vim.o.columns, vim.api.nvim_win_get_width(T.wins().pane), "全幅")

		emakicc.close()
		T.normal()
		T.keys(" aF")
		T.wait(function() return T.stats() and T.stats().ready and T.stats().frames > 0 end, "準備", 20000)

		T.eq(true, T.stats().fullscreen, "<leader>aF でフルスクリーン起動")
		T.eq(vim.o.columns, vim.api.nvim_win_get_width(T.wins().pane), "全幅")
	end)

	T.it("setup({ fullscreen = true }) なら :EmakiccToggle で最初からフルスクリーンで開く", function()
		emakicc.setup({ claude_cmd = vim.env.EMAKICC_E2E_ROOT .. "/e2e/fake-claude.ts", width_percentage = 0.45, pinch_cmd = { "cat" }, fullscreen = true })

		vim.cmd("EmakiccToggle")
		T.wait(function() return T.stats() and T.stats().ready and T.stats().frames > 0 end, "準備", 20000)

		T.eq(true, T.stats().fullscreen, "既定でフルスクリーン")
		T.eq(vim.o.columns, vim.api.nvim_win_get_width(T.wins().pane), "全幅")
		T.eq({ 1, 1 }, vim.fn.win_screenpos(T.wins().pane), "端末の一番上")
	end)
end)

T.describe("分割とフルスクリーンの切り替え", function()
	T.it("会話画面の F と入力欄の <C-w>F で切り替え、会話・ホスト・元タブの分割構成とフォーカスを保つ", function()
		vim.o.showtabline = 1
		vim.cmd("vsplit")
		local origin_tab = vim.api.nvim_get_current_tabpage()
		local editor_count = #vim.api.nvim_tabpage_list_wins(origin_tab)

		T.open()
		T.ask("切り替え前の質問")
		local host = T.host_pids()
		local split_width = vim.api.nvim_win_get_width(T.wins().pane)
		enter_pane()

		-- 会話画面の F でフルスクリーンへ
		T.keys("F", 200)
		T.wait(function() return T.stats().fullscreen and T.wins().pane and vim.api.nvim_win_get_width(T.wins().pane) == vim.o.columns end, "フルスクリーンへ")
		T.eq(T.wins().pane, vim.api.nvim_get_current_win(), "会話画面にフォーカスが残る")
		T.eq({ 1, 1 }, vim.fn.win_screenpos(T.wins().pane), "端末の左上から始まる")
		T.eq(host, T.host_pids(), "ホストはそのまま")
		T.eq({ "切り替え前の質問", "こたえ: 切り替え前の質問" }, T.texts(), "会話はそのまま")
		wait_image_matches_pane(8, 17, "フルスクリーン幅の画像")

		-- 入力欄の <C-w>F で分割へ戻す
		vim.api.nvim_set_current_win(T.wins().input)
		T.keys("<C-w>F", 200)
		T.wait(function() return not T.stats().fullscreen and vim.api.nvim_get_current_tabpage() == origin_tab end, "元のタブの分割へ戻る")
		T.eq(1, vim.o.showtabline, "タブラインの設定が戻る")
		T.eq(T.wins().input, vim.api.nvim_get_current_win(), "入力欄にフォーカスが残る")
		T.eq(split_width, vim.api.nvim_win_get_width(T.wins().pane), "元の分割幅")
		T.eq(editor_count, #T.wins().editors, "元タブのエディタ分割がそのまま")
		wait_image_matches_pane(8, 17, "分割幅の画像")
	end)

	T.it("フルスクリーンで隠すと元のタブとタブライン設定に戻り、出し直すとフルスクリーンのまま戻る", function()
		vim.o.showtabline = 2
		local origin_tab = vim.api.nvim_get_current_tabpage()
		T.open({ fullscreen = true })
		T.ask("隠す前の質問")
		enter_pane()

		T.keys("q", 200)
		T.wait(function() return not T.stats().visible end, "隠れる")
		T.eq(origin_tab, vim.api.nvim_get_current_tabpage(), "元のタブへ戻る")
		T.eq(1, #vim.api.nvim_list_tabpages(), "専用タブは閉じる")
		T.eq(2, vim.o.showtabline, "タブライン設定が戻る")
		T.eq(true, T.stats().fullscreen, "フルスクリーンモードを覚えている")

		emakicc.toggle()
		T.wait(function() return T.stats().visible and T.wins().pane end, "出し直す")
		T.eq(true, T.stats().fullscreen, "フルスクリーンで戻る")
		T.eq(vim.o.columns, vim.api.nvim_win_get_width(T.wins().pane), "全幅")
		T.eq(0, vim.o.showtabline, "タブラインを再び隠す")
		T.eq({ "隠す前の質問", "こたえ: 隠す前の質問" }, T.texts(), "会話が続く")
	end)

	T.it("複数タブがあるときでも、隠すとフルスクリーンに入る前にいたタブへ戻る", function()
		local tab1 = vim.api.nvim_get_current_tabpage()
		vim.cmd("tabnew")
		vim.cmd("tabprevious")
		T.eq(tab1, vim.api.nvim_get_current_tabpage())

		T.open({ fullscreen = true })
		emakicc.hide()

		T.eq(tab1, vim.api.nvim_get_current_tabpage(), "tab1 に戻る")
	end)

	T.it("フルスクリーンタブが最後の1タブになっても、隠す・閉じるでエラーにならない", function()
		vim.o.showtabline = 1
		T.open({ fullscreen = true })
		T.normal()
		vim.cmd("tabonly")
		T.eq(1, #vim.api.nvim_list_tabpages(), "フルスクリーンタブだけ")

		emakicc.hide()

		T.eq(false, T.stats().visible, "隠れている")
		T.eq(nil, T.wins().pane, "会話画面は外れている")
		T.eq(1, vim.o.showtabline, "タブライン設定が戻る")

		-- 再度開いて、今度は最後の1タブのまま close()
		emakicc.toggle()
		T.wait(function() return T.stats().visible and T.wins().pane end, "出し直す")
		T.normal()
		vim.cmd("tabonly")
		emakicc.close()

		T.eq(nil, T.stats(), "閉じている")
		T.eq(1, vim.o.showtabline, "タブライン設定が戻る")
	end)
end)

T.describe("別タブとの行き来・他機能との連携", function()
	T.it("別タブへ移るとタブライン設定が戻り、エディタのマウス操作を奪わず、<leader>ac でフルスクリーンタブへ戻れる", function()
		vim.o.showtabline = 1
		local origin_tab = vim.api.nvim_get_current_tabpage()
		T.open({ fullscreen = true })
		T.ask("scenario:long")
		local fs_tab = vim.api.nvim_get_current_tabpage()
		T.page("emakicc.scrollTo(500)")
		T.normal()

		-- エディタタブへ移る
		vim.api.nvim_set_current_tabpage(origin_tab)
		T.eq(1, vim.o.showtabline, "別タブではタブライン設定が戻る")
		vim.cmd("normal! gg")
		local top = vim.fn.line("w0")

		-- エディタ上のホイールはエディタに効き、会話画面は動かない
		T.mouse(65, 5, 10)
		T.wait(function() return vim.fn.line("w0") > top end, "エディタがスクロールする")
		T.eq(500, T.page("scrollY"), "別タブの会話画面は動かない")

		-- <leader>ac で作り直さずフルスクリーンタブへ戻る
		T.keys(" ac", 200)
		T.wait(function() return vim.api.nvim_get_current_tabpage() == fs_tab end, "同じフルスクリーンタブへ戻る")
		T.eq(0, vim.o.showtabline, "戻るとタブラインを隠す")
		T.eq(T.wins().input, vim.api.nvim_get_current_win(), "入力欄にいる")
	end)

	T.it("別タブにいる間に端末の大きさが変わっても、フルスクリーンタブへ戻ると新しい全幅に追従する", function()
		local origin_tab = vim.api.nvim_get_current_tabpage()
		T.open({ fullscreen = true })
		local fs_tab = vim.api.nvim_get_current_tabpage()
		T.normal()

		vim.api.nvim_set_current_tabpage(origin_tab)
		T.resize_terminal(120, 36, 8, 17)

		vim.api.nvim_set_current_tabpage(fs_tab)
		local size = wait_image_matches_pane(8, 17, "リサイズ後の全幅画像")
		T.eq(120, size.cols, "新しい端末幅")
		T.eq(size, placeholder_grid(), "位置決めの文字も更新")
	end)

	T.it("フルスクリーン中の gf で、専用タブを壊さず元のタブのエディタでファイルを開く", function()
		vim.fn.mkdir("host", "p")
		local lines = {}
		for i = 1, 50 do
			lines[i] = "line " .. i
		end
		vim.fn.writefile(lines, "host/main.ts")
		local origin_tab = vim.api.nvim_get_current_tabpage()
		local origin_win = vim.api.nvim_get_current_win()

		T.open({ fullscreen = true })
		local fs_tab = vim.api.nvim_get_current_tabpage()
		T.ask("scenario:refs")
		T.page("window.scrollTo(0, 0)")
		enter_pane()

		T.keys("gf")
		T.wait(function() return T.page([[document.querySelectorAll("#hints .hint").length]]) == 4 end, "目印")
		T.keys("s")

		T.wait(function()
			return vim.api.nvim_get_current_tabpage() == origin_tab
				and vim.fn.fnamemodify(vim.api.nvim_buf_get_name(0), ":.") == "host/main.ts"
		end, "元タブでファイルを開く")
		T.eq(origin_win, vim.api.nvim_get_current_win(), "元のエディタウィンドウ")
		T.eq(42, vim.api.nvim_win_get_cursor(0)[1], "行")
		T.ok(vim.api.nvim_tabpage_is_valid(fs_tab), "フルスクリーンタブは残っている")
		-- フルスクリーンタブにはエディタが割り込んでいない
		T.eq(2, #vim.api.nvim_tabpage_list_wins(fs_tab), "専用タブは会話画面と入力欄のまま")
	end)

	T.it("別タブからビジュアル選択を <C-l> で送ると、フルスクリーンタブの入力欄に入る", function()
		local origin_tab = vim.api.nvim_get_current_tabpage()
		T.open({ fullscreen = true })
		local fs_tab = vim.api.nvim_get_current_tabpage()
		T.normal()

		vim.api.nvim_set_current_tabpage(origin_tab)
		vim.api.nvim_win_set_cursor(0, { 3, 0 })
		T.keys("V2j<C-l>", 200)

		T.wait(function() return vim.api.nvim_get_current_tabpage() == fs_tab end, "フルスクリーンタブへ移る")
		local input_lines = vim.api.nvim_buf_get_lines(vim.api.nvim_win_get_buf(T.wins().input), 0, -1, false)
		T.contains(table.concat(input_lines, "\n"), "@sample.lua#L3-5")
	end)

	T.it("フルスクリーン中の拡大ビューア(z)や f でレイアウトが壊れない", function()
		T.open({ fullscreen = true })
		T.ask("scenario:wide")
		enter_pane()
		local pane = T.wins().pane

		-- f はすでに全幅なので何もしない
		T.keys("f", 150)
		T.eq(vim.o.columns, vim.api.nvim_win_get_width(pane), "f 後も全幅のまま")

		-- z でビューアを開いて閉じても全幅のまま
		T.keys("z", 200)
		T.wait(function() return viewer().open end, "ビューアが開く")
		T.eq(vim.o.columns, vim.api.nvim_win_get_width(pane), "ビューア中も全幅")
		T.keys("q", 200)
		T.wait(function() return not viewer().open end, "ビューアが閉じる")
		T.eq(vim.o.columns, vim.api.nvim_win_get_width(pane), "閉じた後も全幅のまま")
		T.eq(true, T.stats().fullscreen, "フルスクリーンのまま")
	end)

	T.it("フルスクリーン中の gd で差分タブを開き、q で閉じるとフルスクリーンに戻る", function()
		vim.o.showtabline = 1
		T.open({ fullscreen = true })
		local fs_tab = vim.api.nvim_get_current_tabpage()
		T.ask("scenario:edit-diff")
		enter_pane()
		T.keys("gg")

		T.keys("gd")
		T.wait(function() return vim.api.nvim_get_current_tabpage() ~= fs_tab end, "差分タブが開く")
		T.eq(1, vim.o.showtabline, "差分タブではタブライン設定が戻る")

		T.keys("q")
		T.wait(function() return vim.api.nvim_get_current_tabpage() == fs_tab end, "フルスクリーンに戻る")
		T.eq(0, vim.o.showtabline, "戻るとタブラインを隠す")
		T.eq(vim.o.columns, vim.api.nvim_win_get_width(T.wins().pane), "全幅のまま")
	end)

	T.it("statusLine フッターも端末の全幅で表示される", function()
		local dir = vim.env.HOME .. "/.claude"
		vim.fn.mkdir(dir, "p")
		local script = vim.env.HOME .. "/fs-statusline.py"
		vim.fn.writefile({ "#!/usr/bin/env python3", "import sys; sys.stdin.read(); print('fs-footer-ok')" }, script)
		vim.fn.setfperm(script, "rwxr-xr-x")
		vim.fn.writefile({ vim.json.encode({ statusLine = { type = "command", command = script } }) }, dir .. "/settings.json")

		T.open({ fullscreen = true })
		T.ask("こんにちは")

		T.wait(function() return T.wins().status ~= nil end, "statusLine の表示")
		T.eq(vim.o.columns, vim.api.nvim_win_get_width(T.wins().status), "statusLine も全幅")
		T.eq(vim.o.columns, vim.api.nvim_win_get_width(T.wins().pane), "会話画面も全幅")
		pcall(vim.fn.delete, dir .. "/settings.json")
	end)

	T.it("フルスクリーン中に <Cmd+> / <Cmd-> で端末の文字サイズが変わると、会話画面の文字も連動して拡大・縮小する", function()
		T.resize_terminal(160, 48, 16, 34)
		T.open({ fullscreen = true })
		T.ask("scenario:code")
		local base_font = T.page("parseFloat(getComputedStyle(document.body).fontSize)")

		-- <Cmd+> 相当: Retina モニター上で文字を大きくする (16x34 -> 22x46)
		T.resize_terminal(116, 35, 22, 46)
		local grown = wait_image_matches_pane(22, 46, "フルスクリーン拡大後の画像")
		T.eq(116, grown.cols, "全幅を維持")
		local grown_font = T.page("parseFloat(getComputedStyle(document.body).fontSize)")
		T.ok(grown_font > base_font * 1.3, "フルスクリーンでも文字が拡大する")

		-- <Cmd-> 相当: Retina モニター(2xなので物理画素は偶数)上で文字を小さくする (22x46 -> 12x26)
		T.resize_terminal(213, 65, 12, 26)
		local shrunk = wait_image_matches_pane(12, 26, "フルスクリーン縮小後の画像")
		T.eq(213, shrunk.cols, "縮小後も全幅を維持")
		T.eq(2, T.stats().frame.dpr, "dpr=2 を維持")
		local shrunk_font = T.page("parseFloat(getComputedStyle(document.body).fontSize)")
		T.ok(shrunk_font < base_font * 0.8, "フルスクリーンでも文字が縮小する")
	end)
end)

-- 最後に、フルスクリーンタブを開いたまま元のエディタタブで :q したとき Neovim が正常終了することを確かめる
T.at_exit(function()
	local origin_tab = vim.api.nvim_get_current_tabpage()
	T.open({ fullscreen = true })
	T.ask("終了前の会話")
	T.normal()
	vim.api.nvim_set_current_tabpage(origin_tab)
	vim.cmd("q")
	error("フルスクリーンタブが残っていて Neovim が終了しませんでした")
end)
