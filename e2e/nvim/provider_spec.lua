-- マルチプロバイダ対応と Google Antigravity (ACP) / Codex プロバイダ
local T = require("e2e")
local emakicc = require("emakicc")

local FAKE_ACP = vim.env.EMAKICC_E2E_ROOT .. "/e2e/fake-acp.ts"
local FAKE_CODEX = vim.env.EMAKICC_E2E_ROOT .. "/e2e/fake-codex.ts"

local function open_antigravity(extra)
	local opts = vim.tbl_deep_extend("force", {
		provider = "antigravity",
		providers = {
			antigravity = { cmd = FAKE_ACP, args = {} },
		},
	}, extra or {})
	T.open(opts)
end

local function open_codex(extra)
	local opts = vim.tbl_deep_extend("force", {
		provider = "codex",
		providers = {
			codex = { cmd = FAKE_CODEX, args = {} },
		},
	}, extra or {})
	T.open(opts)
end

T.describe("Google Antigravity プロバイダ", function()
	T.it("Antigravity で会話でき、winbar に青い ✦・モード・モデル・effort が出る", function()
		open_antigravity()

		T.wait(function()
			return vim.endswith(T.winbar_rendered().text, "default  ✦ Gemini 4 Neon High ")
		end, "Antigravity の初期状態")
		T.eq("EmakiccAntigravity", T.winbar_group("✦"), "Antigravity の印の色")
		T.eq(0x4285f4, vim.api.nvim_get_hl(0, { name = "EmakiccAntigravity", link = false }).fg)

		T.ask("こんにちは")
		T.eq({ "こんにちは", "acpこたえ: こんにちは" }, T.texts())
		T.ok(type(T.stats().tabs[1].session_id) == "string" and #T.stats().tabs[1].session_id > 0, "session_id が反映される")
	end)

	T.it("Shift+Tab で ACP モードを循環し、:EmakiccMode の補完に ACP のモード一覧が出る", function()
		open_antigravity()
		T.wait(function()
			return vim.endswith(T.winbar_rendered().text, "default  ✦ Gemini 4 Neon High ")
		end, "初期状態")

		T.eq({ "default", "accept-edits", "auto", "plan" }, emakicc.available_modes(), "ACP モード補完")

		T.keys("<S-Tab>")
		T.wait(function()
			return T.winbar_rendered().text:find("⏵⏵ accept edits", 1, true) ~= nil
		end, "accept-edits へ切替")
		T.eq("EmakiccModeAcceptEdits", T.winbar_group("⏵⏵ accept edits"))

		vim.cmd("EmakiccMode plan")
		T.wait(function()
			return T.winbar_rendered().text:find("⏸ plan", 1, true) ~= nil
		end, "plan へ切替")
	end)

	T.it("/model と /effort で Antigravity の設定を切り替えられる", function()
		open_antigravity()
		T.wait(function()
			return vim.endswith(T.winbar_rendered().text, "✦ Gemini 4 Neon High ")
		end, "初期モデル")

		T.ask("/model gemini-4-carbon")
		T.wait(function()
			return vim.endswith(T.winbar_rendered().text, "✦ Gemini 4 Carbon High ")
		end, "モデル更新")

		T.ask("/effort medium")
		T.wait(function()
			return vim.endswith(T.winbar_rendered().text, "✦ Gemini 4 Carbon Medium ")
		end, "effort 更新")
	end)

	T.it("ツール許可確認に a で答えられ、ツール編集の差分を gd で開ける", function()
		open_antigravity()
		T.wait(function()
			return vim.endswith(T.winbar_rendered().text, "✦ Gemini 4 Neon High ")
		end, "初期状態")

		-- 許可確認
		emakicc.prompt("scenario:permission")
		T.wait(function()
			return T.winbar_rendered().text:find("許可待ち", 1, true) ~= nil
		end, "許可待ちの表示")
		T.normal()
		T.keys("a")
		T.idle()
		T.eq("許可結果: allow_always", T.texts()[#T.texts()])

		-- ツール差分と gd
		T.ask("scenario:tool")
		vim.api.nvim_set_current_win(T.wins().pane)
		T.keys("gd")
		T.wait(function()
			return #vim.api.nvim_list_tabpages() == 2
		end, "差分タブが開く")
		vim.cmd("tabclose")
	end)

	T.it("応答前の Esc 中断で質問を入力欄へ取り戻せる", function()
		open_antigravity()
		T.wait(function()
			return vim.endswith(T.winbar_rendered().text, "✦ Gemini 4 Neon High ")
		end, "初期状態")

		emakicc.prompt("scenario:late")
		T.wait(function()
			return T.stats().busy == true
		end, "応答中")
		T.normal()
		T.keys("<Esc>")
		T.idle()

		local lines = vim.api.nvim_buf_get_lines(vim.api.nvim_win_get_buf(T.wins().input), 0, -1, false)
		T.eq({ "scenario:late" }, lines, "質問が入力欄に戻る")
		T.eq({}, T.texts(), "会話から質問が消える")
	end)
end)

T.describe("複数プロバイダの混在タブ", function()
	T.it("Claude タブと Antigravity タブを同時に開き、タブ印と状態が独立して切り替わる", function()
		T.open({
			providers = {
				antigravity = { cmd = FAKE_ACP, args = {} },
			},
		})
		T.ask("クロードへの質問")
		T.eq({ "クロードへの質問", "こたえ: クロードへの質問" }, T.texts())

		vim.cmd("EmakiccNew antigravity")
		T.wait(function()
			return vim.endswith(T.winbar_rendered().text, "✦ Gemini 4 Neon High ")
		end, "Antigravity タブの状態")

		-- 異なるプロバイダが混在するのでタブ番号にプロバイダ印(✻/✦)が付く
		local bar = T.winbar_rendered().text
		T.contains(bar, "✻1", "タブ1の Claude 印")
		T.contains(bar, "✦2", "タブ2の Antigravity 印")
		T.eq("claude", T.stats().tabs[1].provider)
		T.eq("antigravity", T.stats().tabs[2].provider)

		T.ask("アンチグラビティへの質問")
		T.eq({ "アンチグラビティへの質問", "acpこたえ: アンチグラビティへの質問" }, T.texts())

		-- タブ1(Claude)へ戻ると Claude の状態・会話に戻る
		vim.cmd("EmakiccPrev")
		T.wait(function()
			return T.winbar_rendered().text:find("✻", 1, true) ~= nil and T.winbar_rendered().text:find("Gemini", 1, true) == nil
		end, "Claude タブへ戻る")
		T.wait(function()
			return vim.deep_equal(T.texts(), { "クロードへの質問", "こたえ: クロードへの質問" })
		end, "Claude タブの会話表示")
	end)

	T.it("Codex プロバイダで会話・モード循環・/model・/effort・権限確認・3プロバイダ混在タブが動く", function()
		open_codex({
			providers = {
				antigravity = { cmd = FAKE_ACP, args = {} },
				codex = { cmd = FAKE_CODEX, args = {} },
			},
		})
		T.wait(function()
			return vim.endswith(T.winbar_rendered().text, "default  ◈ GPT-6-Luna High ")
		end, "Codex の初期状態")
		T.eq("EmakiccCodex", T.winbar_group("◈"), "Codex の印の色")
		T.eq(0x10a37f, vim.api.nvim_get_hl(0, { name = "EmakiccCodex", link = false }).fg)
		T.eq({ "default", "auto", "plan", "full-access" }, emakicc.available_modes(), "Codex モード補完")

		T.keys("<S-Tab>")
		T.wait(function()
			return T.winbar_rendered().text:find("⏵⏵ auto", 1, true) ~= nil
		end, "auto へ切替")

		vim.cmd("EmakiccMode full-access")
		T.wait(function()
			return T.winbar_rendered().text:find("⏵⏵ full access", 1, true) ~= nil
		end, "full-access へ切替")

		T.ask("/model gpt-5.6-luna")
		T.wait(function()
			return vim.endswith(T.winbar_rendered().text, "◈ GPT-5.6-Luna Medium ")
		end, "Codex モデルと effort 更新")

		T.ask("こんにちは")
		T.eq("codexこたえ: こんにちは", T.texts()[#T.texts()])

		-- 許可確認
		emakicc.prompt("scenario:permission")
		T.wait(function()
			return T.winbar_rendered().text:find("許可待ち", 1, true) ~= nil
		end, "Codex 許可待ち")
		T.normal()
		T.keys("y")
		T.idle()
		T.eq("許可結果: accept", T.texts()[#T.texts()])

		-- 全文のない Codex の unified diff も gd で読み取り専用の diff タブとして開ける
		T.ask("scenario:tool")
		T.normal()
		vim.api.nvim_set_current_win(T.wins().pane)
		T.sleep(40)
		local orig_tab = vim.api.nvim_get_current_tabpage()
		T.keys("gd")
		T.wait(function()
			return vim.api.nvim_get_current_tabpage() ~= orig_tab and vim.bo.filetype == "diff"
		end, "Codex パッチ差分タブが開く")
		local patch_text = table.concat(vim.api.nvim_buf_get_lines(0, 0, -1, false), "\n")
		T.ok(patch_text:find("@@ ", 1, true) ~= nil, "unified diff のハンクを含む")
		T.eq(false, vim.bo.modifiable, "読み取り専用")
		T.keys("q")
		T.wait(function()
			return vim.api.nvim_get_current_tabpage() == orig_tab
		end, "元のタブへ戻る")

		-- 同じ Neovim に Claude と Antigravity のタブも追加して混在表示を確かめる
		vim.cmd("EmakiccNew claude")
		vim.cmd("EmakiccNew antigravity")
		T.wait(function()
			local bar = T.winbar_rendered().text
			return bar:find("◈1", 1, true) ~= nil and bar:find("✻2", 1, true) ~= nil and bar:find("✦3", 1, true) ~= nil
		end, "3プロバイダの混在タブ印")
	end)
end)
