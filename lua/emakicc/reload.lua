-- Claude がディスク上で書き換えたファイルを、開いているバッファに読み直す
local M = {}

-- 利用者の autoread の設定に関わらず読み直す。:checktime の確認の画面は、応答の途中に割り込んで操作を止めてしまうので出さない。
-- 未保存の変更を上書きすると利用者の編集が消えるので、そのバッファだけは読み直さずに返す。
function M.check()
	local kept = {}
	local group = vim.api.nvim_create_augroup("emakicc.reload", { clear = true })
	vim.api.nvim_create_autocmd("FileChangedShell", {
		group = group,
		callback = function(ev)
			local reason = vim.v.fcs_reason
			-- 消されたファイルは、確認するたびに毎回ここへ来る。知らせるのは最初の一度だけにする。
			local reported = vim.b[ev.buf].emakicc_deleted_reported
			vim.b[ev.buf].emakicc_deleted_reported = reason == "deleted" or nil
			if reason == "deleted" then
				vim.v.fcs_choice = ""
				if not reported then
					table.insert(kept, { path = vim.api.nvim_buf_get_name(ev.buf), reason = "deleted" })
				end
			elseif vim.bo[ev.buf].modified then
				vim.v.fcs_choice = ""
				table.insert(kept, { path = vim.api.nvim_buf_get_name(ev.buf), reason = "changed" })
			else
				vim.v.fcs_choice = "reload"
			end
		end,
	})
	local ok, err = pcall(vim.cmd, "silent! checktime")
	vim.api.nvim_del_augroup_by_id(group)
	if not ok then
		error(err)
	end
	return { kept = kept }
end

return M
