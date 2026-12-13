-- lazy.nvim が読む、プラグイン同梱の定義(lazy.lua)。利用者はここにあるものを自分の設定に書かなくてよい。
local root = vim.fn.fnamemodify(debug.getinfo(1, "S").source:sub(2), ":p:h:h:h")
local spec = dofile(root .. "/lazy.lua")

describe("lazy.lua", function()
	it("会話画面をまとめる手順を持つ(利用者が build を書かなくてよい)", function()
		assert.are.equal("tyzerrr/emakicc.nvim", spec[1])
		assert.are.equal("bun install && make web", spec.build)
	end)

	it("プラグインが定義するコマンドを、すべて読み込みのきっかけにする", function()
		vim.cmd("runtime plugin/emakicc.lua")
		local defined = vim.tbl_filter(function(name)
			return vim.startswith(name, "Emakicc")
		end, vim.tbl_keys(vim.api.nvim_get_commands({})))
		table.sort(defined)
		local listed = vim.deepcopy(spec.cmd)
		table.sort(listed)

		assert.are.same(defined, listed)
	end)

	it("キーは、説明が付いていて、emakicc にある関数を呼ぶ", function()
		local real = require("emakicc")
		local called
		package.loaded["emakicc"] = setmetatable({}, {
			__index = function(_, name)
				return function()
					called = name
				end
			end,
		})
		for _, key in ipairs(spec.keys) do
			called = nil
			key[2]()
			assert.are.equal("function", type(real[called]), key[1] .. " が呼ぶ関数")
			assert.is_true(type(key.desc) == "string" and key.desc ~= "", key[1] .. " の説明")
		end
		package.loaded["emakicc"] = real
	end)

	it("既定のキー", function()
		local keys = {}
		for _, key in ipairs(spec.keys) do
			table.insert(keys, (key.mode or "n") .. " " .. key[1])
		end
		table.sort(keys)

		assert.are.same({
			"n <leader>aF", "n <leader>ac", "n <leader>ad", "n <leader>af", "n <leader>an", "n <leader>ap",
			"n <leader>ar", "n <leader>as", "n <leader>ax", "n <leader>az", "n [a", "n ]a", "v <C-l>",
		}, keys)
	end)

	it("設定の値は持たない(利用者の opts だけで決まる)", function()
		assert.are.same({}, spec.opts)
	end)
end)
