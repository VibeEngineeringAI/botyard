export const appUrl = "app://botyard/";

export function externalUrl(input: unknown): URL | null {
  if (typeof input !== "string") return null;
  const url = URL.parse(input);
  return url && ["http:", "https:"].includes(url.protocol) && !url.username && !url.password ? url : null;
}

export function devOrigin(input: string): string {
  const url = externalUrl(input);
  if (!url || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
    throw new Error("The Vite server must use a loopback address.");
  }
  return url.origin + "/";
}

export function trustedPage(input: string, entry: string): boolean {
  const url = URL.parse(input);
  const base = new URL(entry);
  return !!url && !url.username && !url.password && url.protocol === base.protocol && url.host === base.host
    && (base.protocol !== "app:" || url.pathname === "/" || url.pathname === "/index.html");
}

// Match the raw form so URL normalization cannot reinterpret slashes or dot segments.
export function deepLink(input: string): string | undefined {
  // Single sign-on returns here from the system browser with a one-time code, or the reason it failed.
  // The web client trades a code only for a flow this window started (apps/web src/lib/sso.ts), so a
  // link opened from anywhere else is shown as "not started from this device" and does nothing.
  const auth = /^botyard:\/\/auth\/?\?code=([A-Za-z0-9_-]{8,512})$/.exec(input);
  if (auth) return "/auth?code=" + auth[1];
  const failed = /^botyard:\/\/auth\/?\?authError=([a-z0-9_]{1,64})$/.exec(input);
  if (failed) return "/sign-in?authError=" + failed[1];
  const match = /^botyard:\/\/(chats(?:\/[A-Za-z0-9_-]{1,128})?|bots|computers|routines|webhooks|marketplace|settings|more)\/?$/.exec(input);
  return match && match[0] === input ? "/" + match[1] : undefined;
}
