-- 入力欄で上下の矢印キーでたどる、過去の質問。Neovim の画面に依存しない純粋なロジックだけを置く。
-- 記録は Claude Code の ~/.claude/history.jsonl と同じ形(1行に { display, project, timestamp })。
local M = {}

-- Claude Code は貼り付けた長い文章を、質問の中では "[Pasted text #1 +10 lines]" という印にして記録し、中身は別に持つ
local function expand_pastes(text, pasted, read_paste)
	if type(pasted) ~= "table" or vim.tbl_isempty(pasted) then
		return text
	end
	return (text:gsub("%[Pasted text #(%d+)[^%]]*%]", function(id)
		local paste = pasted[id]
		if type(paste) ~= "table" then
			return nil
		end
		if type(paste.content) == "string" then
			return paste.content
		end
		if type(paste.contentHash) == "string" and read_paste then
			return read_paste(paste.contentHash)
		end
	end))
end

-- lines: 記録の各行。project の質問だけを、記録の順に { text, time } で返す。
-- read_paste(hash): 別のファイルに置かれた貼り付けの中身(見つからなければ nil)
function M.parse(lines, project, read_paste)
	local entries = {}
	for _, l in ipairs(lines) do
		local ok, e = pcall(vim.json.decode, l)
		if ok and type(e) == "table" and e.project == project and type(e.display) == "string" and e.display ~= "" then
			local text = expand_pastes(e.display, e.pastedContents, read_paste)
			table.insert(entries, { text = text, time = tonumber(e.timestamp) or 0 })
		end
	end
	return entries
end

-- いくつかの記録を時刻の順に並べ、続けて同じ質問をしたところは1つにまとめて、新しいものから limit 件を残す
function M.merge(lists, limit)
	local all = {}
	for _, list in ipairs(lists) do
		for _, e in ipairs(list) do
			-- 同じ時刻のものは、元の並びを保つ(table.sort は安定ではない)
			table.insert(all, { text = e.text, time = e.time, order = #all })
		end
	end
	table.sort(all, function(a, b)
		if a.time ~= b.time then
			return a.time < b.time
		end
		return a.order < b.order
	end)
	local out = {}
	for _, e in ipairs(all) do
		if not (out[#out] and out[#out].text == e.text) then
			table.insert(out, { text = e.text, time = e.time })
		end
	end
	while #out > limit do
		table.remove(out, 1)
	end
	return out
end

function M.encode(project, text, time)
	return vim.json.encode({ display = text, project = project, timestamp = time })
end

-- ---- たどる ----
-- index: いま見せている質問の位置(たどっていなければ nil)。draft: たどり始める前に打っていた文。
function M.walker(entries)
	return { entries = entries, index = nil, draft = nil }
end

function M.reset(w)
	w.index, w.draft = nil, nil
end

-- current: いま入力欄にある文(たどり始めるときに、戻ってこられるよう覚えておく)
function M.older(w, current)
	if w.index == nil then
		if #w.entries == 0 then
			return nil
		end
		w.draft = current
		w.index = #w.entries
	elseif w.index > 1 then
		w.index = w.index - 1
	else
		return nil
	end
	return w.entries[w.index].text
end

function M.newer(w)
	if w.index == nil then
		return nil
	end
	if w.index < #w.entries then
		w.index = w.index + 1
		return w.entries[w.index].text
	end
	local draft = w.draft
	M.reset(w)
	return draft
end

function M.add(w, text, time)
	local last = w.entries[#w.entries]
	if not (last and last.text == text) then
		table.insert(w.entries, { text = text, time = time })
	end
	M.reset(w)
end

return M
