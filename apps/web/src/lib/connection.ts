import { readLocal, writeLocal } from "./storage.ts";

/**
 * Where the API lives and how this device authenticates to it.
 *
 * - Served from the server's own origin (the usual web deployment, or the Vite
 *   dev proxy): the server's HttpOnly session cookie does the work. Requests
 *   go out with `credentials: "include"` and no token is ever stored.
 * - Anywhere else (desktop `app://`, Capacitor, or a different API address set
 *   at build time or under Settings → This device): the session token returned
 *   by sign-in is kept in this device's localStorage and sent as a bearer.
 *   It never goes in a URL.
 */
const BASE_KEY = "botyard.apiBaseUrl";
const SESSION_KEY = "botyard.sessionToken";
/** The old per-device "API token" setting, replaced by sign-in. Removed when seen. */
const LEGACY_TOKEN_KEY = "botyard.apiToken";

export function getApiBaseUrl(): string {
  const override = readLocal(BASE_KEY);
  const fromEnv = import.meta.env.VITE_API_URL as string | undefined;
  return (override || fromEnv || "").replace(/\/+$/, "");
}

/** Changing the server signs this device out: a session belongs to one server. */
export function setApiBaseUrl(url: string | null): void {
  const next = url ? url.trim().replace(/\/+$/, "") : null;
  if ((next || "") !== (readLocal(BASE_KEY) || "")) setSessionToken(null);
  writeLocal(BASE_KEY, next);
}

export type CredentialMode = "cookie" | "bearer";

/** Cookie when the API is on the page's own http(s) origin, bearer otherwise. */
export function credentialMode(): CredentialMode {
  const loc = globalThis.location;
  if (!loc || !/^https?:$/.test(loc.protocol)) return "bearer";
  const base = getApiBaseUrl();
  if (!base) return "cookie";
  const url = URL.parse(base, loc.href);
  return url && url.origin === loc.origin ? "cookie" : "bearer";
}

export function getSessionToken(): string | null {
  return readLocal(SESSION_KEY);
}

export function setSessionToken(token: string | null): void {
  writeLocal(SESSION_KEY, token);
  writeLocal(LEGACY_TOKEN_KEY, null);
}

/** Keeps the token from a sign-in response when this device authenticates with bearer tokens. */
export function rememberSession(token: string): void {
  setSessionToken(credentialMode() === "bearer" ? token : null);
}

/** Absolute or same-origin URL for an API path such as `/api/bots`. */
export function apiUrl(path: string): string {
  return `${getApiBaseUrl()}${path}`;
}

export function authHeaders(): Record<string, string> {
  const token = getSessionToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

/** The `credentials` every authenticated request uses. */
export function fetchCredentials(): RequestCredentials {
  return credentialMode() === "cookie" ? "include" : "omit";
}
