-- クリップボードからの画像保存と、入力欄の `[Image #N]` タグ解決。
local M = {}

local IMAGE_EXTENSIONS = {
	png = true,
	jpg = true,
	jpeg = true,
	gif = true,
	webp = true,
}

local MAX_SAVED_FILES = 80
local paste_seq = 0

-- macOS 標準の AppKit (NSPasteboard) で PNG / TIFF スクリーンショットを PNG として書き出す。
-- pngpaste 等の外部ツールを入れなくても動くようにする。
local MACOS_JXA = [[
ObjC.import("AppKit");
function run(argv) {
  const out = argv[0];
  const pb = $.NSPasteboard.generalPasteboard;
  let data = pb.dataForType($.NSPasteboardTypePNG);
  if (!data || data.isNil()) {
    const tiff = pb.dataForType($.NSPasteboardTypeTIFF);
    if (tiff && !tiff.isNil()) {
      const rep = $.NSBitmapImageRep.imageRepWithData(tiff);
      if (rep && !rep.isNil()) {
        data = rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $({}));
      }
    }
  }
  if (!data || data.isNil()) return "NO_IMAGE";
  return data.writeToFileAtomically($(out), true) ? "OK" : "WRITE_ERROR";
}
]]

-- macOS 標準の AppKit (NSPasteboard) で PNG ファイルをクリップボードへ書き込む
local MACOS_COPY_PNG_JXA = [[
ObjC.import("AppKit");
function run(argv) {
  const src = argv[0];
  const data = $.NSData.dataWithContentsOfFile($(src));
  if (!data || data.isNil()) return "READ_ERROR";
  const pb = $.NSPasteboard.generalPasteboard;
  pb.clearContents();
  return pb.setDataForType(data, $.NSPasteboardTypePNG) ? "OK" : "PASTEBOARD_ERROR";
}
]]

function M.is_image_path(path)
	if type(path) ~= "string" or path == "" then
		return false
	end
	local ext = path:match("%.([^./\\]+)$")
	return ext ~= nil and IMAGE_EXTENSIONS[ext:lower()] == true
end

function M.format_tag(id)
	return string.format("[Image #%d]", id)
end

-- クリップボードのテキストが既存の画像ファイルパスなら、その絶対パスを返す
function M.image_path_from_text(text)
	if type(text) ~= "string" then
		return nil
	end
	local trimmed = vim.trim(text)
	if trimmed == "" or trimmed:find("\n", 1, true) then
		return nil
	end
	-- シェル由来の引用符や file:// を外す
	trimmed = trimmed:gsub("^['\"]", ""):gsub("['\"]$", "")
	if trimmed:sub(1, 7) == "file://" then
		trimmed = trimmed:sub(8):gsub("%%(%x%x)", function(hex)
			return string.char(tonumber(hex, 16))
		end)
	end
	trimmed = vim.fn.expand(trimmed)
	if not M.is_image_path(trimmed) then
		return nil
	end
	local st = vim.uv.fs_stat(trimmed)
	if st and st.type == "file" and st.size > 0 then
		return vim.fn.fnamemodify(trimmed, ":p")
	end
	return nil
end

local function prune_old_files(dir)
	local files = vim.fn.glob(dir .. "/paste-*.png", false, true)
	if #files <= MAX_SAVED_FILES then
		return
	end
	local items = {}
	for _, f in ipairs(files) do
		local st = vim.uv.fs_stat(f)
		table.insert(items, { path = f, mtime = st and st.mtime and st.mtime.sec or 0 })
	end
	table.sort(items, function(a, b)
		return a.mtime > b.mtime
	end)
	for i = MAX_SAVED_FILES + 1, #items do
		pcall(vim.fn.delete, items[i].path)
	end
end

local function file_has_content(path)
	local st = vim.uv.fs_stat(path)
	return st ~= nil and st.type == "file" and st.size > 0
end

local function write_binary(path, data)
	local f = io.open(path, "wb")
	if not f then
		return false
	end
	f:write(data)
	f:close()
	return true
end

local function extract_platform_clipboard(dest)
	if vim.fn.has("mac") == 1 then
		if vim.fn.executable("pngpaste") == 1 then
			local res = vim.system({ "pngpaste", dest }, { text = true }):wait(5000)
			if res.code == 0 and file_has_content(dest) then
				return true
			end
			pcall(vim.fn.delete, dest)
			return false
		end
		if vim.fn.executable("osascript") == 1 then
			local res = vim.system({ "osascript", "-l", "JavaScript", "-e", MACOS_JXA, "--", dest }, { text = true }):wait(5000)
			if res.code == 0 and vim.trim(res.stdout or "") == "OK" and file_has_content(dest) then
				return true
			end
			pcall(vim.fn.delete, dest)
			return false
		end
		return false
	end

	if vim.env.WAYLAND_DISPLAY and vim.env.WAYLAND_DISPLAY ~= "" and vim.fn.executable("wl-paste") == 1 then
		local res = vim.system({ "wl-paste", "--no-newline", "--type", "image/png" }, { text = false }):wait(5000)
		if res.code == 0 and type(res.stdout) == "string" and #res.stdout > 0 and write_binary(dest, res.stdout) then
			return true
		end
		pcall(vim.fn.delete, dest)
		return false
	end

	if vim.fn.executable("xclip") == 1 then
		local res = vim.system({ "xclip", "-selection", "clipboard", "-t", "image/png", "-o" }, { text = false }):wait(5000)
		if res.code == 0 and type(res.stdout) == "string" and #res.stdout > 0 and write_binary(dest, res.stdout) then
			return true
		end
		pcall(vim.fn.delete, dest)
		return false
	end

	return false
end

-- クリップボードから画像を保存し、その絶対パスを返す。画像が無ければ nil と理由を返す。
function M.save_clipboard(opts)
	opts = opts or {}
	local dir = opts.dir or (vim.fn.stdpath("state") .. "/emakicc/images")
	vim.fn.mkdir(dir, "p")
	prune_old_files(dir)

	paste_seq = paste_seq + 1
	local dest = string.format("%s/paste-%d-%d.png", dir, os.time(), paste_seq)

	if opts.save_clipboard then
		local ok, custom_path_or_err = opts.save_clipboard(dest)
		if ok then
			local resolved = type(custom_path_or_err) == "string" and custom_path_or_err or dest
			if file_has_content(resolved) then
				return resolved, nil
			end
		end
	elseif extract_platform_clipboard(dest) then
		return dest, nil
	end

	-- クリップボードに画像バイナリが無い場合は、画像ファイルパスがコピーされていないか確認する
	local ok_reg, clip_text = pcall(vim.fn.getreg, "+")
	if ok_reg then
		local existing = M.image_path_from_text(clip_text)
		if existing then
			return existing, nil
		end
	end

	return nil, "クリップボードに画像がありません"
end

-- PNG バイト列をシステムのクリップボードへコピーする(図の画像コピー用)
function M.copy_png_to_clipboard(png_bytes, opts)
	opts = opts or {}
	if type(png_bytes) ~= "string" or #png_bytes == 0 then
		return false, "画像データが空です"
	end
	if opts.copy_png then
		local ok, err = opts.copy_png(png_bytes)
		if ok then
			return true, nil
		end
		return false, err or "クリップボードへコピーできませんでした"
	end
	if vim.fn.has("mac") == 1 then
		if vim.fn.executable("osascript") ~= 1 then
			return false, "osascript が見つかりません"
		end
		local tmp = vim.fn.tempname() .. ".png"
		if not write_binary(tmp, png_bytes) then
			return false, "一時ファイルを書き出せませんでした"
		end
		local res = vim.system({ "osascript", "-l", "JavaScript", "-e", MACOS_COPY_PNG_JXA, "--", tmp }, { text = true }):wait(5000)
		pcall(vim.fn.delete, tmp)
		if res.code == 0 and vim.trim(res.stdout or "") == "OK" then
			return true, nil
		end
		return false, "クリップボードへ画像をコピーできませんでした"
	end
	if vim.env.WAYLAND_DISPLAY and vim.env.WAYLAND_DISPLAY ~= "" and vim.fn.executable("wl-copy") == 1 then
		local res = vim.system({ "wl-copy", "--type", "image/png" }, { stdin = png_bytes, text = false }):wait(5000)
		if res.code == 0 then
			return true, nil
		end
		return false, "wl-copy に失敗しました"
	end
	if vim.fn.executable("xclip") == 1 then
		local res = vim.system({ "xclip", "-selection", "clipboard", "-t", "image/png" }, { stdin = png_bytes, text = false }):wait(5000)
		if res.code == 0 then
			return true, nil
		end
		return false, "xclip に失敗しました"
	end
	return false, "画像コピー用のクリップボードツールが見つかりません"
end

-- 質問文に含まれる `[Image #N]` タグを解決し、実際に添付する画像パス一覧とタグ除去後の本文・使用済みIDを返す
function M.resolve_prompt(text, registry)
	local images = {}
	local used_ids = {}
	local seen = {}
	registry = registry or {}

	local clean = (tostring(text or ""):gsub("([ \t]?)%[Image #(%d+)%]([ \t]?)", function(pre, num_str, post)
		local id = tonumber(num_str)
		local path = id and registry[id] or nil
		if not path then
			return pre .. "[Image #" .. num_str .. "]" .. post
		end
		used_ids[id] = true
		if not seen[path] then
			seen[path] = true
			table.insert(images, path)
		end
		-- 前後の両方に空白があるときだけ 1 個の区切りを残し、コードのインデント等は崩さない
		if pre ~= "" and post ~= "" then
			return " "
		end
		return ""
	end))

	clean = vim.trim(clean)

	return clean, images, used_ids
end

return M
