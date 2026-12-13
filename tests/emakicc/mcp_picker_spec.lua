local mcp_picker = require("emakicc.mcp_picker")

describe("mcp_picker ヘルパー", function()
	it("未認証・エラーを先頭に並べる", function()
		local sorted = mcp_picker.sort_servers({
			{ name = "zeta", status = "connected" },
			{ name = "beta", status = "needs-auth" },
			{ name = "alpha", status = "needs-auth" },
			{ name = "broken", status = "failed" },
			{ name = "off", status = "disabled" },
		})
		local names = vim.tbl_map(function(s)
			return s.name
		end, sorted)
		assert.are.same({ "alpha", "beta", "broken", "zeta", "off" }, names)
	end)

	it("安全な認証 URL (http/https) だけを許可する", function()
		assert.is_true(mcp_picker.is_safe_auth_url("https://claude.ai/api/mcp/auth?foo=1"))
		assert.is_true(mcp_picker.is_safe_auth_url("http://127.0.0.1:5000/authorize"))
		assert.is_false(mcp_picker.is_safe_auth_url("file:///etc/passwd"))
		assert.is_false(mcp_picker.is_safe_auth_url("javascript:alert(1)"))
		assert.is_false(mcp_picker.is_safe_auth_url("https://example.com/a b"))
		assert.is_false(mcp_picker.is_safe_auth_url("https://example.com\nfoo"))
		assert.is_false(mcp_picker.is_safe_auth_url(nil))
	end)

	it("改行を含むエラーも detail_lines で安全に行分割する", function()
		local lines = mcp_picker.detail_lines(
			{ name = "srv", status = "failed", error = "first line\nsecond line" },
			{ error = "auth err1\nauth err2" },
			"msg1\nmsg2"
		)
		for _, line in ipairs(lines) do
			assert.is_nil(line:find("\n", 1, true))
		end
		assert.is_true(vim.tbl_contains(lines, "  second line"))
		assert.is_true(vim.tbl_contains(lines, "  auth err2"))
	end)
end)

describe("mcp_picker.open インタラクション", function()
	after_each(function()
		mcp_picker.close(false)
	end)

	it("Vim バインド(j/k/gg/G)で未認証サーバーを選び、<CR> でシステムブラウザを開き、FocusGained で認証完了を反映する", function()
		local servers = {
			{ name = "slack", status = "connected", transport = "claudeai-proxy", toolsCount = 12 },
			{ name = "gmail", status = "needs-auth", transport = "claudeai-proxy", url = "https://gmailmcp.googleapis.com/mcp/v1" },
			{ name = "calendar", status = "needs-auth", transport = "claudeai-proxy" },
		}
		local opened_urls = {}
		local reconnected = {}

		mcp_picker.open({
			tab_id = "1",
			provider = "claude",
			poll_interval_ms = 60000,
			open_url = function(url)
				table.insert(opened_urls, url)
				return true
			end,
			fetch_list = function(cb)
				cb({ servers = servers, pending = false })
			end,
			authenticate = function(name, cb)
				cb({ authUrl = "https://claude.ai/auth/" .. name, requiresUserAction = true, callbackExpected = false })
			end,
			reconnect = function(name, cb)
				table.insert(reconnected, name)
				for _, s in ipairs(servers) do
					if s.name == name then
						s.status = "connected"
					end
				end
				cb(true)
			end,
		})

		local st = mcp_picker.state()
		assert.is_true(st.open)
		assert.is_false(st.loading)
		assert.are.equal("n", vim.api.nvim_get_mode().mode)
		-- 未認証が先頭に並び、アルファベット順で calendar -> gmail -> slack
		assert.are.equal("calendar", st.selected_name)
		assert.are.equal("needs-auth", st.selected_status)

		-- j で 2 番目の未認証サーバー gmail へ移動
		vim.api.nvim_feedkeys("j", "x", false)
		assert.are.equal("gmail", mcp_picker.state().selected_name)

		-- <CR> で認証開始し、システムブラウザへ authUrl を渡す
		vim.api.nvim_feedkeys(vim.keycode("<CR>"), "x", false)
		assert.are.same({ "https://claude.ai/auth/gmail" }, opened_urls)
		assert.are.same({ "gmail" }, mcp_picker.state().auth_waiting)

		-- y で認証 URL をコピーできる
		vim.api.nvim_feedkeys("y", "x", false)
		assert.are.equal("https://claude.ai/auth/gmail", vim.fn.getreg('"'))

		-- ブラウザから Neovim へ戻る(FocusGained)と再接続＆一覧更新され connected になる
		vim.api.nvim_exec_autocmds("FocusGained", {})
		assert.are.same({ "gmail" }, reconnected)
		local after = mcp_picker.state()
		assert.are.same({}, after.auth_waiting)
		assert.are.equal("gmail", after.selected_name)
		assert.are.equal("connected", after.selected_status)

		-- 接続済みサーバーで <CR> しても誤って再認証しない(a なら再認証する)
		vim.api.nvim_feedkeys(vim.keycode("<CR>"), "x", false)
		assert.are.equal(1, #opened_urls)
		vim.api.nvim_feedkeys("a", "x", false)
		assert.are.equal(2, #opened_urls)

		-- q で閉じる
		vim.api.nvim_feedkeys("q", "x", false)
		assert.is_nil(mcp_picker.state())
	end)

	it("on_auth_completed は別タブの通知を無視し、同じタブの完了通知だけ反映する", function()
		local servers = {
			{ name = "codex-github", status = "needs-auth" },
		}
		local reconnected = 0
		mcp_picker.open({
			tab_id = "2",
			provider = "codex",
			poll_interval_ms = 60000,
			open_url = function() return true end,
			fetch_list = function(cb) cb({ servers = servers }) end,
			authenticate = function(_, cb) cb({ authUrl = "https://codex.example/auth", callbackExpected = true }) end,
			reconnect = function(_, cb)
				reconnected = reconnected + 1
				servers[1].status = "connected"
				cb(true)
			end,
		})

		vim.api.nvim_feedkeys(vim.keycode("<CR>"), "x", false)
		assert.are.same({ "codex-github" }, mcp_picker.state().auth_waiting)

		-- 別タブ("1")の完了通知は無視される
		mcp_picker.on_auth_completed("1", "codex-github", true)
		assert.are.equal(0, reconnected)
		assert.are.same({ "codex-github" }, mcp_picker.state().auth_waiting)

		-- 同じタブ("2")の完了通知で更新される
		mcp_picker.on_auth_completed("2", "codex-github", true)
		assert.are.equal("connected", mcp_picker.state().selected_status)
	end)
end)
