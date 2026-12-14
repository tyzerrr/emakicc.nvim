local subagent_picker = require("emakicc.subagent_picker")

describe("subagent_picker", function()
	after_each(function()
		subagent_picker.close()
	end)

	it("format_row が状態アイコン・種別・ツール回数・状態ラベルを整形する", function()
		local running = subagent_picker.format_row({
			id = "t1",
			title = "フロント調査",
			subagentType = "Explore",
			status = "running",
			toolCount = 3,
		}, 80)
		assert.is_truthy(running.text:find("…", 1, true))
		assert.is_truthy(running.text:find("フロント調査", 1, true))
		assert.is_truthy(running.text:find("[Explore]", 1, true))
		assert.is_truthy(running.text:find("ツール 3 回", 1, true))
		assert.is_truthy(running.text:find("実行中", 1, true))
		assert.are.equal("EmakiccSubagentRunning", running.icon_hl)

		local err = subagent_picker.format_row({
			id = "t2",
			title = "失敗タスク",
			status = "error",
			toolCount = 0,
		}, 80)
		assert.is_truthy(err.text:find("✗", 1, true))
		assert.is_truthy(err.text:find("エラー", 1, true))
		assert.are.equal("EmakiccSubagentError", err.icon_hl)
	end)

	it("open で initial_id に一致する行を初期選択し、j/k と Enter で選択できる", function()
		local chosen = nil
		subagent_picker.open({
			items = {
				{ id = "a1", title = "1番目", status = "done", toolCount = 2 },
				{ id = "a2", title = "2番目", status = "running", toolCount = 5 },
			},
			initial_id = "a1",
			on_select = function(item)
				chosen = item
			end,
		})
		assert.is_true(subagent_picker.is_open())

		-- j で 2 番目へ移ってから Enter で確定する
		vim.api.nvim_feedkeys("j", "xt", false)
		vim.api.nvim_feedkeys(vim.keycode("<CR>"), "xt", false)

		assert.is_false(subagent_picker.is_open())
		assert.is_not_nil(chosen)
		assert.are.equal("a2", chosen.id)
	end)

	it("q や Esc で選択せずに閉じられる", function()
		local chosen = nil
		subagent_picker.open({
			items = {
				{ id = "a1", title = "1番目", status = "done", toolCount = 1 },
				{ id = "a2", title = "2番目", status = "done", toolCount = 1 },
			},
			on_select = function(item)
				chosen = item
			end,
		})
		assert.is_true(subagent_picker.is_open())
		vim.api.nvim_feedkeys("q", "xt", false)
		assert.is_false(subagent_picker.is_open())
		assert.is_nil(chosen)
	end)
end)
