local history = require("emakicc.history")

local function line(entry)
	return vim.json.encode(entry)
end

local function texts(entries)
	return vim.tbl_map(function(e)
		return e.text
	end, entries)
end

describe("history.parse", function()
	it("このディレクトリの質問だけを、記録の順に取り出す", function()
		local lines = {
			line({ display = "一つ目", project = "/repo", timestamp = 1 }),
			line({ display = "別のリポジトリ", project = "/other", timestamp = 2 }),
			line({ display = "二つ目", project = "/repo", timestamp = 3 }),
		}

		local entries = history.parse(lines, "/repo")

		assert.are.same({ { text = "一つ目", time = 1 }, { text = "二つ目", time = 3 } }, entries)
	end)

	it("壊れた行や、文字のない記録は読み飛ばす", function()
		local lines = { "{not json", "", line({ display = "", project = "/repo", timestamp = 1 }), line({ project = "/repo", timestamp = 2 }), line({ display = "読める", project = "/repo", timestamp = 3 }) }

		assert.are.same({ "読める" }, texts(history.parse(lines, "/repo")))
	end)

	it("貼り付けた文章の印は、記録に残っている中身に戻す", function()
		local lines = {
			line({ display = "これを見て [Pasted text #1 +2 lines] どう?", project = "/repo", timestamp = 1, pastedContents = { ["1"] = { id = 1, type = "text", content = "a\nb\nc" } } }),
		}

		assert.are.same({ "これを見て a\nb\nc どう?" }, texts(history.parse(lines, "/repo")))
	end)

	it("中身が別のファイルに置かれている貼り付けは、read_paste で読む", function()
		local lines = {
			line({ display = "[Pasted text #2 +5 lines]", project = "/repo", timestamp = 1, pastedContents = { ["2"] = { id = 2, type = "text", contentHash = "abc" } } }),
		}

		local entries = history.parse(lines, "/repo", function(hash)
			return hash == "abc" and "別のファイルの中身" or nil
		end)

		assert.are.same({ "別のファイルの中身" }, texts(entries))
	end)

	it("中身が見つからない貼り付けは、印のまま残す", function()
		local lines = {
			line({ display = "前 [Pasted text #3 +5 lines]", project = "/repo", timestamp = 1, pastedContents = { ["3"] = { id = 3, type = "text", contentHash = "gone" } } }),
		}

		local entries = history.parse(lines, "/repo", function()
			return nil
		end)

		assert.are.same({ "前 [Pasted text #3 +5 lines]" }, texts(entries))
	end)
end)

describe("history.merge", function()
	it("いくつかの記録を時刻の順に並べる", function()
		local a = { { text = "a1", time = 1 }, { text = "a3", time = 3 } }
		local b = { { text = "b2", time = 2 } }

		assert.are.same({ "a1", "b2", "a3" }, texts(history.merge({ a, b }, 10)))
	end)

	it("続けて同じ質問をしたときは1つにまとめる", function()
		local a = { { text = "同じ", time = 1 }, { text = "同じ", time = 2 }, { text = "違う", time = 3 }, { text = "同じ", time = 4 } }

		assert.are.same({ "同じ", "違う", "同じ" }, texts(history.merge({ a }, 10)))
	end)

	it("新しいものから limit 件だけ残す", function()
		local a = { { text = "1", time = 1 }, { text = "2", time = 2 }, { text = "3", time = 3 } }

		assert.are.same({ "2", "3" }, texts(history.merge({ a }, 2)))
	end)
end)

describe("history.encode", function()
	it("Claude Code の記録と同じ名前の欄で1行にする(同じ読み方で読み戻せる)", function()
		local encoded = history.encode("/repo", "質問\n2行目", 42)

		assert.are.same({ { text = "質問\n2行目", time = 42 } }, history.parse({ encoded }, "/repo"))
	end)
end)

describe("履歴をたどる", function()
	local function walker()
		return history.walker({ { text = "一つ目", time = 1 }, { text = "二つ目", time = 2 } })
	end

	it("older は新しい質問から順に返し、いちばん古い質問より先へは進まない", function()
		local w = walker()

		assert.are.equal("二つ目", history.older(w, ""))
		assert.are.equal("一つ目", history.older(w, "二つ目"))
		assert.is_nil(history.older(w, "一つ目"))
	end)

	it("newer は新しいほうへ戻り、いちばん新しい質問の先では、たどり始める前に打っていた文を返す", function()
		local w = walker()
		history.older(w, "打ちかけ")
		history.older(w, "二つ目")

		assert.are.equal("二つ目", history.newer(w))
		assert.are.equal("打ちかけ", history.newer(w))
		assert.is_nil(history.newer(w))
	end)

	it("たどっていないときの newer は何も返さない", function()
		assert.is_nil(history.newer(walker()))
	end)

	it("履歴が空なら older は何も返さない", function()
		assert.is_nil(history.older(history.walker({}), "打ちかけ"))
	end)

	it("add した質問はいちばん新しい質問になり、たどる位置は最初に戻る", function()
		local w = walker()
		history.older(w, "")

		history.add(w, "三つ目", 3)

		assert.are.equal("三つ目", history.older(w, ""))
	end)

	it("直前と同じ質問を add しても、2つにはしない", function()
		local w = walker()

		history.add(w, "二つ目", 3)

		assert.are.equal("二つ目", history.older(w, ""))
		assert.are.equal("一つ目", history.older(w, "二つ目"))
	end)

	it("reset すると、次の older はまたいちばん新しい質問から始まる", function()
		local w = walker()
		history.older(w, "")
		history.older(w, "二つ目")

		history.reset(w)

		assert.are.equal("二つ目", history.older(w, ""))
	end)
end)
