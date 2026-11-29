-- 新しい会話に割り当てるセッションID。IDを自分で決めておくと、後からその会話を引き継いだり再開したりできる。
return function()
	local bytes = { vim.uv.random(16):byte(1, 16) }
	-- RFC 4122 v4: version=4, variant=10xx
	bytes[7] = bit.bor(bit.band(bytes[7], 0x0f), 0x40)
	bytes[9] = bit.bor(bit.band(bytes[9], 0x3f), 0x80)
	return string.format("%02x%02x%02x%02x-%02x%02x-%02x%02x-%02x%02x-%02x%02x%02x%02x%02x%02x", unpack(bytes))
end
