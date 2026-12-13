-- 画像添付: クリップボード(<C-v>)ペーストと @画像メンション送信
local T = require("e2e")
local emakicc = require("emakicc")

-- 最小の 1x1 透過 PNG (base64 デコード済み)
local TINY_PNG = vim.base64.decode(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
)

local function write_png(path)
	local f = assert(io.open(path, "wb"))
	f:write(TINY_PNG)
	f:close()
end

T.describe("画像ペーストと添付", function()
	T.it("入力欄で <C-v> を押すとクリップボード画像が [Image #1] として添付され、送信するとサムネイル表示と Claude 送信が行われる", function()
		T.open({
			save_clipboard = function(dest)
				write_png(dest)
				return true
			end,
		})

		T.keys("<C-v>", 200)
		T.notified("画像を添付しました")
		T.wait(function()
			local line = vim.api.nvim_buf_get_lines(vim.api.nvim_win_get_buf(T.wins().input), 0, -1, false)[1] or ""
			return line:find("%[Image #1%]") ~= nil
		end, "[Image #1] の挿入")

		T.keys("この画面を直して<CR>", 200)
		T.wait(function()
			return #T.items() >= 2 and T.stats().busy == false
		end, "画像付き質問の完了")

		-- fake-claude が PNG 画像ブロックを受信している
		local img_logs = vim.tbl_filter(function(e)
			return e.event == "prompt-images"
		end, T.claude_log())
		T.eq(1, #img_logs, "画像送信ログ")
		T.eq(1, img_logs[1].count, "画像枚数")
		T.eq({ "image/png" }, img_logs[1].mediaTypes, "メディアタイプ")

		-- 会話画面にサムネイル画像が描画されている
		T.wait(function()
			return T.page([[(() => {
				const imgs = [...document.querySelectorAll(".conv:not([hidden]) .item.user .attachment img")];
				return imgs.length === 1 && imgs[0].complete && imgs[0].naturalWidth === 1;
			})()]]) == true
		end, "サムネイル表示")
	end)

	T.it("クリップボードに画像が無ければ警告を出して入力欄を汚さない", function()
		T.open({
			save_clipboard = function()
				return false
			end,
		})
		vim.fn.setreg("+", "ただのテキスト")

		T.keys("<C-v>", 200)
		T.notified("クリップボードに画像がありません")
		local line = vim.api.nvim_buf_get_lines(vim.api.nvim_win_get_buf(T.wins().input), 0, -1, false)[1] or ""
		T.eq("", line, "入力欄は空のまま")
	end)

	T.it("@画像ファイル を直接書いて送ると、そのローカル画像もマルチモーダル添付される", function()
		write_png(vim.fn.getcwd() .. "/local-shot.png")
		T.open()

		local before = #vim.tbl_filter(function(e)
			return e.event == "prompt-images"
		end, T.claude_log())

		emakicc.prompt("@local-shot.png これ確認して")
		T.wait(function()
			return #T.items() >= 2 and T.stats().busy == false
		end, "@画像メンション送信の完了")

		local img_logs = vim.tbl_filter(function(e)
			return e.event == "prompt-images"
		end, T.claude_log())
		T.eq(before + 1, #img_logs, "画像送信ログ")
		T.eq(1, img_logs[#img_logs].count, "画像枚数")
	end)
end)
