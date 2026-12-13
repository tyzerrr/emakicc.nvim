// 画像添付の読み込み・検証と、各プロバイダ向けコンテンツブロックへの変換。
import { readFileSync, statSync } from "node:fs";
import { basename, extname, isAbsolute, resolve } from "node:path";

export const IMAGE_MEDIA_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

// 1枚あたりの上限(20MB)。巨大ファイルでホストや API が詰まるのを防ぐ
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

// Web 表示や会話状態に載せる軽量参照(base64 本体は載せない)
export type ImageRef = {
  path: string;
  mediaType: string;
  name: string;
};

// プロバイダ送信用の画像データ
export type ImageAttachment = ImageRef & {
  data: string;
};

export function mediaTypeForPath(filePath: string): string | null {
  const ext = extname(filePath).toLowerCase();
  return IMAGE_MEDIA_TYPES[ext] ?? null;
}

// 質問文中の `@path/to/image.png` 形式の画像メンションを取り出す(メールアドレス等は除外)
export function extractImageMentions(text: string): string[] {
  const out: string[] = [];
  const re = /(?:^|\s)@([^\s@#]+?\.(?:png|jpe?g|gif|webp))(?=$|[\s,;.)\]}!?])/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    out.push(m[1]);
  }
  return out;
}

export function loadImageAttachments(
  cwd: string,
  explicitPaths: string[],
  promptText: string,
): { attachments: ImageAttachment[]; refs: ImageRef[]; warnings: string[] } {
  const attachments: ImageAttachment[] = [];
  const refs: ImageRef[] = [];
  const warnings: string[] = [];
  const seen = new Set<string>();

  const candidates: { raw: string; explicit: boolean }[] = [];
  for (const p of explicitPaths) {
    if (typeof p === "string" && p.trim()) candidates.push({ raw: p.trim(), explicit: true });
  }
  for (const p of extractImageMentions(promptText)) {
    candidates.push({ raw: p, explicit: false });
  }

  for (const { raw, explicit } of candidates) {
    const abs = isAbsolute(raw) ? resolve(raw) : resolve(cwd, raw);
    if (seen.has(abs)) continue;
    const mediaType = mediaTypeForPath(abs);
    if (!mediaType) {
      if (explicit) warnings.push(`対応していない画像形式です: ${raw}`);
      continue;
    }
    let st;
    try {
      st = statSync(abs);
    } catch {
      if (explicit) warnings.push(`画像ファイルが見つかりません: ${raw}`);
      continue;
    }
    if (!st.isFile()) {
      if (explicit) warnings.push(`画像ファイルではありません: ${raw}`);
      continue;
    }
    if (st.size === 0) {
      if (explicit) warnings.push(`空の画像ファイルです: ${raw}`);
      continue;
    }
    if (st.size > MAX_IMAGE_BYTES) {
      warnings.push(`画像サイズが大きすぎます (20MB 上限): ${basename(abs)}`);
      continue;
    }
    try {
      const data = readFileSync(abs).toString("base64");
      const ref: ImageRef = { path: abs, mediaType, name: basename(abs) };
      seen.add(abs);
      refs.push(ref);
      attachments.push({ ...ref, data });
    } catch (e: any) {
      if (explicit) warnings.push(`画像を読み込めませんでした (${raw}): ${e?.message ?? e}`);
    }
  }

  return { attachments, refs, warnings };
}

// Claude Code (stream-json) の user message.content 形式へ変換する
export function formatClaudeUserContent(text: string, images: ImageAttachment[]): string | any[] {
  if (images.length === 0) return text;
  const blocks: any[] = images.map((img) => ({
    type: "image",
    source: { type: "base64", media_type: img.mediaType, data: img.data },
  }));
  if (text.trim()) blocks.push({ type: "text", text });
  return blocks;
}
