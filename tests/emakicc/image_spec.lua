local image = require("emakicc.image")

describe("image ヘルパー", function()
	it("対応する画像拡張子を大文字小文字を区別せず判定する", function()
		assert.is_true(image.is_image_path("a.png"))
		assert.is_true(image.is_image_path("/tmp/shot.JPEG"))
		assert.is_true(image.is_image_path("docs/demo.webp"))
		assert.is_true(image.is_image_path("anim.gif"))
		assert.is_false(image.is_image_path("main.ts"))
		assert.is_false(image.is_image_path(""))
		assert.is_false(image.is_image_path(nil))
	end)

	it("クリップボードのテキストが既存画像パス(引用符や file:// 付き)なら絶対パスを返す", function()
		local dir = vim.fn.tempname()
		vim.fn.mkdir(dir, "p")
		local p = dir .. "/sample.png"
		vim.fn.writefile({ "PNGDATA" }, p)

		assert.are.equal(p, image.image_path_from_text("'" .. p .. "'"))
		assert.are.equal(p, image.image_path_from_text("file://" .. p))
		assert.is_nil(image.image_path_from_text(dir .. "/missing.png"))
		assert.is_nil(image.image_path_from_text("複数行\n" .. p))

		vim.fn.delete(dir, "rf")
	end)

	it("[Image #N] タグを登録済みパスへ解決し、未登録タグは残し、重複はまとめる", function()
		local reg = {
			[1] = "/tmp/p1.png",
			[2] = "/tmp/p2.png",
		}
		local clean, paths, used = image.resolve_prompt("[Image #1] これと [Image #2] と [Image #1] を見て [Image #9]", reg)
		assert.are.equal("これと と を見て [Image #9]", clean)
		assert.are.same({ "/tmp/p1.png", "/tmp/p2.png" }, paths)
		assert.is_true(used[1])
		assert.is_true(used[2])
		assert.is_nil(used[9])

		local indented = image.resolve_prompt("[Image #1] 確認して\n    const x = 1", reg)
		assert.are.equal("確認して\n    const x = 1", indented)
	end)

	it("save_clipboard のカスタムハンドラで画像を保存できる", function()
		local dir = vim.fn.tempname()
		local saved, err = image.save_clipboard({
			dir = dir,
			save_clipboard = function(dest)
				local f = assert(io.open(dest, "wb"))
				f:write("fake-png-bytes")
				f:close()
				return true
			end,
		})
		assert.is_nil(err)
		assert.is_truthy(saved and vim.uv.fs_stat(saved).size > 0)
		vim.fn.delete(dir, "rf")
	end)

	it("copy_png_to_clipboard で PNG バイト列をクリップボードへ渡せる", function()
		local received
		local ok, err = image.copy_png_to_clipboard("\137PNG\r\n\26\nTEST", {
			copy_png = function(bytes)
				received = bytes
				return true
			end,
		})
		assert.is_true(ok)
		assert.is_nil(err)
		assert.are.equal("\137PNG\r\n\26\nTEST", received)

		local ok2, err2 = image.copy_png_to_clipboard("", {
			copy_png = function()
				return true
			end,
		})
		assert.is_false(ok2)
		assert.is_truthy(err2)
	end)
end)
