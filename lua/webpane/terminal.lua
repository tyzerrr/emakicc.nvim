-- 端末そのものとのやり取り(画素数の取得と、命令の書き込み)。
local M = {}

local ffi = require("ffi")
ffi.cdef([[
	typedef struct { unsigned short row, col, xpixel, ypixel; } webpane_winsize;
	int ioctl(int, unsigned long, ...);
	int open(const char *, int, ...);
	int close(int);
]])

local TIOCGWINSZ = vim.fn.has("mac") == 1 and 0x40087468 or 0x5413

-- Neovim本体は画面を描くプロセスと分かれていて標準入出力が端末とは限らないため、制御端末を直接開く。
function M.cell_size()
	local fd = ffi.C.open("/dev/tty", 0)
	if fd < 0 then
		return nil
	end
	local size = ffi.new("webpane_winsize")
	local ok = ffi.C.ioctl(fd, TIOCGWINSZ, size) == 0
	ffi.C.close(fd)
	if not ok or size.col == 0 or size.xpixel == 0 then
		return nil
	end
	return { width = size.xpixel / size.col, height = size.ypixel / size.row }
end

function M.write(data)
	vim.api.nvim_ui_send(data)
end

return M
