import type { Context } from "hono";
import type { AuthSettings } from "./security.ts";

type CookieSettings = Pick<AuthSettings, "cookieName" | "secureCookies">;

/** HttpOnly, SameSite=Lax, Path=/; Secure (and `__Host-` named) when the public URL is https. */
export function sessionCookie(settings: CookieSettings, value: string, maxAgeMs: number): string {
  const parts = [`${settings.cookieName}=${value}`, "Path=/", "HttpOnly", "SameSite=Lax", `Max-Age=${Math.max(0, Math.floor(maxAgeMs / 1000))}`];
  if (settings.secureCookies) parts.push("Secure");
  return parts.join("; ");
}

export function clearCookie(name: string, settings: Pick<AuthSettings, "secureCookies">): string {
  return sessionCookie({ cookieName: name, secureCookies: settings.secureCookies }, "", 0);
}

export function cookieValue(c: Context, name: string): string | undefined {
  const header = c.req.header("cookie");
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    if (part.slice(0, index).trim() === name) return part.slice(index + 1).trim() || undefined;
  }
  return undefined;
}
