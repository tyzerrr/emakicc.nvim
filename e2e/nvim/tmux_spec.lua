-- tmux の中の Neovim。ランナー(run.py)は、名前が tmux_ で始まる spec を、このテスト専用の tmux の中で起動する。
-- 端末の代役は tmux の外側にいるので、画像の命令が tmux を通り抜けて届くことまで確かめられる。
local T = require("e2e")

local function tmux(...)
	return vim.trim(vim.system({ "tmux", ... }, { text = true }):wait().stdout or "")
end

T.describe("tmux の中", function()
	T.it("このペインだけ allow-passthrough を all にし、他のペインとセッション全体の設定は変えない", function()
		T.eq("off", tmux("show-options", "-gv", "allow-passthrough"), "前提: 全体の設定は off")

		T.open()

		T.eq("all", tmux("show-options", "-pv", "-t", vim.env.TMUX_PANE, "allow-passthrough"), "このペイン")
		T.eq("off", tmux("show-options", "-gv", "allow-passthrough"), "全体の設定")
	end)

	T.it("画像の命令とプレースホルダが tmux を通り抜けて外の端末に届き、質問と応答が描かれる", function()
		T.open()

		T.ask("こんにちは")

		T.eq({ "こんにちは", "こたえ: こんにちは" }, T.texts(), "会話")
		local shown = vim.tbl_filter(function(c) return c.a == "T" and c.path end, T.term())
		T.ok(#shown > 0, "外の端末が受け取った画像の命令")
		T.ok(shown[#shown].existed, "画像のファイルを読めた")
		T.ok(T.term_stats().placeholders > 0, "画像の位置を示すプレースホルダ")
		T.ok(T.term_stats().image_fg > 0, "画像のIDを表す文字色(24bit色)")
		-- 端末が読まなかったコマは、ホストが片付けたときに数えられる
		T.eq(0, require("emakicc").stats().unconsumed, "読まれずに捨てられたコマ")
	end)

	-- tmux の中の全ペインは外の端末の1つの画面に描くので、画像の ID も共有される。
	-- 別のウィンドウの Neovim と同じ ID だと、互いの会話画面を上書きし合う。
	T.it("画像の ID はこの Neovim のプロセスごとに決まり、表示も消去もその ID だけを使う", function()
		T.open()
		T.ask("こんにちは")

		local id = require("emakicc.kitty").image_id(vim.fn.getpid())
		T.eq(id, require("emakicc").stats().image_id, "使っている ID")
		T.eq(id, vim.api.nvim_get_hl(0, { name = "EmakiccImage" }).fg, "プレースホルダの文字色")
		require("emakicc").hide()
		T.wait(function()
			return #vim.tbl_filter(function(c) return c.a == "d" end, T.term()) > 0
		end, "画像を消す命令")
		local ids = {}
		for _, c in ipairs(T.term()) do
			if c.a == "T" or c.a == "d" then
				ids[c.i] = true
			end
		end
		T.eq({ [id] = true }, ids, "外の端末が受け取った表示・消去の命令の ID")
	end)
end)
