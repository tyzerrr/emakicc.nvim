-- 入力欄のスラッシュコマンドのうち、emakicc が自分で実行するもの。
-- Claude Code を画面なし(-p)で動かしているので、TUI の画面を使うコマンド(/resume など)は Claude Code の一覧に無く、
-- 送っても何も起きない。同じ名前で打てるよう、ここで引き受ける。
local M = {}

local LOCAL = {
	{ name = "resume", description = "過去の会話を選んで再開する", argumentHint = "[ID・題名・履歴のキーワード]", aliases = {} },
	{ name = "mcp", description = "MCP サーバーの一覧と認証ステータスを表示・認証する", argumentHint = "", aliases = {} },
	{ name = "exit", description = "今の会話のタブを終了して閉じる", argumentHint = "", aliases = { "close", "quit" } },
}

-- 入力欄の文が emakicc の実行するコマンドなら { name = 名前, arg = 引数 } を返す
function M.parse(text)
	local name, arg = vim.trim(text):match("^/(%S+)%s*(.-)$")
	if not name then
		return nil
	end
	for _, command in ipairs(LOCAL) do
		if command.name == name or vim.tbl_contains(command.aliases or {}, name) then
			return { name = command.name, arg = vim.trim(arg) }
		end
	end
	return nil
end

-- 補完に出す一覧。Claude Code が知らせてきたものの後ろに足す。
function M.with_local(from_claude)
	local list = {}
	for _, command in ipairs(from_claude) do
		local mine = vim.iter(LOCAL):any(function(c)
			return c.name == command.name
		end)
		if not mine then
			table.insert(list, command)
		end
	end
	return vim.list_extend(list, LOCAL)
end

-- /resume の後ろに書いたものに当てはまる会話。ID ならその会話、言葉なら題名にそれを含む会話。
function M.find_sessions(sessions, query)
	if query == "" then
		return sessions
	end
	local by_id = vim.tbl_filter(function(s)
		return s.id == query
	end, sessions)
	if #by_id > 0 then
		return by_id
	end
	local needle = query:lower()
	return vim.tbl_filter(function(s)
		return s.title:lower():find(needle, 1, true) ~= nil
	end, sessions)
end

return M
