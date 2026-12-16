-- ウィンドウのマス数から、Chromiumに描かせる大きさと文字の拡大率を決める。
local M = {}

-- 等倍(dpr=1)での基準の1マス画素数。端末の文字サイズ(<Cmd+> / <Cmd->)が変わると、
-- dpr あたりの1マス画素数がこの基準から変化するので、その比を会話画面の文字倍率にする。
M.BASE_CELL = { width = 8, height = 17 }

function M.frame(opts)
	local out = {
		cols = opts.cols,
		rows = opts.rows,
		width = math.floor(opts.cols * opts.cell_width / opts.dpr),
		height = math.floor(opts.rows * opts.cell_height / opts.dpr),
		dpr = opts.dpr,
	}
	if opts.zoom ~= nil then
		out.zoom = opts.zoom
	end
	return out
end

-- 端末は画面の倍率を教えてくれないので、等倍なら8px前後になるマスの幅から推し量る。
function M.guess_dpr(cell_width)
	return cell_width >= 13 and 2 or 1
end

-- <Cmd-> で文字を小さくして cell_width < 13 になっても Retina(dpr=2)が等倍(1)へ誤判定されないようにし、
-- 逆に等倍モニターで <Cmd+> で文字を大きくしても Retina(2)へ誤判定されないようにする。
-- 別モニターへウィンドウを移したとき(マス数がほぼ変わらず、端末全体の画素数と1マスの画素数が同時に約2倍/半分になるとき)だけ dpr を切り替える。
function M.resolve_dpr(cell, prev, total_cols)
	if not prev or not prev.dpr or not prev.cell or not prev.cols or prev.cols <= 0 or not total_cols or total_cols <= 0 then
		return M.guess_dpr(cell.width)
	end
	local cols_diff = math.abs(total_cols - prev.cols) / prev.cols
	local cell_ratio = cell.width / prev.cell.width
	local prev_xpixel = prev.cols * prev.cell.width
	local curr_xpixel = total_cols * cell.width
	local xpixel_ratio = prev_xpixel > 0 and (curr_xpixel / prev_xpixel) or 1
	if cols_diff < 0.25 then
		if cell_ratio >= 1.65 and xpixel_ratio >= 1.65 then
			return 2
		elseif cell_ratio <= 0.60 and xpixel_ratio <= 0.60 then
			return 1
		end
	end
	return prev.dpr
end

-- 端末の論理1マスサイズ(cell / dpr)から、会話画面の文字の拡大率を求める。
function M.font_scale(cell, dpr, user_scale)
	dpr = (dpr and dpr > 0) and dpr or 1
	local w_ratio = (cell.width / dpr) / M.BASE_CELL.width
	local h_ratio = (cell.height / dpr) / M.BASE_CELL.height
	local raw = ((w_ratio + h_ratio) / 2) * (user_scale or 1)
	local clamped = math.max(0.5, math.min(4.0, raw))
	return math.floor(clamped * 1000 + 0.5) / 1000
end

-- 画面上のマウス位置(マス単位)を、ウィンドウに貼った画像の画素での位置に直す。
-- 端末はマスより細かい位置を教えてくれないので、マスの中心を指しているものとして扱う。
function M.pointer(mouse, win, cell)
	local col = mouse.screencol - win.col
	local row = mouse.screenrow - win.row
	local inside = col >= 0 and col < win.cols and row >= 0 and row < win.rows
	col = math.min(win.cols - 1, math.max(0, col))
	row = math.min(win.rows - 1, math.max(0, row))
	return { x = (col + 0.5) * cell.width, y = (row + 0.5) * cell.height, inside = inside }
end

return M
