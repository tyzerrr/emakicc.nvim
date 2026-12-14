-- 会話画面の中でのキー操作・マウス操作と、図の拡大ビューア
local T = require("e2e")
local emakicc = require("emakicc")

local IMAGE_ID = require("emakicc.kitty").image_id(vim.fn.getpid())

local function scroll_y()
	return T.page("scrollY")
end

local function viewer()
	return T.page("emakicc.viewerState()")
end

-- 会話画面のウィンドウへ移る(ノーマルモードで)
local function enter_pane()
	T.normal()
	vim.api.nvim_set_current_win(T.wins().pane)
	T.sleep(40)
end

-- ページの中の位置(見た目の画素)を、画面上のマス(行, 列)に直す
local function cell_at(x, y)
	local origin = vim.fn.win_screenpos(T.wins().pane)
	return origin[1] + math.floor(y / 17), origin[2] + math.floor(x / 8)
end

local function center_of(selector)
	local p = T.page(string.format([[(() => { const r = document.querySelector(%s).getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()]], vim.json.encode(selector)))
	return p[1], p[2]
end

local function deletes()
	return vim.tbl_filter(function(c)
		return c.a == "d"
	end, T.term())
end

T.describe("会話画面でのキー操作", function()
	T.before_each(function()
		T.open()
		T.ask("scenario:long")
		enter_pane()
	end)

	T.it("j と k でカーソル行を上下に動かせる", function()
		T.keys("gg")
		T.wait(function() return T.page("emakicc.vim.state().line") == 1 end, "先頭行")

		T.keys("j")
		T.wait(function() return T.page("emakicc.vim.state().line") == 2 end, "1行下へ")
		T.keys("3j")
		T.wait(function() return T.page("emakicc.vim.state().line") == 5 end, "3行下へ")
		T.keys("2k")
		T.wait(function() return T.page("emakicc.vim.state().line") == 3 end, "2行上へ")
	end)

	T.it("Ctrl-D / Ctrl-U は半画面、Ctrl-F / Ctrl-B は1画面ぶん動く", function()
		T.page("emakicc.scrollTo(1500)")
		local page = T.stats().frame.height

		T.keys("<C-d>")
		T.wait(function() return scroll_y() == 1500 + page / 2 end, "半画面下へ")
		T.keys("<C-u>")
		T.wait(function() return scroll_y() == 1500 end, "半画面上へ")
		T.keys("<C-b>")
		T.wait(function() return scroll_y() == 1500 - page end, "1画面上へ")
		T.keys("<C-f>")
		T.wait(function() return scroll_y() == 1500 end, "1画面下へ")
	end)

	T.it("Ctrl-E / Ctrl-Y は1行ぶんほど動く", function()
		T.page("emakicc.scrollTo(500)")

		T.keys("<C-e>")
		T.wait(function() return scroll_y() == 520 end, "下へ20")
		T.keys("<C-y>")
		T.wait(function() return scroll_y() == 500 end, "上へ20")
	end)

	T.it("gg で先頭、G で末尾へ移る", function()
		T.keys("gg")
		T.wait(function() return scroll_y() == 0 end, "先頭")
		T.keys("G")
		T.wait(function() return scroll_y() == T.page("emakicc.maxScroll()") end, "末尾")
	end)

	T.it("スクロールしても、Neovim 側のカーソルやバッファは動かない(画像の位置がずれない)", function()
		local pane = T.wins().pane
		local cursor, top = vim.api.nvim_win_get_cursor(pane), vim.fn.line("w0", pane)

		T.keys("jjjkG")
		T.keys("gg")
		T.keys("<C-d><C-f>")

		T.eq(cursor, vim.api.nvim_win_get_cursor(pane), "カーソル")
		T.eq(top, vim.fn.line("w0", pane), "表示している先頭の行")
	end)

	T.it("i / a / Enter で入力欄に移って打ち始められる", function()
		for _, key in ipairs({ "i", "a", "<CR>" }) do
			enter_pane()

			T.keys(key)

			T.eq(T.wins().input, vim.api.nvim_get_current_win(), key .. " で入力欄へ")
			T.eq("i", vim.api.nvim_get_mode().mode, key .. " で挿入モード")
		end
	end)

	T.it("Ctrl-C で応答を中断する", function()
		emakicc.prompt("scenario:slow")
		T.wait(function() return #T.items() == 4 end, "応答の途中")

		T.raw("\3")
		T.idle()

		T.ok(not T.items()[4].text:find("ゆっくり49", 1, true), "最後まで出力していない")
	end)

	T.it("Esc でも応答を中断する", function()
		enter_pane()
		local before = #T.items()
		emakicc.prompt("scenario:slow")
		T.wait(function() return #T.items() == before + 2 end, "応答の途中")

		T.keys("<Esc>")
		T.idle()

		T.ok(not T.items()[before + 2].text:find("ゆっくり49", 1, true), "最後まで出力していない")
	end)

	T.it("q で会話画面を隠し、端末に画像を消す命令を送る", function()
		local before = #deletes()

		T.keys("q", 300)

		T.eq(nil, T.wins().pane, "会話画面")
		T.eq(nil, T.wins().input, "入力欄")
		T.eq(false, T.stats().visible, "隠れている")
		local last = T.wait(function() return #deletes() > before and deletes()[#deletes()] end, "画像を消す命令")
		T.eq({ a = "d", d = "I", i = IMAGE_ID }, { a = last.a, d = last.d, i = last.i }, "命令の中身")
	end)

	T.it("f で全幅に広げ、もう一度押すと元の幅に戻る。端末へ送る画像のマス数も変わる", function()
		local pane = T.wins().pane
		local width = vim.api.nvim_win_get_width(pane)

		T.keys("f", 300)
		T.wait(function() return vim.api.nvim_win_get_width(pane) > 150 end, "全幅")
		local wide = vim.api.nvim_win_get_width(pane)
		T.wait(function()
			local t = T.term()
			return t[#t].a == "T" and t[#t].c == wide and t[#t].size[1] == wide * 8
		end, "全幅の画像")

		T.keys("f", 300)
		T.wait(function() return vim.api.nvim_win_get_width(pane) == width end, "元の幅")
		T.wait(function()
			local t = T.term()
			return t[#t].a == "T" and t[#t].c == width and t[#t].size[1] == width * 8
		end, "元の幅の画像")
	end)
end)

T.describe("隠す・出す", function()
	T.it("隠しても会話は残り、出し直すと同じ会話の続きから使える", function()
		T.open()
		T.ask("隠す前の質問")
		local host = T.host_pids()

		emakicc.toggle()
		T.eq(nil, T.wins().pane, "隠れている")
		emakicc.toggle()
		T.wait(function() return T.wins().pane end, "出し直す")

		T.eq(host, T.host_pids(), "ホストは動いたまま")
		T.eq({ "隠す前の質問", "こたえ: 隠す前の質問" }, T.texts(), "会話")
		T.ask("出した後の質問")
		T.eq(4, #T.items(), "続きとして答えが付く")
	end)

	T.it("出し直したとき、画面が変わっていなくても端末へ画像を送り直す", function()
		T.open()
		T.ask("こんにちは")
		emakicc.toggle()
		T.sleep(300)
		local before = #T.term()

		emakicc.toggle()

		T.wait(function()
			for i = before + 1, #T.term() do
				if T.term()[i].a == "T" then
					return true
				end
			end
		end, "画像の送り直し")
	end)

	T.it("隠している間に届いた応答も、出し直したときに見える", function()
		T.open()
		emakicc.prompt("scenario:slow")
		T.wait(function() return #T.items() == 2 end, "応答の途中")
		emakicc.toggle()
		local frames = T.stats().frames
		T.sleep(1500)
		T.eq(frames, T.stats().frames, "隠している間は端末へ画像を送らない")

		emakicc.interrupt()
		emakicc.toggle()
		T.wait(function() return T.wins().pane end, "出し直す")
		T.idle()

		T.ok(T.items()[2].text:find("ゆっくり5", 1, true), "隠している間の出力が出ている")
		T.eq(0, T.stats().unconsumed, "読まれなかった画像ファイルの知らせはまだない")
	end)

	T.it("隠している間に端末の大きさが変わっていたら、出し直したときの大きさで描く", function()
		T.open()
		T.ask("こんにちは")
		emakicc.toggle()

		T.resize_terminal(120, 40, 8, 17)
		emakicc.toggle()
		T.wait(function() return T.wins().pane end, "出し直す")

		local pane = T.wins().pane
		local cols, rows = vim.api.nvim_win_get_width(pane), vim.api.nvim_win_get_height(pane)
		T.eq(math.floor(120 * 0.45), cols, "幅は今の画面の割合")
		T.wait(function()
			local t = T.term()
			return t[#t].a == "T" and vim.deep_equal(t[#t].size, { cols * 8, rows * 17 }) and t[#t].c == cols and t[#t].r == rows
		end, "今の大きさの画像")
	end)
end)

T.describe("マウス", function()
	T.before_each(function()
		T.open()
		T.ask("scenario:long")
		T.normal()
	end)

	T.it("会話画面の上でホイールを回すと、カーソルがエディタにあっても会話がスクロールする", function()
		vim.api.nvim_set_current_win(T.wins().editors[1])
		T.page("emakicc.scrollTo(500)")
		local row, col = cell_at(100, 200)
		local top = vim.fn.line("w0")

		T.mouse(65, row, col)
		T.wait(function() return scroll_y() > 500 end, "下へ")
		local step = scroll_y() - 500
		T.eq(math.floor(3 * T.stats().frame.height / T.stats().frame.rows), step, "1回で3行ぶん")
		T.mouse(64, row, col)
		T.wait(function() return scroll_y() == 500 end, "上へ")

		T.eq(T.wins().editors[1], vim.api.nvim_get_current_win(), "フォーカスは移らない")
		T.eq(top, vim.fn.line("w0"), "エディタはスクロールしない")
	end)

	T.it("エディタの上でのホイールは、これまでどおりエディタをスクロールする", function()
		vim.api.nvim_set_current_win(T.wins().editors[1])
		T.page("emakicc.scrollTo(500)")
		vim.cmd("normal! gg")

		T.mouse(65, 5, 10)

		T.wait(function() return vim.fn.line("w0", T.wins().editors[1]) > 1 end, "エディタのスクロール")
		T.eq(500, scroll_y(), "会話は動かない")
	end)

	T.it("入力欄で打っている最中でも、会話画面の上のホイールは効く", function()
		vim.api.nvim_set_current_win(T.wins().input)
		T.keys("i打ちかけ")
		T.page("emakicc.scrollTo(500)")
		local row, col = cell_at(100, 200)

		T.mouse(65, row, col)

		T.wait(function() return scroll_y() > 500 end, "下へ")
		T.eq("i", vim.api.nvim_get_mode().mode, "挿入モードのまま")
		T.eq({ "打ちかけ" }, vim.api.nvim_buf_get_lines(vim.api.nvim_win_get_buf(T.wins().input), 0, -1, false), "入力は変わらない")
	end)

	T.it("会話画面をクリックすると、フォーカスが会話画面に移る", function()
		vim.api.nvim_set_current_win(T.wins().editors[1])
		local row, col = cell_at(100, 200)

		T.mouse(0, row, col)
		T.mouse(0, row, col, true)

		T.wait(function() return vim.api.nvim_get_current_win() == T.wins().pane end, "フォーカスの移動")
	end)

	T.it("閉じると、ホイールやクリックの割り当てを元に戻す", function()
		-- 利用者が自分の割り当てを持っている状態で開く
		emakicc.close()
		T.normal()
		vim.keymap.set("n", "<ScrollWheelDown>", "<Cmd>let g:wheel_hit = 1<CR>")

		T.open()
		T.contains(vim.fn.maparg("<ScrollWheelDown>", "n", false, true).desc or "", "emakicc", "開いている間は emakicc が受ける")
		emakicc.close()
		T.normal()

		T.eq("<Cmd>let g:wheel_hit = 1<CR>", vim.fn.maparg("<ScrollWheelDown>", "n"), "利用者の割り当てに戻る")
		T.eq("", vim.fn.maparg("<LeftMouse>", "n"), "なかった割り当ては消す")
		vim.keymap.del("n", "<ScrollWheelDown>")
	end)

	T.it("利用者の割り当ては、会話画面の外では開いている間も効く", function()
		emakicc.close()
		T.normal()
		vim.g.wheel_hit = 0
		vim.keymap.set("n", "<ScrollWheelDown>", "<Cmd>let g:wheel_hit += 1<CR>")
		T.open()
		T.normal()
		vim.api.nvim_set_current_win(T.wins().editors[1])

		T.mouse(65, 5, 10)

		T.wait(function() return vim.g.wheel_hit == 1 end, "利用者の割り当てが動く")
		emakicc.close()
		vim.keymap.del("n", "<ScrollWheelDown>")
	end)

	T.it("利用者の割り当てが Lua の関数でも、会話画面の外では開いている間も効く", function()
		emakicc.close()
		T.normal()
		local hits = 0
		vim.keymap.set("n", "<ScrollWheelUp>", function() hits = hits + 1 end)
		T.open()
		T.normal()
		vim.api.nvim_set_current_win(T.wins().editors[1])

		T.mouse(64, 5, 10)
		T.wait(function() return hits == 1 end, "利用者の関数が動く")
		-- 会話画面の上では、会話のスクロールに使う
		T.ask("scenario:long")
		T.normal()
		local row, col = cell_at(100, 200)
		local y = scroll_y()
		T.mouse(64, row, col)
		T.wait(function() return scroll_y() < y end, "会話が上へ")

		T.eq(1, hits, "会話画面の上では利用者の関数を呼ばない")
		emakicc.close()
		vim.keymap.del("n", "<ScrollWheelUp>")
	end)
end)

T.describe("図の拡大ビューア", function()
	T.before_each(function()
		T.open()
		T.ask("scenario:wide")
		T.normal()
	end)

	T.it("<leader>az で開き、会話画面を全幅に広げてフォーカスを移す", function()
		vim.api.nvim_set_current_win(T.wins().editors[1])
		local pane = T.wins().pane
		local width = vim.api.nvim_win_get_width(pane)

		T.keys(" az", 300)

		T.wait(function() return viewer().open end, "ビューアが開く")
		T.wait(function() return vim.api.nvim_win_get_width(pane) > 150 end, "全幅")
		T.eq(pane, vim.api.nvim_get_current_win(), "会話画面にいる")
		T.wait(function() return viewer().stage.w == vim.api.nvim_win_get_width(pane) * 8 end, "広がった表示領域に合わせる")

		T.keys("q", 300)
		T.wait(function() return not viewer().open end, "ビューアが閉じる")
		T.wait(function() return vim.api.nvim_win_get_width(pane) == width end, "元の幅に戻る")
		T.ok(T.wins().pane, "1回目の q では会話画面は隠れない")
	end)

	T.it("会話画面の z でも開閉できる", function()
		enter_pane()

		T.keys("z", 300)
		T.wait(function() return viewer().open end, "開く")
		T.keys("z", 300)
		T.wait(function() return not viewer().open end, "閉じる")
	end)

	T.it("拡大ボタンをクリックして開ける", function()
		local x, y = center_of(".conv:not([hidden]) .expand")
		local row, col = cell_at(x, y)

		T.mouse(0, row, col)
		T.mouse(0, row, col, true)

		T.wait(function() return viewer().open end, "ビューアが開く")
		T.wait(function() return vim.api.nvim_win_get_width(T.wins().pane) > 150 end, "全幅")
	end)

	T.it("開いている間、i で拡大、o で縮小、r で全体表示に戻る", function()
		enter_pane()
		T.keys("z", 300)
		T.wait(function() return viewer().open and viewer().stage.w > 1200 end, "開く")
		local fitted = viewer().scale

		T.keys("i")
		T.wait(function() return math.abs(viewer().scale - fitted * 1.25) < 1e-6 end, "拡大")
		T.eq(T.wins().pane, vim.api.nvim_get_current_win(), "i を押しても入力欄へは移らない")
		T.keys("oo")
		T.wait(function() return math.abs(viewer().scale - fitted * 1.25 * 0.8 * 0.8) < 1e-6 end, "縮小")
		T.keys("r")
		T.wait(function() return math.abs(viewer().scale - fitted) < 1e-6 end, "全体表示")
	end)

	T.it("開いている間、hjkl は会話ではなく図を動かす", function()
		enter_pane()
		T.keys("z", 300)
		T.wait(function() return viewer().open and viewer().stage.w > 1200 end, "開く")
		T.keys("iii")
		local before, y = viewer(), scroll_y()

		T.keys("l")
		T.wait(function() return viewer().x < before.x end, "図が左へ(右側が見える)")
		T.keys("j")
		T.wait(function() return viewer().y < before.y end, "図が上へ(下側が見える)")
		T.eq(y, scroll_y(), "会話は動かない")
	end)

	T.it("Ctrl+ホイールは1回あたり約3%ずつ拡大縮小する(回しすぎて図を見失わない)", function()
		enter_pane()
		T.keys("z", 300)
		T.wait(function() return viewer().open and viewer().stage.w > 1200 end, "開く")
		local before = viewer().scale
		local origin = vim.fn.win_screenpos(T.wins().pane)

		T.mouse(64 + 16, origin[1] + 10, origin[2] + 40)

		T.wait(function() return viewer().scale ~= before end, "拡大")
		T.near(before * math.exp(0.03), viewer().scale, before * 0.002, "約3%の拡大")
	end)

	T.it("ドラッグで図を動かせる", function()
		enter_pane()
		T.keys("z", 300)
		T.wait(function() return viewer().open and viewer().stage.w > 1200 end, "開く")
		T.keys("ii")
		local before = viewer()
		local origin = vim.fn.win_screenpos(T.wins().pane)
		local row, col = origin[1] + 15, origin[2] + 60

		T.mouse(0, row, col)
		T.mouse(32, row + 2, col - 10)
		T.mouse(0, row + 2, col - 10, true)

		T.wait(function() return viewer().x ~= before.x end, "移動")
		T.near(before.x - 80, viewer().x, 1, "10マスぶん左へ")
		T.near(before.y + 34, viewer().y, 1, "2マスぶん下へ")
	end)

	T.it("Esc で閉じる", function()
		enter_pane()
		T.keys("z", 300)
		T.wait(function() return viewer().open end, "開く")

		T.keys("<Esc>", 300)

		T.wait(function() return not viewer().open end, "閉じる")
	end)

	T.it("拡大してから q で閉じると、端末の画像は元の幅の画面に戻る", function()
		-- 高精細な画面では全幅のコマが大きく、Chrome から届くのが、幅を戻した後のコマより遅れることがある。
		-- 遅れて届いた全幅のコマを出すと、元の幅の会話画面に横へつぶれた絵が残る。
		emakicc.close()
		T.normal()
		T.resize_terminal(250, 70, 16, 34)
		T.open()
		T.ask("scenario:wide")
		enter_pane()
		local pane = T.wins().pane
		local width, height = vim.api.nvim_win_get_width(pane), vim.api.nvim_win_get_height(pane)
		local function last_image()
			local term = T.term()
			for i = #term, 1, -1 do
				if term[i].a == "T" then
					return { cols = term[i].c, size = term[i].size }
				end
			end
		end

		-- 数回に1回しか起きないので繰り返す
		for _ = 1, 5 do
			T.keys("z", 0)
			T.wait(function() return viewer().open and viewer().stage.w > 1900 end, "全幅で開く")
			T.keys("iii", 0)
			T.wait(function() return viewer().scale > 1.3 end, "拡大")
			T.keys("q", 0)
			T.wait(function() return not viewer().open and vim.api.nvim_win_get_width(pane) == width end, "閉じて元の幅に戻る")

			local expected = { cols = width, size = { width * 16, height * 34 } }
			-- 遅れたコマは、正しいコマの後に届く。端末の記録も、混んでいると遅れて書かれる。
			-- 記録が増えなくなってから、最後に残った画像を確かめる。
			T.wait(function()
				local count = #T.term()
				T.sleep(400)
				return #T.term() == count and vim.deep_equal(expected, last_image())
			end, "最後に残るのは、元の幅のコマ")
		end
	end)

	T.it("自分で全幅にしていたときは、ビューアを閉じても全幅のまま", function()
		enter_pane()
		local pane = T.wins().pane
		T.keys("f", 300)
		T.wait(function() return vim.api.nvim_win_get_width(pane) > 150 end, "全幅")

		T.keys("z", 300)
		T.wait(function() return viewer().open end, "開く")
		T.keys("q", 300)
		T.wait(function() return not viewer().open end, "閉じる")

		T.ok(vim.api.nvim_win_get_width(pane) > 150, "全幅のまま")
	end)

	T.it("viewer_fullwidth = false なら、ビューアを開いても幅を変えない", function()
		emakicc.close()
		T.normal()
		T.open({ viewer_fullwidth = false })
		T.ask("scenario:wide")
		enter_pane()
		local pane = T.wins().pane
		local width = vim.api.nvim_win_get_width(pane)

		T.keys("z", 300)
		T.wait(function() return viewer().open end, "開く")

		T.eq(width, vim.api.nvim_win_get_width(pane), "幅")
	end)

	T.it("ビューアを開いたまま会話画面を隠して出し直しても、操作できる状態に戻る", function()
		enter_pane()
		local pane_width = vim.api.nvim_win_get_width(T.wins().pane)
		T.keys("z", 300)
		T.wait(function() return viewer().open end, "開く")

		emakicc.hide()
		emakicc.toggle()
		T.wait(function() return T.wins().pane end, "出し直す")
		enter_pane()
		T.keys("q", 300)
		T.wait(function() return not viewer().open end, "ビューアを閉じる")

		T.eq(pane_width, vim.api.nvim_win_get_width(T.wins().pane), "幅は割合どおり")
		T.keys("j")
		T.ok(T.wins().pane, "会話画面は出たまま")
	end)
end)

T.describe("ピンチでの拡大縮小", function()
	local file_seq = 0
	local pinch_file

	-- トラックパッドでの操作の代わりに、補助プログラムの代役へ「広げた量」を渡す
	local function pinch(amount)
		local f = assert(io.open(pinch_file, "a"))
		f:write(string.format("m %.4f\n", amount))
		f:close()
	end

	local function pinch_running()
		return T.stats().pinch
	end

	local function open_with_pinch(opts)
		file_seq = file_seq + 1
		pinch_file = vim.env.EMAKICC_E2E_DIR .. "/pinch-" .. file_seq .. ".txt"
		assert(io.open(pinch_file, "w")):close()
		T.open(vim.tbl_extend("force", { pinch_cmd = { vim.env.EMAKICC_E2E_ROOT .. "/e2e/fake-pinch.sh", pinch_file } }, opts or {}))
		T.ask("scenario:wide")
		enter_pane()
	end

	local function open_viewer()
		T.keys("z", 0)
		T.wait(function() return viewer().open and viewer().stage.w > 1200 end, "全幅で開く")
		T.wait(pinch_running, "ピンチを受け取り始める")
	end

	T.it("ビューアを開いている間、広げると拡大し、つまむと縮小する", function()
		open_with_pinch()
		open_viewer()
		local before = viewer().scale

		pinch(0.1)
		T.wait(function() return math.abs(viewer().scale - before * 1.1) < before * 0.001 end, "1.1倍に拡大")
		pinch(-0.2)
		T.wait(function() return math.abs(viewer().scale - before * 1.1 * 0.8) < before * 0.001 end, "0.8倍に縮小")
	end)

	T.it("ポインタの下にある図の点を動かさずに拡大する(クリックしていなくても、動かしただけの位置を使う)", function()
		open_with_pinch()
		open_viewer()
		local fitted = viewer().scale
		T.keys("ii")
		-- 拡大が済む前の位置を基準にすると、ピンチの前後を比べられない
		T.wait(function() return math.abs(viewer().scale - fitted * 1.25 * 1.25) < 1e-6 end, "キーでの拡大")
		local origin = vim.fn.win_screenpos(T.wins().pane)
		-- ボタンを押さずに動かす(35)。会話画面の左から30マス、上から10マスの位置。
		T.mouse(35, origin[1] + 10, origin[2] + 30)
		local px, py = 30.5 * 8, 10.5 * 17
		local before = viewer()

		pinch(0.2)

		T.wait(function() return viewer().scale > before.scale * 1.19 end, "拡大")
		local after = viewer()
		T.near((px - before.x) / before.scale, (px - after.x) / after.scale, 0.5, "ポインタの下の点(横)")
		T.near((py - before.y) / before.scale, (py - after.y) / after.scale, 0.5, "ポインタの下の点(縦)")
	end)

	T.it("ビューアを閉じたら受け取るのをやめ、動かしただけの位置を受け取る設定も元に戻す", function()
		vim.o.mousemoveevent = false
		open_with_pinch()
		T.eq(false, pinch_running(), "開く前は動かさない")
		open_viewer()
		T.eq(true, vim.o.mousemoveevent, "開いている間は、動かしただけの位置を受け取る")

		T.keys("q", 0)

		T.wait(function() return not viewer().open and not pinch_running() end, "閉じて、受け取るのをやめる")
		T.eq(false, vim.o.mousemoveevent, "元に戻す")
	end)

	T.it("会話画面を隠している間は受け取らず、出し直すとまた受け取る", function()
		open_with_pinch()
		open_viewer()

		emakicc.hide()
		T.wait(function() return not pinch_running() end, "受け取るのをやめる")
		emakicc.toggle()

		T.wait(pinch_running, "また受け取る")
	end)

	T.it("Neovim が前面にないときのピンチは使わない(ほかのアプリの上でのピンチも届くため)", function()
		open_with_pinch()
		open_viewer()
		local before = viewer().scale

		-- 端末が「前面でなくなった」と知らせる
		T.raw("\27[O")
		T.wait(function() return T.stats().focused == false end, "前面でなくなる")
		pinch(0.3)
		T.raw("\27[I")
		T.wait(function() return T.stats().focused == true end, "前面に戻る")
		pinch(0.1)

		T.wait(function() return viewer().scale ~= before end, "前面に戻った後のピンチ")
		T.near(before * 1.1, viewer().scale, before * 0.001, "前面でなかった間の分は入らない")
	end)

	T.it("pinch_zoom = false なら、補助プログラムを動かさない", function()
		T.open({ pinch_zoom = false, pinch_cmd = { vim.env.EMAKICC_E2E_ROOT .. "/e2e/fake-pinch.sh", vim.env.EMAKICC_E2E_DIR .. "/pinch-off.txt" } })
		T.ask("scenario:wide")
		enter_pane()
		T.keys("z", 0)
		T.wait(function() return viewer().open and viewer().stage.w > 1200 end, "全幅で開く")
		T.sleep(200)

		T.eq(false, pinch_running(), "動かさない")
	end)

	T.it("端末に「入力監視」の許可がなければ、そのことを知らせる", function()
		-- 補助プログラムは、許可がないと終了コード 2 で終わる
		T.open({ pinch_cmd = { "sh", "-c", "exit 2" } })
		T.ask("scenario:wide")
		enter_pane()
		T.keys("z", 0)

		T.notified("入力監視")
		T.wait(function() return viewer().open end, "ビューアは開く")
	end)

	T.it("閉じると、補助プログラムを残さない", function()
		open_with_pinch()
		open_viewer()

		emakicc.close()

		T.wait(function()
			return vim.trim(vim.fn.system({ "pgrep", "-f", pinch_file })) == ""
		end, "補助プログラムの終了")
	end)
end)
