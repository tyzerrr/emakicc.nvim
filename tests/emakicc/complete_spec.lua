local complete = require("emakicc.complete")

describe("complete.context", function()
	it("1行目の先頭の / から打っている途中なら、コマンドの補完", function()
		assert.are.same({ kind = "command", start = 1, query = "co" }, complete.context("/co", 3, 1))
		assert.are.same({ kind = "command", start = 1, query = "" }, complete.context("/", 1, 1))
		assert.are.same({ kind = "command", start = 1, query = "tdd:r" }, complete.context("/tdd:r", 6, 1))
	end)

	it("コマンドは質問の先頭にしか書けないので、2行目や文の途中の / は補完しない", function()
		assert.is_nil(complete.context("/co", 3, 2))
		assert.is_nil(complete.context("a/co", 4, 1))
		-- 引数を書き始めたら、もうコマンド名ではない
		assert.is_nil(complete.context("/compact 要", 12, 1))
	end)

	it("行頭か空白の後の @ から打っている途中なら、ファイルの補完(start は @ の位置)", function()
		assert.are.same({ kind = "file", start = 1, query = "lua/em" }, complete.context("@lua/em", 7, 1))
		-- 位置はバイトで数える(complete() に渡す桁と同じ)
		assert.are.same({ kind = "file", start = 8, query = "" }, complete.context("見て @", 8, 3))
		assert.are.same({ kind = "file", start = 3, query = "R" }, complete.context("x @R", 4, 1))
	end)

	it("/model と /effort の後ろの1語目は、選べる値の補完(start はその語の先頭)", function()
		assert.are.same({ kind = "model", start = 8, query = "" }, complete.context("/model ", 7, 1))
		assert.are.same({ kind = "model", start = 8, query = "so" }, complete.context("/model so", 9, 1))
		assert.are.same({ kind = "effort", start = 9, query = "h" }, complete.context("/effort h", 9, 1))
		-- 2語目や、2行目では出さない
		assert.is_nil(complete.context("/model sonnet x", 15, 1))
		assert.is_nil(complete.context("/model so", 9, 2))
	end)

	it("/resume の後ろの1語目は、過去の会話の補完", function()
		assert.are.same({ kind = "resume", start = 9, query = "" }, complete.context("/resume ", 8, 1))
		assert.are.same({ kind = "resume", start = 9, query = "図" }, complete.context("/resume 図", 11, 1))
	end)

	it("メールアドレスのような、単語の途中の @ は補完しない", function()
		assert.is_nil(complete.context("me@example", 10, 1))
	end)

	it("カーソルより後ろの文字は見ない", function()
		assert.are.same({ kind = "file", start = 1, query = "a" }, complete.context("@abc", 2, 1))
	end)
end)

describe("complete.command_items", function()
	local commands = {
		{ name = "compact", description = "Free up context by summarizing the conversation so far", argumentHint = "<instructions>", aliases = {} },
		{ name = "context", description = "Show current context usage", argumentHint = "", aliases = {} },
		{ name = "clear", description = "Start a new session", argumentHint = "[name]", aliases = { "reset", "new" } },
		{ name = "tdd:red", description = "TDD赤フェーズ", argumentHint = "", aliases = {} },
	}

	it("何も打っていなければ全部を、届いた順に出す", function()
		local words = vim.tbl_map(function(i)
			return i.word
		end, complete.command_items(commands, ""))
		assert.are.same({ "/compact", "/context", "/clear", "/tdd:red" }, words)
	end)

	it("打った文字で絞り込み、候補には引数の書き方と説明を添える", function()
		local items = complete.command_items(commands, "comp")
		assert.are.same(1, #items)
		assert.are.same({ word = "/compact", abbr = "/compact <instructions>", menu = "Free up context by summarizing the conversation so far", dup = 1 }, items[1])
	end)

	it("別名で打っても見つかる", function()
		local items = complete.command_items(commands, "reset")
		assert.are.same("/clear", items[1].word)
		assert.are.same(1, #items)
	end)

	it("前方一致を先に、あいまいに一致するものを後に並べる", function()
		local words = vim.tbl_map(function(i)
			return i.word
		end, complete.command_items(commands, "c"))
		assert.are.same({ "/compact", "/context", "/clear" }, words)
		assert.are.same("/tdd:red", complete.command_items(commands, "tr")[1].word)
	end)

	it("長い説明は一覧の幅に収まるよう切り詰める", function()
		local long = { { name = "x", description = string.rep("あ", 80), argumentHint = "", aliases = {} } }
		assert.are.same(string.rep("あ", 59) .. "…", complete.command_items(long, "")[1].menu)
	end)
end)

describe("complete.session_items", function()
	local sessions = {
		{ id = "aaaaaaaa-0000-0000-0000-000000000001", title = "Mermaid の図を直す", prompts = 3, updatedAt = 1764550800000 },
		{ id = "bbbbbbbb-0000-0000-0000-000000000002", title = "テストを速くする", prompts = 1, updatedAt = 1764464400000 },
	}

	it("選ぶと会話の ID が入り、一覧には題名と質問の回数・日時を出す", function()
		local items = complete.session_items(sessions, "")

		assert.are.equal(2, #items)
		assert.are.equal("aaaaaaaa-0000-0000-0000-000000000001", items[1].word)
		assert.are.equal("Mermaid の図を直す", items[1].abbr)
		assert.is_truthy(items[1].menu:match("^3回 %d%d/%d%d %d%d:%d%d$"))
	end)

	it("打った言葉を題名に含む会話に絞り込む", function()
		local items = complete.session_items(sessions, "速く")

		assert.are.equal(1, #items)
		assert.are.equal("bbbbbbbb-0000-0000-0000-000000000002", items[1].word)
	end)
end)

describe("complete.file_items", function()
	local files = { "README.md", "lua/emakicc/init.lua", "lua/emakicc/tabs.lua", "host/main.ts" }

	it("ファイルに加えて、それを含むフォルダも候補にする(@lua/ のようにフォルダごと渡せる)", function()
		local words = vim.tbl_map(function(i)
			return i.word
		end, complete.file_items(files, "", 50))
		assert.are.same({ "@README.md", "@host/", "@host/main.ts", "@lua/", "@lua/emakicc/", "@lua/emakicc/init.lua", "@lua/emakicc/tabs.lua" }, words)
	end)

	it("あいまいに絞り込み、近いものから並べる", function()
		local words = vim.tbl_map(function(i)
			return i.word
		end, complete.file_items(files, "tabs", 50))
		assert.are.same("@lua/emakicc/tabs.lua", words[1])
	end)

	it("多すぎるときは数を絞る", function()
		assert.are.same(2, #complete.file_items(files, "", 2))
	end)
end)

describe("complete.mention_items", function()
	local files = { "README.md", "lua/emakicc/init.lua", "lua/emakicc/tabs.lua", "host/diff.ts" }

	it("空の入力では @diagnostics / @diff / @buffers を先頭に出し、その後にファイルを並べる", function()
		local items = complete.mention_items(files, "", 50)
		local words = vim.tbl_map(function(i)
			return i.word
		end, items)
		assert.are.same({ "@diagnostics", "@diff", "@buffers" }, vim.list_slice(words, 1, 3))
		assert.is_truthy(items[1].menu ~= "")
		assert.is_true(vim.tbl_contains(words, "@README.md"))
	end)

	it("入力で特別メンションとファイルの両方を絞り込み、ファイルのみに一致するときは特別メンションを出さない", function()
		local d_words = vim.tbl_map(function(i)
			return i.word
		end, complete.mention_items(files, "di", 50))
		assert.are.same({ "@diagnostics", "@diff" }, vim.list_slice(d_words, 1, 2))
		assert.is_true(vim.tbl_contains(d_words, "@host/diff.ts"))

		local tab_words = vim.tbl_map(function(i)
			return i.word
		end, complete.mention_items(files, "tabs", 50))
		assert.are.same({ "@lua/emakicc/tabs.lua" }, tab_words)
	end)

	it("件数上限(limit)を超えない", function()
		assert.are.same(2, #complete.mention_items(files, "", 2))
	end)
end)

describe("complete.list_files", function()
	local dir

	before_each(function()
		dir = vim.uv.fs_realpath(vim.fn.tempname()) or vim.fn.tempname()
		vim.fn.mkdir(dir .. "/src", "p")
		vim.fn.writefile({ "x" }, dir .. "/src/a.ts")
		vim.fn.writefile({ "x" }, dir .. "/README.md")
	end)

	it("git の管理下なら、無視するよう設定されたファイルを除いて、まだ登録していないファイルも返す", function()
		vim.fn.mkdir(dir .. "/node_modules/pkg", "p")
		vim.fn.writefile({ "x" }, dir .. "/node_modules/pkg/index.js")
		vim.fn.writefile({ "node_modules/" }, dir .. "/.gitignore")
		vim.system({ "git", "init", "-q" }, { cwd = dir }):wait()
		vim.system({ "git", "add", "README.md" }, { cwd = dir }):wait()

		local files = complete.list_files(dir)
		table.sort(files)
		assert.are.same({ ".gitignore", "README.md", "src/a.ts" }, files)
	end)

	it("git の管理下でなければ、フォルダをたどって集める(隠しフォルダは除く)", function()
		vim.fn.mkdir(dir .. "/.cache", "p")
		vim.fn.writefile({ "x" }, dir .. "/.cache/big")

		local files = complete.list_files(dir)
		table.sort(files)
		assert.are.same({ "README.md", "src/a.ts" }, files)
	end)
end)

describe("complete.model_items", function()
	local models = {
		{ value = "default", displayName = "Default (recommended)", description = "Opus 5.5 · Best for everyday, complex tasks" },
		{ value = "opus", displayName = "Opus 5.5", description = "For complex work and everyday tasks" },
		{ value = "sonnet", displayName = "Sonnet 5.5", description = "Most efficient for simpler tasks" },
		{ value = "claude-opus-4-8", displayName = "Opus 4.8", description = "" },
	}
	local function words(items)
		return vim.tbl_map(function(i)
			return i.word
		end, items)
	end

	it("何も打っていなければ全部を、届いた順に出し、表示名と説明を添える", function()
		local items = complete.model_items(models, "")
		assert.are.same({ "default", "opus", "sonnet", "claude-opus-4-8" }, words(items))
		assert.are.same({ word = "sonnet", abbr = "sonnet", menu = "Sonnet 5.5 · Most efficient for simpler tasks", dup = 1 }, items[3])
		assert.are.same("Opus 4.8", items[4].menu)
	end)

	it("打った文字で絞り込む(前方一致を先に)", function()
		assert.are.same({ "opus" }, vim.list_slice(words(complete.model_items(models, "op")), 1, 1))
		assert.are.same({ "sonnet" }, words(complete.model_items(models, "son")))
	end)
end)

describe("complete.effort_items", function()
	it("Claude Code の /effort が受け付けるものを全部、説明を添えて出す", function()
		local items = complete.effort_items("")
		assert.are.same(
			{ "low", "medium", "high", "xhigh", "max", "auto", "ultracode on", "ultracode off" },
			vim.tbl_map(function(i)
				return i.word
			end, items)
		)
		assert.are.same({ word = "auto", menu = "Use the default effort level for your model", dup = 1 }, items[6])
		assert.are.same("Dynamic workflows on every task (this session only)", items[7].menu)
	end)

	it("effort の値を、打った文字で絞り込んで出す", function()
		assert.are.same({ "ultracode on", "ultracode off" }, vim.tbl_map(function(i)
			return i.word
		end, complete.effort_items("ul")))
		-- 前方一致を先に、あいまいに一致するものを後に
		assert.are.same({ "high", "xhigh" }, vim.tbl_map(function(i)
			return i.word
		end, complete.effort_items("h")))
	end)

	it("プロバイダから届いた候補が渡されたときは、その一覧を補完に使う", function()
		local choices = {
			{ value = "low", name = "Low" },
			{ value = "medium", name = "Medium" },
			{ value = "high", name = "High", description = "Deep reasoning" },
		}
		local items = complete.effort_items("", choices)
		assert.are.same({ "low", "medium", "high" }, vim.tbl_map(function(i)
			return i.word
		end, items))
		assert.are.equal("Low", items[1].menu)
		assert.are.equal("Deep reasoning", items[3].menu)
		assert.are.same({ "high" }, vim.tbl_map(function(i)
			return i.word
		end, complete.effort_items("hi", choices)))
		-- 空テーブルは effort 未対応として扱い、Claude の既定候補へフォールバックしない
		assert.are.same({}, complete.effort_items("", {}))
	end)
end)
