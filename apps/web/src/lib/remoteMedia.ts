/**
 * What may load by itself. A message, tool result or readme can name any URL;
 * loading it as an image would make every viewer's browser call that address
 * (telling it who looked, and reaching into their local network). So only
 * images carried in the message itself (`data:`/`blob:`) or served by this
 * app or its configured server are shown inline; anything else becomes a link
 * with its host visible, opened only when the person clicks it.
 */
import { getApiBaseUrl } from "./connection.ts";

/** Origins whose images may load without a click: the page's own and the configured server's. */
function trustedOrigins(): string[] {
  const out: string[] = [];
  const here = globalThis.location?.origin;
  if (here && here !== "null") out.push(here);
  const api = URL.parse(getApiBaseUrl(), globalThis.location?.href);
  if (api && /^https?:$/.test(api.protocol)) out.push(api.origin);
  return out;
}

/** The URL to put in `<img src>`, or null when the image must be shown as a link instead. */
export function inlineImageSrc(url: unknown): string | null {
  if (typeof url !== "string" || !url) return null;
  if (/^data:image\/[a-z0-9.+-]+[;,]/i.test(url)) return url;
  if (url.startsWith("blob:")) return url;
  const parsed = URL.parse(url, globalThis.location?.href);
  if (!parsed || !/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password) return null;
  return trustedOrigins().includes(parsed.origin) ? parsed.href : null;
}

/** A URL a person may open by clicking: http(s) only (never `javascript:`), with its host for display. */
export function clickableUrl(url: unknown): { href: string; host: string } | null {
  if (typeof url !== "string" || !url) return null;
  const parsed = URL.parse(url, globalThis.location?.href);
  if (!parsed || !/^https?:$/.test(parsed.protocol)) return null;
  return { href: parsed.href, host: parsed.host };
}
