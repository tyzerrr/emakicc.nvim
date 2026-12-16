local geometry = require("emakicc.geometry")

describe("geometry.frame", function()
	it("マス数とマスの画素数から、画像の画素数とページの表示領域を求める", function()
		local frame = geometry.frame({ cols = 56, rows = 58, cell_width = 8, cell_height = 17, dpr = 1 })

		assert.are.same({ cols = 56, rows = 58, width = 448, height = 986, dpr = 1 }, frame)
	end)

	it("Retinaでは表示領域を画素数の半分にして、同じ見た目の大きさを保つ", function()
		local frame = geometry.frame({ cols = 50, rows = 40, cell_width = 16, cell_height = 34, dpr = 2 })

		assert.are.same({ cols = 50, rows = 40, width = 400, height = 680, dpr = 2 }, frame)
	end)
end)

describe("geometry.guess_dpr", function()
	it("マスの幅が広ければRetinaとみなす", function()
		assert.are.equal(1, geometry.guess_dpr(8))
		assert.are.equal(2, geometry.guess_dpr(16))
	end)
end)

describe("geometry.resolve_dpr と geometry.font_scale", function()
	it("Retinaで <Cmd-> により文字が小さくなっても dpr=2 を維持し、文字倍率だけが縮小する", function()
		local prev = { dpr = 2, cell = { width = 16, height = 34 }, cols = 160 }
		local shrunk = { width = 11, height = 23 }
		-- 同じモニターでの文字縮小: マス数が増え(160 -> 232)、端末全体の画素数はほぼ不変
		local dpr = geometry.resolve_dpr(shrunk, prev, 232)
		assert.are.equal(2, dpr)
		assert.is_true(geometry.font_scale(shrunk, dpr) < 0.75)
	end)

	it("等倍モニターで <Cmd+> により文字が大きくなっても dpr=1 を維持し、文字倍率だけが拡大する", function()
		local prev = { dpr = 1, cell = { width = 8, height = 17 }, cols = 160 }
		local grown = { width = 14, height = 30 }
		local dpr = geometry.resolve_dpr(grown, prev, 91)
		assert.are.equal(1, dpr)
		assert.is_true(geometry.font_scale(grown, dpr) > 1.7)
	end)

	it("別モニターへ移動したとき(マス数がほぼ変わらず画素数が約2倍/半分)は dpr を切り替える", function()
		local retina = { dpr = 2, cell = { width = 16, height = 34 }, cols = 160 }
		local dpr_to_1x = geometry.resolve_dpr({ width = 8, height = 17 }, retina, 160)
		assert.are.equal(1, dpr_to_1x)
		assert.are.equal(1, geometry.font_scale({ width = 8, height = 17 }, dpr_to_1x))

		local plain = { dpr = 1, cell = { width = 8, height = 17 }, cols = 160 }
		local dpr_to_2x = geometry.resolve_dpr({ width = 16, height = 34 }, plain, 160)
		assert.are.equal(2, dpr_to_2x)
		assert.are.equal(1, geometry.font_scale({ width = 16, height = 34 }, dpr_to_2x))
	end)
end)

describe("geometry.pointer", function()
	local win = { row = 1, col = 71, cols = 70, rows = 37 }
	local cell = { width = 8, height = 17 }

	it("マウスのあるマスの中心を、画像の画素での位置として返す", function()
		local p = geometry.pointer({ screenrow = 1, screencol = 71 }, win, cell)

		assert.are.same({ x = 4, y = 8.5, inside = true }, p)
	end)

	it("ウィンドウの右下のマスも中に入る", function()
		local p = geometry.pointer({ screenrow = 37, screencol = 140 }, win, cell)

		assert.are.same({ x = 69.5 * 8, y = 36.5 * 17, inside = true }, p)
	end)

	it("ウィンドウの外にあるときは、端に寄せた位置を返す(ドラッグ中に外へ出ても続けられるように)", function()
		local p = geometry.pointer({ screenrow = 40, screencol = 10 }, win, cell)

		assert.are.same({ x = 4, y = 36.5 * 17, inside = false }, p)
	end)
end)
