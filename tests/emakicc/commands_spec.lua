local commands = require("emakicc.commands")

describe("commands.parse", function()
	it("emakicc が自分で実行するコマンドを、名前と引数に分ける", function()
		assert.are.same({ name = "resume", arg = "" }, commands.parse("/resume"))
		assert.are.same({ name = "resume", arg = "図の 話" }, commands.parse("/resume  図の 話 "))
		assert.are.same({ name = "mcp", arg = "" }, commands.parse("/mcp"))
		assert.are.same({ name = "exit", arg = "" }, commands.parse("/exit"))
		assert.are.same({ name = "exit", arg = "" }, commands.parse("/close"))
		assert.are.same({ name = "exit", arg = "" }, commands.parse("/quit"))
	end)

	it("Claude Code に送るもの(ほかのコマンドや、ふつうの質問)は扱わない", function()
		assert.is_nil(commands.parse("/compact"))
		assert.is_nil(commands.parse("/resumed"))
		assert.is_nil(commands.parse("続きは /resume で"))
		assert.is_nil(commands.parse("こんにちは"))
	end)
end)

describe("commands.with_local", function()
	local from_claude = {
		{ name = "compact", description = "Free up context", argumentHint = "", aliases = {} },
		{ name = "clear", description = "Start a new session", argumentHint = "[name]", aliases = { "reset" } },
	}

	it("Claude Code が知らせてきた一覧の後ろに、emakicc が実行するコマンドを足す", function()
		local names = vim.tbl_map(function(c)
			return c.name
		end, commands.with_local(from_claude))

		assert.are.same({ "compact", "clear", "resume", "mcp", "exit" }, names)
	end)

	it("同じ名前を Claude Code が知らせてきても、2つは出さない(実行するのは emakicc のほう)", function()
		local list = commands.with_local({ { name = "resume", description = "from claude", argumentHint = "", aliases = {} } })

		assert.are.equal(3, #list)
		assert.are_not.equal("from claude", list[1].description)
	end)

	it("渡した一覧は書き換えない", function()
		commands.with_local(from_claude)

		assert.are.equal(2, #from_claude)
	end)
end)

describe("commands.find_sessions", function()
	local sessions = {
		{ id = "aaaaaaaa-0000-0000-0000-000000000001", title = "Mermaid の図を直す", prompts = 3, updatedAt = 2 },
		{ id = "bbbbbbbb-0000-0000-0000-000000000002", title = "テストを速くする", prompts = 1, updatedAt = 1 },
	}

	it("何も書かなければ、全部", function()
		assert.are.same(sessions, commands.find_sessions(sessions, ""))
	end)

	it("ID を書けば、その会話だけ", function()
		assert.are.same({ sessions[2] }, commands.find_sessions(sessions, "bbbbbbbb-0000-0000-0000-000000000002"))
	end)

	it("言葉を書けば、題名にそれを含む会話(大文字と小文字は区別しない)", function()
		assert.are.same({ sessions[1] }, commands.find_sessions(sessions, "mermaid"))
		assert.are.same({ sessions[2] }, commands.find_sessions(sessions, "速く"))
		assert.are.same({}, commands.find_sessions(sessions, "見つからない言葉"))
	end)
end)
