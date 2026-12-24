import { createHash } from "node:crypto";
import type { MiddlewareHandler } from "hono";
import { isStaticWebPath, type StaticWebDirProblem } from "./static-web.ts";

/** The Vite dev server's default port (apps/web/vite.config.ts and scripts/dev.mjs). */
export const WEB_DEV_URL = "http://localhost:5181";

const STYLE = `
:root { --ground: #f6f7f9; --surface: #ffffff; --sunken: #eef0f4; --ink: #14161a; --muted: #5b6370; --line: #e3e6eb; --accent: #2f5bea; --danger: #b42318; color-scheme: light dark; }
@media (prefers-color-scheme: dark) {
  :root { --ground: #0e1014; --surface: #171a20; --sunken: #0a0c0f; --ink: #eceef2; --muted: #9aa3b2; --line: #262a33; --accent: #7c9bff; --danger: #f97066; }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--ground); color: var(--ink); font: 15px/1.55 system-ui, -apple-system, "Segoe UI", sans-serif; }
main { max-width: 46rem; margin: 3rem auto; padding: 2rem; background: var(--surface); border: 1px solid var(--line); border-radius: 12px; }
h1 { margin: 0 0 0.5rem; font-size: 1.4rem; }
h2 { margin: 1.75rem 0 0.5rem; font-size: 1rem; }
p { margin: 0.5rem 0; }
.muted { color: var(--muted); }
.problem { margin: 1rem 0; padding: 0.75rem 1rem; border: 1px solid var(--danger); border-radius: 8px; color: var(--danger); }
pre { margin: 0.5rem 0; padding: 0.75rem 1rem; overflow-x: auto; background: var(--sunken); border: 1px solid var(--line); border-radius: 8px; }
code { font: 0.9em ui-monospace, Menlo, Consolas, monospace; }
a { color: var(--accent); }
@media (max-width: 46rem) { main { margin: 0; border: 0; border-radius: 0; } }
`;

const CSP = [
  "default-src 'none'",
  `style-src 'sha256-${createHash("sha256").update(STYLE).digest("base64")}'`,
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

/** The page is public, so it says what is wrong without the server's own path; the startup log names it. */
const problemText: Record<StaticWebDirProblem["reason"], string> = {
  missing: "BOTYARD_WEB_DIR is set, but that path does not exist.",
  not_directory: "BOTYARD_WEB_DIR is set, but that path is not a directory.",
  no_index: "BOTYARD_WEB_DIR is set, but that directory has no readable index.html.",
};

/** The page shown to a browser that opens the API server while it is not serving the web client. */
export function webHelpPage(problem?: StaticWebDirProblem): string {
  const problemHtml = problem
    ? `<p class="problem">${problemText[problem.reason]} The server's startup log names the path. Fix it or unset it, then restart the server.</p>`
    : "";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Botyard API server</title>
<style>${STYLE}</style>
</head>
<body>
<main>
<h1>This is the Botyard API server</h1>
<p>The server is running, but it is not serving the web app. Open the web app one of these two ways.</p>
${problemHtml}
<h2>For development</h2>
<p>Stop this server. From the repository root, start the server and the web app together, then open <a href="${WEB_DEV_URL}">${WEB_DEV_URL}</a>.</p>
<pre><code>pnpm dev</code></pre>
<h2>As a single process</h2>
<p>Build the web app once, then start the server with <code>BOTYARD_WEB_DIR</code> pointing at the build. Run both from the repository root.</p>
<pre><code>pnpm --filter @botyard/web build
BOTYARD_WEB_DIR=$PWD/apps/web/dist pnpm --filter @botyard/server start</code></pre>
<p class="muted">Check that the API is up at <a href="/api/health">/api/health</a>.</p>
</main>
</body>
</html>
`;
}

/** The one startup line logged when the server is not serving the web client. */
export function webHelpLogLine(publicUrl: string): string {
  return `The web app is not being served from this server. Run \`pnpm dev\` and open ${WEB_DEV_URL}, or build it and set BOTYARD_WEB_DIR. Open ${publicUrl}/ in a browser for details.`;
}

function wantsHtml(accept: string | undefined): boolean {
  return !!accept && /(^|[\s,])text\/html(\s*[;,]|\s*$)/i.test(accept);
}

/**
 * Answers browser page loads outside `/api` and `/hooks` with a page explaining how to open
 * the web app. Mount only when static web serving is off, before API authentication.
 */
export function createWebHelpMiddleware(problem?: StaticWebDirProblem): MiddlewareHandler {
  const page = webHelpPage(problem);
  return async (c, next) => {
    const method = c.req.method;
    if (method !== "GET" && method !== "HEAD") return next();
    if (!isStaticWebPath(c.req.path) || !wantsHtml(c.req.header("accept"))) return next();
    const headers = new Headers({
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": CSP,
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Cache-Control": "no-store",
    });
    return new Response(method === "HEAD" ? null : page, { status: 200, headers });
  };
}
