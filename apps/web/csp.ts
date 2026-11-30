/**
 * The content security policy of the built client, injected into index.html
 * as `<meta http-equiv="Content-Security-Policy">` at build time so the hash
 * of the inline theme script is always the hash of the bytes that ship.
 *
 * What it allows
 * - Scripts: the bundle from the app's own origin, the hashed theme script,
 *   and the hashed script of the frame that shows a bot's HTML
 *   (src/features/chat/htmlFrame). No other inline script, no eval.
 * - Frames: none by address (`frame-src 'none'`). The bot-HTML frame is a
 *   `srcdoc` frame, which that does not forbid, and the directive is what
 *   stops that frame from being navigated anywhere.
 * - Styles: own origin, plus inline styles (React `style` attributes and the
 *   markdown renderer set them; style injection cannot run code).
 * - Fonts: own origin and `data:` (Vite inlines the smallest font files).
 * - Images: own origin, `data:` and `blob:` only. Remote images in messages are
 *   shown as links (src/lib/remoteMedia.ts); this is the backstop.
 * - Connections (fetch, the event and chat streams):
 *   - web build: the page's own origin, the origin of `VITE_API_URL` if set,
 *     and any origins listed in `BOTYARD_CSP_CONNECT_SRC` (space separated).
 *     A server address chosen per device in Settings must be one of those; the
 *     client refuses others with a plain sentence (lib/connection.ts).
 *   - native build (`build:native`, the desktop and mobile shells): the server
 *     address is chosen on each device after the build, so any `https:` and
 *     `http:` origin is allowed. That cannot be narrowed by a policy fixed at
 *     build time. The mobile copy step removes `http:` unless the LAN opt-in is
 *     on (apps/mobile/after-copy.mjs).
 *
 * Known report: zod (used by the AI SDK to check stream chunks) probes whether
 * `Function("")` is allowed, inside a try/catch, to decide on its fast path.
 * The policy blocks it, which is logged as a `script-src` violation once per
 * page load; zod then uses its normal path. Nothing needs eval.
 *
 * Not settable from a meta tag, so a web deployment must send these as
 * response headers (see docs/security/client-headers.md): `frame-ancestors`
 * (clickjacking), `Strict-Transport-Security`, `X-Content-Type-Options`,
 * `Referrer-Policy`. Report-only mode and `report-to` also need headers.
 */
import { createHash } from "node:crypto";
import type { Plugin } from "vite";
import { FRAME_SCRIPT_HASH } from "./src/features/chat/htmlFrame/policy.ts";

export interface PolicyInput {
  /** `'sha256-…'` sources for the inline scripts in index.html. */
  scriptHashes: string[];
  /** Extra `connect-src` sources beyond `'self'`. */
  connect: string[];
}

export function buildPolicy({ scriptHashes, connect }: PolicyInput): string {
  return [
    "default-src 'self'",
    `script-src 'self' ${scriptHashes.join(" ")}`.trim(),
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    // Vite inlines small font files as data: URLs.
    "font-src 'self' data:",
    `connect-src ${["'self'", ...connect].join(" ")}`,
    "manifest-src 'self'",
    "worker-src 'self' blob:",
    "media-src 'self' data: blob:",
    "object-src 'none'",
    "frame-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join("; ");
}

/** The hash source for every inline `<script>` (one with no `src`) in a page. */
export function inlineScriptHashes(html: string): string[] {
  const out: string[] = [];
  for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    if (/\bsrc\s*=/i.test(m[1] ?? "")) continue;
    out.push(`'sha256-${createHash("sha256").update(m[2] ?? "").digest("base64")}'`);
  }
  return out;
}

/** Origins named in an env value: each must be an absolute http(s) URL; anything else stops the build. */
export function connectOrigins(apiUrl: string | undefined, extra: string | undefined): string[] {
  const out = new Set<string>();
  const add = (raw: string, from: string) => {
    const url = URL.parse(raw);
    if (!url || !/^https?:$/.test(url.protocol)) throw new Error(`${from}: "${raw}" is not an absolute http(s) address.`);
    out.add(url.origin);
  };
  if (apiUrl) add(apiUrl, "VITE_API_URL");
  for (const raw of (extra ?? "").split(/\s+/).filter(Boolean)) add(raw, "BOTYARD_CSP_CONNECT_SRC");
  return [...out];
}

/**
 * The dev server cannot carry the full policy (Vite's own inline scripts would be refused), but it
 * can carry the one directive that keeps the bot-HTML frame from being navigated: without it a page
 * that got a link or a redirect past the sanitiser would load another site inside the chat.
 */
export function devFramePolicy(): Plugin {
  return {
    name: "botyard-dev-frame-policy",
    apply: "serve",
    transformIndexHtml: (html) => html.replace(/<head>/i, `<head>\n    <meta http-equiv="Content-Security-Policy" content="frame-src 'none'" />`),
  };
}

/** Vendor WebSocket origins used by browser-direct live voice transports (Gemini Live, xAI Grok Voice). */
export const VOICE_WSS_ORIGINS = [
  "wss://generativelanguage.googleapis.com",
  "wss://api.x.ai",
] as const;

export function contentSecurityPolicy(env: { apiUrl?: string; extraConnect?: string } = {}): Plugin {
  let native = false;
  let connect: string[] = [];
  return {
    name: "botyard-csp",
    apply: "build",
    config(config) {
      native = config.base === "./";
      const apiConnect = native ? [] : connectOrigins(env.apiUrl, env.extraConnect);
      connect = native ? ["https:", "http:", "wss:"] : [...apiConnect, ...VOICE_WSS_ORIGINS];
      // The client checks a typed server address against the HTTP(S) API origins only (web build).
      return native ? {} : { define: { "import.meta.env.BOTYARD_CSP_CONNECT": JSON.stringify(apiConnect) } };
    },
    transformIndexHtml: {
      order: "post",
      handler(html) {
        // The frame that shows a bot's HTML is a srcdoc frame: it inherits this policy, so its one script must be allowed here too.
        const policy = buildPolicy({ scriptHashes: [...inlineScriptHashes(html), FRAME_SCRIPT_HASH], connect });
        const meta = `<meta http-equiv="Content-Security-Policy" content="${policy}" />`;
        // After the charset (which must come first), before anything the policy governs.
        if (/<meta charset="utf-8" \/>/i.test(html)) return html.replace(/(<meta charset="utf-8" \/>)/i, `$1\n    ${meta}`);
        return html.replace(/<head>/i, `<head>\n    ${meta}`);
      },
    },
  };
}
