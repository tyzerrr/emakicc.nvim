local mention = require("webpane.mention")

describe("mention.format", function()
	it("cwdからの相対パスと行範囲を@メンションにする", function()
		assert.are.equal("@lua/foo.lua#L3-7 ", mention.format(vim.fn.getcwd() .. "/lua/foo.lua", 3, 7))
	end)

	it("1行だけなら範囲ではなく単一行にする", function()
		assert.are.equal("@lua/foo.lua#L5 ", mention.format("lua/foo.lua", 5, 5))
	end)

	it("行の指定がなければファイルだけ", function()
		assert.are.equal("@lua/foo.lua ", mention.format("lua/foo.lua", nil, nil))
	end)

	it("ディレクトリを示す末尾の/は残す", function()
		assert.are.equal("@lua/ ", mention.format("lua/", nil, nil))
	end)
end)

describe("mention.append", function()
	it("空の入力欄には、そのまま入れる", function()
		assert.are.same({ "@a.lua#L1-2 " }, mention.append({ "" }, "@a.lua#L1-2 "))
	end)

	it("書きかけの文章があれば、最後の行に空白で区切って足す", function()
		assert.are.same({ "説明して", "これも @a.lua#L1-2 " }, mention.append({ "説明して", "これも" }, "@a.lua#L1-2 "))
	end)

	it("最後の行が空白で終わっていれば、空白を重ねない", function()
		assert.are.same({ "これ @a.lua " }, mention.append({ "これ " }, "@a.lua "))
	end)
end)
