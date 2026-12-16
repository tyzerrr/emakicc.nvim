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

local function system(args)
	local r = vim.system(args, { text = true }):wait()
	return { code = r.code, stdout = r.stdout or "" }
end

-- ペインの PTY に画素数が入っていない tmux 環境向けのフォールバック
function M.tmux_cell_size(run)
	run = run or system
	local r = run({ "tmux", "display-message", "-p", "#{client_cell_width} #{client_cell_height}" })
	if r.code ~= 0 then
		return nil
	end
	local w, h = vim.trim(r.stdout or ""):match("^(%d+)%s+(%d+)$")
	w, h = tonumber(w), tonumber(h)
	if w and h and w > 0 and h > 0 then
		return { width = w, height = h }
	end
	return nil
end

function M.cell_size()
	for _ = 1, 2 do
		device = device or (read_winsize("/dev/tty") and "/dev/tty") or ui_device()
		local size = device and read_winsize(device)
		local cell = size and M.cell_from_winsize(size)
		if cell then
			return cell
		end
		-- 覚えていた端末が開けなくなっていたら(別の端末からつなぎ直したなど)、調べ直す
		device = nil
	end
	if M.in_tmux() then
		return M.tmux_cell_size()
	end
	return nil
end

-- tmux は知らない命令(画像の命令など)を外の端末へ渡さずに捨てる。DCS passthrough で包んだものだけを、中身として素通しする。
function M.wrap(data, in_tmux)
	if not in_tmux then
		return data
	end
	return "\27Ptmux;" .. data:gsub("\27", "\27\27") .. "\27\\"
end

function M.in_tmux()
	return (vim.env.TMUX or "") ~= ""
end

-- 素通しは tmux の allow-passthrough が許すときだけ働く。on では、同じセッション内の別ウィンドウを見ている間のコマが捨てられ、
-- 戻ったときに古い画面のまま止まる。all なら同じセッションにアタッチしている間は裏ウィンドウからも届く
-- (別セッションへ切り替えている間はクライアントが外れるため tmux が捨てるので、復帰時に再送する)。
-- 変えるのはこのペインだけで、他のペインやセッションには触れない。
-- run は tmux を呼ぶ関数(テストでは代役に差し替える)。
function M.ensure_passthrough(pane, run)
	run = run or system
	local current = run({ "tmux", "show-options", "-Apv", "-t", pane, "allow-passthrough" })
	if current.code == 0 and vim.trim(current.stdout) == "all" then
		return true
	end
	if run({ "tmux", "set-option", "-p", "-t", pane, "allow-passthrough", "all" }).code == 0 then
		return true
	end
	return false, "tmux の allow-passthrough を有効にできません。tmux 3.3 以上が必要です。"
end

local function parse_session_attached(code, stdout)
	if code ~= 0 then
		return nil
	end
	local n = tonumber(vim.trim(stdout or ""))
	if n == nil then
		return nil
	end
	return n > 0
end

local function session_attached_args(pane)
	local args = { "tmux", "display-message", "-p" }
	if pane and pane ~= "" then
		vim.list_extend(args, { "-t", pane })
	end
	table.insert(args, "#{session_attached}")
	return args
end

-- このペインが属する tmux セッションにクライアントがアタッチされているか(別セッションへ切り替え中は false)
function M.tmux_session_attached(pane, run)
	run = run or system
	local r = run(session_attached_args(pane))
	return parse_session_attached(r.code, r.stdout)
end

function M.tmux_session_attached_async(pane, cb)
	vim.system(session_attached_args(pane), { text = true }, function(r)
		cb(parse_session_attached(r.code, r.stdout))
	end)
end

function M.write(data)
	vim.api.nvim_ui_send(M.wrap(data, M.in_tmux()))
end

return M
