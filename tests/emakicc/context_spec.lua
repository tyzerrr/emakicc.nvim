local context = require("emakicc.context")

describe("context.find_mentions", function()
	it("独立した @diagnostics / @diff / @buffers を出現順・重複なしで取り出す", function()
		assert.are.same({ "diff", "diagnostics" }, context.find_mentions("@diff と @diagnostics と @diff を確認して"))
		assert.are.same({ "buffers" }, context.find_mentions("今の @buffersを見て"))
		assert.are.same({ "diagnostics", "diff", "buffers" }, context.find_mentions("@diagnostics\n@diff\n@buffers"))
	end)

	it("ファイル名やメールアドレスの一部になっている @ は誤検出しない", function()
		assert.are.same({}, context.find_mentions("@diff_spec.lua @diff.ts @diff/a.lua me@diff @buffers.lua"))
		assert.are.same({}, context.find_mentions("普通の質問"))
	end)
end)

describe("context.collect_diagnostics", function()
	it("重大度・ファイル・行順に並べて 1 始まりの行桁で整形する", function()
		local out = context.collect_diagnostics({
			cwd = "/repo",
			diagnostics = {
				{ filename = "/repo/src/b.ts", lnum = 9, col = 3, severity = vim.diagnostic.severity.WARN, source = "eslint", message = "unused var" },
				{ filename = "/repo/src/a.ts", lnum = 1, col = 0, severity = vim.diagnostic.severity.ERROR, source = "ts", message = "type\n  mismatch" },
				{ filename = "/repo/src/a.ts", lnum = 0, col = 4, severity = vim.diagnostic.severity.ERROR, source = "ts", message = "missing import" },
			},
		})
		assert.are.equal(
			table.concat({
				"<diagnostics>",
				"src/a.ts:1:5 [ERROR] (ts) missing import",
				"src/a.ts:2:1 [ERROR] (ts) type mismatch",
				"src/b.ts:10:4 [WARN] (eslint) unused var",
				"</diagnostics>",
			}, "\n"),
			out
		)
	end)

	it("件数が上限を超えたら省略件数を添え、0件ならその旨を返す", function()
		local diags = {}
		for i = 1, 5 do
			table.insert(diags, { filename = "/repo/a.ts", lnum = i, col = 0, severity = vim.diagnostic.severity.ERROR, message = "err " .. i })
		end
		local capped = context.collect_diagnostics({ cwd = "/repo", diagnostics = diags, max_items = 2 })
		assert.is_truthy(capped:find("他 3 件の診断を省略", 1, true))

		local empty = context.collect_diagnostics({ cwd = "/repo", diagnostics = {} })
		assert.is_truthy(empty:find("診断エラー・警告はありません", 1, true))
	end)
end)

describe("context.collect_diff", function()
	it("staged / unstaged / untracked をまとめて整形し、長すぎる差分は切り詰める", function()
		local out = context.collect_diff({
			cwd = "/repo",
			run = function(args)
				local joined = table.concat(args, " ")
				if joined:find("rev-parse", 1, true) then
					return { code = 0, stdout = "true\n" }
				elseif joined:find("--cached", 1, true) then
					return { code = 0, stdout = "diff --git a/a.ts b/a.ts\n+staged\n" }
				elseif joined:find("diff --no-color", 1, true) then
					return { code = 0, stdout = "diff --git a/b.ts b/b.ts\n+unstaged\n" }
				elseif joined:find("ls-files", 1, true) then
					return { code = 0, stdout = "new.ts\n" }
				end
				return { code = 1, stdout = "" }
			end,
		})
		assert.is_truthy(out:find("# Staged changes", 1, true))
		assert.is_truthy(out:find("+staged", 1, true))
		assert.is_truthy(out:find("# Unstaged changes", 1, true))
		assert.is_truthy(out:find("+unstaged", 1, true))
		assert.is_truthy(out:find("# Untracked files", 1, true))
		assert.is_truthy(out:find("- new.ts", 1, true))

		local capped = context.collect_diff({
			cwd = "/repo",
			max_lines = 2,
			run = function(args)
				local joined = table.concat(args, " ")
				if joined:find("rev-parse", 1, true) then
					return { code = 0, stdout = "true\n" }
				elseif joined:find("diff --no-color", 1, true) then
					return { code = 0, stdout = "l1\nl2\nl3\nl4\nl5\n" }
				end
				return { code = 0, stdout = "" }
			end,
		})
		assert.is_truthy(capped:find("以降 4 行を省略", 1, true))
	end)

	it("git 管理外と変更なしを安全に案内する", function()
		local non_git = context.collect_diff({
			cwd = "/tmp",
			run = function()
				return { code = 128, stdout = "" }
			end,
		})
		assert.is_truthy(non_git:find("git リポジトリではありません", 1, true))

		local clean = context.collect_diff({
			cwd = "/repo",
			run = function(args)
				if table.concat(args, " "):find("rev-parse", 1, true) then
					return { code = 0, stdout = "true\n" }
				end
				return { code = 0, stdout = "" }
			end,
		})
		assert.is_truthy(clean:find("未コミットの変更はありません", 1, true))
	end)
end)

describe("context.collect_buffers", function()
	it("現在のバッファと変更済みバッファを優先して一覧化する", function()
		local out = context.collect_buffers({
			cwd = "/repo",
			current_buf = 2,
			buffers = {
				{ bufnr = 1, name = "/repo/z.lua", modified = false, filetype = "lua", lines = 10 },
				{ bufnr = 2, name = "/repo/cur.ts", modified = false, filetype = "typescript", lines = 42 },
				{ bufnr = 3, name = "/repo/dirty.lua", modified = true, filetype = "lua", lines = 5 },
			},
		})
		assert.are.equal(
			table.concat({
				"<open_buffers>",
				"- cur.ts (typescript, 42 lines, current)",
				"- dirty.lua [+] (lua, 5 lines)",
				"- z.lua (lua, 10 lines)",
				"</open_buffers>",
			}, "\n"),
			out
		)
	end)
end)

describe("context.expand", function()
	it("対象メンションが無ければ nil を返し、あれば複数まとめて展開する", function()
		local none, kinds0 = context.expand("普通の質問")
		assert.is_nil(none)
		assert.are.same({}, kinds0)

		local expanded, kinds = context.expand("@diagnostics @buffers 確認して", {
			cwd = "/repo",
			diagnostics = { { filename = "/repo/a.lua", lnum = 0, col = 0, severity = vim.diagnostic.severity.ERROR, message = "boom" } },
			buffers = { { bufnr = 1, name = "/repo/a.lua", modified = false, filetype = "lua", lines = 3, current = true } },
		})
		assert.are.same({ "diagnostics", "buffers" }, kinds)
		assert.is_truthy(expanded:find("<diagnostics>", 1, true))
		assert.is_truthy(expanded:find("<open_buffers>", 1, true))
	end)
end)
