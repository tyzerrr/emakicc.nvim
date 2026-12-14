-- 会話のタブ: 新規・切り替え・閉じる・引き継ぎ・再開
local T = require("e2e")
local emakicc = require("emakicc")

local function tab_ids()
	return vim.tbl_map(function(t)
		return t.id
	end, T.stats().tabs)
end

local function starts()
	return vim.tbl_filter(function(e)
		return e.event == "start"
	end, T.claude_log())
end

-- 過去のセッションの記録を、Claude Code が保存する場所に置く
local function write_transcript(id, prompts, age_seconds, answers)
	local dir = vim.env.HOME .. "/.claude/projects/" .. vim.fn.getcwd():gsub("[^a-zA-Z0-9]", "-")
	vim.fn.mkdir(dir, "p")
	local lines = {}
	for i, prompt in ipairs(prompts) do
		table.insert(lines, vim.json.encode({ type = "user", isSidechain = false, message = { role = "user", content = prompt } }))
		local answer = (answers and answers[i]) or ("過去の答え" .. i)
		table.insert(lines, vim.json.encode({ type = "assistant", isSidechain = false, message = { id = id .. i, role = "assistant", content = { { type = "text", text = answer } } } }))
	end
	local path = dir .. "/" .. id .. ".jsonl"
	vim.fn.writefile(lines, path)
	local at = os.time() - (age_seconds or 0)
	vim.uv.fs_utime(path, at, at)
	return path
end

T.describe("タブ", function()
	T.it("<leader>an で新しい会話を始め、タブが増えて入力欄に移る", function()
		T.open()
		T.ask("一つ目の会話")
		T.normal()

		T.keys(" an")

		T.eq({ "1", "2" }, tab_ids(), "タブ")
		T.eq("2", T.stats().active_tab, "新しいタブを表示")
		T.wait(function() return #T.items() == 0 end, "空の会話")
		T.eq("i", vim.api.nvim_get_mode().mode, "入力欄で打ち始められる")
		T.eq(T.wins().input, vim.api.nvim_get_current_win(), "入力欄にいる")
	end)

	T.it("]a と [a でタブを行き来し、会話画面もその会話に切り替わる", function()
		T.open()
		T.ask("Aの会話")
		emakicc.new_session()
		T.ask("Bの会話")
		T.normal()

		T.keys("[a")
		T.wait(function() return T.texts()[1] == "Aの会話" end, "Aを表示")
		T.eq("1", T.stats().active_tab, "表示中のタブ")
		T.keys("]a")
		T.wait(function() return T.texts()[1] == "Bの会話" end, "Bを表示")
		T.keys("]a")
		T.wait(function() return T.texts()[1] == "Aの会話" end, "端まで行ったら先頭へ戻る")
	end)

	T.it("タブが1つしかないときは、行き来のキーは何もしない", function()
		T.open()
		T.ask("唯一の会話")
		T.normal()

		T.keys("]a")
		T.keys("[a")

		T.eq("1", T.stats().active_tab, "表示中のタブ")
		T.eq({ "唯一の会話", "こたえ: 唯一の会話" }, T.texts(), "会話")
	end)

	T.it("タブの見出しに、番号と最初の質問を出し、表示中のタブを強調する", function()
		T.open()
		T.ask("最初の質問")
		emakicc.new_session()
		local long = "とても長い質問でタブの見出しに収まらないくらい長い質問"
		T.ask(long)

		local bar = T.winbar()
		T.contains(bar, "%#TabLine# 1 最初の質問 ")
		T.contains(bar, "%#TabLineSel# 2 " .. vim.fn.strcharpart(long, 0, 20) .. "… ", "20文字で切って…を付ける")
	end)

	T.it("質問は、表示中のタブの会話にだけ届く", function()
		T.open()
		T.ask("Aへの質問")
		emakicc.new_session()
		T.ask("Bへの質問")

		emakicc.prev_tab()
		T.wait(function() return T.texts()[1] == "Aへの質問" end, "Aを表示")
		T.ask("Aへの続き")

		T.eq({ "Aへの質問", "こたえ: Aへの質問", "Aへの続き", "こたえ: Aへの続き" }, T.texts(), "Aの会話")
		emakicc.next_tab()
		T.wait(function() return T.texts()[1] == "Bへの質問" end, "Bを表示")
		T.eq({ "Bへの質問", "こたえ: Bへの質問" }, T.texts(), "Bの会話")
	end)

	T.it("裏のタブで応答が終わったら✓を付け、そのタブを見たら消す", function()
		T.open()
		emakicc.prompt("scenario:slow")
		emakicc.new_session()
		T.wait(function() return T.stats().tabs[1].busy == true end, "裏のタブは応答中")
		T.contains(T.winbar(), "待機中", "表示中のタブは待機中")

		emakicc.prev_tab()
		emakicc.interrupt()
		emakicc.next_tab()
		T.wait(function() return T.stats().tabs[1].status == "done" end, "裏での完了")
		T.contains(T.winbar(), "✓")

		emakicc.prev_tab()
		T.wait(function() return not T.winbar():find("✓", 1, true) end, "見たら消える")
	end)

	T.it("表示中のタブが応答中なら「応答中」、切り替えた先が待機中なら「待機中」を出す", function()
		T.open()
		emakicc.prompt("scenario:slow")
		T.wait(function() return T.winbar():find("応答中", 1, true) end, "応答中")

		emakicc.new_session()
		T.contains(T.winbar(), "待機中")
		emakicc.prev_tab()
		T.contains(T.winbar(), "応答中")

		emakicc.interrupt()
		T.idle()
	end)

	T.it("<leader>ax で確認のうえタブを閉じ、隣のタブを表示する", function()
		T.open()
		T.ask("残す会話")
		emakicc.new_session()
		T.ask("閉じる会話")
		T.normal()

		T.keys(" ax", 200)
		T.keys("y", 300)

		T.eq({ "1" }, tab_ids(), "タブ")
		T.wait(function() return T.texts()[1] == "残す会話" end, "残ったタブを表示")
		T.ok(T.wins().pane, "会話画面は出たまま")
	end)

	T.it("確認で「いいえ」を選んだら閉じない", function()
		T.open()
		T.ask("閉じない会話")
		T.normal()

		T.keys(" ax", 200)
		T.keys("n", 300)

		T.eq({ "1" }, tab_ids(), "タブ")
		T.eq({ "閉じない会話", "こたえ: 閉じない会話" }, T.texts(), "会話")
	end)

	T.it("タブを閉じると、その会話の Claude Code を終了する", function()
		T.open()
		emakicc.new_session()
		T.ask("閉じる会話")
		local closing
		for _, e in ipairs(T.claude_log()) do
			if e.event == "prompt" and e.text == "閉じる会話" then
				closing = e.pid
			end
		end

		emakicc.close_tab({ force = true })

		T.wait(function() return vim.uv.kill(closing, 0) ~= 0 end, "Claude Code の終了")
	end)

	T.it("最後のタブを閉じると会話画面を隠し、次に出したときは新しい会話から始まる", function()
		T.open()
		T.ask("最後の会話")

		emakicc.close_tab({ force = true })
		T.eq(nil, T.wins().pane, "会話画面")
		T.eq({}, tab_ids(), "タブ")

		emakicc.toggle()
		T.wait(function() return T.wins().pane and #T.stats().tabs == 1 end, "新しいタブ")
		T.wait(function() return #T.items() == 0 end, "空の会話")
		T.ask("新しい会話")
		T.eq({ "新しい会話", "こたえ: 新しい会話" }, T.texts(), "会話")
	end)

	T.it("会話画面を開いていないときの <leader>an は、開いて最初の会話を始める", function()
		T.keys(" an")
		T.wait(function() return T.stats() and T.stats().ready end, "準備", 20000)

		T.eq({ "1" }, tab_ids(), "タブ")
	end)

	T.it("/exit や /close、Q、:EmakiccCloseTab! で開いた会話を終了して閉じられる", function()
		T.open()
		T.ask("残す会話")
		emakicc.new_session()
		T.ask("exitで閉じる会話")
		emakicc.new_session()
		T.ask("closeで閉じる会話")
		emakicc.new_session()
		T.ask("Qで閉じる会話")
		emakicc.new_session()
		T.ask("bangで閉じる会話")

		-- :EmakiccCloseTab! は確認なしで閉じる
		vim.cmd("EmakiccCloseTab!")
		T.eq({ "1", "2", "3", "4" }, tab_ids(), "bang で5番目を閉じる")

		-- 会話画面の Q で確認つきで閉じる
		T.normal()
		vim.api.nvim_set_current_win(T.wins().pane)
		T.keys("Q", 200)
		T.keys("y", 300)
		T.eq({ "1", "2", "3" }, tab_ids(), "Q で4番目を閉じる")

		-- /close で確認なしですぐ閉じる(Claude Code には送らない)
		emakicc.prompt("/close")
		T.eq({ "1", "2" }, tab_ids(), "/close で3番目を閉じる")

		-- /exit で確認なしですぐ閉じる
		emakicc.prompt("/exit")
		T.eq({ "1" }, tab_ids(), "/exit で2番目を閉じる")
		T.wait(function() return T.texts()[1] == "残す会話" end, "1番目の会話に戻る")

		local sent = vim.tbl_filter(function(e)
			return e.event == "prompt" and (e.text == "/exit" or e.text == "/close")
		end, T.claude_log())
		T.eq({}, sent, "/exit と /close は Claude Code には送らない")
	end)
end)

T.describe("会話の引き継ぎ", function()
	T.it("<leader>ad で、今の会話の中身を引き継いだ別のタブを作る", function()
		T.open()
		T.ask("合言葉はみかん42")
		T.normal()

		T.keys(" ad")
		T.wait(function() return #T.stats().tabs == 2 and #T.items() == 2 end, "引き継いだ会話の表示")

		T.eq({ "合言葉はみかん42", "こたえ: 合言葉はみかん42" }, T.texts(), "元の会話が見える")
		T.contains(T.winbar(), "2⑂ 合言葉はみかん42", "引き継いだ印と、元の見出し")
		T.ask("scenario:history")
		T.eq("これまでの質問: 合言葉はみかん42", T.texts()[4], "Claude も元の会話を覚えている")
	end)

	T.it("引き継いだ側で質問しても、元の会話は変わらない", function()
		T.open()
		T.ask("元の質問")
		emakicc.fork_session()
		T.wait(function() return #T.items() == 2 end, "引き継いだ会話の表示")
		T.ask("引き継いだ側だけの質問")

		emakicc.prev_tab()
		T.wait(function() return #T.items() == 2 end, "元の会話")
		T.ask("scenario:history")

		T.eq("これまでの質問: 元の質問", T.texts()[4], "元の会話は、引き継いだ側の質問を知らない")
	end)

	T.it("Claude Code を、元のセッションから分岐する引数で起動する", function()
		T.open()
		T.ask("分岐の確認")
		local source = T.stats().tabs[1].session_id
		local before = #starts()

		emakicc.fork_session()
		T.wait(function() return #starts() == before + 1 end, "Claude Code の起動")

		local argv = starts()[before + 1].argv
		local forked = T.stats().tabs[2].session_id
		T.ok(forked ~= source, "別のセッションID")
		T.eq({ "--resume", source, "--fork-session", "--session-id", forked }, vim.list_slice(argv, vim.fn.index(argv, "--resume") + 1, vim.fn.index(argv, "--resume") + 5), "分岐の引数")
	end)

	T.it("まだ何も質問していない会話は引き継げない", function()
		T.open()
		T.normal()

		T.keys(" ad")

		T.notified("引き継ぎ元の会話がまだありません")
		T.eq({ "1" }, tab_ids(), "タブ")
	end)

	T.it("会話画面を開いていないときは、引き継げないことを知らせる", function()
		T.keys(" ad")

		T.notified("引き継ぎ元の会話がまだありません")
		T.eq(nil, T.stats(), "会話画面は開かない")
	end)
end)

T.describe("タブの見出し", function()
	T.it("/model などの組み込みのコマンドを送っただけでは見出しを付けず、最初の質問を見出しにする", function()
		T.open()
		T.wait(function() return (T.stats().commands or 0) > 0 end, "コマンドの一覧")

		T.ask("/model fake2")
		T.ask("/effort high")

		T.eq(vim.NIL, vim.F.if_nil(T.stats().tabs[1].title, vim.NIL), "まだ見出しはない")
		T.ok(not T.winbar():find("/model", 1, true), "入力欄の上にコマンドを出さない")

		T.ask("ログインを直して")

		T.eq("ログインを直して", T.stats().tabs[1].title, "最初の質問が見出しになる")
		T.contains(T.winbar(), "1 ログインを直して")
	end)

	T.it("スキルのコマンドで始めた会話は、そのコマンドを見出しにする", function()
		T.open()
		T.wait(function() return (T.stats().commands or 0) > 0 end, "コマンドの一覧")

		T.ask("/tdd:red ログイン")

		T.eq("/tdd:red ログイン", T.stats().tabs[1].title, "見出し")
	end)
end)

T.describe("過去のセッションの再開", function()
	-- 一覧に、ほかのテストで作られた会話の記録が混ざらないようにする
	T.before_each(function()
		for _, path in ipairs(vim.fn.glob(vim.env.HOME .. "/.claude/projects/*/*.jsonl", false, true)) do
			vim.fn.delete(path)
		end
	end)

	T.it("<leader>ar で一覧から選ぶと、その会話を表示した新しいタブができる", function()
		write_transcript("aaaaaaaa-0000-0000-0000-000000000001", { "古い質問" }, 7200)
		write_transcript("aaaaaaaa-0000-0000-0000-000000000002", { "新しい質問", "二つ目" }, 60)
		T.open()
		T.normal()

		T.keys(" ar")
		T.wait_picker()
		-- 一覧は新しい順。2番目(古いほう)を選ぶ
		T.keys("<C-n><CR>", 300)
		T.wait(function() return #T.stats().tabs == 2 and #T.items() == 2 end, "再開した会話の表示")

		T.eq({ "古い質問", "過去の答え1" }, T.texts(), "過去の会話")
		T.contains(T.winbar(), "2 古い質問")
		T.eq("aaaaaaaa-0000-0000-0000-000000000001", T.stats().tabs[2].session_id, "同じセッションを続ける")
	end)

	T.it("再開した会話で質問すると、Claude は過去のやり取りを覚えている", function()
		write_transcript("bbbbbbbb-0000-0000-0000-000000000001", { "前回の質問" }, 60)
		local first = #starts()
		T.open()
		T.normal()
		-- 最初のタブの Claude Code は、開いた少し後に起動する。それを再開した会話の起動として数えない。
		T.wait(function() return #starts() == first + 1 end, "最初のタブの Claude Code の起動")
		local before = #starts()

		T.keys(" ar")
		T.wait_picker()
		T.keys("<CR>", 300)
		T.wait(function() return #T.stats().tabs == 2 and #T.items() == 2 end, "再開した会話の表示")
		T.ask("scenario:history")

		T.eq("これまでの質問: 前回の質問", T.texts()[4], "過去の質問を覚えている")
		local argv = starts()[before + 1].argv
		T.eq({ "--resume", "bbbbbbbb-0000-0000-0000-000000000001" }, vim.list_slice(argv, vim.fn.index(argv, "--resume") + 1, vim.fn.index(argv, "--resume") + 2), "再開の引数")
		T.ok(not vim.tbl_contains(argv, "--session-id"), "新しいIDは付けない")
	end)

	T.it("入力欄で /resume を送ると、一覧から選んで再開できる(Claude Code には送らない)", function()
		write_transcript("ffffffff-0000-0000-0000-000000000001", { "スラッシュで再開する会話" }, 60)
		T.open()
		T.ask("先に質問しておく")

		emakicc.prompt("/resume")
		T.wait_picker()
		-- 一覧は新しい順で、1番目はいま質問したばかりの会話
		T.keys("<C-n><CR>", 300)
		-- 元のタブにも発言が2つあるので、件数ではなく中身で、再開した会話に切り替わったことを確かめる
		T.wait(function()
			return #T.stats().tabs == 2 and vim.deep_equal({ "スラッシュで再開する会話", "過去の答え1" }, T.texts())
		end, "再開した会話の表示")
		T.eq("ffffffff-0000-0000-0000-000000000001", T.stats().tabs[2].session_id, "同じセッションを続ける")
		T.eq("i", vim.api.nvim_get_mode().mode, "続けて打てる")
		local sent = vim.tbl_filter(function(e) return e.event == "prompt" and e.text:find("/resume", 1, true) end, T.claude_log())
		T.eq({}, sent, "Claude Code には送らない")
		T.eq(1, T.stats().tabs[1].prompts, "元のタブの質問の数には数えない")
	end)

	T.it("入力欄で /resume と打って Enter を1回押すと、一覧が出る", function()
		write_transcript("ffffffff-0000-0000-0000-000000000008", { "打って再開する会話" }, 60)
		T.open()

		T.keys("/resume")
		T.wait(function() return vim.fn.pumvisible() == 1 end, "補完の一覧")
		T.keys("<CR>")
		T.wait_picker()
		T.keys("<CR>", 300)

		T.wait(function() return #T.stats().tabs == 1 and #T.items() == 2 end, "再開した会話の表示")
		T.eq({ "打って再開する会話", "過去の答え1" }, T.texts(), "過去の会話")
	end)

	T.it("まだ何も質問していないタブで /resume を使うと、空のタブを残さない", function()
		write_transcript("ffffffff-0000-0000-0000-000000000002", { "空のタブから再開する会話" }, 60)
		T.open()

		emakicc.prompt("/resume")
		T.wait_picker()
		T.keys("<CR>", 300)
		T.wait(function() return #T.stats().tabs == 1 and #T.items() == 2 end, "再開した会話だけが残る")

		T.eq("ffffffff-0000-0000-0000-000000000002", T.stats().tabs[1].session_id, "再開した会話")
		T.eq({ "空のタブから再開する会話", "過去の答え1" }, T.texts(), "過去の会話")
	end)

	T.it("/resume に会話の ID を付けると、一覧を出さずに再開する", function()
		write_transcript("ffffffff-0000-0000-0000-000000000003", { "古いほう" }, 7200)
		write_transcript("ffffffff-0000-0000-0000-000000000004", { "新しいほう" }, 60)
		T.open()

		emakicc.prompt("/resume ffffffff-0000-0000-0000-000000000003")

		T.wait(function() return #T.stats().tabs == 1 and #T.items() == 2 end, "再開した会話の表示")
		T.eq({ "古いほう", "過去の答え1" }, T.texts(), "過去の会話")
	end)

	T.it("/resume に言葉を付けると、題名にその言葉を含む会話を探す。1つだけなら、そのまま再開する", function()
		write_transcript("ffffffff-0000-0000-0000-000000000005", { "図の描き方" }, 7200)
		write_transcript("ffffffff-0000-0000-0000-000000000006", { "テストの直し方" }, 60)
		T.open()

		emakicc.prompt("/resume 図")

		T.wait(function() return #T.stats().tabs == 1 and #T.items() == 2 end, "再開した会話の表示")
		T.eq({ "図の描き方", "過去の答え1" }, T.texts(), "過去の会話")
	end)

	T.it("/resume に付けた言葉に当てはまる会話がなければ、そのことを知らせる", function()
		write_transcript("ffffffff-0000-0000-0000-000000000007", { "ある会話" }, 60)
		T.open()

		emakicc.prompt("/resume どこにもない言葉")

		T.notified("どこにもない言葉")
		T.eq({ "1" }, tab_ids(), "タブ")
	end)

	T.it("ピッカーで会話履歴の中身をファジー検索でき、プレビューが追従してそのまま再開できる", function()
		write_transcript(
			"eeeeeeee-0000-0000-0000-000000000001",
			{ "認証の相談" },
			7200,
			{ "JWT と Redis セッションの比較をまとめました" }
		)
		write_transcript(
			"eeeeeeee-0000-0000-0000-000000000002",
			{ "UI の調整" },
			60,
			{ "ボタンの余白とフォントを揃えました" }
		)
		T.open()

		emakicc.prompt("/resume")
		T.wait_picker()
		-- 最初は新しい「UI の調整」が選ばれており、そのプレビューが読み込まれる
		T.wait(function()
			local p = T.stats().picker
			return p and not p.preview_loading and vim.tbl_contains(p.preview_lines, "ボタンの余白とフォントを揃えました")
		end, "1件目のプレビュー表示")

		-- 題名には無く履歴本文にだけある語句を打つと、履歴検索で1件に絞られプレビューも切り替わる
		T.keys("redis", 200)
		T.wait(function()
			local p = T.stats().picker
			return p and p.count == 1
				and p.selected_id == "eeeeeeee-0000-0000-0000-000000000001"
				and p.match_source == "history"
				and not p.preview_loading
				and vim.tbl_contains(p.preview_lines, "JWT と Redis セッションの比較をまとめました")
		end, "履歴検索での絞り込みとプレビュー更新")

		T.keys("<CR>", 300)
		T.wait(function() return #T.stats().tabs == 1 and #T.items() == 2 end, "履歴検索から再開")
		T.eq("eeeeeeee-0000-0000-0000-000000000001", T.stats().tabs[1].session_id, "履歴一致したセッションを再開")
		T.eq(nil, T.stats().picker, "ピッカーは閉じている")
	end)

	T.it("ピッカーで <C-n>/<C-p> でプレビューが切り替わり、<C-d>/<C-u> で長いプレビューをスクロールできる", function()
		local long_lines = {}
		for i = 1, 60 do
			table.insert(long_lines, string.format("長い応答の %02d 行目です", i))
		end
		write_transcript("eeeeeeee-0000-0000-0000-000000000003", { "短い会話" }, 7200, { "短い答え" })
		write_transcript("eeeeeeee-0000-0000-0000-000000000004", { "長い会話" }, 60, { table.concat(long_lines, "\n") })
		T.open()

		emakicc.prompt("/resume")
		T.wait_picker()
		T.wait(function()
			local p = T.stats().picker
			return p and not p.preview_loading and #p.preview_lines > 50
		end, "長いプレビューの読み込み")

		T.eq(1, T.stats().picker.preview_top, "最初は先頭")
		T.keys("<C-d>", 200)
		T.wait(function() return T.stats().picker and T.stats().picker.preview_top > 1 end, "プレビューの下スクロール")
		T.keys("<C-u>", 200)
		T.wait(function() return T.stats().picker and T.stats().picker.preview_top == 1 end, "プレビューの上スクロール")

		T.keys("<C-n>", 200)
		T.wait(function()
			local p = T.stats().picker
			return p and p.selected_id == "eeeeeeee-0000-0000-0000-000000000003"
				and not p.preview_loading
				and vim.tbl_contains(p.preview_lines, "短い答え")
		end, "選択移動によるプレビュー切替")

		T.keys("<Esc>", 200)
		T.wait(function() return T.stats().picker == nil end, "Esc で閉じる")
	end)

	T.it("/resume に付けた言葉が複数の会話に当てはまるときは、その検索語が入った状態でピッカーを開く", function()
		write_transcript("eeeeeeee-0000-0000-0000-000000000005", { "設計Aの相談" }, 7200)
		write_transcript("eeeeeeee-0000-0000-0000-000000000006", { "設計Bの相談" }, 60)
		write_transcript("eeeeeeee-0000-0000-0000-000000000007", { "別の話題" }, 30)
		T.open()

		emakicc.prompt("/resume 設計")
		T.wait_picker()
		T.eq("設計", T.stats().picker.query, "検索語が初期入力されている")
		T.eq(2, T.stats().picker.count, "当てはまる2件に絞られている")
		T.eq("eeeeeeee-0000-0000-0000-000000000006", T.stats().picker.selected_id, "新しいほうが先頭")

		T.keys("<CR>", 300)
		T.wait(function() return #T.stats().tabs == 1 and #T.items() == 2 end, "選んだ会話の再開")
		T.eq("eeeeeeee-0000-0000-0000-000000000006", T.stats().tabs[1].session_id)
	end)

	T.it("/resume に付けた言葉が履歴本文だけに 1 件一致するときも、プレビューで確認できるようピッカーを開く", function()
		write_transcript("eeeeeeee-0000-0000-0000-000000000008", { "認証の話" }, 60, { "OAuth のトークン更新手順" })
		T.open()

		emakicc.prompt("/resume OAuth")
		T.wait_picker()
		T.eq("OAuth", T.stats().picker.query, "検索語が初期入力されている")
		T.eq(1, T.stats().picker.count, "1件に絞られている")
		T.eq("history", T.stats().picker.match_source, "履歴一致として扱われる")

		T.keys("<CR>", 300)
		T.wait(function() return #T.stats().tabs == 1 and #T.items() == 2 end, "確認後に再開")
		T.eq("eeeeeeee-0000-0000-0000-000000000008", T.stats().tabs[1].session_id)
	end)

	T.it("会話画面を開いていないときは、空のタブを作らずに、選んだ会話だけを開く", function()
		write_transcript("cccccccc-0000-0000-0000-000000000001", { "閉じた状態からの再開" }, 60)

		T.keys(" ar")
		T.wait_picker()
		T.keys("<CR>", 300)
		T.wait(function() return T.stats() and #T.stats().tabs == 1 and #T.items() == 2 end, "再開した会話の表示", 20000)

		T.eq({ "閉じた状態からの再開", "過去の答え1" }, T.texts(), "過去の会話")
	end)

	T.it("一覧で何も選ばなければ、タブは増えない", function()
		write_transcript("dddddddd-0000-0000-0000-000000000001", { "選ばれない会話" }, 60)
		T.open()
		T.normal()

		T.keys(" ar")
		T.wait_picker()
		T.keys("<Esc>", 300)

		T.eq(nil, T.stats().picker, "ピッカーは閉じている")
		T.eq({ "1" }, tab_ids(), "タブ")
	end)

	T.it("再開できるセッションがなければ、そのことを知らせる", function()
		T.open()

		emakicc.resume_session()

		T.notified("再開できるセッションがありません")
		T.eq({ "1" }, tab_ids(), "タブ")
	end)
end)
