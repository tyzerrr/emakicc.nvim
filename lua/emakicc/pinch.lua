-- トラックパッドのピンチ(2本指でつまむ・広げる)を受け取る。
-- 端末はピンチを中のプログラムに渡さないので、macOS から直接受け取る補助プログラム(macos/pinch.swift)を動かす。
local M = {}

local root = vim.fn.fnamemodify(debug.getinfo(1, "S").source:sub(2), ":p:h:h:h")

-- 補助プログラムの出力の1行から、広げた量(つまむと負)を取り出す
function M.parse(line)
	return tonumber(line:match("^m (%S+)$"))
end

-- 広げた量 m は「今の大きさの (1 + m) 倍にする」という意味。ホイールでの拡大縮小と同じ経路で送れるよう、
-- ページが exp(-量) 倍として扱うホイールの量に直す。
function M.wheel_amount(m)
	return -math.log(1 + math.max(m, -0.5))
end

-- ピンチを受け取るか。受け取る手段があるのは macOS だけなので、設定しなければ macOS でだけ有効にする。
function M.enabled(opts, is_mac)
	if opts.pinch_zoom == nil then
		return is_mac
	end
	return opts.pinch_zoom == true
end

-- 補助プログラムを起動するコマンドを cb(コマンド, 使えない理由) に渡す。
-- 配っているのはソースだけなので、最初の1回(とソースが新しくなったとき)はここでコンパイルする。
function M.helper(opts, cb)
	if opts.pinch_cmd then
		return cb(opts.pinch_cmd)
	end
	local source = root .. "/macos/pinch.swift"
	local dir = vim.fn.stdpath("cache") .. "/emakicc"
	local bin = dir .. "/pinch"
	local built, written = vim.uv.fs_stat(bin), vim.uv.fs_stat(source)
	if built and written and built.mtime.sec >= written.mtime.sec then
		return cb({ bin })
	end
	if vim.fn.has("mac") ~= 1 or vim.fn.executable("swiftc") ~= 1 then
		return cb(nil, "ピンチでの拡大縮小には、macOS と Swift のコンパイラ(xcode-select --install)が必要です")
	end
	vim.fn.mkdir(dir, "p")
	-- 書きかけの実行ファイルを起動しないよう、別の名前で作ってから置き換える
	vim.system({ "swiftc", "-O", source, "-o", bin .. ".tmp" }, { text = true }, vim.schedule_wrap(function(result)
		if result.code == 0 and vim.uv.fs_rename(bin .. ".tmp", bin) then
			cb({ bin })
		else
			cb(nil, "ピンチを受け取る補助プログラムをコンパイルできませんでした:\n" .. vim.trim(result.stderr or ""))
		end
	end))
end

local job = nil
-- 止めた後に、前の起動の準備(コンパイル)が終わって動き出さないよう、起動のたびに数える
local generation = 0
-- 許可がない・コンパイルできないときに、ビューアを開くたびに同じ知らせを出さない。
-- 会話画面を開き直したら、もう一度試す(retry)。
local failed = false

local function fail(message)
	failed = true
	-- 既定で有効なので、使わない人には切り方も伝える
	vim.notify("emakicc: " .. message .. "\nピンチを使わないなら、設定に pinch_zoom = false を入れてください。", vim.log.levels.WARN)
end

function M.running()
	return job ~= nil
end

-- ピンチのたびに on_pinch(広げた量) を呼ぶ
function M.start(opts, on_pinch)
	if job or failed then
		return
	end
	generation = generation + 1
	local mine = generation
	M.helper(opts, function(cmd, reason)
		if mine ~= generation or job then
			return
		end
		if not cmd then
			return fail(reason)
		end
		local partial, started = "", nil
		started = vim.fn.jobstart(cmd, {
			-- 行の途中で区切って渡されることがあるので、末尾の欠片を次回に持ち越す
			on_stdout = function(_, data)
				data[1] = partial .. data[1]
				partial = table.remove(data)
				for _, line in ipairs(data) do
					local amount = M.parse(line)
					if amount and job == started then
						on_pinch(amount)
					end
				end
			end,
			on_exit = function(_, code)
				if job ~= started then
					return
				end
				job = nil
				if code == 2 then
					fail(
						"ピンチでの拡大縮小には、端末アプリに「入力監視」の許可が必要です"
							.. "(システム設定 > プライバシーとセキュリティ > 入力監視)。許可した後、端末を開き直してください。"
					)
				elseif code ~= 0 then
					fail("ピンチを受け取る補助プログラムが終了しました (code " .. tostring(code) .. ")")
				end
			end,
		})
		job = started > 0 and started or nil
	end)
end

function M.retry()
	failed = false
end

function M.stop()
	generation = generation + 1
	if job then
		local stopping = job
		job = nil
		vim.fn.jobstop(stopping)
	end
end

return M
