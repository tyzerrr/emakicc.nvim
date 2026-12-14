-- lazy.nvim は、プラグインに入っているこのファイルを、利用者の定義より先に読み込んで重ねる。
-- ここに書いたものは、利用者が自分の設定に書かなくてよい: 会話画面をまとめる手順、読み込みのきっかけにするコマンド、既定のキー。
-- 利用者の定義が後から重なるので、同じキーを書けば置き換えられ、false を割り当てれば外せる。
--
-- このファイルはプラグインを読み込む前に実行されるので、require("emakicc") はキーを押したときまで呼ばない。
local function call(name)
	return function()
		require("emakicc")[name]()
	end
end

return {
	"tyzerrr/emakicc.nvim",
	-- 会話画面(web/dist)をまとめる。入れたときと更新したときに実行される。
	build = "bun install && make web",
	cmd = {
		"EmakiccOpen",
		"EmakiccClose",
		"EmakiccToggle",
		"EmakiccNew",
		"EmakiccResume",
		"EmakiccMcp",
		"EmakiccFork",
		"EmakiccNext",
		"EmakiccPrev",
		"EmakiccCloseTab",
		"EmakiccSend",
		"EmakiccPasteImage",
		"EmakiccToggleWidth",
		"EmakiccFullscreen",
		"EmakiccZoom",
		"EmakiccAllow",
		"EmakiccAllowAlways",
		"EmakiccDeny",
		"EmakiccYankCode",
		"EmakiccYankResponse",
		"EmakiccFollow",
		"EmakiccDiff",
		"EmakiccSubagent",
		"EmakiccDiagram",
		"EmakiccGoto",
		"EmakiccMode",
		"EmakiccSearch",
	},
	keys = {
		{ "<leader>ac", call("toggle"), desc = "会話画面を出す・隠す" },
		{ "<leader>an", call("new_session"), desc = "新しい会話を始める" },
		{ "<leader>ar", call("resume_session"), desc = "過去の会話を選んで再開する" },
		{ "<leader>ad", call("fork_session"), desc = "今の会話の文脈を引き継いで新しい会話を始める" },
		{ "<leader>ax", call("close_tab"), desc = "今の会話のタブを閉じる" },
		{ "<leader>af", call("toggle_width"), desc = "会話画面の幅を切り替える" },
		{ "<leader>aF", call("toggle_fullscreen"), desc = "会話画面のフルスクリーンを切り替える" },
		{ "<leader>az", call("toggle_viewer"), desc = "図を拡大して見る" },
		{ "<leader>as", call("search"), desc = "会話の中を検索する" },
		{ "<leader>ap", call("paste_image"), desc = "クリップボードの画像を会話に添付する" },
		{ "]a", call("next_tab"), desc = "次の会話" },
		{ "[a", call("prev_tab"), desc = "前の会話" },
		{ "<C-l>", call("send_selection"), mode = "v", desc = "選択範囲を会話の入力欄に入れる" },
	},
	-- opts があれば、lazy.nvim が require("emakicc").setup(opts) を呼ぶ。値は利用者の定義で決める。
	opts = {},
}
