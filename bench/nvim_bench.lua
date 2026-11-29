-- Ghosttyの中の本物のNeovimで、分割ウィンドウに出したときの数字を測る。
-- 使い方: nvim -u bench/nvim_init.lua <ファイル> "+luafile bench/nvim_bench.lua"  (結果の出力先は環境変数 EMAKICC_OUT)
local emakicc = require("emakicc")
local out_path = vim.env.EMAKICC_OUT or "bench/results/nvim.json"

local function stats(xs)
	if #xs == 0 then
		return { n = 0 }
	end
	table.sort(xs)
	local function q(p)
		return tonumber(string.format("%.2f", xs[math.min(#xs, math.floor(p * #xs) + 1)]))
	end
	return { n = #xs, p50 = q(0.5), p95 = q(0.95), max = q(1) }
end

local co
local function sleep(ms)
	vim.defer_fn(function()
		coroutine.resume(co)
	end, ms)
	coroutine.yield()
end

-- メインループがどれだけ待たされたかを測る。キー入力もこのループで処理されるので、これが入力の遅れの上限になる。
local function loop_lag(duration_ms)
	local lags, last = {}, vim.uv.hrtime()
	local timer = vim.uv.new_timer()
	timer:start(4, 4, function()
		local now = vim.uv.hrtime()
		table.insert(lags, math.max(0, (now - last) / 1e6 - 4))
		last = now
	end)
	sleep(duration_ms)
	timer:stop()
	timer:close()
	return stats(lags)
end

local function chrome_cpu()
	local lines = vim.fn.systemlist("ps -A -o %cpu=,command= | grep emakicc-chrome | grep -v grep")
	local total = 0
	for _, line in ipairs(lines) do
		total = total + (tonumber(line:match("^%s*([%d%.]+)")) or 0)
	end
	return total
end

local function run()
	local result = {}
	local editor = vim.api.nvim_get_current_win()
	result.loopLagBaselineMs = loop_lag(1000)

	emakicc.open({
		url = "file://" .. vim.fn.getcwd() .. "/bench/page/index.html",
		chat = false,
		cell_scale = tonumber(vim.env.EMAKICC_CELL_SCALE),
	})
	while not emakicc.stats().ready do
		sleep(50)
	end
	sleep(800)
	result.frame = emakicc.stats().frame
	result.megapixels = result.frame.width * result.frame.height * result.frame.dpr ^ 2 / 1e6

	-- 1) 1回のスクロール操作から、端末へ表示の命令を書くまで
	emakicc.reset_stats()
	local dir = 1
	for i = 1, 120 do
		if i % 30 == 0 then
			dir = -dir
		end
		emakicc.scroll(57 * dir)
		sleep(25 + (i % 5) * 7)
	end
	sleep(200)
	result.scrollStepMs = stats(emakicc.stats().latencies)

	-- 2) キー押しっぱなし相当(16msごと)で、1秒あたり何コマ表示できるか
	emakicc.reset_stats()
	local t0 = vim.uv.hrtime()
	while (vim.uv.hrtime() - t0) / 1e6 < 3000 do
		emakicc.scroll(24)
		sleep(16)
	end
	local seconds = (vim.uv.hrtime() - t0) / 1e9
	result.continuousScroll = {
		fps = tonumber(string.format("%.1f", emakicc.stats().frames / seconds)),
		latencyMs = stats(emakicc.stats().latencies),
	}

	-- 3) 応答が流れている間、左のエディタ側のループがどれだけ待たされるか
	vim.api.nvim_set_current_win(editor)
	sleep(300)
	emakicc.reset_stats()
	local done = false
	local s0 = vim.uv.hrtime()
	emakicc.eval("emakicc.stream(120, 0)", function()
		done = true
	end)
	local lags = {}
	while not done do
		local lag = loop_lag(250)
		table.insert(lags, lag.max)
		table.insert(lags, lag.p95)
	end
	local stream_seconds = (vim.uv.hrtime() - s0) / 1e9
	result.streaming = {
		seconds = tonumber(string.format("%.1f", stream_seconds)),
		fps = tonumber(string.format("%.1f", emakicc.stats().frames / stream_seconds)),
		loopLagMaxMs = stats(lags).max,
	}

	-- 4) 何も変わらないとき
	sleep(1000)
	emakicc.reset_stats()
	local cpu = {}
	for _ = 1, 4 do
		sleep(500)
		table.insert(cpu, chrome_cpu())
	end
	result.idle = { framesIn2s = emakicc.stats().frames, chromeCpuPercent = stats(cpu).p50 }
	result.unconsumedFiles = emakicc.stats().unconsumed

	vim.fn.mkdir(vim.fn.fnamemodify(out_path, ":h"), "p")
	vim.fn.writefile({ vim.json.encode(result) }, out_path)
	emakicc.close()
	sleep(300)
	vim.cmd("qa!")
end

co = coroutine.create(function()
	local ok, err = xpcall(run, debug.traceback)
	if not ok then
		vim.fn.writefile({ vim.json.encode({ error = err }) }, out_path)
		vim.cmd("qa!")
	end
end)
vim.schedule(function()
	coroutine.resume(co)
end)
