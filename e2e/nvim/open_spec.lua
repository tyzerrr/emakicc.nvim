-- 会話画面を開いたときのウィンドウと、端末へ送る画像の命令
local T = require("e2e")
local emakicc = require("emakicc")

local IMAGE_ID = require("emakicc.kitty").image_id(vim.fn.getpid())
local PLACEHOLDER = vim.fn.nr2char(0x10EEEE)

-- 端末が最後に受け取った「画像を表示する」命令。from 番目までの命令は数えない。
-- 端末の記録は前のテストの分も残っている。開いた直後は今回の画像がまだ記録されていないことがあり、
-- そのとき前のテストの画像を今回のものとして返してしまわないようにする。
local function last_image(from)
	local term = T.term()
	for i = #term, from + 1, -1 do
		if term[i].a == "T" then
			return term[i]
		end
	end
end

T.describe("会話画面を開く", function()
	T.it("右側に会話画面、その下に入力欄を作り、入力欄で打ち始められる状態にする", function()
		local editor = vim.api.nvim_get_current_win()

		T.open()

		local wins = T.wins()
		T.eq({ editor }, wins.editors, "エディタのウィンドウはそのまま残る")
		T.ok(wins.pane and wins.input, "会話画面と入力欄がある")
		T.eq(wins.input, vim.api.nvim_get_current_win(), "入力欄にいる")
		T.eq("i", vim.api.nvim_get_mode().mode, "挿入モード")
		T.ok(vim.fn.win_screenpos(wins.pane)[2] > vim.fn.win_screenpos(editor)[2], "会話画面はエディタの右")
		T.ok(vim.fn.win_screenpos(wins.input)[1] > vim.fn.win_screenpos(wins.pane)[1], "入力欄は会話画面の下")
		T.eq(vim.fn.win_screenpos(wins.pane)[2], vim.fn.win_screenpos(wins.input)[2], "入力欄は会話画面と同じ幅の位置")
	end)

	T.it("会話画面の幅は画面全体に対する割合、入力欄の高さは行数で決まる", function()
		T.open({ width_percentage = 0.3, input_height = 8 })

		local wins = T.wins()
		T.eq(math.floor(160 * 0.3), vim.api.nvim_win_get_width(wins.pane), "会話画面の幅")
		T.eq(8, vim.api.nvim_win_get_height(wins.input), "入力欄の高さ")
	end)

	T.it("会話画面のウィンドウは、行番号などの飾りを出さない", function()
		vim.wo.cursorcolumn = true
		vim.wo.colorcolumn = "80"
		vim.wo.signcolumn = "yes"

		T.open()

		local pane = T.wins().pane
		T.eq(
			{ number = false, relativenumber = false, signcolumn = "no", cursorline = false, cursorcolumn = false, colorcolumn = "", wrap = false, list = false },
			{
				number = vim.wo[pane].number, relativenumber = vim.wo[pane].relativenumber, signcolumn = vim.wo[pane].signcolumn,
				cursorline = vim.wo[pane].cursorline, cursorcolumn = vim.wo[pane].cursorcolumn, colorcolumn = vim.wo[pane].colorcolumn,
				wrap = vim.wo[pane].wrap, list = vim.wo[pane].list,
			},
			"会話画面のウィンドウの設定"
		)
		T.eq(false, vim.wo[T.wins().input].cursorcolumn, "入力欄にもカーソル列の強調を出さない")
		vim.wo[T.wins().editors[1]].cursorcolumn = false
		vim.wo[T.wins().editors[1]].colorcolumn = ""
		vim.wo[T.wins().editors[1]].signcolumn = "auto"
	end)

	T.it("会話画面のバッファを、画像の位置を示す文字でウィンドウいっぱいに埋める", function()
		T.open()

		local pane = T.wins().pane
		local cols, rows = vim.api.nvim_win_get_width(pane), vim.api.nvim_win_get_height(pane)
		local lines = vim.api.nvim_buf_get_lines(vim.api.nvim_win_get_buf(pane), 0, -1, false)
		T.eq(rows, #lines, "行数")
		for i, line in ipairs(lines) do
			T.eq(cols, select(2, line:gsub(PLACEHOLDER, "")), i .. "行目の文字数")
		end
		T.eq(false, vim.bo[vim.api.nvim_win_get_buf(pane)].modifiable, "利用者が書き換えられない")
	end)

	T.it("会話画面の文字色を、端末が画像を見分けるための色にする", function()
		T.open()

		local pane = T.wins().pane
		T.contains(vim.wo[pane].winhighlight, "Normal:EmakiccImage")
		T.eq(IMAGE_ID, vim.api.nvim_get_hl(0, { name = "EmakiccImage" }).fg, "色の値が画像のID")
		T.eq("", vim.wo[T.wins().input].winhighlight, "入力欄の文字は普通の色で読める")
		T.wait(function()
			local s = T.term_stats()
			return s.image_fg > 0 and s.placeholders >= vim.api.nvim_win_get_width(pane) * vim.api.nvim_win_get_height(pane)
		end, "端末に、その色の位置決めの文字が出る")
	end)

	T.it("端末へ、ウィンドウのマス数に合わせて画像を表示する命令を送る", function()
		local seen = #T.term()
		T.open()

		local pane = T.wins().pane
		local cols, rows = vim.api.nvim_win_get_width(pane), vim.api.nvim_win_get_height(pane)
		local image = T.wait(function() return last_image(seen) end, "画像の命令")
		T.eq(
			{ a = "T", U = 1, i = IMAGE_ID, c = cols, r = rows, f = 100, t = "t", q = 2 },
			{ a = image.a, U = image.U, i = image.i, c = image.c, r = image.r, f = image.f, t = image.t, q = image.q },
			"命令の中身"
		)
		T.eq(true, image.existed, "画像ファイルが存在する")
		T.contains(image.path, "tty-graphics-protocol", "端末が消してよいと認める名前")
	end)

	T.it("画像の画素数は、ウィンドウのマス数×1マスの画素数", function()
		local seen = #T.term()
		T.open()

		local pane = T.wins().pane
		local cols, rows = vim.api.nvim_win_get_width(pane), vim.api.nvim_win_get_height(pane)
		local image = T.wait(function() return last_image(seen) end, "画像の命令")
		T.eq({ cols * 8, rows * 17 }, image.size, "画像の画素数")
		T.eq({ cols * 8, rows * 17, 1 }, T.page("[innerWidth, innerHeight, devicePixelRatio]"), "ページの大きさ")
	end)

	T.it("1マスの画素数は、端末から実際の値を読む(決め打ちの値を使わない)", function()
		T.resize_terminal(160, 48, 9, 20)

		local seen = #T.term()
		T.open()

		local pane = T.wins().pane
		local cols, rows = vim.api.nvim_win_get_width(pane), vim.api.nvim_win_get_height(pane)
		T.eq({ cols * 9, rows * 20 }, T.wait(function() return last_image(seen) end, "画像の命令").size, "画像の画素数")
	end)

	T.it("高精細な画面(1マスの画素数が多い)では、同じ見た目の大きさで画素数だけ2倍にする", function()
		T.resize_terminal(160, 48, 16, 34)

		local seen = #T.term()
		T.open()

		local pane = T.wins().pane
		local cols, rows = vim.api.nvim_win_get_width(pane), vim.api.nvim_win_get_height(pane)
		local image = T.wait(function() return last_image(seen) end, "画像の命令")
		T.eq({ cols * 16, rows * 34 }, image.size, "画像の画素数")
		T.eq({ cols * 8, rows * 17, 2 }, T.page("[innerWidth, innerHeight, devicePixelRatio]"), "ページの大きさ")
		T.eq(2, T.stats().frame.dpr, "倍率")
	end)

	T.it("準備ができたら User EmakiccReady を発火する", function()
		local fired = 0
		local id = vim.api.nvim_create_autocmd("User", { pattern = "EmakiccReady", callback = function() fired = fired + 1 end })

		T.open()

		T.eq(1, fired, "発火した回数")
		vim.api.nvim_del_autocmd(id)
	end)

	T.it("最初の会話のタブができていて、質問を待たずに Claude Code を起動してある", function()
		local function starts()
			return #vim.tbl_filter(function(e) return e.event == "start" end, T.claude_log())
		end
		local before = starts()

		T.open()

		T.eq(1, #T.stats().tabs, "タブの数")
		T.wait(function()
			return starts() == before + 1
		end, "Claude Code の起動")
		T.eq("下の入力欄から Claude Code に話しかけてください", T.page([[document.getElementById("empty").textContent]]), "案内文")
	end)

	T.it("すでに開いているときにもう一度開いても、2つ目を作らない", function()
		T.open()
		local wins, host = #vim.api.nvim_list_wins(), T.host_pids()

		emakicc.open()
		vim.cmd("EmakiccOpen")
		T.sleep(300)

		T.eq(wins, #vim.api.nvim_list_wins(), "ウィンドウの数")
		T.eq(host, T.host_pids(), "ホストのプロセス")
		T.eq(1, #T.stats().tabs, "タブの数")
	end)

	T.it("コマンドからも開ける", function()
		vim.cmd("EmakiccOpen")
		T.wait(function() return T.stats() and T.stats().ready end, "準備", 20000)

		T.ok(T.wins().pane, "会話画面がある")
	end)
end)

T.describe("開くのに失敗したとき", function()
	T.it("bun が見つからなければ、理由を知らせて、ウィンドウを残さない", function()
		local wins = #vim.api.nvim_list_wins()

		emakicc.open({ bun = "/nonexistent/bun" })

		T.contains(T.notified("bun").msg, "/nonexistent/bun")
		T.eq(wins, #vim.api.nvim_list_wins(), "ウィンドウの数")
		T.eq(nil, T.stats(), "開いていない状態に戻る")
	end)

	T.it("失敗した後でも、正しい設定で開き直せる", function()
		emakicc.open({ bun = "/nonexistent/bun" })
		T.notified("bun")

		T.open()

		T.ok(T.wins().pane, "会話画面がある")
	end)

	T.it("Chrome が見つからなければ、理由を知らせて、何も映らない会話画面を残さない", function()
		vim.env.EMAKICC_CHROME = "/nonexistent/chrome"

		emakicc.open()

		local n = T.notified("Chrome", 20000)
		vim.env.EMAKICC_CHROME = nil
		T.contains(n.msg, "/nonexistent/chrome")
		T.eq(vim.log.levels.ERROR, n.level, "エラーとして知らせる")
		T.wait(function() return T.stats() == nil end, "会話画面を閉じる")
		T.eq(nil, T.wins().pane, "会話画面")
	end)

	T.it("Chrome が見つからなかった後、開き直せば使える", function()
		vim.env.EMAKICC_CHROME = "/nonexistent/chrome"
		emakicc.open()
		T.notified("Chrome", 20000)
		vim.env.EMAKICC_CHROME = nil
		T.wait(function() return T.stats() == nil end, "会話画面を閉じる")
		T.normal()

		T.open()
		T.ask("こんにちは")

		T.eq({ "こんにちは", "こたえ: こんにちは" }, T.texts(), "会話")
	end)
end)
