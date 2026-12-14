local function command(name, fn, opts)
	vim.api.nvim_create_user_command(name, function()
		require("emakicc")[fn]()
	end, opts or {})
end

command("EmakiccOpen", "open")
command("EmakiccClose", "close")
command("EmakiccToggle", "toggle")
-- プロバイダ名(claude / antigravity)を渡せばそのプロバイダで新しいタブを開く
vim.api.nvim_create_user_command("EmakiccNew", function(args)
	require("emakicc").new_session(args.args ~= "" and args.args or nil)
end, {
	nargs = "?",
	complete = function()
		return require("emakicc").available_providers()
	end,
})
command("EmakiccResume", "resume_session")
command("EmakiccMcp", "mcp_servers")
command("EmakiccFork", "fork_session")
command("EmakiccNext", "next_tab")
command("EmakiccPrev", "prev_tab")
vim.api.nvim_create_user_command("EmakiccCloseTab", function(args)
	require("emakicc").close_tab({ force = args.bang })
end, { bang = true })
command("EmakiccSend", "send_selection", { range = true })
command("EmakiccPasteImage", "paste_image")
command("EmakiccToggleWidth", "toggle_width")
command("EmakiccFullscreen", "toggle_fullscreen")
command("EmakiccZoom", "toggle_viewer")
command("EmakiccAllow", "allow")
command("EmakiccAllowAlways", "allow_always")
command("EmakiccDeny", "deny")
command("EmakiccYankCode", "yank_code")
command("EmakiccYankResponse", "yank_response")
command("EmakiccFollow", "follow")
command("EmakiccDiff", "open_diff")
command("EmakiccSubagent", "open_subagent")
command("EmakiccDiagram", "select_diagram")
vim.api.nvim_create_user_command("EmakiccGoto", function(args)
	require("emakicc").goto_line(args.args)
end, { nargs = 1 })
-- モードを渡せばそれに、省けば Shift+Tab と同じく次のモードにする
vim.api.nvim_create_user_command("EmakiccMode", function(args)
	require("emakicc").cycle_mode(args.args ~= "" and args.args or nil)
end, {
	nargs = "?",
	complete = function()
		return require("emakicc").available_modes()
	end,
})
-- 言葉を渡せばそれを探し、省けば聞く
vim.api.nvim_create_user_command("EmakiccSearch", function(args)
	require("emakicc").search(args.args ~= "" and args.args or nil)
end, { nargs = "?" })
