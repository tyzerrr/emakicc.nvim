local pinch = require("emakicc.pinch")

describe("pinch.parse", function()
	it("補助プログラムの出力から、拡大の量を取り出す", function()
		assert.are.equal(0.0125, pinch.parse("m 0.0125"))
		assert.are.equal(-0.03, pinch.parse("m -0.03"))
	end)

	it("量ではない行は使わない", function()
		assert.is_nil(pinch.parse("ready"))
		assert.is_nil(pinch.parse(""))
		assert.is_nil(pinch.parse("m abc"))
	end)
end)

describe("pinch.wheel_amount", function()
	-- ページは、ホイールの量 a を exp(-a) 倍の拡大として扱う(web/viewer.ts の wheelZoomFactor)
	it("広げた量 m を、(1 + m) 倍の拡大になるホイールの量に直す", function()
		assert.is_true(math.abs(math.exp(-pinch.wheel_amount(0.1)) - 1.1) < 1e-9)
		assert.is_true(math.abs(math.exp(-pinch.wheel_amount(-0.2)) - 0.8) < 1e-9)
		assert.are.equal(0, pinch.wheel_amount(0))
	end)

	it("一度に半分より小さくはしない(壊れた値で図を見失わない)", function()
		assert.is_true(math.abs(math.exp(-pinch.wheel_amount(-5)) - 0.5) < 1e-9)
	end)
end)

describe("pinch.enabled", function()
	it("macOS では、設定しなくても有効", function()
		assert.is_true(pinch.enabled({}, true))
	end)

	it("macOS 以外では、設定しなければ無効(受け取る手段がない)", function()
		assert.is_false(pinch.enabled({}, false))
	end)

	it("設定で切れる", function()
		assert.is_false(pinch.enabled({ pinch_zoom = false }, true))
	end)

	it("設定で有効にしていれば、macOS 以外でも試す(できない理由を知らせるため)", function()
		assert.is_true(pinch.enabled({ pinch_zoom = true }, false))
	end)
end)

describe("pinch.helper", function()
	it("補助プログラムを指定していれば、それをそのまま使う", function()
		local got
		pinch.helper({ pinch_cmd = { "my-pinch", "--flag" } }, function(cmd)
			got = cmd
		end)

		assert.are.same({ "my-pinch", "--flag" }, got)
	end)
end)
