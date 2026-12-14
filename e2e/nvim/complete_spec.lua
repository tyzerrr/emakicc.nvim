-- 入力欄の補完(/ のスラッシュコマンドと @ のファイル)
local T = require("e2e")

local function input_buf()
	return vim.api.nvim_win_get_buf(T.wins().input)
end

local function input_lines()
	return vim.api.nvim_buf_get_lines(input_buf(), 0, -1, false)
end

local function clear_input()
	vim.api.nvim_buf_set_lines(input_buf(), 0, -1, false, {})
end

-- 補完の一覧に出ている候補
local function candidates()
	T.wait(function()
		return vim.fn.pumvisible() == 1
	end, "補完の一覧")
	return vim.tbl_map(function(item)
		return item.word
	end, vim.fn.complete_info({ "items" }).items)
end

local function prompts()
	return vim.tbl_map(function(e)
		return e.text
	end, vim.tbl_filter(function(e)
		return e.event == "prompt"
	end, T.claude_log()))
end

-- Claude Code からコマンドの一覧が届くまで待つ
local function open()
	T.open()
	T.wait(function()
		return (T.stats().commands or 0) > 0
	end, "コマンドの一覧")
	clear_input()
	vim.api.nvim_set_current_win(T.wins().input)
	vim.cmd("startinsert")
	T.sleep(40)
end

T.describe("入力欄の補完", function()
	T.it("先頭で / を打つと、Claude Code が使えるコマンドを一覧に出し、打つたびに絞り込む", function()
		open()

		T.keys("/")
		-- 末尾の /resume・/mcp・/exit は、Claude Code ではなく emakicc が実行するコマンド
		T.eq({ "/compact", "/context", "/clear", "/tdd:red", "/resume", "/mcp", "/exit" }, candidates())

		T.keys("co")
		T.eq({ "/compact", "/context" }, candidates())
	end)

	T.it("一覧が出ている間の Enter は、選んでいる候補を入れて、そのまま送る(Claude Code と同じ)", function()
		open()
		local before = #prompts()

		T.keys("/con")
		T.eq({ "/context" }, candidates())
		T.keys("<CR>")

		T.wait(function()
			return #prompts() == before + 1
		end, "送信")
		T.eq("/context", prompts()[#prompts()], "打ちかけではなく、選んでいた候補を送る")
		T.eq({ "" }, input_lines(), "入力欄は空になる")
		T.eq(0, vim.fn.pumvisible(), "一覧は閉じる")
		T.idle()
	end)

	T.it("コマンドを最後まで打ってから Enter を押すと、1回で送る", function()
		open()
		local before = #prompts()

		T.keys("/context")
		candidates()
		T.keys("<CR>")

		T.wait(function()
			return #prompts() == before + 1
		end, "送信")
		T.eq("/context", prompts()[#prompts()])
		T.idle()
	end)

	T.it("/model の後ろの値も、Enter で選んでそのまま送る", function()
		open()
		local before = #prompts()

		T.keys("/model fake2")
		T.eq({ "fake2" }, candidates())
		T.keys("<CR>")

		T.wait(function()
			return #prompts() == before + 1
		end, "送信")
		T.eq("/model fake2", prompts()[#prompts()])
		T.idle()
	end)

	T.it("Tab でも候補を選べる", function()
		open()

		T.keys("/comp")
		candidates()
		T.keys("<Tab>")

		T.eq({ "/compact" }, input_lines())
		T.eq(0, vim.fn.pumvisible())
		clear_input()
	end)

	T.it("文の途中の / や、2行目の / では出さない", function()
		open()

		T.keys("a/c")
		T.sleep(100)
		T.eq(0, vim.fn.pumvisible())
		clear_input()

		T.keys("x<S-CR>/c")
		T.sleep(100)
		T.eq(0, vim.fn.pumvisible())
		clear_input()
	end)

	T.it("@ を打つと作業ディレクトリのファイルを一覧に出し、選ぶと @ファイル の形で入る", function()
		vim.fn.mkdir("docs", "p")
		vim.fn.writefile({ "x" }, "docs/guide.md")
		open()

		local before = #prompts()
		T.keys("見て @gui")
		T.eq({ "@docs/guide.md" }, candidates())
		T.keys("<CR>")

		T.eq({ "見て @docs/guide.md" }, input_lines())
		T.eq(0, vim.fn.pumvisible())
		-- ファイルは文の途中に入れるものなので、Enter では入れるだけ。続きを書いてから送る。
		T.sleep(200)
		T.eq(before, #prompts(), "まだ送っていない")
		clear_input()
	end)

	T.it("@ の候補はフォルダも含み、新しく作ったファイルも出る", function()
		-- 前のテストが作ったフォルダに頼らない(テストは分けて走ることがある)
		vim.fn.mkdir("docs", "p")
		vim.fn.writefile({ "x" }, "docs/guide.md")
		open()
		T.keys("@")
		local words = candidates()
		T.ok(vim.tbl_contains(words, "@sample.lua"), "sample.lua")
		T.ok(vim.tbl_contains(words, "@docs/"), "docs/")
		T.keys("<C-e>")
		clear_input()
		T.keys("<Esc>")

		vim.fn.writefile({ "x" }, "fresh.txt")
		vim.cmd("startinsert")
		T.keys("@fres")
		T.eq({ "@fresh.txt" }, candidates())
		T.keys("<C-e>")
		clear_input()
	end)

	T.it("候補を選んだ直後に、同じ一覧を出し直さない", function()
		open()

		T.keys("/clea")
		candidates()
		T.keys("<Tab>")
		T.sleep(150)

		T.eq(0, vim.fn.pumvisible())
		T.eq({ "/clear" }, input_lines())
		clear_input()
	end)

	T.it("/model と /effort の後ろでは、選べる値を一覧に出す", function()
		open()

		T.keys("/model ")
		T.eq({ "default", "fake", "fake2" }, candidates())
		T.keys("fake2<C-e>")
		clear_input()

		T.keys("/effort xh")
		T.eq({ "xhigh" }, candidates())
		T.keys("<C-e>")
		clear_input()
	end)

	T.it("/resume の後ろでは、過去の会話を一覧に出し、選ぶとその ID が入る", function()
		local dir = vim.env.HOME .. "/.claude/projects/" .. vim.fn.getcwd():gsub("[^a-zA-Z0-9]", "-")
		vim.fn.mkdir(dir, "p")
		for _, path in ipairs(vim.fn.glob(dir .. "/*.jsonl", false, true)) do
			vim.fn.delete(path)
		end
		for id, title in pairs({ ["eeeeeeee-0000-0000-0000-000000000001"] = "図の話", ["eeeeeeee-0000-0000-0000-000000000002"] = "テストの話" }) do
			vim.fn.writefile({
				vim.json.encode({ type = "user", isSidechain = false, message = { role = "user", content = title } }),
				vim.json.encode({ type = "assistant", isSidechain = false, message = { id = id, role = "assistant", content = { { type = "text", text = "答え" } } } }),
			}, dir .. "/" .. id .. ".jsonl")
		end
		open()

		T.keys("/resume ")
		local all = candidates()
		table.sort(all)
		T.eq({ "eeeeeeee-0000-0000-0000-000000000001", "eeeeeeee-0000-0000-0000-000000000002" }, all)

		T.keys("図")
		T.wait(function() return #candidates() == 1 end, "絞り込み")
		T.keys("<Tab>")
		T.eq({ "/resume eeeeeeee-0000-0000-0000-000000000001" }, input_lines())
		clear_input()
	end)

	T.it("Backspace で消しても、一覧を出し直す", function()
		open()

		T.keys("/con")
		T.eq({ "/context" }, candidates())
		T.keys("<BS>")
		T.eq({ "/compact", "/context" }, candidates())
		T.keys("<C-e>")
		clear_input()
	end)

	T.it("ほかのプラグインが Backspace を割り当て直していても、消したら一覧を出し直す", function()
		open()
		-- nvim-autopairs は、挿入モードに入ったバッファの Backspace を自分のものに割り当て直す
		vim.keymap.set("i", "<BS>", "<BS>", { buffer = input_buf() })

		T.keys("/con")
		T.eq({ "/context" }, candidates())
		T.keys("<BS>")
		T.wait(function()
			return vim.deep_equal({ "/compact", "/context" }, candidates())
		end, "一覧の出し直し")
		T.keys("<C-e>")
		clear_input()
	end)

	T.it("閉じた一覧は Ctrl-Space で出し直せる", function()
		open()

		T.keys("/co")
		candidates()
		T.keys("<C-e>")
		T.eq(0, vim.fn.pumvisible())

		T.keys("<C-Space>")
		T.eq({ "/compact", "/context" }, candidates())
		T.keys("<C-e>")
		clear_input()
	end)

	T.it("入力欄では、ほかの補完プラグイン(blink.cmp など)を止める", function()
		open()

		T.eq(false, vim.b[input_buf()].completion)
	end)
end)
