local geometry = require("webpane.geometry")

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
