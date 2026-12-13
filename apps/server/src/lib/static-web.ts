import { realpathSync, statSync } from "node:fs";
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

async function serveFile(filePath: string, method: string, cacheControl: string, size?: number): Promise<Response> {
  const headers = staticHeaders(cacheControl);
  headers.set("Content-Type", contentTypeFor(filePath));
  if (method === "HEAD") {
    const byteLength = size ?? (await stat(filePath)).size;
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
          const cacheControl = isAssetPath ? IMMUTABLE_CACHE : NO_STORE_CACHE;
          return serveFile(realCandidate, method, cacheControl, stats.size);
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
