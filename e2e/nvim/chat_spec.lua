-- 入力欄からの質問と、選択範囲の取り込み
local T = require("e2e")
local emakicc = require("emakicc")

local function input_lines()
	return vim.api.nvim_buf_get_lines(vim.api.nvim_win_get_buf(T.wins().input), 0, -1, false)
end

local function prompts()
	return vim.tbl_map(function(e)
		return e.text
	end, vim.tbl_filter(function(e)
		return e.event == "prompt"
	end, T.claude_log()))
end

-- Claude に中断を伝えた回数(記録は同じ Neovim で走るテストの間で共有されるので、前後の差を見る)
local function interrupts()
	return #vim.tbl_filter(function(e)
		return e.event == "interrupt"
	end, T.claude_log())
end

T.describe("入力欄", function()
	T.it("打ち込んで Enter を押すと質問が送られ、入力欄は空になり、応答が会話画面に出る", function()
		T.open()

		T.keys("こんにちは<CR>")
		T.wait(function() return #T.items() == 2 end, "応答")
		T.idle()

		T.eq({ "こんにちは", "こたえ: こんにちは" }, T.texts(), "会話")
		T.eq({ "" }, input_lines(), "入力欄")
		T.eq("i", vim.api.nvim_get_mode().mode, "続けて打てるよう挿入モードのまま")
	end)

	T.it("ノーマルモードの Enter でも送れる", function()
		T.open()

		T.keys("ノーマルから<Esc>")
		T.keys("<CR>")
		T.wait(function() return #T.items() == 2 end, "応答")

		T.eq("ノーマルから", T.texts()[1], "質問")
	end)

	T.it("Shift+Enter と Alt+Enter は送らずに改行し、複数行の質問をそのまま渡す", function()
		T.open()
		local before = #prompts()

		T.keys("1行目<S-CR>2行目<M-CR>3行目")
		T.eq({ "1行目", "2行目", "3行目" }, input_lines(), "入力欄")
		T.eq(0, #T.items(), "まだ送っていない")
		T.keys("<CR>")
		T.wait(function() return #T.items() == 2 end, "応答")

		T.eq("1行目\n2行目\n3行目", prompts()[before + 1], "Claude に渡った質問")
		T.eq("1行目\n2行目\n3行目", T.page([[document.querySelector(".conv:not([hidden]) .user").textContent]]), "表示した質問")
	end)

	T.it("空のまま、または空白だけで Enter を押しても何も送らない", function()
		T.open()
		local before = #prompts()

		T.keys("<CR>")
		T.keys("   <CR>")
		T.sleep(300)

		T.eq(before, #prompts(), "Claude に渡った質問の数")
		T.eq(0, #T.items(), "会話")
		T.eq(false, T.stats().busy, "応答待ちにならない")
	end)

	T.it("入力欄の上に、タブ・状態・モデル名を出す", function()
		T.open()
		T.contains(T.winbar(), "%* 待機中", "状態は、タブ用の地の色ではなく通常の文字色で出す")

		T.keys("scenario:slow<CR>")
		T.wait(function() return T.winbar():find("応答中", 1, true) end, "応答中の表示")
		T.contains(T.winbar(), "scenario:slow", "最初の質問をタブの見出しにする")
		T.eq(true, T.stats().busy, "応答待ち")

		emakicc.interrupt()
		T.idle()
		T.contains(T.winbar(), "待機中")
		T.wait(function() return T.winbar():find("Fake 1", 1, true) end, "モデルの表示名")
	end)

	T.it("ノーマルモードの Ctrl-C で応答を中断する", function()
		T.open()
		T.keys("scenario:slow<CR>")
		T.wait(function() return #T.items() == 2 and T.items()[2].text:find("ゆっくり1", 1, true) end, "応答の途中")

		T.keys("<Esc>")
		T.raw("\3")
		T.idle()

		T.ok(not T.items()[2].text:find("ゆっくり49", 1, true), "最後まで出力していない")
		T.eq(2, #T.items(), "エラーの表示は足さない")
	end)

	T.it("応答が出る前にノーマルモードの Esc を押すと、中断して、送った質問を入力欄に戻す", function()
		T.open()
		local before = interrupts()
		T.keys("scenario:late 間違えて送った<CR>")
		T.wait(function() return #T.items() == 1 and T.stats().busy end, "送った質問の表示")
		T.contains(T.winbar(), "scenario:late", "前提: 送った質問がタブの見出しになっている")
		T.keys("<Esc>")

		T.keys("<Esc>")

		T.wait(function() return input_lines()[1] ~= "" end, "入力欄に戻った質問")
		T.idle()
		T.eq({ "scenario:late 間違えて送った" }, input_lines(), "入力欄")
		T.eq(0, #T.items(), "会話から質問が消え、遅れて届いた応答も出ない")
		T.ok(not T.winbar():find("scenario:late", 1, true), "取り戻した質問をタブの見出しに残さない")
		T.eq(before + 1, interrupts(), "Claude に中断を伝えた回数")
	end)

	T.it("取り戻した質問は、直して送り直せる", function()
		T.open()
		T.keys("scenario:late 間違い<CR>")
		T.wait(function() return #T.items() == 1 and T.stats().busy end, "送った質問の表示")
		T.keys("<Esc>")
		T.keys("<Esc>")
		T.wait(function() return input_lines()[1] ~= "" end, "入力欄に戻った質問")

		T.keys("cc直した質問<CR>")
		T.wait(function() return #T.items() == 2 end, "応答")
		T.idle()

		T.eq({ "直した質問", "こたえ: 直した質問" }, T.texts(), "会話")
	end)

	T.it("挿入モードの Esc はノーマルモードへ抜けるだけで、応答を中断しない", function()
		T.open()
		T.keys("scenario:late delay:300<CR>")
		T.wait(function() return #T.items() == 1 and T.stats().busy end, "送った質問の表示")

		T.keys("<Esc>")
		T.idle()

		T.eq("n", vim.api.nvim_get_mode().mode, "ノーマルモード")
		T.eq({ "scenario:late delay:300", "遅れて出る応答" }, T.texts(), "応答は最後まで出る")
		T.eq({ "" }, input_lines(), "入力欄")
	end)

	T.it("応答が出始めてからの Esc でも、送った質問を入力欄に戻す。会話はそこまでの応答を含めて残す", function()
		T.open()
		T.keys("scenario:slow 出始めてから止める<CR>")
		T.wait(function() return #T.items() == 2 and T.items()[2].text:find("ゆっくり1", 1, true) end, "応答の途中")
		T.contains(T.winbar(), "scenario:slow", "前提: 送った質問がタブの見出しになっている")
		T.keys("<Esc>")

		T.keys("<Esc>")
		T.wait(function() return input_lines()[1] ~= "" end, "入力欄に戻った質問")
		T.idle()

		T.eq({ "scenario:slow 出始めてから止める" }, input_lines(), "入力欄")
		T.ok(not T.items()[2].text:find("ゆっくり49", 1, true), "最後まで出力していない")
		T.eq(2, #T.items(), "質問もそこまでの応答も残る")
		T.contains(T.winbar(), "scenario:slow", "会話に残った質問の見出しはそのまま")
	end)

	T.it("入力欄に打ちかけがあるときの Esc は、中断するだけで打ちかけを書き換えない", function()
		T.open()
		local before = interrupts()
		T.keys("scenario:late 先の質問<CR>")
		T.wait(function() return #T.items() == 1 and T.stats().busy end, "送った質問の表示")
		T.keys("次に聞くこと<Esc>")

		T.keys("<Esc>")
		T.idle()

		T.eq({ "次に聞くこと" }, input_lines(), "入力欄")
		T.eq("scenario:late 先の質問", T.texts()[1], "送った質問は会話に残る")
		T.eq(before + 1, interrupts(), "Claude に中断を伝えた回数")
	end)

	T.it("応答を待っていないときの Esc では、何も起きない", function()
		T.open()
		T.ask("こんにちは")
		T.keys("打ちかけ<Esc>")
		local before = interrupts()

		T.keys("<Esc>")
		T.sleep(200)

		T.eq(before, interrupts(), "Claude に中断を伝えた回数")
		T.eq({ "打ちかけ" }, input_lines(), "入力欄")
	end)

	T.it("応答を待っている間も次の質問を打てて、両方に答えが付く", function()
		T.open()

		T.keys("scenario:slow<CR>")
		T.keys("二つ目<CR>")
		T.wait(function() return #T.items() >= 3 end, "1つ目の応答の途中")
		T.eq({ "scenario:slow", "二つ目" }, { T.texts()[1], T.texts()[2] }, "2つの質問が並ぶ")
		T.eq(true, T.stats().busy, "応答待ち")
		T.eq({ "" }, input_lines(), "入力欄は空で、続けて打てる")

		emakicc.interrupt()
		T.wait(function() return #T.items() == 4 end, "2つ目の応答")
		T.idle()
		T.eq("こたえ: 二つ目", T.texts()[4], "2つ目の質問にも答えが付く")
	end)

	T.it("入力欄からも、会話をスクロールできる", function()
		T.open()
		T.ask("scenario:long")
		T.keys("<Esc>")
		local bottom = T.page("scrollY")

		T.keys("<C-u>")
		T.wait(function() return T.page("scrollY") < bottom end, "上へ")
		local up = T.page("scrollY")
		T.near(bottom - T.stats().frame.height / 2, up, 1, "半画面ぶん上へ")
		T.keys("<C-d>")
		T.wait(function() return T.page("scrollY") == bottom end, "下へ")
	end)

	T.it("入力欄で q を押すと会話画面を隠す(打ちかけの内容は残る)", function()
		T.open()
		T.keys("打ちかけ<Esc>")

		T.keys("q")

		T.eq(nil, T.wins().pane, "会話画面")
		T.eq(nil, T.wins().input, "入力欄")
		emakicc.toggle()
		T.wait(function() return T.wins().input end, "もう一度出す")
		T.eq({ "打ちかけ" }, input_lines(), "入力欄")
	end)
end)

T.describe("選択範囲を会話に入れる", function()
	T.it("選択した行を、ファイル名と行の範囲で入力欄に入れる", function()
		T.open()
		T.normal()
		vim.api.nvim_set_current_win(T.wins().editors[1])

		T.keys("3GVjj<C-l>")

		T.eq({ "@sample.lua#L3-5 " }, input_lines(), "入力欄")
		T.eq(T.wins().input, vim.api.nvim_get_current_win(), "入力欄へ移る")
		T.eq("i", vim.api.nvim_get_mode().mode, "続けて打てる")
	end)

	T.it("1行だけ選んだときは、その行だけを指す", function()
		T.open()
		T.normal()
		vim.api.nvim_set_current_win(T.wins().editors[1])

		T.keys("10GV<C-l>")

		T.eq({ "@sample.lua#L10 " }, input_lines(), "入力欄")
	end)

	T.it("下から上へ選んでも、小さい行番号から書く", function()
		T.open()
		T.normal()
		vim.api.nvim_set_current_win(T.wins().editors[1])

		T.keys("9GVkk<C-l>")

		T.eq({ "@sample.lua#L7-9 " }, input_lines(), "入力欄")
	end)

	T.it("文字単位や矩形の選択でも、行の範囲として入れる", function()
		T.open()
		T.normal()
		vim.api.nvim_set_current_win(T.wins().editors[1])

		T.keys("4Gvjl<C-l>")
		T.normal()
		vim.api.nvim_set_current_win(T.wins().editors[1])
		T.keys("20G<C-v>jj<C-l>")

		T.eq({ "@sample.lua#L4-5 @sample.lua#L20-22 " }, input_lines(), "入力欄")
	end)

	T.it("打ちかけの文章があれば、その後ろに空白を挟んで足す", function()
		T.open()
		T.keys("この部分を説明して<Esc>")
		vim.api.nvim_set_current_win(T.wins().editors[1])

		T.keys("5GVj<C-l>")

		T.eq({ "この部分を説明して @sample.lua#L5-6 " }, input_lines(), "入力欄")
	end)

	T.it("そのまま質問として送れて、Claude にファイルの場所が渡る", function()
		T.open()
		T.normal()
		vim.api.nvim_set_current_win(T.wins().editors[1])
		local before = #prompts()

		T.keys("3GVj<C-l>")
		T.keys("ここは何?<CR>")
		T.wait(function() return #T.items() == 2 end, "応答")

		T.eq("@sample.lua#L3-4 ここは何?", prompts()[before + 1], "Claude に渡った質問")
		-- タブの見出しにファイルの指定は入れない
		T.contains(T.winbar(), "ここは何?")
		T.ok(not T.winbar():find("@sample", 1, true), "見出しにファイルの指定がない")
	end)

	T.it("会話画面を開いていなくても、開いたうえで入れる", function()
		T.eq(nil, T.stats(), "まだ開いていない")

		T.keys("3GVj<C-l>")
		T.wait(function() return T.stats() and T.stats().ready end, "準備", 20000)

		T.eq({ "@sample.lua#L3-4 " }, input_lines(), "入力欄")
	end)

	T.it("隠しているときは、出したうえで入れる", function()
		T.open()
		emakicc.hide()

		T.keys("3GVj<C-l>")

		T.ok(T.wins().pane, "会話画面が出る")
		T.eq({ "@sample.lua#L3-4 " }, input_lines(), "入力欄")
	end)

	T.it("サブディレクトリのファイルは、作業ディレクトリからの相対の場所で書く", function()
		vim.fn.mkdir("src/deep", "p")
		vim.fn.writefile({ "a", "b", "c" }, "src/deep/mod.lua")
		vim.cmd("edit src/deep/mod.lua")
		T.open()
		T.normal()
		vim.api.nvim_set_current_win(T.wins().editors[1])

		T.keys("2GV<C-l>")

		T.eq({ "@src/deep/mod.lua#L2 " }, input_lines(), "入力欄")
	end)

	T.it("名前のないバッファでは、使えないことを知らせる", function()
		vim.cmd("enew")
		vim.api.nvim_buf_set_lines(0, 0, -1, false, { "a", "b" })

		T.keys("ggVj<C-l>")

		T.notified("保存されているファイルの中で使ってください")
		T.eq(nil, T.stats(), "会話画面は開かない")
		vim.cmd("bwipeout!")
	end)
end)

T.describe("入力欄の履歴", function()
	local function input()
		return vim.api.nvim_buf_get_lines(vim.api.nvim_win_get_buf(T.wins().input), 0, -1, false)
	end

	-- Claude Code(画面のある版)が残す、質問の記録
	local function write_claude_history(entries)
		local dir = vim.env.HOME .. "/.claude"
		vim.fn.mkdir(dir .. "/paste-cache", "p")
		vim.fn.writefile(vim.tbl_map(vim.json.encode, entries), dir .. "/history.jsonl")
		return dir
	end

	T.it("上矢印で送った質問を新しいものから順に戻し、下矢印で新しいほうへ、最後は打ちかけに戻る", function()
		T.open()
		T.ask("履歴の一つ目")
		T.ask("履歴の二つ目")
		T.keys("打ちかけ")

		T.keys("<Up>")
		T.eq({ "履歴の二つ目" }, input(), "1回目の上矢印")
		T.keys("<Up>")
		T.eq({ "履歴の一つ目" }, input(), "2回目の上矢印")
		T.keys("<Down>")
		T.eq({ "履歴の二つ目" }, input(), "下矢印")
		T.keys("<Down>")
		T.eq({ "打ちかけ" }, input(), "打ちかけに戻る")
		T.eq("i", vim.api.nvim_get_mode().mode, "挿入モードのまま")
	end)

	T.it("戻した質問はそのまま送れる", function()
		T.open()
		T.ask("もう一度聞く質問")

		T.keys("<Up><CR>")
		T.wait(function() return #vim.tbl_filter(function(t) return t == "もう一度聞く質問" end, T.texts()) == 2 end, "同じ質問をもう一度送る")
		T.idle()
		T.eq({ "" }, input(), "入力欄")
	end)

	T.it("複数行の質問の2行目より下では、上矢印はふつうにカーソルを上の行へ動かす", function()
		T.open()
		T.ask("前の質問")

		T.keys("1行目<S-CR>2行目<Up>")

		T.eq({ "1行目", "2行目" }, input(), "入力欄は変えない")
		T.eq(1, vim.api.nvim_win_get_cursor(T.wins().input)[1], "カーソルは1行目へ")
	end)

	T.it("複数行の質問を戻したら、続けて上矢印を押すと、さらに前の質問へ進む", function()
		T.open()
		T.ask("一番前")
		emakicc.prompt("複数行の\n質問")
		T.idle()

		T.keys("<Up>")
		T.eq({ "複数行の", "質問" }, input(), "複数行の質問")
		T.keys("<Up>")
		T.eq({ "一番前" }, input(), "その前の質問")
	end)

	T.it("補完の一覧が出ている間の上下の矢印は、一覧の中で選ぶのに使う", function()
		T.open()
		T.ask("前の質問")

		T.keys("/")
		T.wait(function() return vim.fn.pumvisible() == 1 end, "補完の一覧")
		T.keys("<Down>")

		T.eq({ "/" }, input(), "入力欄は変えない")
		T.eq(1, vim.fn.pumvisible(), "一覧は出たまま")
	end)

	T.it("スラッシュコマンドを戻しても補完の一覧は出さず、続けて上矢印でさらに前へ進める", function()
		T.open()
		T.ask("コマンドより前")
		T.ask("/context")

		T.keys("<Up>")
		T.sleep(200)
		T.eq({ "/context" }, input(), "戻したコマンド")
		T.eq(0, vim.fn.pumvisible(), "補完の一覧は出さない")
		T.keys("<Up>")
		T.eq({ "コマンドより前" }, input(), "その前の質問")
	end)

	T.it("ノーマルモードでも上下の矢印でたどれる", function()
		T.open()
		T.ask("ノーマルで戻す質問")
		T.keys("<Esc>")

		T.keys("<Up>")

		T.eq({ "ノーマルで戻す質問" }, input(), "入力欄")
		T.eq("n", vim.api.nvim_get_mode().mode, "ノーマルモードのまま")
	end)

	T.it("会話画面を閉じて開き直しても、前に送った質問をたどれる", function()
		T.open()
		T.ask("閉じる前の質問")
		emakicc.close()
		-- 閉じたときに入力欄の挿入モードが残っていると、開き直した後の「打ち始められる状態」を見分けられない
		T.normal()

		T.open()
		T.keys("<Up>")

		T.eq({ "閉じる前の質問" }, input(), "入力欄")
	end)

	T.it("Claude Code で同じディレクトリから送った質問もたどれる(貼り付けた文章は中身に戻す)", function()
		-- 他のテストで送った質問より新しくする
		local now = os.time() * 1000 + 3600 * 1000
		local dir = write_claude_history({
			{ display = "TUI で送った [Pasted text #1 +1 lines]", project = vim.fn.getcwd(), timestamp = now, pastedContents = { ["1"] = { id = 1, type = "text", contentHash = "0123456789abcdef" } } },
			{ display = "別のディレクトリの質問", project = "/somewhere/else", timestamp = now + 1, pastedContents = {} },
		})
		vim.fn.writefile({ "貼り付けた", "中身" }, dir .. "/paste-cache/0123456789abcdef.txt")
		T.open()

		T.keys("<Up>")

		T.eq({ "TUI で送った 貼り付けた", "中身" }, input(), "入力欄")
		vim.fn.delete(dir .. "/history.jsonl")
	end)

	T.it("中断して入力欄に戻した質問も、履歴に残る", function()
		T.open()
		T.keys("scenario:late 取り戻す質問<CR>")
		T.wait(function() return #T.items() == 1 and T.stats().busy end, "送った質問の表示")
		T.keys("<Esc><Esc>")
		T.wait(function() return input()[1] ~= "" end, "入力欄に戻った質問")
		T.idle()
		T.keys("cc別の質問<Esc>")

		T.keys("<Up>")

		T.eq({ "scenario:late 取り戻す質問" }, input(), "入力欄")
	end)
end)
