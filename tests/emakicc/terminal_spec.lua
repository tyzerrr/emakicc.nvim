local terminal = require("emakicc.terminal")

describe("terminal.device_path", function()
	it("ps が返す端末の名前を、開けるデバイスの場所に直す", function()
		assert.are.equal("/dev/ttys003", terminal.device_path("ttys003"))
		assert.are.equal("/dev/pts/3", terminal.device_path("pts/3"))
		assert.are.equal("/dev/ttys012", terminal.device_path("  ttys012\n"))
	end)

	it("端末を持たないプロセス(?? や ? と表示される)なら nil を返す", function()
		assert.is_nil(terminal.device_path("??"))
		assert.is_nil(terminal.device_path("?"))
		assert.is_nil(terminal.device_path(""))
		assert.is_nil(terminal.device_path(nil))
	end)
end)

describe("terminal.cell_from_winsize", function()
	it("端末全体の画素数をマス数で割って、1マスの画素数を求める", function()
		assert.are.same({ width = 16, height = 34 }, terminal.cell_from_winsize({ col = 160, row = 48, xpixel = 2560, ypixel = 1632 }))
	end)

	it("画素数を教えない端末(0が返る)では nil を返す", function()
		assert.is_nil(terminal.cell_from_winsize({ col = 160, row = 48, xpixel = 0, ypixel = 0 }))
		assert.is_nil(terminal.cell_from_winsize({ col = 0, row = 0, xpixel = 0, ypixel = 0 }))
	end)
end)

describe("terminal.wrap", function()
	local apc = "\27_Ga=T,i=1;cGF0aA==\27\\"

	it("tmux の外では、命令をそのまま返す", function()
		assert.are.equal(apc, terminal.wrap(apc, false))
	end)

	it("tmux の中では、端末へ素通しさせる形(DCS passthrough)で包み、中の ESC を二重にする", function()
		assert.are.equal("\27Ptmux;\27\27_Ga=T,i=1;cGF0aA==\27\27\\\27\\", terminal.wrap(apc, true))
	end)
end)

describe("terminal.ensure_passthrough", function()
	-- tmux コマンドの代役。呼ばれた引数を記録し、決めた結果を返す。
	local function fake_tmux(results)
		local calls = {}
		local run = function(args)
			table.insert(calls, args)
			local r = results[#calls] or { code = 0, stdout = "" }
			return r
		end
		return run, calls
	end

	it("このペインで既に all なら、何も変えない", function()
		local run, calls = fake_tmux({ { code = 0, stdout = "all\n" } })
		assert.are.same({ true }, { terminal.ensure_passthrough("%3", run) })
		assert.are.same({ { "tmux", "show-options", "-Apv", "-t", "%3", "allow-passthrough" } }, calls)
	end)

	it("off や on なら、このペインだけを all にする(隠れている間のコマも端末へ届ける)", function()
		for _, current in ipairs({ "off", "on" }) do
			local run, calls = fake_tmux({ { code = 0, stdout = current .. "\n" }, { code = 0, stdout = "" } })
			assert.are.same({ true }, { terminal.ensure_passthrough("%3", run) })
			assert.are.same({ "tmux", "set-option", "-p", "-t", "%3", "allow-passthrough", "all" }, calls[2])
		end
	end)

	it("設定できない(allow-passthrough の無い古い tmux)なら、理由を返す", function()
		local run = fake_tmux({ { code = 1, stdout = "" }, { code = 1, stdout = "" } })
		local ok, err = terminal.ensure_passthrough("%3", run)
		assert.is_false(ok)
		assert.matches("tmux 3.3", err)
	end)

	it("tmux_cell_size はクライアントの1マス画素数を返す", function()
		local run = fake_tmux({ { code = 0, stdout = "20 42\n" } })
		assert.are.same({ width = 20, height = 42 }, terminal.tmux_cell_size(run))

		local zero = fake_tmux({ { code = 0, stdout = "0 0\n" } })
		assert.is_nil(terminal.tmux_cell_size(zero))
	end)

	it("tmux_session_attached はセッションのアタッチ状態(1以上ならtrue、0ならfalse)を返す", function()
		local attached, calls = fake_tmux({ { code = 0, stdout = "1\n" } })
		assert.is_true(terminal.tmux_session_attached("%3", attached))
		assert.are.same({ { "tmux", "display-message", "-p", "-t", "%3", "#{session_attached}" } }, calls)

		local detached = fake_tmux({ { code = 0, stdout = "0\n" } })
		assert.is_false(terminal.tmux_session_attached("%3", detached))

		local failed = fake_tmux({ { code = 1, stdout = "" } })
		assert.is_nil(terminal.tmux_session_attached("%3", failed))
	end)
end)
