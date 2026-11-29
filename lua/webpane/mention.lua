-- 選択範囲やファイルを、Claude Codeが理解する @メンション の文字列にする。純粋なロジックだけを置く。
local M = {}

function M.format(file, start_line, end_line)
	local range = ""
	if start_line then
		range = start_line == end_line and ("#L" .. start_line) or string.format("#L%d-%d", start_line, end_line)
	end
	local path = vim.fn.fnamemodify(file, ":.")
	-- ディレクトリを示す末尾の/はfnamemodifyで落ちるが、Claudeの解釈に必要なので残す
	if vim.endswith(file, "/") and not vim.endswith(path, "/") then
		path = path .. "/"
	end
	return "@" .. path .. range .. " "
end

-- 入力欄の行(lines)の末尾にメンションを足した結果を返す
function M.append(lines, text)
	local result = vim.deepcopy(lines)
	local last = result[#result] or ""
	if last ~= "" and not last:match("%s$") then
		last = last .. " "
	end
	result[math.max(#result, 1)] = last .. text
	return result
end

return M
