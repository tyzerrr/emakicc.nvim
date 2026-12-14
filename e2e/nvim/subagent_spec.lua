-- サブエージェントのセッション表示: gs でのドリルダウン・複数選択ピッカー・Esc/q での復帰・内部 diff(gd)
local T = require("e2e")

local function enter_pane()
	T.normal()
	vim.api.nvim_set_current_win(T.wins().pane)
	T.sleep(40)
end

T.describe("サブエージェントのセッション表示", function()
	T.it("1件だけのときは gs で即座にサブエージェント会話を開き、Esc でペインを閉じずに親会話へ戻れる", function()
		T.open()
		T.ask("scenario:subagent")
		enter_pane()

		T.keys("gs")
		T.wait(function()
			return T.stats().subagent_open == true and T.page("emakicc.isSubagentOpen()") == true
		end, "サブエージェント画面が開く")

		local sub_items = T.items()
		T.eq("サブエージェントへの指示", sub_items[1].text, "サブエージェントへの指示が見える")
		T.eq("1行目は # Title", sub_items[#sub_items].text, "サブエージェントの最終応答が見える")

		-- Esc で親会話へ戻る(ペイン自体は閉じない)
		T.keys("<Esc>")
		T.wait(function()
			return T.stats().subagent_open == false and T.page("emakicc.isSubagentOpen()") == false
		end, "親会話へ戻る")
		T.eq(true, T.stats().visible, "ペインは開いたまま")
		local parent_items = T.items()
		T.eq("調べ終わりました。", parent_items[#parent_items].text, "親会話が表示されている")
	end)

	T.it("複数サブエージェントがあるときは gs でピッカーが開き、選んだサブエージェント内で gd(差分表示) も動く", function()
		T.open()
		T.ask("scenario:subagent-multi")
		enter_pane()

		T.keys("gs")
		T.wait(function()
			return vim.bo.filetype == "emakicc-subagent-picker"
		end, "サブエージェント選択ピッカーが開く")

		-- 2件目の「バックエンド修正」を選んで開く
		T.keys("G<CR>")
		T.wait(function()
			return T.stats().subagent_open == true and T.page("emakicc.isSubagentOpen()") == true
		end, "選んだサブエージェントが開く")

		local bar_title = T.page([[document.querySelector("#subagent-bar .title")?.textContent ?? ""]])
		T.ok(bar_title:find("バックエンド修正", 1, true) ~= nil, "選択したサブエージェントのタイトル")

		-- サブエージェント内で行われた Edit に対して gd で Neovim の差分タブが開ける
		local tabs_before = #vim.api.nvim_list_tabpages()
		T.keys("gd")
		T.wait(function()
			return #vim.api.nvim_list_tabpages() == tabs_before + 1
		end, "サブエージェント内 Edit の差分タブが開く")

		-- 差分タブを閉じて、q でサブエージェント画面から親会話へ戻る
		T.keys("q")
		T.wait(function()
			return #vim.api.nvim_list_tabpages() == tabs_before
		end, "差分タブが閉じる")

		enter_pane()
		T.keys("q")
		T.wait(function()
			return T.stats().subagent_open == false
		end, "q で親会話へ戻る")
		T.eq(true, T.stats().visible, "1回目の q ではペイン自体はまだ隠れない")
	end)
end)
