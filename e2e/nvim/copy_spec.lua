-- 会話の中のコードや応答を、Neovim のレジスタへコピーする
local T = require("e2e")
local emakicc = require("emakicc")

local CODE = { "// 足し算", "export function add(a: number, b: number): number {", "  return a + b;", "}" }

local function enter_pane()
	T.normal()
	vim.api.nvim_set_current_win(T.wins().pane)
	T.sleep(40)
end

local function center_of(selector)
	local p = T.page(string.format([[(() => { const r = document.querySelector(%s).getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()]], vim.json.encode(selector)))
	return p[1], p[2]
end

-- ページの中の位置(見た目の画素)を、画面上のマス(行, 列)に直す
local function cell_at(x, y)
	local origin = vim.fn.win_screenpos(T.wins().pane)
	return origin[1] + math.floor(y / 17), origin[2] + math.floor(x / 8)
end

local function register(name)
	return vim.fn.getreg(name, 1, true)
end

T.describe("コードのコピー", function()
	T.before_each(function()
		vim.fn.setreg('"', "")
		vim.fn.setreg("0", "")
	end)

	T.it("会話画面で gy を押すと、画面の中央に近いコードブロックを行単位でコピーし、知らせる", function()
		T.open()
		T.ask("scenario:code")
		enter_pane()

		T.keys("gy")

		T.wait(function() return register('"')[1] == CODE[1] end, "レジスタへの反映")
		T.eq(CODE, register('"'), "無名レジスタ")
		T.eq(CODE, register("0"), "ヤンク用の 0 レジスタ")
		T.eq("V", vim.fn.getregtype('"'), "行単位(p で行ごと貼り付けられる)")
		T.notified("4 行をコピーしました")
	end)

	T.it("入力欄のノーマルモードでも gy で押せる", function()
		T.open()
		T.ask("scenario:code")
		T.normal()

		T.keys("gy")

		T.wait(function() return register('"')[1] == CODE[1] end, "レジスタへの反映")
	end)

	T.it("コードブロックが複数あれば、表示している位置にいちばん近いものを選ぶ", function()
		T.open()
		T.ask("scenario:two-codes")
		enter_pane()

		T.page("window.scrollTo(0, 0)")
		T.keys("gy")
		T.wait(function() return register('"')[1] == "const a = 1;" end, "上のコード")

		T.page("window.scrollTo(0, document.documentElement.scrollHeight)")
		T.keys("gy")
		T.wait(function() return register('"')[1] == "const b = 2;" end, "下のコード")
	end)

	T.it("gY で、直近の応答を markdown のままコピーする", function()
		T.open()
		T.ask("scenario:code")
		T.ask("こんにちは")
		enter_pane()

		T.keys("gY")

		T.wait(function() return register('"')[1] == "こたえ: こんにちは" end, "レジスタへの反映")
		T.notified("1 行をコピーしました")
	end)

	T.it("コピーできるものがなければ、その旨を知らせてレジスタは変えない", function()
		T.open()
		T.ask("こんにちは")
		vim.fn.setreg('"', "そのまま")
		enter_pane()

		T.keys("gy")

		T.notified("コピーできるコードブロックがありません")
		T.eq({ "そのまま" }, register('"'), "無名レジスタ")
	end)

	T.it("エディタのウィンドウからも、コマンドでコピーできる", function()
		T.open()
		T.ask("scenario:code")
		T.normal()
		vim.api.nvim_set_current_win(T.wins().editors[1])

		vim.cmd("EmakiccYankCode")
		T.wait(function() return register('"')[1] == CODE[1] end, "コード")

		vim.cmd("EmakiccYankResponse")
		T.wait(function() return register('"')[1] == "```ts" end, "応答")
		T.eq("```", register('"')[#register('"')], "応答の末尾")
	end)

	T.it("コピーボタンをクリックしてもコピーできる", function()
		T.open()
		T.ask("scenario:code")
		local x, y = center_of(".conv:not([hidden]) .codebox .copy")
		local row, col = cell_at(x, y)

		T.mouse(0, row, col)
		T.mouse(0, row, col, true)

		T.wait(function() return register('"')[1] == CODE[1] end, "コピー")
		T.notified("4 行をコピーしました")
		T.wait(function() return T.page([[document.querySelector(".conv:not([hidden]) .codebox .copy").textContent]]) == "✓ コピーしました" end, "ボタンの表示")
	end)

	T.it("図のコピーボタンは、mermaid の元の記述をコピーする", function()
		T.open()
		T.ask("scenario:flowchart")
		local x, y = center_of(".conv:not([hidden]) .diagram-box > .copy")
		local row, col = cell_at(x, y)

		T.mouse(0, row, col)
		T.mouse(0, row, col, true)

		T.wait(function() return register('"')[1] == "flowchart LR" end, "コピー")
		T.eq({ "flowchart LR", "  A[受付] --> B[検証]", "  B --> C[発行]" }, register('"'))
	end)

	T.it("クリップボードを使えない環境でも、エラーにせずレジスタにはコピーする", function()
		T.open()
		T.ask("scenario:code")
		enter_pane()
		local original = vim.fn.setreg
		-- + レジスタだけ失敗させる(クリップボードの提供元がない環境を再現)
		vim.fn.setreg = function(name, ...)
			if name == "+" then
				error("clipboard: No provider")
			end
			return original(name, ...)
		end

		T.keys("gy")
		vim.fn.setreg = original

		T.wait(function() return register('"')[1] == CODE[1] end, "レジスタへの反映")
	end)
end)

T.describe("選んだ文字のコピー", function()
	T.before_each(function()
		vim.fn.setreg('"', "")
		vim.fn.setreg("0", "")
	end)

	-- 応答の最初の段落の、左端と右端(見た目の画素)
	local function paragraph()
		return T.page([[(() => {
			const p = [...document.querySelectorAll(".conv:not([hidden]) .item.text p")].at(-1);
			const r = p.getBoundingClientRect();
			return { left: r.left, right: r.right, y: r.top + r.height / 2, text: p.textContent };
		})()]])
	end

	T.it("会話画面で文字をドラッグして離すと、選んだ文字を文字単位でコピーし、知らせる", function()
		T.open()
		T.ask("選んでコピーするための長めの文です")
		local p = paragraph()
		local row, from = cell_at(p.left + 1, p.y)
		local _, to = cell_at(p.right - 1, p.y)

		T.mouse(0, row, from)
		T.mouse(32, row, math.floor((from + to) / 2))
		T.mouse(32, row, to)
		T.mouse(0, row, to, true)

		T.wait(function() return register('"')[1] ~= "" end, "コピー")
		local selected = T.page("window.getSelection().toString()")
		T.ok(#selected > 0, "ページで文字が選ばれている")
		T.eq({ selected }, register('"'), "選んだ文字")
		T.eq({ selected }, register("0"))
		T.ok(p.text:find(selected, 1, true) ~= nil, "段落の一部")
		T.eq("v", vim.fn.getregtype('"'), "文字単位(p で行の途中に貼り付けられる)")
		T.notified("文字をコピーしました")
	end)

	T.it("ダブルクリックで、その単語をコピーする", function()
		T.open()
		T.ask("選んでコピーするための長めの文です")
		local p = paragraph()
		local row, col = cell_at(p.left + 20, p.y)

		T.mouse(0, row, col)
		T.mouse(0, row, col, true)
		T.mouse(0, row, col)
		T.mouse(0, row, col, true)

		T.wait(function() return register('"')[1] ~= "" end, "コピー")
		local selected = T.page("window.getSelection().toString()")
		T.eq({ selected }, register('"'))
		T.ok(p.text:find(selected, 1, true) ~= nil and #selected < #p.text, "段落の中の一語")
	end)

	T.it("ただのクリックでは、レジスタを変えない", function()
		T.open()
		T.ask("選んでコピーするための長めの文です")
		local p = paragraph()
		local row, col = cell_at(p.left + 20, p.y)

		T.mouse(0, row, col)
		T.mouse(0, row, col, true)
		T.sleep(300)

		T.eq({ "" }, register('"'))
	end)
end)
