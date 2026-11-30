-- ツールの許可の確認(Claude が書き込みなどの許可を求めてきたとき)に、キーで答える
local T = require("e2e")
local emakicc = require("emakicc")

-- ログは前のテストの分も残っているので、このテストが始まってからの分だけを返す
local logged_before = 0
local function all_responses()
	return vim.tbl_filter(function(e)
		return e.event == "permission_response"
	end, T.claude_log())
end
local function responses()
	return vim.list_slice(all_responses(), logged_before + 1)
end

-- 質問して、許可待ちの表示が出るまで待つ
local function ask_and_wait(text)
	emakicc.prompt(text or "scenario:ask-write")
	T.wait(function()
		return T.winbar():find("許可待ち", 1, true)
	end, "許可待ちの表示")
end

local function cards()
	return T.page([[document.querySelectorAll(".conv:not([hidden]) .permission.pending").length]])
end

local function finished()
	T.wait(function()
		return emakicc.stats().busy == false
	end, "応答の完了", 15000)
end

T.describe("許可待ち", function()
	T.before_each(function()
		logged_before = #all_responses()
	end)

	T.it("確認が来ると、何を許可するかと答えるキーを入力欄の上に出し、タブに印を付ける", function()
		T.open()

		ask_and_wait()

		T.contains(T.winbar(), "許可待ち%* Write /work/a.txt", "何の許可か")
		T.contains(T.winbar(), "y 許可  a 今後も許可  n 拒否", "答えるキー")
		T.contains(T.winbar(), "!", "タブの注意の印")
		T.eq(1, cards(), "会話画面のカード")
		T.eq(true, emakicc.stats().busy, "応答待ちのまま")

		T.normal()
		T.keys("n")
		finished()
	end)

	T.it("入力欄のノーマルモードで y を押すと許可され、表示が元に戻って応答が続く", function()
		T.open()
		ask_and_wait()

		T.normal()
		T.keys("y")
		finished()

		T.eq("allow", responses()[1].response.behavior, "Claude に渡った答え")
		T.contains(T.winbar(), "待機中", "状態")
		T.ok(not T.winbar():find("許可待ち", 1, true), "許可待ちの表示は消える")
		T.ok(not T.winbar():find("!", 1, true), "印も消える")
		T.eq("書き終わりました。", T.texts()[#T.texts()], "続きの応答")
		T.eq(0, cards(), "ボタンのカードは残らない")
	end)

	T.it("n で拒否し、a で今後も許可する(次からは聞かれない)", function()
		T.open()
		ask_and_wait()
		T.normal()
		T.keys("n")
		finished()
		T.eq("deny", responses()[1].response.behavior, "拒否")

		ask_and_wait()
		T.normal()
		T.keys("a")
		finished()
		T.eq("allow", responses()[2].response.behavior)
		T.eq(1, #responses()[2].response.updatedPermissions, "規則も返した")

		emakicc.prompt("scenario:ask-write")
		T.wait(function()
			return #T.texts() >= 9
		end, "3回目の応答")
		finished()
		T.eq(2, #responses(), "3回目は確認なしで実行された")
	end)

	T.it("会話画面のウィンドウで押しても答えられる", function()
		T.open()
		ask_and_wait()
		T.normal()
		vim.api.nvim_set_current_win(T.wins().pane)

		T.keys("y")
		finished()

		T.eq("allow", responses()[1].response.behavior)
	end)

	T.it("エディタのウィンドウからは、コマンドで答えられる", function()
		T.open()
		ask_and_wait()
		T.normal()
		vim.api.nvim_set_current_win(T.wins().editors[1])

		vim.cmd("EmakiccDeny")
		finished()

		T.eq("deny", responses()[1].response.behavior)
	end)

	T.it("確認が複数あれば、いちばん古いものから答え、表示は残りの数を示す", function()
		T.open()
		ask_and_wait("scenario:ask-two")
		T.wait(function()
			return T.winbar():find("(+1)", 1, true)
		end, "2件の表示")
		T.contains(T.winbar(), "Write /work/one.txt")

		T.normal()
		T.keys("y")
		T.wait(function()
			return T.winbar():find("Bash make build", 1, true)
		end, "残りの1件")
		T.ok(not T.winbar():find("(+", 1, true), "残りは1件")
		T.keys("n")
		finished()

		T.eq({ "allow", "deny" }, { responses()[1].response.behavior, responses()[2].response.behavior })
	end)

	T.it("待っている間に Ctrl-C で中断すると、表示も印も消える", function()
		T.open()
		ask_and_wait()
		T.normal()

		T.raw("\3")
		finished()

		T.ok(not T.winbar():find("許可待ち", 1, true), "許可待ちの表示")
		T.ok(not T.winbar():find("!", 1, true), "印")
		T.eq(0, cards(), "カード")
	end)

	T.it("許可待ちでないときは、y n a はふだんの働きのまま", function()
		T.open()
		T.keys("hello<Esc>")

		T.keys("yy")
		T.keys("p")
		T.eq({ "hello", "hello" }, vim.api.nvim_buf_get_lines(vim.api.nvim_win_get_buf(T.wins().input), 0, -1, false), "yy で行を複製できる")
		T.eq(0, #responses(), "何も Claude には送っていない")

		T.keys("a")
		T.eq("i", vim.api.nvim_get_mode().mode, "a は追記の挿入モード")
	end)

	T.it("押し間違いで、答える先がないときに y を押しても何も起きない", function()
		T.open()
		T.normal()
		vim.api.nvim_set_current_win(T.wins().pane)

		T.keys("y")

		T.eq(0, #responses())
		T.eq(0, #T.items(), "会話")
	end)

	T.it("会話画面を隠している間に確認が来たら、知らせて、出し直すと答えられる", function()
		T.open()
		emakicc.prompt("scenario:ask-write")
		emakicc.hide()

		T.notified("許可待ち")
		T.eq(nil, T.wins().pane, "隠れている")

		emakicc.toggle()
		T.wait(function()
			return T.wins().input and T.winbar():find("許可待ち", 1, true)
		end, "許可待ちの表示")
		T.normal()
		T.keys("y")
		finished()

		T.eq("allow", responses()[1].response.behavior)
	end)

	T.it("裏のタブで確認が来たら、知らせて、そのタブに移ってから答えられる", function()
		T.open()
		emakicc.prompt("scenario:ask-write")
		T.wait(function()
			return T.winbar():find("許可待ち", 1, true)
		end, "1つ目のタブの許可待ち")
		emakicc.new_session()
		T.wait(function()
			return T.winbar():find("2", 1, true) and not T.winbar():find("許可待ち", 1, true)
		end, "2つ目のタブへ移る")

		-- 裏のタブの印は残っている
		T.contains(T.winbar(), "!", "1つ目のタブの印")
		T.normal()
		T.keys("y")
		T.eq(0, #responses(), "表示中のタブには確認がないので、何も答えない")

		emakicc.prev_tab()
		T.wait(function()
			return T.winbar():find("許可待ち", 1, true)
		end, "1つ目のタブを表示")
		T.normal()
		T.keys("y")
		T.wait(function()
			return #responses() == 1
		end, "答え")
		T.eq("allow", responses()[1].response.behavior)
	end)
end)
