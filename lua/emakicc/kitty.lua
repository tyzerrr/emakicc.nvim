-- kitty graphics protocolの命令と、画像の表示位置を示すプレースホルダ文字の組み立て。
-- Neovimの画面状態に依存しない純粋なロジックだけを置く。
local M = {}

-- 行・列番号を表す結合文字。並びはプロトコルの仕様(rowcolumn-diacritics)で決まっている。
local DIACRITICS = vim.split(
	"0305,030D,030E,0310,0312,033D,033E,033F,0346,034A,034B,034C,0350,0351,0352,0357,035B,0363,0364,0365,0366,0367,0368,0369,036A,036B,036C,036D,036E,036F,0483,0484,0485,0486,0487,0592,0593,0594,0595,0597,0598,0599,059C,059D,059E,059F,05A0,05A1,05A8,05A9,05AB,05AC,05AF,05C4,0610,0611,0612,0613,0614,0615,0616,0617,0657,0658,0659,065A,065B,065D,065E,06D6,06D7,06D8,06D9,06DA,06DB,06DC,06DF,06E0,06E1,06E2,06E4,06E7,06E8,06EB,06EC,0730,0732,0733,0735,0736,073A,073D,073F,0740,0741,0743,0745,0747,0749,074A,07EB,07EC,07ED,07EE,07EF,07F0,07F1,07F3,0816,0817,0818,0819,081B,081C,081D,081E,081F,0820,0821,0822,0823,0825,0826,0827,0829,082A,082B,082C,082D,0951,0953,0954,0F82,0F83,0F86,0F87,135D,135E,135F,17DD,193A,1A17,1A75,1A76,1A77,1A78,1A79,1A7A,1A7B,1A7C,1B6B,1B6D,1B6E,1B6F,1B70,1B71,1B72,1B73,1CD0,1CD1,1CD2,1CDA,1CDB,1CE0,1DC0,1DC1,1DC3,1DC4,1DC5,1DC6,1DC7,1DC8,1DC9,1DCB,1DCC,1DD1,1DD2,1DD3,1DD4,1DD5,1DD6,1DD7,1DD8,1DD9,1DDA,1DDB,1DDC,1DDD,1DDE,1DDF,1DE0,1DE1,1DE2,1DE3,1DE4,1DE5,1DE6,1DFE,20D0,20D1,20D4,20D5,20D6,20D7,20DB,20DC,20E1,20E7,20E9,20F0,2CEF,2CF0,2CF1,2DE0,2DE1,2DE2,2DE3,2DE4,2DE5,2DE6,2DE7,2DE8,2DE9,2DEA,2DEB,2DEC,2DED,2DEE,2DEF,2DF0,2DF1,2DF2,2DF3,2DF4,2DF5,2DF6,2DF7,2DF8,2DF9,2DFA,2DFB,2DFC,2DFD,2DFE,2DFF,A66F,A67C,A67D,A6F0,A6F1,A8E0,A8E1,A8E2,A8E3,A8E4,A8E5,A8E6,A8E7,A8E8,A8E9,A8EA,A8EB,A8EC,A8ED,A8EE,A8EF,A8F0,A8F1,AAB0,AAB2,AAB3,AAB7,AAB8,AABE,AABF,AAC1,FE20,FE21,FE22,FE23,FE24,FE25,FE26,10A0F,10A38,1D185,1D186,1D187,1D188,1D189,1D1AA,1D1AB,1D1AC,1D1AD,1D242,1D243,1D244",
	","
)
for i, hex in ipairs(DIACRITICS) do
	DIACRITICS[i] = vim.fn.nr2char(tonumber(hex, 16))
end

local PLACEHOLDER = vim.fn.nr2char(0x10EEEE)

function M.command(control, payload)
	local keys = vim.tbl_keys(control)
	table.sort(keys)
	local parts = {}
	for _, key in ipairs(keys) do
		parts[#parts + 1] = key .. "=" .. control[key]
	end
	return "\27_G" .. table.concat(parts, ",") .. (payload and (";" .. payload) or "") .. "\27\\"
end

-- t=t は「読んだら端末が消す一時ファイル」。U=1 でプレースホルダ文字の位置に描かせる。
-- 応答(q=2で抑止)はNeovimへのキー入力として届いてしまうので受け取らない。
function M.show_file(opts)
	return M.command(
		{ a = "T", U = 1, i = opts.id, c = opts.cols, r = opts.rows, f = 100, t = "t", q = 2 },
		vim.base64.encode(opts.path)
	)
end

function M.delete(id)
	return M.command({ a = "d", d = "I", i = id, q = 2 })
end

function M.placeholder_lines(cols, rows)
	cols = math.max(0, cols)
	rows = math.min(math.max(0, rows), #DIACRITICS)
	local explicit_cols = math.min(cols, #DIACRITICS)
	-- 結合文字で表せる列は 297 列までだが、Kitty Unicode Placeholder 仕様では 298 列目以降に
	-- 結合文字なしの U+10EEEE を並べることで、直前の列から自動で +1 して全幅描画できる。
	local tail = cols > explicit_cols and string.rep(PLACEHOLDER, cols - explicit_cols) or ""
	local lines = {}
	for row = 1, rows do
		local cells = {}
		local row_d = DIACRITICS[row]
		for col = 1, explicit_cols do
			cells[col] = PLACEHOLDER .. row_d .. DIACRITICS[col]
		end
		lines[row] = table.concat(cells) .. tail
	end
	return lines
end

-- 画像 ID は端末の画面ごとに1つの空間を共有する。tmux の中では全ペインが1つの画面に描くので、
-- 固定の ID だと別の Neovim の会話画面と上書きし合う。プロセスごとに変え、文字色(24bit)に収め、
-- 他のプラグイン(snacks 等)が使う小さい番号は避ける。
local ID_BASE, ID_SPAN = 0x100000, 0xF00000
function M.image_id(pid)
	return ID_BASE + pid % ID_SPAN
end

function M.id_color(id)
	return string.format("#%06x", id)
end

return M
