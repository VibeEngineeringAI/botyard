import { realpathSync, statSync } from "node:fs";
import type { Stats } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { extname, isAbsolute, join, relative, resolve } from "node:path";
import type { MiddlewareHandler } from "hono";

const MIME_TYPES: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".gif": "image/gif",
  ".htm": "text/html; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".xml": "application/xml; charset=utf-8",
};

const IMMUTABLE_CACHE = "public, max-age=31536000, immutable";
const NO_STORE_CACHE = "no-store";
/** Icons, the manifest and other files outside /assets keep their names across builds: cached briefly, then revalidated by ETag. */
const PUBLIC_FILE_CACHE = "public, max-age=600";
/** Read on every load so a new build (or a new service worker) is picked up at once. */
const ALWAYS_REVALIDATED = new Set(["index.html", "sw.js"]);

/**
 * The build writes `<asset>.br` and `<asset>.gz` beside hashed text assets (apps/web/vite.config.ts,
 * precompressAssets). Preferred in this order when the client accepts them.
 */
const PRECOMPRESSED = [
  { encoding: "br", suffix: ".br" },
  { encoding: "gzip", suffix: ".gz" },
] as const;
const COMPRESSIBLE_EXTENSIONS = new Set([".js", ".mjs", ".css", ".svg", ".json", ".wasm", ".webmanifest"]);

/**
 * The content codings an `Accept-Encoding` header allows, by name; `q=0` refuses one, and `*` stands
 * for any not named. Plain string handling: this runs on unauthenticated input.
 */
export function acceptedEncodings(header: string | undefined): Set<string> {
  const accepted = new Set<string>();
  if (!header) return accepted;
  const refused = new Set<string>();
  let wildcard = false;
  for (const part of header.split(",")) {
    const [rawName, ...params] = part.split(";");
    const name = rawName?.trim().toLowerCase();
    if (!name) continue;
    const q = params.map((p) => p.trim().toLowerCase()).find((p) => p.startsWith("q="));
    const weight = q === undefined ? 1 : Number(q.slice(2));
    const allowed = Number.isFinite(weight) && weight > 0;
    if (name === "*") wildcard = allowed;
    else if (allowed) accepted.add(name);
    else refused.add(name);
  }
  if (wildcard) for (const { encoding } of PRECOMPRESSED) if (!refused.has(encoding)) accepted.add(encoding);
  return accepted;
}

/** A weak validator from size and modification time: cheap, and changes whenever the file is replaced. */
function etagFor(stats: Pick<Stats, "size" | "mtimeMs">): string {
  return `W/"${stats.size.toString(16)}-${Math.trunc(stats.mtimeMs).toString(16)}"`;
}

/** RFC 9110 weak comparison of `If-None-Match` against one ETag. */
function etagMatches(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  if (header.trim() === "*") return true;
  const opaque = (tag: string) => tag.trim().replace(/^W\//, "");
  return header.split(",").some((tag) => opaque(tag) === opaque(etag));
}

export function isStaticWebPath(path: string): boolean {
  if (path === "/api" || path.startsWith("/api/")) return false;
  if (path === "/hooks" || path.startsWith("/hooks/")) return false;
  return true;
}

function isInsideRoot(realRoot: string, candidate: string): boolean {
  const rel = relative(realRoot, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function contentTypeFor(filePath: string): string {
  return MIME_TYPES[extname(filePath).toLowerCase()] ?? "application/octet-stream";
}

function staticHeaders(cacheControl: string): Headers {
  const headers = new Headers();
  headers.set("Content-Security-Policy", "frame-ancestors 'none'");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("Cache-Control", cacheControl);
  return headers;
}

function staticError(status: number, message: string, method: string): Response {
  const headers = staticHeaders(NO_STORE_CACHE);
  headers.set("Content-Type", "text/plain; charset=utf-8");
  return new Response(method === "HEAD" ? null : message, { status, headers });
}

interface ServeOptions {
  size?: number;
  /** The coding of `filePath`'s bytes when it is a precompressed variant; `Content-Type` still names the original. */
  encoding?: string;
  contentType?: string;
  extraHeaders?: Record<string, string>;
}

async function serveFile(filePath: string, method: string, cacheControl: string, options: ServeOptions = {}): Promise<Response> {
  const headers = staticHeaders(cacheControl);
  headers.set("Content-Type", options.contentType ?? contentTypeFor(filePath));
  if (options.encoding) headers.set("Content-Encoding", options.encoding);
  for (const [name, value] of Object.entries(options.extraHeaders ?? {})) headers.set(name, value);
  if (method === "HEAD") {
    const byteLength = options.size ?? (await stat(filePath)).size;
    headers.set("Content-Length", String(byteLength));
    return new Response(null, { status: 200, headers });
  }
  const body = await readFile(filePath);
  headers.set("Content-Length", String(body.byteLength));
  return new Response(body, { status: 200, headers });
}

/** Why `BOTYARD_WEB_DIR` was rejected. `configured` is the path as given, trimmed. */
export type StaticWebDirProblem = { configured: string; reason: "missing" | "not_directory" | "no_index" };

/** `dir` is the canonical web root, or null when static serving is off; `problem` is set when a configured path was rejected. */
export type StaticWebDirCheck = { dir: string; problem?: undefined } | { dir: null; problem?: StaticWebDirProblem };

/**
 * Validates `BOTYARD_WEB_DIR` at startup. The directory must exist and contain an
 * `index.html` inside it.
 */
export function checkStaticWebDir(webDir: string | undefined): StaticWebDirCheck {
  const trimmed = webDir?.trim();
  if (!trimmed) return { dir: null };
  let realRoot: string;
  try {
    realRoot = realpathSync(trimmed);
  } catch {
    return { dir: null, problem: { configured: trimmed, reason: "missing" } };
  }
  if (!statSync(realRoot).isDirectory()) return { dir: null, problem: { configured: trimmed, reason: "not_directory" } };
  const indexPath = join(realRoot, "index.html");
  try {
    if (statSync(indexPath).isFile() && isInsideRoot(realRoot, realpathSync(indexPath))) return { dir: realRoot };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR" && code !== "EACCES") throw error;
  }
  return { dir: null, problem: { configured: trimmed, reason: "no_index" } };
}

/** A plain sentence saying why the configured web directory was rejected. */
export function describeStaticWebDirProblem(problem: StaticWebDirProblem): string {
  switch (problem.reason) {
    case "missing":
      return `BOTYARD_WEB_DIR (${problem.configured}) does not exist.`;
    case "not_directory":
      return `BOTYARD_WEB_DIR (${problem.configured}) is not a directory.`;
    case "no_index":
      return `BOTYARD_WEB_DIR (${problem.configured}) has no readable index.html.`;
  }
}

/**
 * The best precompressed variant of `realFile` the client accepts, if one was built. Variants are
 * looked up beside the file and must resolve inside the web root like any other file.
 */
async function precompressedVariant(realRoot: string, realFile: string, accepted: Set<string>): Promise<{ path: string; encoding: string; size: number } | undefined> {
  for (const { encoding, suffix } of PRECOMPRESSED) {
    if (!accepted.has(encoding)) continue;
    const candidate = realFile + suffix;
    try {
      const stats = await stat(candidate);
      if (!stats.isFile()) continue;
      const real = await realpath(candidate);
      if (!isInsideRoot(realRoot, real)) continue;
      return { path: real, encoding, size: stats.size };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
    }
  }
  return undefined;
}

/**
 * Validates `BOTYARD_WEB_DIR` at startup and returns its canonical real path when
 * it exists as a directory containing an `index.html` inside that directory.
 */
export function resolveStaticWebDir(
  webDir: string | undefined,
  log?: (scope: string, message: string, fields?: Record<string, unknown>) => void,
): string | null {
  const check = checkStaticWebDir(webDir);
  if (check.problem) log?.("server", `${describeStaticWebDirProblem(check.problem)} Static web serving is disabled.`);
  return check.dir;
}

/**
 * Serves a built SPA from `webDir` for `GET` and `HEAD` requests outside `/api` and `/hooks`.
 * Mount before API authentication so visitors can load the web client before signing in.
 */
export function createStaticWebMiddleware(webDir: string): MiddlewareHandler {
  const realRoot = realpathSync(webDir);
  const indexFile = join(realRoot, "index.html");

  return async (c, next) => {
    const method = c.req.method;
    if (method !== "GET" && method !== "HEAD") return next();
    const rawPath = c.req.path;
    if (!isStaticWebPath(rawPath)) return next();

    // Node's IncomingMessage keeps the un-normalized request target before WHATWG URL parsing collapses dot segments.
    const incomingUrl = (c.env as { incoming?: { url?: string } } | undefined)?.incoming?.url;
    const rawTarget = incomingUrl ? incomingUrl.split(/[?#]/, 1)[0] ?? "" : undefined;
    const pathsToCheck = rawTarget && rawTarget !== rawPath ? [rawTarget, rawPath] : [rawPath];

    let decoded = "";
    for (const candidatePath of pathsToCheck) {
      if (candidatePath.includes("\0") || /%00/i.test(candidatePath)) {
        return staticError(400, "Invalid path.", method);
      }
      try {
        decoded = decodeURIComponent(candidatePath);
      } catch {
        return staticError(400, "Invalid path.", method);
      }
      if (decoded.includes("\0") || decoded.includes("\\")) {
        return staticError(400, "Invalid path.", method);
      }
      if (decoded.split("/").some((segment) => segment === "..")) {
        return staticError(400, "Invalid path.", method);
      }
    }

    const relativePath = decoded.replace(/^\/+/, "");
    const isAssetPath = decoded === "/assets" || decoded.startsWith("/assets/");

    if (relativePath !== "") {
      const candidate = resolve(realRoot, relativePath);
      if (!isInsideRoot(realRoot, candidate)) {
        return staticError(403, "Forbidden.", method);
      }
      try {
        const stats = await stat(candidate);
        if (stats.isFile()) {
          const realCandidate = await realpath(candidate);
          if (!isInsideRoot(realRoot, realCandidate)) {
            return staticError(403, "Forbidden.", method);
          }
          if (isAssetPath) {
            if (!COMPRESSIBLE_EXTENSIONS.has(extname(realCandidate).toLowerCase())) {
              return serveFile(realCandidate, method, IMMUTABLE_CACHE, { size: stats.size });
            }
            const vary = { Vary: "Accept-Encoding" };
            const variant = await precompressedVariant(realRoot, realCandidate, acceptedEncodings(c.req.header("accept-encoding")));
            if (variant) {
              return serveFile(variant.path, method, IMMUTABLE_CACHE, { size: variant.size, encoding: variant.encoding, contentType: contentTypeFor(realCandidate), extraHeaders: vary });
            }
            return serveFile(realCandidate, method, IMMUTABLE_CACHE, { size: stats.size, extraHeaders: vary });
          }
          if (ALWAYS_REVALIDATED.has(relativePath)) return serveFile(realCandidate, method, NO_STORE_CACHE, { size: stats.size });
          const etag = etagFor(stats);
          if (etagMatches(c.req.header("if-none-match"), etag)) {
            const headers = staticHeaders(PUBLIC_FILE_CACHE);
            headers.set("ETag", etag);
            return new Response(null, { status: 304, headers });
          }
          return serveFile(realCandidate, method, PUBLIC_FILE_CACHE, { size: stats.size, extraHeaders: { ETag: etag } });
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
      }
    }

    if (isAssetPath) {
      return staticError(404, "Not found.", method);
    }

    const realIndex = await realpath(indexFile);
    if (!isInsideRoot(realRoot, realIndex)) {
      return staticError(403, "Forbidden.", method);
    }
    return serveFile(realIndex, method, NO_STORE_CACHE);
  };
}

const JSON_CONTENT_TYPE = /^application\/(?:[\w.+-]+\+)?json\s*(?:;|$)/i;
const NO_TRANSFORM = /(?:^|,)\s*no-transform\s*(?:,|$)/i;
/** Below this a gzip header and trailer cost about what compression saves. */
const COMPRESS_MIN_BYTES = 1024;

function addVaryAcceptEncoding(headers: Headers): void {
  const vary = headers.get("Vary");
  if (vary === "*" || (vary && /(?:^|,)\s*accept-encoding\s*(?:,|$)/i.test(vary))) return;
  headers.set("Vary", vary ? `${vary}, Accept-Encoding` : "Accept-Encoding");
}

/**
 * Gzips JSON answers for clients that accept it, for the layout where Node serves everything itself
 * (behind nginx or another proxy that compresses, this finds them already encoded and leaves them).
 * Only JSON: event streams (`/api/events`, chat turns) must reach the client chunk by chunk, and file
 * downloads keep their length and byte ranges. A body of unknown length is read only until it is
 * known to be worth compressing, then streamed through.
 */
export function compressJsonResponses(): MiddlewareHandler {
  return async (c, next) => {
    await next();
    const res = c.res;
    if (c.req.method === "HEAD" || !res.body || res.status === 204 || res.status === 206 || res.status === 304) return;
    if (!JSON_CONTENT_TYPE.test(res.headers.get("Content-Type") ?? "")) return;
    if (res.headers.has("Content-Encoding") || res.headers.has("Content-Disposition") || res.headers.has("Content-Range")) return;
    if (NO_TRANSFORM.test(res.headers.get("Cache-Control") ?? "")) return;
    const declared = res.headers.get("Content-Length");
    if (declared !== null && Number(declared) < COMPRESS_MIN_BYTES) return;
    if (!acceptedEncodings(c.req.header("accept-encoding")).has("gzip")) {
      // Rewrapped first: a response's own headers may be read-only.
      c.res = new Response(res.body, res);
      addVaryAcceptEncoding(c.res.headers);
      return;
    }

    const reader = res.body.getReader();
    const head: Uint8Array<ArrayBuffer>[] = [];
    let size = 0;
    if (declared === null) {
      while (size < COMPRESS_MIN_BYTES) {
        const chunk = await reader.read();
        if (chunk.done) {
          // Small after all: sent as it is.
          const whole = new Uint8Array(size);
          let at = 0;
          for (const part of head) {
            whole.set(part, at);
            at += part.byteLength;
          }
          c.res = new Response(whole, res);
          c.res.headers.set("Content-Length", String(size));
          addVaryAcceptEncoding(c.res.headers);
          return;
        }
        head.push(chunk.value);
        size += chunk.value.byteLength;
      }
    }
    const body = new ReadableStream<BufferSource>({
      start(controller) {
        for (const part of head) controller.enqueue(part);
      },
      async pull(controller) {
        const chunk = await reader.read();
        if (chunk.done) controller.close();
        else controller.enqueue(chunk.value);
      },
      cancel(reason) {
        return reader.cancel(reason);
      },
    });
    c.res = new Response(body.pipeThrough(new CompressionStream("gzip")), res);
    c.res.headers.delete("Content-Length");
    c.res.headers.set("Content-Encoding", "gzip");
    addVaryAcceptEncoding(c.res.headers);
    const etag = c.res.headers.get("ETag");
    if (etag && !etag.startsWith("W/")) c.res.headers.set("ETag", `W/${etag}`);
  };
}
