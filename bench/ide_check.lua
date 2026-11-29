-- claudecode.nvim が立てているIDE連携サーバーに、画面なしで動かすClaude Code(emakiccが使う形)がつながるかを調べる。
-- 使い方: ユーザーの設定で nvim <ファイル> "+luafile bench/ide_check.lua"   (結果は EMAKICC_OUT のJSON)
local out = vim.env.EMAKICC_OUT or "/tmp/emakicc-ide.json"
local result = {}

local co
local function sleep(ms)
	vim.defer_fn(function() coroutine.resume(co) end, ms)
	coroutine.yield()
end

co = coroutine.create(function()
	local ok, err = xpcall(function()
		sleep(2500)
		local server = require("claudecode.server.init")
		local port = server.state and server.state.port
		result.port = port
		result.clients_before = vim.tbl_count(server.state.clients or {})

		-- エディタで3〜5行目を選択した状態にする
		vim.cmd("normal! 3GVjj")
		sleep(500)

		local events, partial = {}, ""
		local job = vim.fn.jobstart(vim.list_extend({ "claude", "-p", "--output-format", "stream-json", "--input-format", "stream-json", "--verbose" }, vim.split(vim.env.EMAKICC_CLAUDE_ARGS or "", " ", { trimempty = true })), {
			env = { ENABLE_IDE_INTEGRATION = "true", CLAUDE_CODE_SSE_PORT = tostring(port), FORCE_CODE_TERMINAL = "true" },
			on_stdout = function(_, data)
				data[1] = partial .. data[1]
				partial = table.remove(data)
				for _, line in ipairs(data) do
					local parsed, msg = pcall(vim.json.decode, line)
					if parsed and type(msg) == "table" then
						table.insert(events, msg)
					end
				end
			end,
		})
		sleep(4000)
		result.clients_after_start = vim.tbl_count(server.state.clients or {})
		vim.fn.chansend(job, vim.json.encode({ type = "user", message = { role = "user", content = "いまエディタで選択されている範囲が分かりますか？分かるなら、ファイル名と行番号だけを1行で答えてください。分からなければ「分からない」とだけ答えてください。ツールは使わないでください。" } }) .. "\n")
		local waited = 0
		local final
		while not final and waited < 60000 do
			sleep(250); waited = waited + 250
			for _, e in ipairs(events) do
				if e.type == "result" then final = e end
			end
		end
		result.clients_during = vim.tbl_count(server.state.clients or {})
		for _, e in ipairs(events) do
			if e.type == "system" and e.subtype == "init" then
				result.mcp_servers = e.mcp_servers
				result.ide_tools = vim.tbl_filter(function(t) return t:find("ide", 1, true) ~= nil end, e.tools or {})
			end
		end
		result.answer = final and final.result or nil
		result.timed_out = final == nil
		vim.fn.jobstop(job)
	end, debug.traceback)
	if not ok then result.error = err end
	vim.fn.writefile({ vim.json.encode(result) }, out)
	vim.cmd("qa!")
end)
vim.schedule(function() coroutine.resume(co) end)
