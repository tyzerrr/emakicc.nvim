local picker = require("emakicc.picker")

describe("picker.filter", function()
	local sessions = {
		{
			id = "11111111-0000-0000-0000-000000000001",
			title = "API 設計の相談",
			prompts = 3,
			updatedAt = 3000,
			searchLines = { "REST と GraphQL の比較", "Redis キャッシュで負荷を下げたい" },
		},
		{
			id = "22222222-0000-0000-0000-000000000002",
			title = "Mermaid の図を直す",
			prompts = 2,
			updatedAt = 2000,
			searchLines = { "シーケンス図の文字が切れる", "SVG の viewBox を調整する" },
		},
		{
			id = "33333333-0000-0000-0000-000000000003",
			title = "テストを速くする",
			prompts = 1,
			updatedAt = 1000,
			searchLines = { "並列実行で CI を短縮したい", "Redis は使わずにインメモリで済ませる" },
		},
	}

	it("空の検索語では、元の新しい順のまま全部を返す", function()
		local res = picker.filter(sessions, "")
		assert.are.equal(3, #res)
		assert.are.equal(sessions[1].id, res[1].item.id)
		assert.are.equal(sessions[2].id, res[2].item.id)
		assert.are.equal(sessions[3].id, res[3].item.id)
	end)

	it("題名に対して fzf 風にファジー一致し、一致文字の位置を返す", function()
		local res = picker.filter(sessions, "mrmd")
		assert.are.equal(1, #res)
		assert.are.equal(sessions[2].id, res[1].item.id)
		assert.are.equal("title", res[1].match_source)
		assert.is_true(#res[1].title_positions >= 4)
	end)

	it("題名に無くても、会話履歴(searchLines)の中身から見つけられる", function()
		local res = picker.filter(sessions, "viewBox")
		assert.are.equal(1, #res)
		assert.are.equal(sessions[2].id, res[1].item.id)
		assert.are.equal("history", res[1].match_source)
		assert.is_truthy(res[1].snippet:find("viewBox", 1, true))
	end)

	it("スペース区切りの複数語は、題名と履歴をまたいだ AND 検索になる", function()
		local res = picker.filter(sessions, "設計 redis")
		assert.are.equal(1, #res)
		assert.are.equal(sessions[1].id, res[1].item.id)
		assert.are.equal("both", res[1].match_source)
	end)

	it("題名に一致するセッションが、履歴のみに一致するセッションより上に来る", function()
		local with_title = {
			{
				id = "hist-only",
				title = "別の話題",
				prompts = 1,
				updatedAt = 5000,
				searchLines = { "キャッシュ設計の相談" },
			},
			{
				id = "title-hit",
				title = "キャッシュ設計",
				prompts = 1,
				updatedAt = 1000,
				searchLines = { "詳細" },
			},
		}
		local res = picker.filter(with_title, "キャッシュ")
		assert.are.equal(2, #res)
		assert.are.equal("title-hit", res[1].item.id)
		assert.are.equal("hist-only", res[2].item.id)
	end)

	it("ID の完全一致を先頭に並べる", function()
		local res = picker.filter(sessions, "33333333-0000-0000-0000-000000000003")
		assert.are.equal(1, #res)
		assert.are.equal(sessions[3].id, res[1].item.id)
	end)

	it("1024 文字を超える長い文字列があっても落ちず安全に絞り込める", function()
		local huge = {
			{
				id = "long-1",
				title = string.rep("あ", 1200),
				prompts = 1,
				updatedAt = 1000,
				searchLines = { string.rep("x", 1500), "見つけたい語句" },
			},
		}
		local res = picker.filter(huge, "見つけたい")
		assert.are.equal(1, #res)
		assert.are.equal("long-1", res[1].item.id)
	end)
end)

describe("picker.layout", function()
	it("広い画面では左右 2 カラム(左: 入力+一覧、右: プレビュー)に並べる", function()
		local l = picker.layout(140, 40)
		assert.is_true(l.wide)
		assert.is_true(l.prompt.width > 20)
		assert.is_true(l.preview.col > l.prompt.col + l.prompt.width)
		assert.are.equal(l.prompt.row, l.preview.row)
		assert.are.equal(l.prompt.col, l.results.col)
		assert.is_true(l.results.row > l.prompt.row)
	end)

	it("狭い画面では縦積みに切り替える", function()
		local l = picker.layout(60, 30)
		assert.is_false(l.wide)
		assert.are.equal(l.prompt.col, l.results.col)
		assert.are.equal(l.results.col, l.preview.col)
		assert.is_true(l.preview.row > l.results.row)
	end)
end)

describe("picker.find_preview_matches", function()
	local lines = {
		"## You",
		"",
		"API 設計でキャッシュをどうするか相談したい",
		"",
		"## Assistant",
		"",
		"Redis を使う構成とインメモリ構成を比較します",
	}

	it("部分一致する行番号とバイト強調範囲を返す", function()
		local lnum, ranges = picker.find_preview_matches(lines, "redis")
		assert.are.equal(7, lnum)
		assert.are.equal(1, #ranges)
		assert.are.equal(6, ranges[1].line)
		assert.are.equal(0, ranges[1].col)
		assert.are.equal(5, ranges[1].end_col)
	end)

	it("複数語ではより多くの語を含む行を優先してジャンプ先に選ぶ", function()
		local lnum = picker.find_preview_matches(lines, "Redis インメモリ")
		assert.are.equal(7, lnum)
	end)

	it("部分一致が無いときはファジー一致する行を返す", function()
		local lnum, ranges = picker.find_preview_matches(lines, "rds")
		assert.are.equal(7, lnum)
		assert.is_true(#ranges >= 3)
	end)

	it("空の検索語では nil と空表を返す", function()
		local lnum, ranges = picker.find_preview_matches(lines, "")
		assert.is_nil(lnum)
		assert.are.same({}, ranges)
	end)
end)

describe("picker.fallback_preview", function()
	it("メタデータ・抜粋・エラーを安全に Markdown 行へ整形する(vim.NIL も許容)", function()
		local lines = picker.fallback_preview({
			id = "abc-1",
			title = "相談タイトル",
			prompts = 2,
			updatedAt = 1764550800000,
			searchLines = { "最初の抜粋" },
		}, vim.NIL)
		assert.are.equal("# 相談タイトル", lines[1])
		assert.is_true(vim.tbl_contains(lines, "最初の抜粋"))

		local with_err = picker.fallback_preview({ id = "abc-1", title = "相談" }, "timeout\nprocess exited")
		assert.is_true(with_err[#with_err - 1]:find("timeout", 1, true) ~= nil)
		assert.are.equal("> process exited", with_err[#with_err])
		for _, line in ipairs(with_err) do
			assert.is_nil(line:find("\n", 1, true))
		end
	end)
end)

describe("picker.open インタラクション", function()
	after_each(function()
		picker.close(false)
	end)

	it("改行を含む initial_query を 1 行に正規化して開き、題名+履歴一致にも [履歴] バッジを出す", function()
		local sessions = {
			{ id = "s1", title = "API 設計", prompts = 1, updatedAt = 2000, searchLines = { "Redis キャッシュを使う" } },
			{ id = "s2", title = "別の設計", prompts = 1, updatedAt = 1000, searchLines = { "Redis 構成" } },
		}
		picker.open({ sessions = sessions, initial_query = "設計\nredis" })
		local st = picker.state()
		assert.are.equal("設計 redis", st.query)
		assert.are.equal(2, st.count)
		assert.are.equal("both", st.match_source)

		-- 結果バッファに [履歴] バッジが出ていることを確かめる
		local results_lines
		for _, w in ipairs(vim.api.nvim_list_wins()) do
			local b = vim.api.nvim_win_get_buf(w)
			if vim.bo[b].filetype == "emakicc_picker_results" then
				results_lines = vim.api.nvim_buf_get_lines(b, 0, -1, false)
			end
		end
		assert.is_truthy(results_lines and results_lines[1]:find("[履歴]", 1, true))
	end)

	it("一時的なプレビュー取得エラーはキャッシュせず再試行でき、改行を含むエラーでも描画が壊れない", function()
		local calls = 0
		local sessions = {
			{ id = "s1", title = "セッション1", prompts = 1, updatedAt = 2000 },
			{ id = "s2", title = "セッション2", prompts = 1, updatedAt = 1000 },
		}
		picker.open({
			sessions = sessions,
			fetch_preview = function(item, cb)
				if item.id == "s1" then
					calls = calls + 1
					if calls == 1 then
						cb(nil, "timed out\nstderr line")
					else
						cb({ "## You", "", "再取得に成功した本文" })
					end
				else
					cb({ "## You", "", "セッション2の本文" })
				end
			end,
		})

		vim.wait(500, function()
			local st = picker.state()
			return st and not st.preview_loading
		end, 10)
		assert.are.equal(1, calls)
		assert.is_true(vim.tbl_contains(picker.state().preview_lines, "> stderr line"))

		-- 別の候補へ移ってから戻ると、エラーをキャッシュしていないので再取得される
		vim.api.nvim_feedkeys(vim.keycode("<C-n>"), "x", false)
		vim.wait(500, function()
			local st = picker.state()
			return st and st.selected_id == "s2" and not st.preview_loading
		end, 10)
		vim.api.nvim_feedkeys(vim.keycode("<C-p>"), "x", false)
		vim.wait(500, function()
			local st = picker.state()
			return st and st.selected_id == "s1" and not st.preview_loading
		end, 10)
		assert.are.equal(2, calls)
		assert.is_true(vim.tbl_contains(picker.state().preview_lines, "再取得に成功した本文"))
	end)

	it("折り返される長い 1 段落も <C-d>/<C-u> で表示行単位にスクロールできる", function()
		local long_para = string.rep("これは長い折り返し段落のテスト文です。", 80)
		picker.open({
			sessions = { { id = "s1", title = "長文", prompts = 1, updatedAt = 1000 } },
			fetch_preview = function(_, cb)
				cb({ "## Assistant", "", long_para })
			end,
		})
		vim.wait(500, function()
			local st = picker.state()
			return st and not st.preview_loading
		end, 10)
		assert.are.equal(0, picker.state().preview_skipcol)

		vim.api.nvim_feedkeys(vim.keycode("<C-d>"), "x", false)
		local after_down = picker.state()
		assert.is_true(after_down.preview_top > 1 or after_down.preview_skipcol > 0)

		vim.api.nvim_feedkeys(vim.keycode("<C-u>"), "x", false)
		local after_up = picker.state()
		assert.are.equal(1, after_up.preview_top)
		assert.are.equal(0, after_up.preview_skipcol)
	end)

	it("TextChangedI 発火前の連続入力でも、確定時に最新の検索語で絞り込んで選ぶ", function()
		local picked = nil
		picker.open({
			sessions = {
				{ id = "a", title = "先頭の会話", prompts = 1, updatedAt = 2000 },
				{ id = "b", title = "別の会話", prompts = 1, updatedAt = 1000, searchLines = { "redis キャッシュ" } },
			},
			on_select = function(item)
				picked = item.id
			end,
		})
		-- 検索欄へ直接書き込んで TextChangedI を待たずに <CR> しても b が選ばれる
		local prompt_buf = vim.api.nvim_get_current_buf()
		vim.api.nvim_buf_set_lines(prompt_buf, 0, -1, false, { "redis" })
		vim.api.nvim_feedkeys(vim.keycode("<CR>"), "x", false)
		vim.wait(300, function()
			return picked ~= nil
		end, 10)
		assert.are.equal("b", picked)
	end)

	it("結果ウィンドウで 2 行目へカーソル移動(クリック相当)すると、選択と確定対象が同期される", function()
		local picked = nil
		picker.open({
			sessions = {
				{ id = "a", title = "1番目", prompts = 1, updatedAt = 2000 },
				{ id = "b", title = "2番目", prompts = 1, updatedAt = 1000 },
			},
			on_select = function(item)
				picked = item.id
			end,
		})
		local results_win
		for _, w in ipairs(vim.api.nvim_list_wins()) do
			if vim.bo[vim.api.nvim_win_get_buf(w)].filetype == "emakicc_picker_results" then
				results_win = w
			end
		end
		vim.cmd("stopinsert")
		vim.api.nvim_set_current_win(results_win)
		vim.api.nvim_win_set_cursor(results_win, { 2, 0 })
		vim.api.nvim_exec_autocmds("CursorMoved", { buffer = vim.api.nvim_win_get_buf(results_win) })
		assert.are.equal("b", picker.state().selected_id)

		vim.api.nvim_feedkeys(vim.keycode("<CR>"), "x", false)
		vim.wait(300, function()
			return picked ~= nil
		end, 10)
		assert.are.equal("b", picked)
	end)
end)
