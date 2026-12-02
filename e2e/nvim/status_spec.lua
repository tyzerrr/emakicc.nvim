-- 入力欄の上のモード・effort・モデルと、下の statusLine
local T = require("e2e")
local emakicc = require("emakicc")

local SCRIPT = [[#!/usr/bin/env python3
import json, sys
d = json.load(sys.stdin)
model = d.get("model", {}).get("display_name", "-")
ctx = d.get("context_window", {}).get("used_percentage", "-")
week = d.get("rate_limits", {}).get("seven_day", {}).get("used_percentage", "-")
print(f"\x1b[38;2;255;0;0m{model}\x1b[0m ctx {ctx}%")
print(f"\x1b[32m7d {week}%\x1b[0m")
]]

local function configure(statusline)
	local dir = vim.env.HOME .. "/.claude"
	vim.fn.mkdir(dir, "p")
	local script = vim.env.HOME .. "/statusline.py"
	vim.fn.writefile(vim.split(SCRIPT, "\n"), script)
	vim.fn.setfperm(script, "rwxr-xr-x")
	local settings = {}
	if statusline then
		settings.statusLine = { type = "command", command = script }
	end
	vim.fn.writefile({ vim.json.encode(settings) }, dir .. "/settings.json")
end

local function status_lines()
	local win = T.wins().status
	return win and vim.api.nvim_buf_get_lines(vim.api.nvim_win_get_buf(win), 0, -1, false)
end

local function wait_status(expected)
	T.wait(function()
		return vim.deep_equal(status_lines(), expected)
	end, "statusLine の表示")
end

T.describe("状態表示", function()
	T.it("入力欄の下に statusLine を色付きのまま出し、高さを行数に合わせる", function()
		configure(true)
		T.open()
		T.ask("こんにちは")

		wait_status({ "Fake 1 ctx 10%", "7d 25%" })
		local wins = T.wins()
		T.eq(2, vim.api.nvim_win_get_height(wins.status), "高さ")
		T.ok(vim.fn.win_screenpos(wins.status)[1] > vim.fn.win_screenpos(wins.input)[1], "入力欄の下")
		T.eq(vim.api.nvim_win_get_width(wins.input), vim.api.nvim_win_get_width(wins.status), "入力欄と同じ幅")

		local buf = vim.api.nvim_win_get_buf(wins.status)
		local marks = vim.api.nvim_buf_get_extmarks(buf, -1, { 0, 0 }, { 0, -1 }, { details = true })
		T.eq(1, #marks, "色を付けた範囲")
		T.eq({ 0, 6 }, { marks[1][3], marks[1][4].end_col }, "範囲")
		T.eq(0xff0000, vim.api.nvim_get_hl(0, { name = marks[1][4].hl_group }).fg, "文字色")
	end)

	T.it("入力欄の上の行の右端に、許可のモードと「✻ モデル effort」を、質問する前から出す", function()
		configure(true)
		T.open()

		T.wait(function()
			return vim.endswith(T.winbar_rendered().text, "default  ✻ Fake 1 Medium ")
		end, "モードとモデルと effort")
		T.eq("EmakiccClaude", T.winbar_group("✻"), "Claude の印の色")
		T.eq(0xd97757, vim.api.nvim_get_hl(0, { name = "EmakiccClaude", link = false }).fg)
		T.eq("EmakiccEffort", T.winbar_group("Medium"), "effort は控えめな色")
		T.eq("EmakiccModeDefault", T.winbar_group("default"), "モードの色")
	end)

	T.it("設定でモデルと effort を指定すると、その2つで Claude Code を起動して表示する", function()
		configure(true)
		T.open({ model = "fake2", effort = "high" })

		T.wait(function()
			return vim.endswith(T.winbar_rendered().text, "✻ Fake 2 High ")
		end, "指定したモデルと effort")
		-- 記録には前のテストの起動も残っているので、最後の起動を見る
		local function last_start()
			local log = T.claude_log()
			for i = #log, 1, -1 do
				if log[i].event == "start" then
					return table.concat(log[i].argv, " ")
				end
			end
		end
		T.wait(function() return (last_start() or ""):find("--model fake2", 1, true) end, "--model fake2 での起動")
		T.contains(last_start(), "--effort high")
	end)

	T.it("/effort で変えると、表示も変わる", function()
		configure(true)
		T.open()
		T.ask("/effort high")

		T.wait(function()
			return vim.endswith(T.winbar_rendered().text, "✻ Fake 1 High ")
		end, "effort の更新")
	end)

	T.it("許可のモードごとに、印と色を変える", function()
		configure(false)
		T.open({ permission_mode = "plan" })

		T.wait(function()
			return T.winbar_rendered().text:find("⏸ plan  ✻ Fake 1", 1, true) ~= nil
		end, "plan モードの表示")
		T.eq("EmakiccModePlan", T.winbar_group("⏸ plan"))
	end)

	T.it("Shift+Tab で、Claude Code と同じ順番にモードを切り替える(入力欄でも会話画面でも)", function()
		configure(false)
		T.open()
		local function wait_mode(label)
			T.wait(function()
				return T.winbar_rendered().text:find(label .. "  ✻", 1, true) ~= nil
			end, label)
		end
		wait_mode("default")
		vim.api.nvim_set_current_win(T.wins().input)
		vim.cmd("startinsert")
		T.sleep(40)

		T.keys("<S-Tab>")
		wait_mode("⏵⏵ accept edits")
		T.eq("i", vim.fn.mode(), "挿入モードのまま")
		T.eq({ "" }, vim.api.nvim_buf_get_lines(vim.api.nvim_win_get_buf(T.wins().input), 0, -1, false), "入力欄には何も入れない")

		T.keys("<S-Tab>")
		wait_mode("⏸ plan")

		T.normal()
		vim.api.nvim_set_current_win(T.wins().pane)
		T.keys("<S-Tab>")
		wait_mode("⏵⏵ auto")

		vim.cmd("EmakiccMode default")
		wait_mode("default")
	end)

	T.it("カラースキームを読み込み直しても、色を保つ", function()
		configure(false)
		T.open()
		T.wait(function()
			return T.winbar_rendered().text:find("✻", 1, true) ~= nil
		end, "表示")

		vim.cmd("highlight clear")
		vim.cmd("doautocmd ColorScheme")

		T.eq(0xd97757, vim.api.nvim_get_hl(0, { name = "EmakiccClaude", link = false }).fg)
	end)

	T.it("下の欄にはカーソルを置かない(入ろうとしたら入力欄に戻す)", function()
		configure(true)
		T.open()
		T.ask("こんにちは")
		wait_status({ "Fake 1 ctx 10%", "7d 25%" })

		vim.api.nvim_set_current_win(T.wins().status)
		T.wait(function()
			return vim.api.nvim_get_current_win() == T.wins().input
		end, "入力欄に戻る")
	end)

	T.it("会話画面を隠すと一緒に隠れ、出し直すと同じ内容で戻る", function()
		configure(true)
		T.open()
		T.ask("こんにちは")
		wait_status({ "Fake 1 ctx 10%", "7d 25%" })

		emakicc.hide()
		T.eq(nil, T.wins().status, "隠れる")
		emakicc.toggle()
		T.wait(function()
			return T.wins().pane ~= nil
		end, "会話画面")
		T.eq({ "Fake 1 ctx 10%", "7d 25%" }, status_lines(), "同じ内容")
	end)

	T.it("statusLine を設定していなければ、下の欄は出さない", function()
		configure(false)
		T.open()
		T.ask("こんにちは")
		T.wait(function()
			return (T.winbar() or ""):find("Fake 1", 1, true) ~= nil
		end, "モデルの表示")

		T.eq(nil, T.wins().status)
	end)
end)
