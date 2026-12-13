-- 入力欄の補完(/ のスラッシュコマンドと @ のファイル)。Neovim の画面には触らない部分だけを置く。
local M = {}

local MENU_WIDTH = 60
local MAX_WALK = 20000

-- line: カーソルのある行、col: カーソルより前のバイト数、row: 行番号(1始まり)
function M.context(line, col, row)
	local before = line:sub(1, col)
	-- Claude Code がコマンドとして扱うのは、質問の先頭に書いたときだけ
	local name = row == 1 and before:match("^/([^%s/]*)$")
	if name then
		return { kind = "command", start = 1, query = name }
	end
	-- /model・/effort・/resume は、後ろに書く値も選べるようにする(Claude Code の TUI では選ぶ画面が出る)
	local command, arg = before:match("^/(%a+) (%S*)$")
	if row == 1 and (command == "model" or command == "effort" or command == "resume") then
		return { kind = command, start = #before - #arg + 1, query = arg }
	end
	local at, query = before:match("()@([^%s@]*)$")
	-- メールアドレスなど、単語の途中の @ はファイルの指定ではない
	if at and (at == 1 or before:sub(at - 1, at - 1):match("%s")) then
		return { kind = "file", start = at, query = query }
	end
	return nil
end

local function truncate(text)
	if vim.fn.strchars(text) <= MENU_WIDTH then
		return text
	end
	return vim.fn.strcharpart(text, 0, MENU_WIDTH - 1) .. "…"
end

local function starts(text, prefix)
	return text:sub(1, #prefix) == prefix
end

function M.command_items(commands, query)
	local picked, seen = {}, {}
	local function add(c)
		if not seen[c.name] then
			seen[c.name] = true
			table.insert(picked, c)
		end
	end
	for _, c in ipairs(commands) do
		if starts(c.name, query) then
			add(c)
		end
	end
	for _, c in ipairs(commands) do
		for _, alias in ipairs(c.aliases or {}) do
			if starts(alias, query) then
				add(c)
			end
		end
	end
	if query ~= "" then
		for _, c in ipairs(vim.fn.matchfuzzy(commands, query, { key = "name" })) do
			add(c)
		end
	end
	return vim.tbl_map(function(c)
		local hint = c.argumentHint ~= "" and " " .. c.argumentHint or ""
		return { word = "/" .. c.name, abbr = "/" .. c.name .. hint, menu = truncate(c.description or ""), dup = 1 }
	end, picked)
end

-- 前方一致を先に、あいまいに一致するものを後に並べる
local function pick(list, query, key)
	if query == "" then
		return list
	end
	local function name(x)
		return key and x[key] or x
	end
	local picked, seen = {}, {}
	local function add(x)
		-- matchfuzzy は表の写しを返すので、名前で同じものかを見る
		if not seen[name(x)] then
			seen[name(x)] = true
			table.insert(picked, x)
		end
	end
	for _, x in ipairs(list) do
		if starts(name(x), query) then
			add(x)
		end
	end
	local fuzzy = key and vim.fn.matchfuzzy(list, query, { key = key }) or vim.fn.matchfuzzy(list, query)
	for _, x in ipairs(fuzzy) do
		add(x)
	end
	return picked
end

function M.model_items(models, query)
	return vim.tbl_map(function(m)
		local menu = m.displayName ~= "" and m.description ~= "" and (m.displayName .. " · " .. m.description) or m.displayName
		return { word = m.value, abbr = m.value, menu = truncate(menu or ""), dup = 1 }
	end, pick(models, query, "value"))
end

-- Claude Code の /effort が受け付けるもの。説明は "/effort help" の答えから取った。
local EFFORTS = {
	{ word = "low", menu = "Quick, straightforward implementation" },
	{ word = "medium", menu = "Balanced approach with standard testing" },
	{ word = "high", menu = "Comprehensive implementation with extensive testing" },
	{ word = "xhigh", menu = "Extended reasoning with thorough analysis (on supported models)" },
	{ word = "max", menu = "Maximum capability with deepest reasoning (on supported models)" },
	{ word = "auto", menu = "Use the default effort level for your model" },
	{ word = "ultracode on", menu = "Dynamic workflows on every task (this session only)" },
	{ word = "ultracode off", menu = "Turn ultracode off" },
}

-- choices: プロバイダから届いた effort 候補({ value, name, description })。
-- nil なら Claude Code の既定一覧を使い、空テーブル({})なら effort 未対応として候補を出さない。
function M.effort_items(query, choices)
	local list = EFFORTS
	if type(choices) == "table" then
		list = vim.tbl_map(function(e)
			local menu = (e.description and e.description ~= "") and e.description or (e.name or "")
			return { word = e.value, menu = menu }
		end, choices)
	end
	return vim.tbl_map(function(e)
		return { word = e.word, menu = truncate(e.menu or ""), dup = 1 }
	end, pick(list, query, "word"))
end

-- /resume の後ろに出す、過去の会話。選ぶと会話の ID が入る(題名は空白を含むので、そのままでは1語として書けない)。
function M.session_items(sessions, query)
	local needle = query:lower()
	local picked = vim.tbl_filter(function(s)
		return needle == "" or s.title:lower():find(needle, 1, true) ~= nil or vim.startswith(s.id, query)
	end, sessions)
	return vim.tbl_map(function(s)
		local menu = string.format("%d回 %s", s.prompts, os.date("%m/%d %H:%M", s.updatedAt / 1000))
		return { word = s.id, abbr = truncate(s.title), menu = menu, dup = 1 }
	end, picked)
end

-- ファイルと、それを含むフォルダ(末尾に /)を並べる
local function entries(files)
	local set = {}
	for _, f in ipairs(files) do
		set[f] = true
		local dir = vim.fs.dirname(f)
		while dir and dir ~= "." and dir ~= "" and not set[dir .. "/"] do
			set[dir .. "/"] = true
			dir = vim.fs.dirname(dir)
		end
	end
	local list = vim.tbl_keys(set)
	table.sort(list)
	return list
end

function M.file_items(files, query, limit)
	local list = entries(files)
	if query == "" then
		list = vim.list_slice(list, 1, limit)
	else
		list = vim.fn.matchfuzzy(list, query, { limit = limit })
	end
	return vim.tbl_map(function(path)
		return { word = "@" .. path, abbr = path, dup = 1 }
	end, list)
end

-- @ 補完: 特別なコンテキスト(@diagnostics / @diff / @buffers)を先頭に、続けてファイル候補を並べる
function M.mention_items(files, query, limit, specials)
	local list = specials
	if list == nil then
		list = require("emakicc.context").MENTIONS
	end
	local items = {}
	for _, s in ipairs(pick(list, query, "name")) do
		if limit and #items >= limit then
			break
		end
		table.insert(items, {
			word = "@" .. s.name,
			abbr = "@" .. s.name,
			menu = truncate(s.menu or ""),
			dup = 1,
		})
	end
	local remaining = limit and math.max(0, limit - #items) or nil
	if remaining == nil or remaining > 0 then
		for _, item in ipairs(M.file_items(files, query, remaining)) do
			table.insert(items, item)
		end
	end
	return items
end

-- 候補にするファイル(cwd からの相対パス)。git の管理下なら、無視する設定(.gitignore)に従う。
function M.list_files(cwd)
	local git = vim.system({ "git", "-c", "core.quotepath=false", "ls-files", "-z", "--cached", "--others", "--exclude-standard" }, { cwd = cwd, text = true }):wait(3000)
	if git.code == 0 then
		return vim.tbl_filter(function(f)
			return f ~= ""
		end, vim.split(git.stdout or "", "\0", { plain = true }))
	end
	local files = {}
	for name, kind in vim.fs.dir(cwd, {
		depth = 8,
		skip = function(dir)
			return not dir:match("^%.") and dir ~= "node_modules"
		end,
	}) do
		if kind == "file" and not vim.fs.basename(name):match("^%.") then
			table.insert(files, name)
			if #files >= MAX_WALK then
				break
			end
		end
	end
	return files
end

return M
