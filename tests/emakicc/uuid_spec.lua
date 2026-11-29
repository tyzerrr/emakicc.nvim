local uuid = require("emakicc.uuid")

describe("uuid", function()
	it("Claude CLIが受け付けるv4形式で、呼ぶたびに異なる", function()
		local a = uuid()
		local b = uuid()

		assert.truthy(a:match("^%x%x%x%x%x%x%x%x%-%x%x%x%x%-4%x%x%x%-[89ab]%x%x%x%-%x%x%x%x%x%x%x%x%x%x%x%x$"))
		assert.are_not.equal(a, b)
	end)
end)
