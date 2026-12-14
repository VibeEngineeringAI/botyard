/**
 * Prompt sizes are estimated from JSON (`estimateTokens` in router.ts). An
 * inline attachment would count as its base64, nearly a token per character,
 * so one photo looks like 130,000 tokens and fills any context window. These
 * helpers count an attachment for roughly what the model reads instead.
 */

/** An image costs about this many tokens whatever its file size (providers scale it to fit their own limit). */
const IMAGE_TOKENS = 1_500;

/** Tokens a model spends on an inline file whose base64 is `base64Chars` long. */
export function attachmentTokens(mediaType: string, base64Chars: number): number {
  if (mediaType.startsWith("image/")) return IMAGE_TOKENS;
  // Text: three bytes per four base64 characters, about four bytes per token.
  if (mediaType.startsWith("text/")) return Math.ceil((base64Chars * 3) / 16);
  // PDFs and anything else: their text plus page images, roughly.
  return Math.ceil(base64Chars / 12);
}

/**
 * Length of an inline file's base64, or null when the part links to its file
 * (a URL costs what its text costs). Takes both a UI message part (`url`) and a
 * model prompt part (`data`: a string, bytes, or `{ type: "data", data }`).
 */
function inlineChars(part: { url?: unknown; data?: unknown }): number | null {
  if (typeof part.url === "string") return part.url.startsWith("data:") ? part.url.length : null;
  let data = part.data;
  if (data && typeof data === "object" && !(data instanceof Uint8Array)) {
    const wrapped = data as { type?: unknown; data?: unknown; text?: unknown };
    if (wrapped.type === "text" && typeof wrapped.text === "string") return null;
    if (wrapped.type !== "data") return null;
    data = wrapped.data;
  }
  if (typeof data === "string") return /^[a-z][a-z0-9+.-]*:/i.test(data) && !data.startsWith("data:") ? null : data.length;
  if (data instanceof Uint8Array) return Math.ceil((data.byteLength * 4) / 3);
  return null;
}

/**
 * A prompt's JSON with every inline file left empty, and how many characters
 * of filler `promptJson` would have put in their place. The filler is plain
 * lowercase letters, four characters a token, so callers add it as a number
 * instead of building a string of it per attachment.
 */
export function measurePrompt(value: unknown): { json: string; fillerChars: number } {
  let fillerChars = 0;
  const json = JSON.stringify(value, (_key, v: unknown) => {
    const cost = attachmentCost(v);
    if (!cost) return v;
    fillerChars += cost.chars;
    return cost.replacement;
  });
  return { json, fillerChars };
}

/**
 * JSON of a prompt or messages for `estimateTokens`, with every inline file
 * (including tool-result image/media parts such as `image-data`, `file-data`, `media`,
 * and `file` with inline bytes) replaced by filler that estimates as what the file costs.
 */
export function promptJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => {
    const cost = attachmentCost(v);
    if (!cost) return v;
    return { ...cost.replacement, ...(cost.shot ? { shot: { ...cost.shot, content: "x".repeat(cost.chars) } } : { content: "x".repeat(cost.chars) }) };
  });
}

/** `promptJson(value).length`, without building the filler. */
export function promptChars(value: unknown): number {
  const { json, fillerChars } = measurePrompt(value);
  return json.length + fillerChars;
}

/**
 * What an inline file in a prompt is counted as: its replacement with empty
 * content, and how many filler characters stand for it. Null for anything else.
 */
function attachmentCost(v: unknown): { replacement: Record<string, unknown>; chars: number; shot?: { mediaType: string } } | null {
  if (v && typeof v === "object") {
    const obj = v as Record<string, unknown>;
    // Stored browser tool outputs hold a compact `{ id, mediaType }` shot descriptor whose JPEG
    // is hydrated by `toModelOutput`; charge IMAGE_TOKENS so pre-conversion budget math sees it.
    if (obj.kind === "browser-observation" && obj.shot && typeof obj.shot === "object") {
      const shot = obj.shot as { mediaType?: unknown };
      if (typeof shot.mediaType === "string" && shot.mediaType.startsWith("image/")) {
        return { replacement: { ...obj, shot: { mediaType: shot.mediaType, content: "" } }, chars: IMAGE_TOKENS * 4, shot: { mediaType: shot.mediaType } };
      }
    }
  }
  const type = v && typeof v === "object" ? (v as { type?: unknown }).type : undefined;
  // A model's own files and tool-result image/file content parts cost the same way.
  if (
    type !== "file"
    && type !== "reasoning-file"
    && type !== "image-data"
    && type !== "file-data"
    && type !== "media"
  ) {
    return null;
  }
  const part = v as { mediaType?: unknown; filename?: unknown; url?: unknown; data?: unknown };
  const chars = inlineChars(part);
  if (chars === null) return null;
  const rawMedia = typeof part.mediaType === "string" ? part.mediaType : "";
  const mediaType = rawMedia || (type === "image-data" ? "image/jpeg" : "");
  // Plain lowercase letters estimate at four characters a token.
  return { replacement: { type, mediaType, filename: part.filename, content: "" }, chars: attachmentTokens(mediaType, chars) * 4 };
}
