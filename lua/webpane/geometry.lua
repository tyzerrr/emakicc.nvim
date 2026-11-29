-- ウィンドウのマス数から、Chromiumに描かせる大きさを決める。
local M = {}

function M.frame(opts)
	return {
		cols = opts.cols,
		rows = opts.rows,
		width = math.floor(opts.cols * opts.cell_width / opts.dpr),
		height = math.floor(opts.rows * opts.cell_height / opts.dpr),
		dpr = opts.dpr,
	}
end

-- 端末は画面の倍率を教えてくれないので、等倍なら8px前後になるマスの幅から推し量る。
function M.guess_dpr(cell_width)
	return cell_width >= 13 and 2 or 1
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
