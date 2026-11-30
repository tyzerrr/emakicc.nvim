-- 会話の中の検索
local T = require("e2e")

local function enter_pane()
	T.normal()
	vim.api.nvim_set_current_win(T.wins().pane)
	T.sleep(40)
end

local function prompts()
	return vim.tbl_filter(function(e)
		return e.event == "prompt"
	end, T.claude_log())
end

T.describe("会話の中の検索", function()
	T.it("会話画面で / を押すと言葉を聞き、一致した所へ移って、件数と何件目かを知らせる", function()
		T.open()
		T.ask("scenario:long")
		enter_pane()
		T.keys("gg")

		T.keys("/段落 7<CR>", 300)

		T.notified("検索 1/11: 段落 7")
	end)

	T.it("n で次へ、N で前へ移る", function()
		T.open()
		T.ask("scenario:long")
		enter_pane()
		T.keys("gg")
		T.keys("/段落 7<CR>", 300)
		T.notified("検索 1/11")

		T.keys("n", 200)
		T.notified("検索 2/11")
		T.keys("N", 200)
		T.keys("N", 200)
		T.notified("検索 11/11")
	end)

	T.it("見つからなければ、そう知らせる", function()
		T.open()
		T.ask("scenario:long")
		enter_pane()

		T.keys("/存在しない言葉<CR>", 300)

		T.notified("見つかりません: 存在しない言葉")
	end)

	T.it("検索する前の n は何もしない(Vim の検索のエラーを出さない)", function()
		T.open()
		T.ask("scenario:long")
		enter_pane()

		T.keys("n", 200)

		T.notified("先に / で検索してください")
	end)

	T.it("許可を待っている間の n は、これまでどおり拒否", function()
		T.open()
		local before = #prompts()
		require("emakicc").prompt("scenario:ask-write")
		T.wait(function()
			return #prompts() > before and T.winbar():find("許可待ち", 1, true) ~= nil
		end, "許可待ち")
		enter_pane()

		T.keys("n", 300)

		T.wait(function()
			return vim.tbl_contains(vim.tbl_map(function(e)
				return e.event == "permission_response" and e.response and e.response.behavior or nil
			end, T.claude_log()), "deny")
		end, "拒否の答え")
		T.idle()
	end)
end)
