-- 端末そのものとのやり取り(画素数の取得と、命令の書き込み)。
local M = {}

local ffi = require("ffi")
ffi.cdef([[
	typedef struct { unsigned short row, col, xpixel, ypixel; } emakicc_winsize;
	int ioctl(int, unsigned long, ...);
	int open(const char *, int, ...);
	int close(int);
]])

local TIOCGWINSZ = vim.fn.has("mac") == 1 and 0x40087468 or 0x5413

-- ps が表示する端末の名前(ttys003 や pts/3)を、開けるデバイスの場所にする。端末を持たないプロセスは ?? や ? と表示される。
function M.device_path(name)
	name = vim.trim(name or "")
	if name == "" or name:match("^%?+$") then
		return nil
	end
	return "/dev/" .. name
end

function M.cell_from_winsize(size)
	if size.col == 0 or size.row == 0 or size.xpixel == 0 or size.ypixel == 0 then
		return nil
	end
	return { width = size.xpixel / size.col, height = size.ypixel / size.row }
end

local function read_winsize(path)
	local fd = ffi.C.open(path, 0)
	if fd < 0 then
		return nil
	end
	local size = ffi.new("emakicc_winsize")
	local ok = ffi.C.ioctl(fd, TIOCGWINSZ, size) == 0
	ffi.C.close(fd)
	return ok and { row = size.row, col = size.col, xpixel = size.xpixel, ypixel = size.ypixel } or nil
end

-- Neovim本体(nvim --embed)は制御端末を持たないので、/dev/tty は開けない。
-- 画面を描いているのは親プロセスなので、その端末を調べて直接開く。
local function ui_device()
	local out = vim.fn.system({ "ps", "-o", "tty=", "-p", tostring(vim.uv.os_getppid()) })
	return vim.v.shell_error == 0 and M.device_path(out) or nil
end

-- 調べるのに外部コマンドを呼ぶので、一度分かった場所は覚えておく
local device

function M.cell_size()
	for _ = 1, 2 do
		device = device or (read_winsize("/dev/tty") and "/dev/tty") or ui_device()
		local size = device and read_winsize(device)
		if size then
			return M.cell_from_winsize(size)
		end
		-- 覚えていた端末が開けなくなっていたら(別の端末からつなぎ直したなど)、調べ直す
		device = nil
	end
	return nil
end

function M.write(data)
	vim.api.nvim_ui_send(data)
end

return M
