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
end)
