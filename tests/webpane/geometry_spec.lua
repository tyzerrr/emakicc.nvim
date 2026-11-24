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
