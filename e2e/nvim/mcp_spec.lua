-- /mcp: MCP サーバーの一覧と認証ステータス表示、Vim 操作での未認証サーバー選択とブラウザ認証
local T = require("e2e")
local emakicc = require("emakicc")

local function wait_mcp_loaded()
	return T.wait(function()
		local s = T.stats()
		return s and s.mcp and s.mcp.open == true and s.mcp.loading == false
	end, "MCP 一覧の読み込み", 15000)
end

T.describe("/mcp", function()
	T.it("入力欄で /mcp を送ると一覧と認証ステータスが出て、Vim バインドで未認証を選んでシステムブラウザ認証を完了できる", function()
		local opened_urls = {}
		T.open({
			open_url = function(url)
				table.insert(opened_urls, url)
				return true
			end,
		})

		-- /mcp を入力欄から送信する(Claude Code には質問として送らない)
		T.keys("/mcp")
		T.wait(function() return vim.fn.pumvisible() == 1 end, "/mcp の補完")
		T.keys("<CR>")
		wait_mcp_loaded()

		-- ノーマルモードで開き、未認証サーバーが先頭に並んでいる
		T.eq("n", vim.api.nvim_get_mode().mode, "Vim バインドですぐ操作できる")
		local m = T.stats().mcp
		T.eq(3, m.count, "MCP サーバー件数")
		T.eq("claude.ai Gmail", m.selected_name, "未認証サーバーが先頭")
		T.eq("needs-auth", m.selected_status, "未認証ステータス")

		-- j で 2 件目の未認証サーバー(github-local)へ移り、k で claude.ai Gmail に戻る
		T.keys("j", 100)
		T.eq("github-local", T.stats().mcp.selected_name, "j で次へ移動")
		T.keys("k", 100)
		T.eq("claude.ai Gmail", T.stats().mcp.selected_name, "k で前へ移動")

		-- <CR> でシステムブラウザへ認証 URL を開く
		T.keys("<CR>", 200)
		T.wait(function()
			local st = T.stats().mcp
			return st and #opened_urls == 1 and vim.tbl_contains(st.auth_waiting, "claude.ai Gmail")
		end, "認証 URL の取得とブラウザ起動")
		T.eq("https://claude.ai/mock-oauth/gmail", opened_urls[1], "システムブラウザに渡された認証 URL")

		-- ブラウザで認証完了後に Neovim へ戻る(FocusGained)と再接続されて接続済みへ更新される
		vim.api.nvim_exec_autocmds("FocusGained", {})
		T.notified("認証が完了しました")
		T.wait(function()
			local st = T.stats().mcp
			return st and st.selected_name == "claude.ai Gmail" and st.selected_status == "connected"
		end, "接続済みへの更新")

		-- q で閉じると入力欄の挿入モードへ戻る
		T.keys("q", 200)
		T.wait(function() return T.stats().mcp == nil end, "ピッカーを閉じる")
		T.eq("i", vim.api.nvim_get_mode().mode, "入力欄へ戻る")

		-- /mcp は Claude Code の質問として送られていない
		local sent = vim.tbl_filter(function(e)
			return e.event == "prompt" and e.text:find("/mcp", 1, true)
		end, T.claude_log())
		T.eq({}, sent, "Claude Code には送らない")
	end)
end)
