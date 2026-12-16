-- 大きさの変更、閉じる・開き直す、異常終了、Neovim の終了
local T = require("e2e")
local emakicc = require("emakicc")

local PLACEHOLDER = vim.fn.nr2char(0x10EEEE)

local function alive(pid)
	return vim.uv.kill(pid, 0) == 0
end

-- 端末が最後に受け取った画像が、今の会話画面のウィンドウと同じ大きさになるまで待つ
local function wait_image_matches_pane(cell_w, cell_h, label)
	return T.wait(function()
		local pane = T.wins().pane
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

local function claude_pids()
	return vim.tbl_map(function(e)
		return e.pid
	end, vim.tbl_filter(function(e)
		return e.event == "start"
	end, T.claude_log()))
end

T.describe("大きさの変更", function()
	T.it("端末の大きさが変わると、会話画面のマス数に合わせて画像を作り直す", function()
		T.open()
		T.ask("こんにちは")

		T.resize_terminal(120, 36, 8, 17)

		local size = wait_image_matches_pane(8, 17, "新しい大きさの画像")
		T.eq(size, placeholder_grid(), "位置決めの文字も同じマス数に埋め直す")
		T.eq({ size.cols * 8, size.rows * 17 }, T.page("[innerWidth, innerHeight]"), "ページの大きさ")
		T.eq({ "こんにちは", "こたえ: こんにちは" }, T.texts(), "会話は残る")
	end)

	T.it("端末を大きくしても追従する", function()
		T.open()

		T.resize_terminal(220, 60, 8, 17)

		local size = wait_image_matches_pane(8, 17, "新しい大きさの画像")
		T.eq(size, placeholder_grid(), "位置決めの文字")
	end)

	T.it("1マスの画素数が変わったら(文字の大きさの変更など)、その画素数で作り直す", function()
		T.open()
		T.ask("scenario:code")
		local base_font = T.page("parseFloat(getComputedStyle(document.body).fontSize)")

		-- <Cmd+> 相当: 画面全体の画素数はほぼ同じまま1マスの画素数が大きくなり、全体の桁数が減る
		T.resize_terminal(120, 36, 11, 23)

		local grown = wait_image_matches_pane(11, 23, "拡大後の画素数の画像")
		-- 分割モードでも width_percentage(0.45) の画面比率が保たれ、エディタを潰さない
		T.eq(math.floor(120 * 0.45), grown.cols, "拡大後も分割幅の割合を保つ")
		local grown_font = T.page("parseFloat(getComputedStyle(document.body).fontSize)")
		T.ok(grown_font > base_font * 1.25, "会話画面の文字も連動して拡大する")

		-- <Cmd-> 相当: 1マスの画素数が小さくなり、全体の桁数が増える
		T.resize_terminal(220, 66, 6, 13)

		local shrunk = wait_image_matches_pane(6, 13, "縮小後の画素数の画像")
		T.eq(math.floor(220 * 0.45), shrunk.cols, "縮小後も分割幅の割合を保つ")
		local shrunk_font = T.page("parseFloat(getComputedStyle(document.body).fontSize)")
		T.ok(shrunk_font < base_font * 0.85, "会話画面の文字も連動して縮小する")
	end)

	T.it("Retina(dpr=2)で <Cmd-> により cell_width < 13 になっても dpr=2 を保ったまま文字が縮小する", function()
		T.resize_terminal(160, 48, 16, 34)
		T.open()
		T.eq(2, T.stats().frame.dpr, "Retina で起動")
		local base_font = T.page("parseFloat(getComputedStyle(document.body).fontSize)")

		-- 同じ Retina モニター(横約2560px)のまま文字を縮小して 1マス 11x23px にする
		T.resize_terminal(232, 70, 11, 23)

		wait_image_matches_pane(11, 23, "Retina 縮小後の画像")
		T.eq(2, T.stats().frame.dpr, "cell_width < 13 でも Retina(dpr=2)を維持")
		local shrunk_font = T.page("parseFloat(getComputedStyle(document.body).fontSize)")
		T.ok(shrunk_font < base_font * 0.8, "Retina のまま文字が縮小する")
	end)

	T.it("開いた直後にレイアウトが動いても(ほかのプラグインがバーを出すなど)、その大きさで描く", function()
		emakicc.open()
		-- 開いたのと同じ処理の区切りの中で、会話画面の高さと幅が変わる
		vim.o.cmdheight = 4
		vim.o.showtabline = 2
		vim.api.nvim_win_set_width(T.wins().pane, 50)
		T.wait(function() return T.stats().ready end, "準備", 20000)

		local size = wait_image_matches_pane(8, 17, "動いた後の大きさの画像")
		T.eq(50, size.cols, "幅")
		T.eq({ size.cols * 8, size.rows * 17 }, T.page("[innerWidth, innerHeight]"), "ページの大きさ")
		vim.o.cmdheight = 1
		vim.o.showtabline = 1
	end)

	T.it("ウィンドウの幅を変えても追従する", function()
		T.open()
		T.normal()
		vim.api.nvim_set_current_win(T.wins().pane)

		vim.cmd("vertical resize 40")

		local size = wait_image_matches_pane(8, 17, "幅40の画像")
		T.eq(40, size.cols, "幅")
		T.eq(size, placeholder_grid(), "位置決めの文字")
	end)

	T.it("入力欄の高さを変えると、会話画面の高さの変化に追従する", function()
		T.open()
		T.normal()
		local rows = vim.api.nvim_win_get_height(T.wins().pane)

		vim.api.nvim_win_set_height(T.wins().input, 12)

		local size = wait_image_matches_pane(8, 17, "低くなった画像")
		T.eq(rows - 7, size.rows, "高さ")
	end)

	T.it("エディタ側でウィンドウを分割しても、会話画面の幅は変わらない", function()
		T.open()
		T.normal()
		local width = vim.api.nvim_win_get_width(T.wins().pane)
		vim.api.nvim_set_current_win(T.wins().editors[1])

		vim.cmd("vsplit")
		vim.cmd("split")
		vim.cmd("wincmd =")

		T.eq(width, vim.api.nvim_win_get_width(T.wins().pane), "会話画面の幅")
	end)

	T.it("とても小さい端末でも、エラーにならずに開ける", function()
		T.resize_terminal(40, 12, 8, 17)

		T.open()

		wait_image_matches_pane(8, 17, "小さい画像")
	end)

	T.it("続けて何度も大きさを変えても、最後の大きさで落ち着く", function()
		T.open()
		T.normal()
		vim.api.nvim_set_current_win(T.wins().pane)

		for _, width in ipairs({ 30, 80, 45, 100, 52 }) do
			vim.cmd("vertical resize " .. width)
			T.sleep(15)
		end

		local size = wait_image_matches_pane(8, 17, "最後の大きさの画像")
		T.eq(52, size.cols, "幅")
		T.sleep(500)
		wait_image_matches_pane(8, 17, "後から古い大きさの画像が届かない")
	end)
end)

T.describe("閉じる", function()
	T.it("ウィンドウとバッファを片付け、ホスト・Chrome・Claude Code を終了し、端末の画像を消す", function()
		local bufs = #vim.api.nvim_list_bufs()
		T.open()
		T.ask("こんにちは")
		local host, claude = T.host_pids(), claude_pids()
		local before = #T.term()

		vim.cmd("EmakiccClose")

		T.eq(nil, T.stats(), "閉じている")
		T.eq(1, #vim.api.nvim_tabpage_list_wins(0), "ウィンドウ")
		T.eq(bufs, #vim.api.nvim_list_bufs(), "バッファ")
		T.wait(function()
			return not alive(host[1]) and not alive(claude[#claude])
		end, "ホストと Claude Code の終了")
		T.wait(function()
			for i = before + 1, #T.term() do
				if T.term()[i].a == "d" then
					return true
				end
			end
		end, "画像を消す命令")
	end)

	T.it("応答の途中で閉じても、エラーにならず、すべて終了する", function()
		T.open()
		emakicc.prompt("scenario:slow")
		T.wait(function() return #T.items() == 2 end, "応答の途中")
		local host, claude = T.host_pids(), claude_pids()

		emakicc.close()

		T.wait(function()
			return not alive(host[1]) and not alive(claude[#claude])
		end, "ホストと Claude Code の終了")
		T.sleep(300)
	end)

	T.it("入力欄で打っている最中に閉じても、エディタが挿入モードのまま残らない", function()
		T.open()
		T.keys("打ちかけ")
		T.eq("i", vim.api.nvim_get_mode().mode, "挿入モードで打っている")

		emakicc.close()
		T.sleep(100)

		T.eq("n", vim.api.nvim_get_mode().mode, "ノーマルモード")
		T.eq("lua", vim.bo.filetype, "エディタにいる")
	end)

	T.it("入力欄で打っている最中に隠しても、エディタが挿入モードのまま残らない", function()
		T.open()
		T.keys("打ちかけ")

		emakicc.hide()
		T.sleep(100)

		T.eq("n", vim.api.nvim_get_mode().mode, "ノーマルモード")
	end)

	T.it("閉じてすぐ開き直しても使える(前のホストの終了の知らせで、新しい会話画面が切れない)", function()
		T.open()
		T.ask("一回目")
		local old = T.host_pids()[1]

		emakicc.close()
		T.normal()
		T.open()
		T.wait(function() return not alive(old) end, "前のホストの終了")
		T.sleep(500)
		T.ask("二回目")

		T.eq({ "二回目", "こたえ: 二回目" }, T.texts(), "新しい会話")
		T.eq(1, #T.host_pids(), "動いているホストは1つ")
	end)

	T.it("会話画面のバッファを消すと、全体を閉じる", function()
		T.open()
		local host = T.host_pids()
		T.normal()

		vim.cmd("bwipeout! " .. vim.api.nvim_win_get_buf(T.wins().pane))

		T.wait(function() return T.stats() == nil end, "閉じている")
		T.eq(nil, T.wins().input, "入力欄も消える")
		T.wait(function() return not alive(host[1]) end, "ホストの終了")
	end)

	T.it("閉じているときに各操作を呼んでも、エラーにならない", function()
		T.eq(nil, T.stats(), "閉じている")

		for _, command in ipairs({ "EmakiccClose", "EmakiccNext", "EmakiccPrev", "EmakiccCloseTab", "EmakiccToggleWidth", "EmakiccZoom" }) do
			vim.cmd(command)
		end
		emakicc.hide()
		emakicc.scroll(10)
		emakicc.prompt("誰もいない")
		emakicc.interrupt()
		emakicc.focus_input()
		emakicc.eval("1 + 1")
		emakicc.snapshot("/dev/null")
		emakicc.metrics(function() end)
		emakicc.reset_stats()

		T.eq(nil, T.stats(), "閉じたまま")
		T.eq(1, #vim.api.nvim_tabpage_list_wins(0), "ウィンドウは増えない")
	end)
end)

T.describe("ウィンドウを手で閉じたとき", function()
	T.it("会話画面のウィンドウを :close で閉じると、入力欄も一緒に隠す(会話は残る)", function()
		T.open()
		T.ask("残る会話")
		T.normal()
		vim.api.nvim_set_current_win(T.wins().pane)

		vim.cmd("close")
		T.wait(function() return not T.wins().input end, "入力欄も隠れる")

		T.eq(false, T.stats().visible, "隠している状態")
		emakicc.toggle()
		T.wait(function() return T.wins().pane and T.wins().input end, "出し直す")
		T.eq(3, #vim.api.nvim_tabpage_list_wins(0), "エディタ・会話画面・入力欄の3つだけ")
		T.eq({ "残る会話", "こたえ: 残る会話" }, T.texts(), "会話")
	end)

	T.it("入力欄のウィンドウを :close で閉じると、会話画面も一緒に隠す", function()
		T.open()
		T.normal()
		vim.api.nvim_set_current_win(T.wins().input)

		vim.cmd("close")
		T.wait(function() return not T.wins().pane end, "会話画面も隠れる")

		T.eq(false, T.stats().visible, "隠している状態")
		emakicc.toggle()
		T.wait(function() return T.wins().pane and T.wins().input end, "出し直す")
		T.eq(3, #vim.api.nvim_tabpage_list_wins(0), "ウィンドウ")
	end)

	T.it(":only でエディタだけにしても、次に出したときに正しく並ぶ", function()
		T.open()
		T.normal()
		vim.api.nvim_set_current_win(T.wins().editors[1])

		vim.cmd("only")
		T.wait(function() return T.stats().visible == false end, "隠している状態")

		emakicc.toggle()
		T.wait(function() return T.wins().pane and T.wins().input end, "出し直す")
		T.eq(3, #vim.api.nvim_tabpage_list_wins(0), "ウィンドウ")
	end)

	T.it("エディタのウィンドウが複数あるとき、1つを :q で閉じても会話画面は残る", function()
		T.open()
		T.normal()
		vim.api.nvim_set_current_win(T.wins().editors[1])
		vim.cmd("split")

		vim.cmd("q")

		T.ok(T.wins().pane, "会話画面")
		T.eq(true, T.stats().visible, "出ている状態")
	end)
end)

T.describe("タブページ", function()
	T.it("別のタブページで出す・隠すを押すと、そのタブページに会話画面を持ってくる", function()
		T.open()
		T.ask("タブページをまたぐ会話")
		T.normal()
		vim.cmd("tabnew")
		T.eq(nil, T.wins().pane, "新しいタブページにはまだない")

		emakicc.toggle()
		T.wait(function() return T.wins().pane and T.wins().input end, "今のタブページに出る")

		T.eq({ "タブページをまたぐ会話", "こたえ: タブページをまたぐ会話" }, T.texts(), "同じ会話")
		T.sleep(200)
		T.ok(T.wins().pane, "出したまま(古いウィンドウが閉じた知らせで隠れない)")
		T.normal()
		vim.cmd("tabprevious")
		T.eq(nil, T.wins().pane, "元のタブページからは消えている")
		vim.cmd("tabnext")
		emakicc.toggle()
		T.eq(nil, T.wins().pane, "もう一度押すと隠れる")
	end)
end)

T.describe("異常終了", function()
	T.it("ホストが落ちたら、理由を知らせて会話画面を閉じる", function()
		T.open()
		local host = T.host_pids()[1]

		vim.uv.kill(host, "sigkill")

		T.notified("ホストが終了しました")
		T.eq(nil, T.stats(), "閉じている")
		T.eq(nil, T.wins().pane, "会話画面")
		T.eq(nil, T.wins().input, "入力欄")
	end)

	T.it("ホストが強制終了されても、ホストが起動した Chrome を残さない", function()
		T.open()
		local host = T.host_pids()[1]
		local chrome
		for _, pid in ipairs(vim.api.nvim_get_proc_children(host)) do
			if vim.api.nvim_get_proc(pid).name:find("Chrome", 1, true) then
				chrome = pid
			end
		end
		T.ok(chrome, "Chrome のプロセスが見つかる")

		vim.uv.kill(host, "sigkill")
		T.notified("ホストが終了しました")

		T.wait(function() return not alive(chrome) end, "Chrome の終了")
		T.eq({}, vim.fn.glob(vim.env.TMPDIR .. "/emakicc-chrome-*", false, true), "Chrome の作業用の場所")
	end)

	T.it("ホストが強制終了されたとき、Chrome の補助のプロセスが終わらずに残っていても止める", function()
		T.open()
		local host = T.host_pids()[1]
		-- 補助のプロセスは Chrome の本体の子。1つを止めて、本体が終わっても自分では終われない状態にする。
		local helper
		for _, chrome in ipairs(vim.api.nvim_get_proc_children(host)) do
			for _, pid in ipairs(vim.api.nvim_get_proc_children(chrome)) do
				if vim.api.nvim_get_proc(pid).name:find("Renderer", 1, true) then
					helper = pid
				end
			end
		end
		T.ok(helper, "補助のプロセスが見つかる")
		vim.uv.kill(helper, "sigstop")

		vim.uv.kill(host, "sigkill")
		T.notified("ホストが終了しました")

		T.wait(function() return not alive(helper) end, "補助のプロセスの終了")
	end)

	T.it("ホストが落ちた後、開き直せば使える", function()
		T.open()
		vim.uv.kill(T.host_pids()[1], "sigkill")
		T.notified("ホストが終了しました")
		T.normal()

		T.open()
		T.ask("復旧後の質問")

		T.eq({ "復旧後の質問", "こたえ: 復旧後の質問" }, T.texts(), "会話")
	end)

	T.it("Chrome が落ちても自動で再接続し、会話画面を閉じずにそのまま続けられる", function()
		T.open()
		T.ask("切断前の質問")
		local host = T.host_pids()[1]
		local old_chrome
		for _, pid in ipairs(vim.api.nvim_get_proc_children(host)) do
			if vim.api.nvim_get_proc(pid).name:find("Chrome", 1, true) then
				old_chrome = pid
			end
		end
		T.ok(old_chrome, "Chrome のプロセスが見つかる")

		vim.uv.kill(old_chrome, "sigkill")

		-- 新しい Chrome が自動起動し、元の会話が残ったまま続けて質問できる
		T.wait(function()
			for _, pid in ipairs(vim.api.nvim_get_proc_children(host)) do
				if pid ~= old_chrome and vim.api.nvim_get_proc(pid).name:find("Chrome", 1, true) then
					return true
				end
			end
		end, "新しい Chrome の自動再起動", 15000)
		T.wait(function()
			return vim.deep_equal(T.texts(), { "切断前の質問", "こたえ: 切断前の質問" })
		end, "会話の復元", 15000)
		T.ok(T.wins().pane, "会話画面が閉じない")
		T.ask("自動復旧後の質問")
		T.eq({ "切断前の質問", "こたえ: 切断前の質問", "自動復旧後の質問", "こたえ: 自動復旧後の質問" }, T.texts(), "そのまま続けられる")
	end)

	T.it("Chrome が落ちて再接続できないときは、理由と対処を1回だけ知らせて会話画面を閉じ、開き直せば使える", function()
		local prev = vim.env.EMAKICC_MAX_RECONNECTS
		vim.env.EMAKICC_MAX_RECONNECTS = "0"
		local ok, err = pcall(function()
			T.open()
			local chrome
			for _, pid in ipairs(vim.api.nvim_get_proc_children(T.host_pids()[1])) do
				if vim.api.nvim_get_proc(pid).name:find("Chrome", 1, true) then
					chrome = pid
				end
			end
			T.ok(chrome, "Chrome のプロセスが見つかる")

			vim.uv.kill(chrome, "sigkill")

			local n = T.notified("Chrome が終了しました")
			T.contains(n.msg, "もう一度開いてください")
			T.eq(vim.log.levels.ERROR, n.level, "エラーとして知らせる")
			T.wait(function() return T.stats() == nil end, "会話画面を閉じる")
			T.sleep(300)
			T.eq(1, #T.notifications, "知らせは1回だけ")

			T.normal()
			T.open()
			T.ask("復旧後の質問")
			T.eq({ "復旧後の質問", "こたえ: 復旧後の質問" }, T.texts(), "会話")
		end)
		vim.env.EMAKICC_MAX_RECONNECTS = prev
		if not ok then
			error(err)
		end
	end)
end)

-- 最後に、会話画面を開いて応答が流れている状態のまま、エディタの最後のウィンドウを :q で閉じる。
-- 会話画面だけが残って Neovim が終了できなくなったり、ホストや Chrome が残ったりしないことを、ランナーが終了後に確かめる。
T.at_exit(function()
	T.open()
	T.ask("終了前の会話")
	emakicc.new_session()
	emakicc.prompt("scenario:slow")
	T.wait(function() return #T.items() == 2 end, "応答の途中")
	T.normal()
	vim.api.nvim_set_current_win(T.wins().editors[1])
	vim.cmd("q")
	-- ここまで来たら :q で終了できていない
	error("エディタの最後のウィンドウを :q で閉じても、Neovim が終了しませんでした")
end)
