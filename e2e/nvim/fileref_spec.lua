-- 会話に出てきたファイルの場所を、エディタのウィンドウで開く
local T = require("e2e")
local emakicc = require("emakicc")

local function lines(prefix, n)
	local out = {}
	for i = 1, n do
		out[i] = prefix .. i
	end
	return out
end

-- 偽の応答が指しているファイルを、作業ディレクトリに用意する
local function make_files()
	for path, n in pairs({ ["host/main.ts"] = 60, ["lua/emakicc/init.lua"] = 30, ["README.md"] = 5, ["docs/design.md"] = 4, ["last/one.ts"] = 3, ["src/auth.ts"] = 8 }) do
		vim.fn.mkdir(vim.fn.fnamemodify(path, ":h"), "p")
		vim.fn.writefile(lines(path .. " の ", n), path)
	end
end

local function current_file()
	return vim.fn.fnamemodify(vim.api.nvim_buf_get_name(0), ":.")
end

local function cursor_line()
	return vim.api.nvim_win_get_cursor(0)[1]
end

local function enter_pane()
	T.normal()
	vim.api.nvim_set_current_win(T.wins().pane)
	T.sleep(40)
end

local function ask_refs()
	T.open()
	T.ask("scenario:refs")
	T.page("window.scrollTo(0, 0)")
end

local function center_of(selector, nth)
	local p = T.page(string.format([[(() => { const r = document.querySelectorAll(%s)[%d].getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()]], vim.json.encode(selector), nth or 0))
	return p[1], p[2]
end

local function click(selector, nth)
	local x, y = center_of(selector, nth)
	local origin = vim.fn.win_screenpos(T.wins().pane)
	local row, col = origin[1] + math.floor(y / 17), origin[2] + math.floor(x / 8)
	T.mouse(0, row, col)
	T.mouse(0, row, col, true)
end

local function hints()
	return T.page([[document.querySelectorAll("#hints .hint").length]])
end

T.describe("ファイルの場所を開く", function()
	T.before_each(function()
		make_files()
	end)

	T.it("会話の中の場所をクリックすると、エディタのウィンドウでそのファイルを開き、その行へ移る", function()
		ask_refs()

		click(".conv:not([hidden]) .fileref", 0)

		T.wait(function() return current_file() == "host/main.ts" end, "ファイルを開く")
		T.eq(42, cursor_line(), "行")
		T.eq(T.wins().editors[1], vim.api.nvim_get_current_win(), "エディタのウィンドウにいる")
		T.ok(T.wins().pane and T.wins().input, "会話画面は開いたまま")
		T.eq("n", vim.api.nvim_get_mode().mode, "ノーマルモード")
	end)

	T.it("行の範囲(#L10-20)は、先頭の行へ移る。行のない場所はそのまま先頭", function()
		ask_refs()

		click(".conv:not([hidden]) .fileref", 1)
		T.wait(function() return current_file() == "lua/emakicc/init.lua" end, "ファイルを開く")
		T.eq(10, cursor_line(), "範囲の先頭")

		vim.api.nvim_set_current_win(T.wins().pane)
		click(".conv:not([hidden]) .fileref", 2)
		T.wait(function() return current_file() == "README.md" end, "ファイルを開く")
		T.eq(1, cursor_line(), "行の指定なし")
	end)

	T.it("入力欄で打っている最中(挿入モード)にクリックしても、挿入モードを抜けてエディタへ移る", function()
		ask_refs()
		T.keys("書きかけ")
		T.eq("i", vim.api.nvim_get_mode().mode)

		click(".conv:not([hidden]) .fileref", 0)

		T.wait(function() return current_file() == "host/main.ts" end, "ファイルを開く")
		T.eq("n", vim.api.nvim_get_mode().mode)
		T.eq({ "書きかけ" }, vim.api.nvim_buf_get_lines(vim.api.nvim_win_get_buf(T.wins().input), 0, -1, false), "打ちかけは残る")
	end)

	T.it("ツールの表示のファイルをクリックしても開ける", function()
		T.open()
		T.ask("scenario:tool")

		click(".conv:not([hidden]) .tool .summary.fileref", 0)

		T.wait(function() return current_file() == "src/auth.ts" end, "ファイルを開く")
	end)

	T.it("エディタのウィンドウが複数あるときは、今いる(または直前にいた)ウィンドウで開く", function()
		ask_refs()
		T.normal()
		vim.api.nvim_set_current_win(T.wins().editors[1])
		vim.cmd("rightbelow split")
		local second = vim.api.nvim_get_current_win()
		enter_pane()

		click(".conv:not([hidden]) .fileref", 0)

		T.wait(function() return current_file() == "host/main.ts" end, "ファイルを開く")
		T.eq(second, vim.api.nvim_get_current_win(), "直前にいたウィンドウ")
	end)

	T.it("見つからないファイルは、その旨を知らせるだけで、何も開かない", function()
		ask_refs()
		local before = current_file()
		vim.fn.delete("host", "rf")

		click(".conv:not([hidden]) .fileref", 0)

		T.notified("ファイルが見つかりません: host/main.ts")
		T.eq(before, current_file(), "開いていたファイル")
	end)

	T.it("ファイルより大きい行番号を指されたら、最後の行へ移る", function()
		ask_refs()
		vim.fn.writefile({ "1", "2", "3" }, "host/main.ts")

		click(".conv:not([hidden]) .fileref", 0)

		T.wait(function() return current_file() == "host/main.ts" end, "ファイルを開く")
		T.eq(3, cursor_line(), "最後の行")
	end)

	T.it("エディタのウィンドウがひとつもなくても、左に作って開く", function()
		ask_refs()
		T.normal()
		for _, win in ipairs(T.wins().editors) do
			pcall(vim.api.nvim_win_close, win, true)
		end
		T.eq(0, #T.wins().editors, "エディタはない")
		enter_pane()

		click(".conv:not([hidden]) .fileref", 0)

		T.wait(function() return current_file() == "host/main.ts" end, "ファイルを開く")
		T.eq(1, #T.wins().editors)
		-- 会話画面から分けたウィンドウの設定(画像用の文字色・行番号なし)を引き継がない
		T.eq("", vim.wo.winhighlight, "文字色の置き換え")
		-- e2e の設定(e2e/nvim/init.lua)では行番号を出している
		T.eq(true, vim.wo.number, "行番号")
		T.eq(true, vim.wo.wrap, "折り返し(既定)")
		T.eq("", vim.wo.winbar, "入力欄の上の表示")
	end)

	T.it("ファイル名にシェルのコマンドが書かれていても、実行しない", function()
		T.open()
		T.ask("scenario:tool-evil")

		click(".conv:not([hidden]) .tool .summary.fileref", 0)

		T.notified("ファイルが見つかりません")
		T.sleep(300)
		T.eq(nil, vim.uv.fs_stat("emakicc-pwned"), "バッククォートの中のコマンド")
		T.eq(nil, vim.uv.fs_stat("emakicc-pwned2"), "$() の中のコマンド")
	end)

	T.it("ファイルの一覧やヘルプなどの特別なウィンドウではなく、ふつうのファイルのウィンドウで開く", function()
		ask_refs()
		T.normal()
		local normal_win = T.wins().editors[1]
		vim.cmd("topleft vnew")
		local tree = vim.api.nvim_get_current_win()
		local tree_buf = vim.api.nvim_get_current_buf()
		vim.bo.buftype = "nofile"
		vim.bo.filetype = "NvimTree"

		click(".conv:not([hidden]) .fileref", 0)

		T.wait(function() return current_file() == "host/main.ts" end, "ファイルを開く")
		T.eq(normal_win, vim.api.nvim_get_current_win(), "ふつうのウィンドウ")
		T.eq(tree_buf, vim.api.nvim_win_get_buf(tree), "ファイルの一覧はそのまま")
	end)

	T.it("file:// リンク(絶対パス・行番号付き・コードラベル付き・空白入り)をクリックして開ける", function()
		vim.fn.mkdir("sub", "p")
		vim.fn.mkdir("my dir", "p")
		vim.fn.writefile(lines("sub ", 10), "sub/init.lua")
		vim.fn.writefile(lines("space ", 10), "my dir/my file.md")
		T.open()
		T.ask("scenario:file-links-cwd")

		click(".conv:not([hidden]) .fileref", 0)
		T.wait(function() return current_file() == "README.md" end, "file:// の README.md を開く")
		T.eq(3, cursor_line(), "行番号 #L3-L5")

		vim.api.nvim_set_current_win(T.wins().pane)
		click(".conv:not([hidden]) .fileref", 1)
		T.wait(function() return current_file() == "sub/init.lua" end, "コードラベル付き file:// の sub/init.lua を開く")
		T.eq(4, cursor_line(), "行番号 :4")

		vim.api.nvim_set_current_win(T.wins().pane)
		click(".conv:not([hidden]) .fileref", 2)
		T.wait(function() return current_file() == "my dir/my file.md" end, "空白入り file:// を開く")
		T.eq(2, cursor_line(), "行番号 #L2")
	end)
end)

T.describe("キーで開く(gf)", function()
	T.before_each(function()
		make_files()
	end)

	T.it("見えている場所に目印が出て、押した文字の場所が開く。開いたら目印は消える", function()
		ask_refs()
		enter_pane()

		T.keys("gf")
		T.wait(function() return hints() == 4 end, "目印が4つ出る")
		T.keys("d")

		T.wait(function() return current_file() == "lua/emakicc/init.lua" end, "ファイルを開く")
		T.eq(10, cursor_line())
		T.wait(function() return hints() == 0 end, "目印が消える")
	end)

	T.it("入力欄からも gf で使える", function()
		ask_refs()
		T.normal()

		T.keys("gf")
		T.wait(function() return hints() == 4 end, "目印")
		T.keys("s")

		T.wait(function() return current_file() == "host/main.ts" end, "ファイルを開く")
	end)

	T.it("<Esc> でやめると、目印は消え、何も開かず、会話画面のキー割り当ては元どおり", function()
		ask_refs()
		enter_pane()
		local pane_buf = vim.api.nvim_win_get_buf(T.wins().pane)
		local before = current_file()

		T.keys("gf")
		T.wait(function() return hints() == 4 end, "目印")
		T.keys("<Esc>")
		T.wait(function() return hints() == 0 end, "目印が消える")
		T.sleep(200)

		T.eq(before, current_file(), "何も開いていない")
		local esc = vim.api.nvim_buf_call(pane_buf, function() return vim.fn.maparg("<Esc>", "n", false, true) end)
		T.ok(esc.buffer == 1 and esc.callback ~= nil, "会話画面の <Esc> の割り当てが戻っている")
		local s = vim.api.nvim_buf_call(pane_buf, function() return vim.fn.maparg("s", "n", false, true) end)
		T.ok(next(s) == nil, "目印用の割り当ては残っていない")
	end)

	T.it("見えている場所がひとつだけなら、目印なしでそのまま開く", function()
		ask_refs()
		T.page("window.scrollTo(0, document.documentElement.scrollHeight)")
		enter_pane()

		T.keys("gf")

		T.wait(function() return current_file() == "last/one.ts" end, "ファイルを開く")
		T.eq(0, hints(), "目印は出ていない")
	end)

	T.it("開ける場所が見えていなければ、その旨を知らせる", function()
		T.open()
		T.ask("こんにちは")
		enter_pane()

		T.keys("gf")

		T.notified("開けるファイルの場所が見えていません")
	end)

	T.it("目印を出したまま会話画面を隠しても、キー割り当ては元に戻る", function()
		ask_refs()
		enter_pane()
		local pane_buf = vim.api.nvim_win_get_buf(T.wins().pane)
		T.keys("gf")
		T.wait(function() return hints() == 4 end, "目印")

		emakicc.hide()

		local s = vim.api.nvim_buf_call(pane_buf, function() return vim.fn.maparg("s", "n", false, true) end)
		T.ok(next(s) == nil, "目印用の割り当ては残っていない")
	end)

	T.it("目印を出した後に、目印以外のキーを押すと、目印はやめて、そのキーはふだんどおり働く", function()
		ask_refs()
		T.normal()
		local input_buf = vim.api.nvim_win_get_buf(T.wins().input)
		vim.api.nvim_buf_set_lines(input_buf, 0, -1, false, { "abc" })
		local editor_file = function() return vim.api.nvim_buf_get_name(vim.api.nvim_win_get_buf(T.wins().editors[1])) end
		local before = editor_file()

		T.keys("gf")
		T.wait(function() return hints() == 4 end, "目印")
		T.keys("0")
		T.wait(function() return hints() == 0 end, "目印が消える")
		T.keys("x")

		T.eq({ "bc" }, vim.api.nvim_buf_get_lines(input_buf, 0, -1, false), "x は文字の削除として働く")
		T.eq(before, editor_file(), "何も開いていない")
		local s = vim.api.nvim_buf_call(input_buf, function() return vim.fn.maparg("s", "n", false, true) end)
		T.ok(next(s) == nil, "目印用の割り当ては残っていない")
	end)

	T.it("目印の文字に、利用者のふつうのキー割り当てがあっても、それには手を付けない", function()
		local called = 0
		vim.keymap.set("n", "s", function() called = called + 1 end, { desc = "利用者の割り当て" })
		ask_refs()
		T.normal()
		local input_buf = vim.api.nvim_win_get_buf(T.wins().input)

		T.keys("gf")
		T.wait(function() return hints() == 4 end, "目印")
		T.keys("<Esc>")
		T.wait(function() return hints() == 0 end, "目印が消える")

		local s = vim.api.nvim_buf_call(input_buf, function() return vim.fn.maparg("s", "n", false, true) end)
		T.eq(0, s.buffer, "残っているのは利用者の(バッファに限らない)割り当てだけ")
		T.eq("利用者の割り当て", s.desc)
		T.keys("s")
		T.eq(1, called, "利用者の割り当てがそのまま働く")
		vim.keymap.del("n", "s")
	end)

	T.it("会話画面を隠しているときは、目印を出さずに知らせる", function()
		ask_refs()
		emakicc.hide()

		vim.cmd("EmakiccFollow")

		T.notified("会話画面を開いてから")
	end)

	T.it("コマンド :EmakiccFollow でも使える", function()
		ask_refs()
		T.normal()

		vim.cmd("EmakiccFollow")

		T.wait(function() return hints() == 4 end, "目印")
		T.keys("<Esc>")
	end)
end)

T.describe("リンク", function()
	T.it("Webのリンクをクリックすると、会話画面はそのままで、既定のブラウザで開くよう Neovim に頼む", function()
		ask_refs()
		local opened = {}
		local original = vim.ui.open
		-- 本物のブラウザを起動しないよう、頼まれたURLを記録するだけにする
		vim.ui.open = function(url)
			table.insert(opened, url)
			return nil
		end

		click(".conv:not([hidden]) a:not(.fileref)", 0)
		T.wait(function() return #opened == 1 end, "ブラウザを開く依頼")
		vim.ui.open = original

		T.eq({ "https://example.com/docs" }, opened)
		T.ok(T.page([[document.querySelectorAll(".conv:not([hidden]) .item").length]]) > 0, "会話画面は壊れていない")
	end)
end)
