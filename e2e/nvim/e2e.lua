-- 擬似端末の中の Neovim で動かす、e2eテスト用の小さな枠組み。
-- テストは1つのコルーチンの中で順に実行し、待つ処理(sleep / wait)の間は Neovim に制御を返す。
-- そうしないと、キー入力の処理・画面の描画・ホストからの知らせの受け取りが進まない。
local M = { notifications = {} }

local dir = vim.env.EMAKICC_E2E_DIR
local filter = vim.env.EMAKICC_E2E_FILTER or ""
-- "2/3" なら、3組に分けたうちの2組目のテストだけを実行する(ランナーが、テストの多いspecを分けて同時に走らせる)
local shard, shards = (vim.env.EMAKICC_E2E_SHARD or "1/1"):match("^(%d+)/(%d+)$")
shard, shards = tonumber(shard) or 1, tonumber(shards) or 1
local tests, scopes, exit_hooks = {}, {}, {}
local results = { tests = {}, current = vim.NIL, done = false }
local co
local resized = false

local function write_results()
	local path = dir .. "/results.json"
	vim.fn.writefile({ vim.json.encode(results) }, path .. ".tmp")
	vim.uv.fs_rename(path .. ".tmp", path)
end

local function read_json_lines(path)
	local out = {}
	if vim.uv.fs_stat(path) then
		for _, line in ipairs(vim.fn.readfile(path)) do
			local ok, value = pcall(vim.json.decode, line)
			if ok then
				table.insert(out, value)
			end
		end
	end
	return out
end

-- ---- テストの登録 ----
function M.describe(name, fn)
	table.insert(scopes, { name = name, before = {}, after = {} })
	fn()
	table.remove(scopes)
end

function M.before_each(fn)
	table.insert(scopes[#scopes].before, fn)
end

function M.after_each(fn)
	table.insert(scopes[#scopes].after, fn)
end

function M.it(name, fn)
	local names, before, after = {}, {}, {}
	for _, scope in ipairs(scopes) do
		table.insert(names, scope.name)
		vim.list_extend(before, scope.before)
		for _, hook in ipairs(scope.after) do
			table.insert(after, 1, hook)
		end
	end
	table.insert(names, name)
	table.insert(tests, { name = table.concat(names, " > "), fn = fn, before = before, after = after })
end

-- すべてのテストが終わった後、Neovim を終了する直前に実行する(開いたまま終了したときの後片付けを確かめるため)
function M.at_exit(fn)
	table.insert(exit_hooks, fn)
end

-- ---- 待つ ----
function M.sleep(ms)
	vim.defer_fn(function()
		coroutine.resume(co)
	end, ms)
	coroutine.yield()
end

-- fn が真の値を返すまで待って、その値を返す
function M.wait(fn, label, timeout)
	local deadline = vim.uv.now() + (timeout or 8000)
	local last
	while true do
		local ok, value = pcall(fn)
		last = value
		if ok and value then
			return value
		end
		if vim.uv.now() > deadline then
			error(string.format("待ち時間切れ: %s\n最後の値: %s", label, vim.inspect(last)), 2)
		end
		M.sleep(20)
	end
end

-- ---- 確かめる ----
function M.eq(expected, actual, label)
	if not vim.deep_equal(expected, actual) then
		error(string.format("%s\n期待: %s\n実際: %s", label or "値が違います", vim.inspect(expected), vim.inspect(actual)), 2)
	end
end

function M.ok(value, label)
	if not value then
		error((label or "真であるはずの値が偽でした") .. "\n実際: " .. vim.inspect(value), 2)
	end
end

function M.contains(haystack, needle, label)
	if type(haystack) ~= "string" or not haystack:find(needle, 1, true) then
		error(string.format("%s\n含まれるはず: %s\n実際: %s", label or "文字列が含まれていません", vim.inspect(needle), vim.inspect(haystack)), 2)
	end
end

function M.near(expected, actual, tolerance, label)
	if type(actual) ~= "number" or math.abs(expected - actual) > tolerance then
		error(string.format("%s\n期待: %s ± %s\n実際: %s", label or "値が離れています", expected, tolerance, vim.inspect(actual)), 2)
	end
end

-- ---- 操作する ----
local emakicc = require("emakicc")

-- キーを本物の入力として送る(マッピングも通る)
function M.keys(keys, settle)
	vim.api.nvim_input(keys)
	M.sleep(settle or 80)
end

-- 端末から届くバイト列をそのまま送る。Ctrl-C のように、API 経由(nvim_input)だと本物と違う扱いになるキーに使う。
function M.raw(bytes, settle)
	M.write(bytes)
	M.sleep(settle or 120)
end

-- ランナー(端末の代役)への頼み
local ctl_sent = 0
function M.ctl(command)
	local f = assert(io.open(dir .. "/ctl.jsonl", "a"))
	f:write(vim.json.encode(command) .. "\n")
	f:close()
	ctl_sent = ctl_sent + 1
end

-- 端末からの入力としてバイト列を送り、Neovim に渡るまで待つ。
-- ランナーは頼みをまとめて読むので、渡る前に次を頼むと、続けて送ったはずの入力が一度に届く。マウスの位置は
-- 最後に届いたものしか読めないため、押す・動かす・離すが一度に届くと、押した位置が動かした後の位置になってしまう。
function M.write(bytes)
	M.ctl({ op = "write", data = vim.base64.encode(bytes) })
	local sent = ctl_sent
	M.wait(function()
		local ok, lines = pcall(vim.fn.readfile, dir .. "/ctl.jsonl.done")
		return ok and (tonumber(lines[1]) or 0) >= sent
	end, "端末からの入力が Neovim に渡る")
end

-- 端末の大きさを変える。cell_w, cell_h は1マスの画素数。
function M.resize_terminal(cols, rows, cell_w, cell_h)
	resized = true
	M.ctl({ op = "resize", cols = cols, rows = rows, cell_w = cell_w, cell_h = cell_h })
	M.wait(function()
		local cell = require("emakicc.terminal").cell_size()
		return vim.o.columns == cols and vim.o.lines == rows and cell and cell.width == cell_w and cell.height == cell_h
	end, "端末の大きさの変更")
end

-- 端末が送ってくるのと同じ形(SGR)でマウスの操作を送る。row, col は画面上のマス(1始まり)。
-- button: 0=左 / 32=左を押したまま移動 / 64=ホイール上 / 65=ホイール下 / +16 でCtrl
function M.mouse(button, row, col, release)
	M.write(string.format("\27[<%d;%d;%d%s", button, col, row, release and "m" or "M"))
	M.sleep(80)
end

-- ---- 状態を見る ----
function M.stats()
	return emakicc.stats()
end

-- 会話画面(ページ)の中で式を評価して値を返す
function M.page(expr)
	local done, value = false, nil
	emakicc.eval(expr, function(v)
		done, value = true, v
	end)
	M.wait(function()
		return done
	end, "ページからの返事: " .. expr:sub(1, 80), 5000)
	if type(value) == "table" and type(value.error) == "string" then
		error("ページでの実行に失敗: " .. value.error .. "\n" .. expr, 2)
	end
	return value
end

-- 表示中の会話の中身を { cls = 種類, text = 文字 } の一覧で返す
function M.items()
	return M.page([[ [...document.querySelectorAll(".conv:not([hidden]) > .item")].map((el) => ({ cls: el.className, text: el.textContent.trim() })) ]])
end

function M.texts()
	return vim.tbl_map(function(item)
		return item.text
	end, M.items())
end

-- 端末(の代役)が受け取った画像の命令の一覧
function M.term()
	return read_json_lines(dir .. "/term.jsonl")
end

function M.term_stats()
	local ok, value = pcall(function()
		return vim.json.decode(table.concat(vim.fn.readfile(dir .. "/term-stats.json"), ""))
	end)
	return ok and value or { placeholders = 0, image_fg = 0, commands = 0 }
end

function M.claude_log()
	return read_json_lines(vim.env.FAKE_CLAUDE_LOG)
end

-- 会話画面・入力欄・それ以外(エディタ)のウィンドウ
function M.wins()
	local out = { editors = {} }
	for _, win in ipairs(vim.api.nvim_tabpage_list_wins(0)) do
		local ft = vim.bo[vim.api.nvim_win_get_buf(win)].filetype
		if ft == "emakicc" then
			out.pane = win
		elseif ft == "emakicc-input" then
			out.input = win
		elseif ft == "emakicc-status" then
			out.status = win
		else
			table.insert(out.editors, win)
		end
	end
	return out
end

function M.winbar()
	local wins = M.wins()
	return wins.input and vim.wo[wins.input].winbar or nil
end

-- 入力欄の上の行に実際に描かれる文字と、文字ごとの色の名前(書式の %#...# を解いた後のもの)
function M.winbar_rendered()
	local wins = M.wins()
	if not (wins.input and vim.wo[wins.input].winbar ~= "") then
		return { text = "", groups = {} }
	end
	local r = vim.api.nvim_eval_statusline(vim.wo[wins.input].winbar, { winid = wins.input, use_winbar = true, highlights = true })
	return { text = r.str, groups = r.highlights }
end

-- 描かれた文字のうち、text の部分に当たっている色の名前
function M.winbar_group(text)
	local r = M.winbar_rendered()
	local at = r.text:find(text, 1, true)
	if not at then
		return nil
	end
	local group
	for _, h in ipairs(r.groups) do
		if h.start <= at - 1 then
			group = h.group
		end
	end
	return group
end

local function record_pids()
	local f = assert(io.open(dir .. "/pids.txt", "a"))
	for _, pid in ipairs(vim.api.nvim_get_proc_children(vim.fn.getpid())) do
		f:write(pid .. "\n")
	end
	f:close()
end

-- Neovim が起動した子プロセス(ホスト)のうち、今も動いているもの
function M.host_pids()
	return vim.api.nvim_get_proc_children(vim.fn.getpid())
end

-- ---- よく使う手順 ----
-- 会話画面を開いて、ホストの準備ができるまで待つ
function M.open(opts)
	emakicc.open(opts)
	M.wait(function()
		local s = emakicc.stats()
		return s and s.ready
	end, "会話画面の準備", 20000)
	record_pids()
	-- 最初のコマが端末に届くまで待つ
	M.wait(function()
		return emakicc.stats().frames > 0
	end, "最初のコマ")
	if (opts or {}).chat ~= false then
		M.wait(function()
			return vim.api.nvim_get_mode().mode == "i"
		end, "入力欄で打ち始められる状態")
	end
end

-- ノーマルモードに戻り、切り替えが済むまで待つ
function M.normal()
	vim.api.nvim_input("<C-\\><C-n>")
	-- 送ったキーが処理されるのを待つ(処理される前に先へ進むと、後から効いて次の操作を取り消してしまう)
	M.sleep(40)
	M.wait(function()
		return vim.api.nvim_get_mode().mode == "n"
	end, "ノーマルモードへ戻る")
end

-- 応答とページへの反映が終わるまで待つ
function M.idle()
	M.wait(function()
		return emakicc.stats().busy == false
	end, "応答の完了", 15000)
	M.wait(function()
		return M.page([[!document.body.classList.contains("busy") && document.querySelectorAll(".diagram.pending").length === 0]])
	end, "ページへの反映")
end

-- 質問して、応答が終わるまで待つ
-- 質問して、応答が終わるまで待つ。
-- 待つのは「この質問の文が会話に現れた回数」が増えること。新しいタブを作った直後は、ページがまだ前のタブを
-- 表示していることがあるので、発言の件数で数えると前のタブの件数を基準にしてしまい、いつまでも追い越せない。
function M.ask(text)
	local function asked()
		return #vim.tbl_filter(function(item)
			return item.cls:find("user", 1, true) ~= nil and item.text == text
		end, M.items())
	end
	local before = asked()
	emakicc.prompt(text)
	M.wait(function()
		return asked() > before
	end, "質問の表示: " .. text)
	M.idle()
end

-- 一覧から選ぶ画面(vim.ui.select)が出るまで待つ。一覧はホストから過去の会話を受け取ってから出るので、
-- 負荷が高いと遅れる。出る前に打った番号は、ふつうのキーとして扱われてしまう。
function M.wait_picker()
	return M.wait(function()
		local mode = vim.api.nvim_get_mode().mode:sub(1, 1)
		return mode == "c" or mode == "r"
	end, "一覧の表示", 20000)
end

-- ---- 知らせ(vim.notify)の記録 ----
vim.notify = function(msg, level)
	table.insert(M.notifications, { msg = tostring(msg), level = level or vim.log.levels.INFO, expected = false })
end

-- この知らせが出るまで待つ。待った知らせは「想定どおり」として扱い、テストの失敗にしない。
function M.notified(pattern, timeout)
	return M.wait(function()
		for _, n in ipairs(M.notifications) do
			if n.msg:find(pattern, 1, true) then
				n.expected = true
				return n
			end
		end
	end, "知らせ: " .. pattern, timeout or 5000)
end

-- ---- 実行 ----
local function reset()
	local was_open = emakicc.stats() ~= nil
	pcall(emakicc.close)
	-- モードの切り替えは、Neovim に制御を返してから効く。落ち着く前に次のテストが始まると、最初のキーが違うモードで解釈される。
	vim.api.nvim_input("<C-\\><C-n>")
	-- 送ったキーが処理されるのを待つ(処理される前に先へ進むと、後から効いて次の操作を取り消してしまう)
	M.sleep(40)
	M.wait(function()
		return vim.api.nvim_get_mode().mode == "n"
	end, "ノーマルモードへ戻る")
	-- 端末の記録は少し遅れて書かれる。閉じたときの「画像を消す」命令が記録されるまで待たないと、
	-- 次のテストが、このテストの画像や命令を自分のものとして数えてしまう。
	if was_open then
		M.wait(function()
			local term = M.term()
			return #term > 0 and term[#term].a == "d"
		end, "端末が画像を消す命令を受け取る")
	end
	vim.cmd("silent! tabonly")
	vim.cmd("silent! only")
	vim.cmd("silent! %bwipeout!")
	vim.cmd("silent! edit sample.lua")
	vim.cmd("silent! colorscheme default")
	vim.o.background = "dark"
	emakicc.setup({ claude_cmd = vim.env.EMAKICC_E2E_ROOT .. "/e2e/fake-claude.ts", width_percentage = 0.45, pinch_cmd = { "cat" } })
	if resized then
		resized = false
		M.resize_terminal(160, 48, 8, 17)
	end
	M.notifications = {}
	vim.v.errmsg = ""
end

local function short(err)
	local lines = vim.split(tostring(err), "\n", { plain = true })
	local kept = {}
	for i, line in ipairs(lines) do
		-- 枠組みの中の行は、原因を探す手がかりにならないので省く(1行目は失敗の内容なので必ず残す)
		if i == 1 or (not line:find("e2e/nvim/e2e.lua", 1, true) and not line:find("[C]:", 1, true) and not line:find("stack traceback", 1, true)) then
			table.insert(kept, line)
		end
		if #kept >= 14 then
			break
		end
	end
	return table.concat(kept, "\n")
end

local function run_one(test)
	results.current = test.name
	write_results()
	local started = vim.uv.now()
	local ok, err = xpcall(function()
		for _, hook in ipairs(test.before) do
			hook()
		end
		test.fn()
	end, debug.traceback)
	for _, hook in ipairs(test.after) do
		local hook_ok, hook_err = xpcall(hook, debug.traceback)
		if ok and not hook_ok then
			ok, err = false, hook_err
		end
	end
	-- テストが確かめていないエラーや警告が出ていたら、気付かないうちに壊れているということなので失敗にする
	if ok then
		local unexpected = {}
		for _, n in ipairs(M.notifications) do
			if n.level >= vim.log.levels.WARN and not n.expected then
				table.insert(unexpected, n.msg)
			end
		end
		if #unexpected > 0 then
			ok, err = false, "想定していない警告・エラーの知らせ:\n" .. table.concat(unexpected, "\n")
		elseif vim.v.errmsg ~= "" then
			ok, err = false, "想定していないエラーメッセージ: " .. vim.v.errmsg
		end
	end
	pcall(record_pids)
	if not ok then
		-- 失敗の原因を探す手がかりとして、そのときの状態を添える
		local stats = emakicc.stats()
		local notes = vim.tbl_map(function(n) return n.msg end, M.notifications)
		err = short(err) .. "\n[状態] " .. vim.inspect({
			mode = vim.api.nvim_get_mode(), filetype = vim.bo.filetype, notifications = notes, errmsg = vim.v.errmsg,
			stats = stats and { ready = stats.ready, busy = stats.busy, visible = stats.visible, frames = stats.frames, active_tab = stats.active_tab, tabs = #stats.tabs } or "閉じている",
			host = M.host_pids(),
		}, { newline = " ", indent = "" })
	end
	table.insert(results.tests, { name = test.name, index = test.index, ok = ok, err = ok and vim.NIL or err, ms = vim.uv.now() - started })
	write_results()
	local reset_ok, reset_err = xpcall(reset, debug.traceback)
	if not reset_ok then
		table.insert(results.tests, { name = test.name .. " (後始末)", index = test.index, ok = false, err = short(reset_err) })
	end
end

-- テストとしてではなく、同じ仕組み(待つ間は Neovim に制御を返す)で一連の操作を実行する。デモ動画の撮影で使う。
function M.start(fn)
	co = coroutine.create(function()
		local ok, err = xpcall(fn, debug.traceback)
		if not ok then
			vim.fn.writefile(vim.split(tostring(err), "\n"), dir .. "/error.txt")
			vim.cmd("qa!")
		end
	end)
	coroutine.resume(co)
end

function M.abort(message)
	table.insert(results.tests, { name = "(準備)", ok = false, err = message })
	results.done = true
	write_results()
	vim.cmd("qa!")
end

function M.run()
	co = coroutine.create(function()
		local ok, err = xpcall(function()
			reset()
			for index, test in ipairs(tests) do
				test.index = index
				if (index - 1) % shards == shard - 1 and (filter == "" or test.name:find(filter, 1, true)) then
					run_one(test)
				end
			end
		end, debug.traceback)
		if not ok then
			table.insert(results.tests, { name = "(枠組み)", ok = false, err = short(err) })
		end
		results.done = true
		results.current = vim.NIL
		write_results()
		-- ここから先は、Neovim が終了するときの後片付けを確かめるための操作。結果はランナーが終了後に調べる。
		for _, hook in ipairs(exit_hooks) do
			local hook_ok, hook_err = xpcall(hook, debug.traceback)
			if not hook_ok then
				table.insert(results.tests, { name = "(終了前の操作)", ok = false, err = short(hook_err) })
				write_results()
			end
		end
		pcall(record_pids)
		vim.cmd("qa!")
	end)
	coroutine.resume(co)
end

return M
