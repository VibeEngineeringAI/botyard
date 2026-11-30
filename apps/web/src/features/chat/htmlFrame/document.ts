/**
 * The document a bot's HTML is shown in (the `show_html` tool).
 *
 * The HTML comes from a model, and a model can be talked into anything by a
 * web page or file it read. So the page is treated as hostile. It is first
 * reduced to an allowlist of tags and attributes (sanitize.ts), then shown in
 * an <iframe> that holds it on four sides:
 *
 * 1. Its own origin. `sandbox="allow-scripts"` without `allow-same-origin`
 *    gives the frame an origin of its own: it cannot touch the app's page,
 *    cookies or storage, cannot open windows, submit forms, show dialogs or
 *    navigate the tab.
 * 2. No scripts of its own. The frame's policy allows exactly one script, by
 *    hash: the few lines below that report the page's height. Every script,
 *    event handler and `javascript:` link the model writes is refused by the
 *    browser. (`allow-scripts` is there for those few lines only.)
 * 3. No network. `default-src 'none'`: nothing is fetched, by any tag or
 *    style. Images and fonts must be `data:` URLs.
 * 4. No way out. The app's own policy keeps `frame-src 'none'`, so the frame
 *    cannot be navigated anywhere, by a link, a redirect or anything else.
 *
 * The frame document is built here as a string and given to the iframe as
 * `srcdoc`, so there is no URL that serves model HTML and nothing to
 * authenticate. A `srcdoc` frame also inherits the app's policy, which is why
 * the app's policy must allow the same script hash (see csp.ts).
 */

import { openableLink, sanitizeFrameHtml } from "./sanitize.ts";

import { FRAME_POLICY, FRAME_SCRIPT } from "./policy.ts";

export { FRAME_POLICY, FRAME_SANDBOX, FRAME_SCRIPT, FRAME_SCRIPT_HASH } from "./policy.ts";
export { LINK_ATTRIBUTE, openableLink, sanitizeFrameHtml } from "./sanitize.ts";

export type FrameTheme = "light" | "dark";

/**
 * Colours a page can use so it matches the chat in either theme. The names
 * are the ones the `show_html` tool's description gives the model.
 */
const TOKENS: Record<FrameTheme, Record<string, string>> = {
  light: {
    background: "#f6f7f9", foreground: "#14161a", muted: "#5b6370", card: "#ffffff", border: "#e3e6eb",
    accent: "#2f5bea", success: "#0b7a5f", warning: "#c2410c", danger: "#b42318",
    "chart-1": "#2f5bea", "chart-2": "#0b7a5f", "chart-3": "#c2410c", "chart-4": "#7c3aed", "chart-5": "#b42318", "chart-6": "#0e7490",
  },
  dark: {
    background: "#0e1014", foreground: "#eceef2", muted: "#9aa3b2", card: "#171a20", border: "#262a33",
    accent: "#7c9bff", success: "#34d399", warning: "#fb923c", danger: "#f97066",
    "chart-1": "#7c9bff", "chart-2": "#34d399", "chart-3": "#fb923c", "chart-4": "#c4b5fd", "chart-5": "#f97066", "chart-6": "#67e8f9",
  },
};

/** The colours of a picture of a page: what is behind it in the chat, and the edge of the card it is drawn on. */
export function frameColors(theme: FrameTheme): { background: string; border: string } {
  return { background: TOKENS[theme].background!, border: TOKENS[theme].border! };
}

function baseStyles(theme: FrameTheme): string {
  const tokens = Object.entries(TOKENS[theme]).map(([name, value]) => `--${name}:${value}`).join(";");
  return (
    `:root{color-scheme:${theme};${tokens};--radius:10px;--font-sans:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;` +
    "--font-mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}" +
    // An 8px gutter so focus rings and shadows are not cut off at the frame's edge. The page itself has no background.
    // The scrollbar's space is kept whether or not one is drawn. Otherwise a drawing that scales with the width
    // overflows the height it reported the moment the scrollbar goes away, and the scrollbar stays for good.
    "html{margin:0;padding:8px;scrollbar-gutter:stable both-edges;background:transparent;color:var(--foreground);font:14px/1.5 var(--font-sans);-webkit-text-size-adjust:100%}" +
    "body{margin:0}*,*::before,*::after{box-sizing:border-box}img,svg,canvas{max-width:100%}table{border-collapse:collapse}"
  );
}

/**
 * The whole frame document for a model's HTML. The policy comes first, before
 * anything it governs; the script runs before the model's HTML is parsed. The
 * HTML is placed as it is: the browser's own parser reads it inside the
 * sandbox, which is the one place it is safe to.
 */
export function frameDocument(html: string, theme: FrameTheme): string {
  // Callers pass sanitised HTML (see buildFrame); this function only wraps it.
  return (
    '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    `<meta http-equiv="Content-Security-Policy" content="${FRAME_POLICY}">` +
    '<meta name="referrer" content="no-referrer"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    `<style>${baseStyles(theme)}</style><script>${FRAME_SCRIPT}</script></head><body>${html}</body></html>`
  );
}

/** Messages the frame's script sends. Anything else a frame posts is ignored. */
export type FrameMessage = { kind: "size"; height: number } | { kind: "link"; href: string } | { kind: "expand" };

export const FRAME_MIN_HEIGHT = 40;
export const FRAME_MAX_HEIGHT = 2000;

/** Reads a message from a frame, trusting nothing about it. */
export function readFrameMessage(data: unknown): FrameMessage | null {
  if (typeof data !== "object" || data === null) return null;
  const message = data as { botyardFrame?: unknown; height?: unknown; href?: unknown };
  if (message.botyardFrame === "expand") return { kind: "expand" };
  if (message.botyardFrame === "size" && typeof message.height === "number" && Number.isFinite(message.height)) {
    return { kind: "size", height: Math.min(FRAME_MAX_HEIGHT, Math.max(FRAME_MIN_HEIGHT, Math.ceil(message.height))) };
  }
  if (message.botyardFrame === "link" && typeof message.href === "string") {
    // The sanitiser only ever writes plain web addresses, but a frame's word is not taken for it.
    const href = openableLink(message.href);
    return href ? { kind: "link", href } : null;
  }
  return null;
}

/**
 * The frame document for a bot's HTML: sanitised, then wrapped. Null when the
 * HTML cannot be sanitised here, in which case nothing may be shown.
 */
export function buildFrame(html: string, theme: FrameTheme): string | null {
  const safe = sanitizeFrameHtml(html);
  return safe === null ? null : frameDocument(safe, theme);
}
