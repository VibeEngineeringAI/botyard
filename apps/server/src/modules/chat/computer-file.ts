import { tool, type ToolSet } from "ai";
import type { Context } from "hono";
import { z } from "zod";
import { keys, newId, type ObjectRange } from "@botyard/core";
import { notFound, type AppContext } from "../../context.ts";
import type { LeaseManager } from "./tools.ts";

const MiB = 1024 * 1024;
const fileIdPattern = /^file_[0-9a-hjkmnp-tv-z]{26}$/;
/** Display names are kept short enough that, percent-encoded, they fit any backend's object metadata. */
const NAME_CHARS = 120;

/**
 * The types a shared file is served as, by extension. Anything else is a plain download.
 * Nothing a browser would run or lay out as a page (HTML, SVG, XML) is ever named here, and
 * the route serves every file as an attachment besides.
 */
const mediaTypes: Record<string, string> = {
  mp4: "video/mp4", m4v: "video/mp4", webm: "video/webm", mov: "video/quicktime", mkv: "video/x-matroska",
  mp3: "audio/mpeg", m4a: "audio/mp4", aac: "audio/aac", ogg: "audio/ogg", opus: "audio/ogg", wav: "audio/wav", flac: "audio/flac",
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
  pdf: "application/pdf", zip: "application/zip", gz: "application/gzip", tar: "application/x-tar",
  txt: "text/plain", md: "text/plain", csv: "text/plain", json: "text/plain", srt: "text/plain", vtt: "text/plain", log: "text/plain",
};

export function sharedMediaType(name: string): string {
  const extension = /\.([A-Za-z0-9]{1,5})$/.exec(name)?.[1]?.toLowerCase();
  return (extension && mediaTypes[extension]) || "application/octet-stream";
}

/** A file name safe to show and to put in a header: no path, no control characters, never empty. */
export function sharedFileName(path: string, wanted?: string): string {
  const base = (wanted ?? path).split(/[\\/]/).pop() ?? "";
  // Control characters, and the bidirectional overrides that can disguise an extension.
  const clean = base.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, "").trim();
  if (!clean || clean === "." || clean === "..") return "file";
  if ([...clean].length <= NAME_CHARS) return clean;
  const extension = /\.[A-Za-z0-9]{1,5}$/.exec(clean)?.[0] ?? "";
  return [...clean.slice(0, clean.length - extension.length)].slice(0, NAME_CHARS - extension.length).join("").trimEnd() + extension;
}

export interface SharedFileLimits {
  /** Largest single file a bot may share (BOTYARD_SHARED_FILE_MAX_MIB). */
  maxFileBytes: number;
  /** Most bytes of shared files one conversation keeps (BOTYARD_SHARED_FILES_PER_CHAT_MIB). */
  maxConversationBytes: number;
}

function mebibytes(env: Record<string, string | undefined>, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback * MiB;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) throw new Error(`${name} must be a positive whole number.`);
  return value * MiB;
}

export function sharedFileLimits(env: Record<string, string | undefined>): SharedFileLimits {
  const maxFileBytes = mebibytes(env, "BOTYARD_SHARED_FILE_MAX_MIB", 1024);
  return { maxFileBytes, maxConversationBytes: Math.max(maxFileBytes, mebibytes(env, "BOTYARD_SHARED_FILES_PER_CHAT_MIB", 5120)) };
}

const sharedPrefix = (conversationId: string) => keys.messageParts(conversationId, "file_");

async function sharedBytes(ctx: AppContext, conversationId: string): Promise<number> {
  let total = 0;
  let cursor: string | undefined;
  do {
    const page = await ctx.objects.list(sharedPrefix(conversationId), cursor ? { cursor } : {});
    for (const item of page.items) total += item.size;
    cursor = page.cursor;
  } while (cursor);
  return total;
}

const size = (bytes: number) => bytes >= 10 * MiB ? `${Math.round(bytes / MiB)} MiB` : `${(bytes / MiB).toFixed(1)} MiB`;

/** One copy at a time per process: each streams up to the file limit through the server's disk. */
let copying = 0;

export function computerFileTool(ctx: AppContext, lease: LeaseManager, conversationId: string, limits = sharedFileLimits(ctx.config.env)): ToolSet {
  return {
    computer_share_file: tool({
      description:
        `Give a file on your computer to everyone in this conversation as a download, up to ${size(limits.maxFileBytes)}; MP4, WebM and audio also play in the chat. A requested file is not delivered until you share it. Share only what suits this audience.`,
      inputSchema: z.object({
        path: z.string().min(1).max(4096),
        name: z.string().trim().min(1).max(300).optional().describe("Display name, with extension."),
      }),
      execute: async ({ path, name: wanted }, { abortSignal }) => {
        abortSignal?.throwIfAborted();
        const name = sharedFileName(path, wanted);
        const mediaType = sharedMediaType(name);
        if (copying >= 2) throw new Error("Other files are being shared right now. Try again shortly.");
        copying++;
        try {
          // What the conversation already holds is counted before the copy, so two copies that
          // start together can pass the limit by one file between them. The file limit bounds that.
          const held = await sharedBytes(ctx, conversationId);
          const room = limits.maxConversationBytes - held;
          if (room <= 0) {
            throw new Error(`This conversation already holds ${size(held)} of shared files, which is its limit. Files are removed when the conversation is deleted.`);
          }
          const fileId = newId("file", ctx.now());
          const key = keys.messageParts(conversationId, fileId);
          const info = await lease.run(computer => computer.storeFile(path, key, {
            maxBytes: Math.min(limits.maxFileBytes, room), contentType: mediaType, metadata: { name: encodeURIComponent(name) },
          }));
          if (abortSignal?.aborted) {
            await ctx.objects.delete(key);
            abortSignal.throwIfAborted();
          }
          return { fileId, name, mediaType, bytes: info.size };
        } finally {
          copying--;
        }
      },
    }),
  };
}

/**
 * The one range a `Range` header asks for, "unsatisfiable" when it lies outside the file, or
 * undefined to serve the whole file: no header, another unit, or several ranges, which a
 * server may answer in full.
 */
export function requestedRange(header: string | undefined, total: number): ObjectRange | "unsatisfiable" | undefined {
  const match = header === undefined ? null : /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (!match[1] && !match[2])) return undefined;
  if (!match[1]) {
    // "-500": the last 500 bytes.
    const suffix = Number(match[2]);
    if (!Number.isSafeInteger(suffix)) return undefined;
    if (suffix === 0 || total === 0) return "unsatisfiable";
    return { start: Math.max(0, total - suffix), end: total - 1 };
  }
  const start = Number(match[1]);
  const last = match[2] ? Number(match[2]) : undefined;
  if (!Number.isSafeInteger(start) || (last !== undefined && (!Number.isSafeInteger(last) || last < start))) return undefined;
  if (start >= total) return "unsatisfiable";
  return { start, end: Math.min(last ?? total - 1, total - 1) };
}

function disposition(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  const encoded = encodeURIComponent(name).replace(/['()*]/g, c => "%" + c.charCodeAt(0).toString(16).toUpperCase());
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

/**
 * Serves a shared file to a reader of its conversation (the caller has checked that), whole or
 * as the byte range a player or a resumed download asks for. Always an attachment that is never
 * sniffed: the bytes come from a bot's computer and must not run in this origin.
 */
export async function serveSharedFile(c: Context, ctx: AppContext, conversationId: string, fileId: string): Promise<Response> {
  if (!fileIdPattern.test(fileId)) throw notFound("File");
  const key = keys.messageParts(conversationId, fileId);
  const info = await ctx.objects.head(key);
  if (!info) throw notFound("File");
  let name = "file";
  try {
    name = sharedFileName(decodeURIComponent(info.metadata.name ?? "")) || name;
  } catch {
    // A name that does not decode was not written by the tool. The file is still served.
  }
  const headers: Record<string, string> = {
    "Content-Type": info.contentType ?? "application/octet-stream",
    "Content-Disposition": disposition(name),
    "Accept-Ranges": "bytes",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "private, no-store",
    "Content-Security-Policy": "default-src 'none'; sandbox",
  };
  const range = requestedRange(c.req.header("range"), info.size);
  if (range === "unsatisfiable") {
    return c.body(null, 416, { ...headers, "Content-Range": `bytes */${info.size}` });
  }
  const file = await ctx.objects.get(key, range ? { range } : {});
  // Replaced or deleted since the head: a range of another file would corrupt the download.
  if (!file || file.etag !== info.etag) {
    await file?.body.cancel();
    throw notFound("File");
  }
  if (!range) return c.body(file.body, 200, { ...headers, "Content-Length": String(info.size) });
  const end = range.end ?? info.size - 1;
  return c.body(file.body, 206, {
    ...headers, "Content-Length": String(end - range.start + 1), "Content-Range": `bytes ${range.start}-${end}/${info.size}`,
  });
}
