-- コンテキストメンション: @diagnostics / @diff / @buffers の補完と展開送信
local T = require("e2e")
local emakicc = require("emakicc")

local function prompts()
	return vim.tbl_map(function(e)
		return e.text
	end, vim.tbl_filter(function(e)
		return e.event == "prompt"
	end, T.claude_log()))
end

local function candidates()
	T.wait(function()
		return vim.fn.pumvisible() == 1
	end, "補完の一覧")
	return vim.tbl_map(function(item)
		return item.word
	end, vim.fn.complete_info({ "items" }).items)
end

T.describe("コンテキストメンション (@diagnostics / @diff / @buffers)", function()
	T.it("@ 補完で @diagnostics を選んで送ると、LSP 診断を展開して送り、会話画面の吹き出しは短く保つ", function()
		-- 現在のバッファ(sample.lua)に疑似 LSP 診断をセットする
		local code_buf = vim.api.nvim_get_current_buf()
		local ns = vim.api.nvim_create_namespace("emakicc_ctx_e2e")
		vim.diagnostic.set(ns, code_buf, {
			{ lnum = 2, col = 4, severity = vim.diagnostic.severity.ERROR, source = "lua_ls", message = "Undefined global `foo`" },
		})

		T.open()
		vim.api.nvim_set_current_win(T.wins().input)
		vim.cmd("startinsert")
		T.sleep(40)

		T.keys("@diag")
		T.eq({ "@diagnostics" }, candidates())
		T.keys("<CR>")
		T.eq(0, vim.fn.pumvisible(), "補完メニューが閉じる")

		local before = #prompts()
		T.keys(" 直して<CR>")
		T.wait(function()
			return #prompts() == before + 1 and T.stats().busy == false
		end, "@diagnostics 送信完了")

		local sent = prompts()[#prompts()]
		T.ok(sent:find("<diagnostics>", 1, true) ~= nil, "<diagnostics> タグ展開")
		T.ok(sent:find("sample.lua:3:5 [ERROR] (lua_ls) Undefined global `foo`", 1, true) ~= nil, "診断内容")

		local bubble = T.page([[document.querySelector(".conv:not([hidden]) .item.user")?.textContent ?? ""]])
		T.eq("@diagnostics 直して", bubble, "吹き出しは元の短い質問だけ")

		vim.diagnostic.reset(ns, code_buf)
	end)

	T.it("@diff で未コミットの git 変更を展開して送れる", function()
		local cwd = vim.fn.getcwd()
		vim.system({ "git", "init", "-q" }, { cwd = cwd }):wait()
		vim.system({ "git", "config", "user.email", "test@example.com" }, { cwd = cwd }):wait()
		vim.system({ "git", "config", "user.name", "Test" }, { cwd = cwd }):wait()
		vim.system({ "git", "add", "sample.lua" }, { cwd = cwd }):wait()
		vim.system({ "git", "commit", "-q", "-m", "init" }, { cwd = cwd }):wait()
		vim.fn.writefile({ "-- modified line for diff" }, cwd .. "/sample.lua")

		T.open()
		local before = #prompts()
		emakicc.prompt("@diff レビューして")
		T.wait(function()
			return #prompts() == before + 1 and T.stats().busy == false
		end, "@diff 送信完了")

		local sent = prompts()[#prompts()]
		T.ok(sent:find("<git_diff>", 1, true) ~= nil, "<git_diff> タグ展開")
		T.ok(sent:find("+-- modified line for diff", 1, true) ~= nil, "未コミット差分の展開")
	end)

	T.it("@buffers で開いているバッファ一覧(現在バッファ・変更済み印付き)を展開して送れる", function()
		local cwd = vim.fn.getcwd()
		local extra = cwd .. "/extra.lua"
		vim.fn.writefile({ "return 1" }, extra)
		vim.cmd("badd " .. vim.fn.fnameescape(extra))
		local extra_buf = vim.fn.bufnr(extra)
		vim.fn.bufload(extra_buf)
		vim.api.nvim_buf_set_lines(extra_buf, 0, -1, false, { "return 2" })

		T.open()
		local before = #prompts()
		emakicc.prompt("@buffers 全体構成を教えて")
		T.wait(function()
			return #prompts() == before + 1 and T.stats().busy == false
		end, "@buffers 送信完了")

		local sent = prompts()[#prompts()]
		T.ok(sent:find("<open_buffers>", 1, true) ~= nil, "<open_buffers> タグ展開")
		T.ok(sent:find("sample.lua", 1, true) ~= nil and sent:find("current", 1, true) ~= nil, "現在のバッファが含まれる")
		T.ok(sent:find("extra.lua [+]", 1, true) ~= nil, "変更済みバッファに [+] が付く")
	end)
end)
