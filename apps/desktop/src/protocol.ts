import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import path from "node:path";

const types: Record<string, string> = {
  ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2",
  ".webmanifest": "application/manifest+json", ".svg": "image/svg+xml", ".png": "image/png",
};

export async function serve(root: string, request: Request): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") return new Response(null, { status: 405 });
  const url = new URL(request.url);
  if (url.protocol !== "app:" || url.host !== "botyard" || url.username || url.password) return new Response(null, { status: 403 });
  const name = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
  const type = types[path.extname(name)];
  if (!type || !/^[\w@.-]+(?:\/[\w@.-]+)*$/.test(name) || name.split("/").some(s => s.startsWith("."))) {
    return new Response(null, { status: 404 });
  }
  try {
    const file = await realpath(path.join(root, name));
    if (!file.startsWith(root + path.sep)) return new Response(null, { status: 403 });
    const data = await readFile(file);
    // Vite preserves the theme bootstrap in index.html. Authorize its exact bytes.
    const page = name === "index.html" ? data.toString() : "";
    const hashes = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)]
      .map(m => "'sha256-" + createHash("sha256").update(m[1]!).digest("base64") + "'");
    // The page's own policy also names the script of the frame that shows a bot's HTML (apps/web/csp.ts).
    // That frame inherits this response's policy too, so the same hash must be allowed here or the frame stays empty.
    const pagePolicy = /<meta http-equiv="Content-Security-Policy" content="([^"]*)"/.exec(page)?.[1] ?? "";
    for (const hash of /script-src ([^;]*)/.exec(pagePolicy)?.[1]?.match(/'sha256-[A-Za-z0-9+/=]+'/g) ?? []) {
      if (!hashes.includes(hash)) hashes.push(hash);
    }
    const csp = [
      "default-src 'none'", "script-src 'self' " + hashes.join(" "), "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob:", "font-src 'self' data:", "connect-src 'self' http: https: wss:",
      "manifest-src 'self'", "frame-ancestors 'none'", "base-uri 'none'", "form-action 'none'",
    ].join("; ");
    return new Response(request.method === "HEAD" ? null : new Uint8Array(data), {
      headers: { "Content-Type": type, "Content-Security-Policy": csp, "X-Content-Type-Options": "nosniff" },
    });
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "EISDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return new Response(null, { status: 404 });
    throw error;
  }
}
