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

return M
