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

// Read on every request and on renders that build a URL. Checking the stored address parses it, so the
// answer is kept for as long as the stored value is unchanged (whoever changes it: this tab, another, a test).
let cachedBaseUrl: { stored: string | null; url: string } | undefined;

export function getApiBaseUrl(): string {
  const stored = readLocal(BASE_KEY);
  if (cachedBaseUrl?.stored !== stored) cachedBaseUrl = { stored, url: resolveApiBaseUrl(stored) };
  return cachedBaseUrl.url;
}

function resolveApiBaseUrl(stored: string | null): string {
  // A value saved before addresses were checked (or edited by hand) is ignored rather than trusted with the token.
  const override = stored && "url" in checkApiBaseUrl(stored) ? stored : null;
  const fromEnv = import.meta.env.VITE_API_URL as string | undefined;
  return (override || fromEnv || "").replace(/\/+$/, "");
}

/**
 * Origins the web build's content security policy lets it connect to, set by
 * the build (see apps/web/csp.ts). Absent in the native builds, in dev and in
 * tests, where any http(s) server may be chosen.
 */
const CONNECT_ORIGINS = import.meta.env.BOTYARD_CSP_CONNECT as readonly string[] | undefined;

/**
 * Checks a server address someone typed. Only an absolute `http:` or `https:`
 * URL with no user name or password is accepted (a bare `//host` or a relative
 * path would quietly send the session token somewhere else). Returns the
 * normalised address ("" for "use the address this app was loaded from").
 */
export function checkApiBaseUrl(input: string): { url: string } | { error: string } {
  const value = input.trim();
  if (!value) return { url: "" };
  if (!/^https?:\/\/[^/\\]/i.test(value)) return { error: "Enter the full address, starting with https:// (or http:// for a server on your own network)." };
  const url = URL.parse(value);
  if (!url || !url.hostname) return { error: "That isn't a valid web address." };
  if (url.username || url.password) return { error: "Leave the user name and password out of the address. You sign in after connecting." };
  if (url.search || url.hash) return { error: "Enter just the server's address, without anything after ? or #." };
  if (CONNECT_ORIGINS && !CONNECT_ORIGINS.includes(url.origin) && url.origin !== globalThis.location?.origin) {
    return { error: "This copy of Botyard can only connect to the server it came from. To use another server, open that server's own address in your browser." };
  }
  return { url: (url.origin + url.pathname).replace(/\/+$/, "") };
}

/**
 * Saves the server address (null or "" for the default). Throws with a plain
 * sentence when the address is not acceptable (see `checkApiBaseUrl`).
 * Changing the server signs this device out: a session belongs to one server.
 */
export function setApiBaseUrl(url: string | null): void {
  const checked = checkApiBaseUrl(url ?? "");
  if ("error" in checked) throw new Error(checked.error);
  const next = checked.url || null;
  if ((next || "") !== (readLocal(BASE_KEY) || "")) {
    setSessionToken(null);
    nextSessionGeneration();
  }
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
  // A new sign-in is a new session even for the same person or the same cookie.
  nextSessionGeneration();
}

/**
 * The session a piece of work started under: which server, how it
 * authenticated, and which sign-in. Work that finishes after the session
 * changed (signed out, someone else signed in, another server) must not act
 * on the new one: not end it, not write to its cache, not upload to it.
 */
export interface SessionTicket {
  readonly generation: number;
  readonly server: string;
  readonly credential: CredentialMode;
  /** Aborted when this device signs in, signs out or changes server. */
  readonly signal: AbortSignal;
}

/** The bearer token each ticket was taken with, to notice another tab replacing it. Off the ticket so it is never printed. */
const ticketTokens = new WeakMap<SessionTicket, string | null>();

let generation = 0;
let generationEnded = new AbortController();

/** Marks the end of the current session on this device. Work holding an older ticket is now stale. */
export function nextSessionGeneration(): void {
  generation += 1;
  generationEnded.abort(new DOMException("The session changed.", "AbortError"));
  generationEnded = new AbortController();
}

export function captureSession(): SessionTicket {
  const ticket: SessionTicket = { generation, server: getApiBaseUrl(), credential: credentialMode(), signal: generationEnded.signal };
  ticketTokens.set(ticket, getSessionToken());
  return ticket;
}

/** Whether work started under `ticket` still belongs to the session this device has now. */
export function isCurrentSession(ticket: SessionTicket): boolean {
  return (
    ticket.generation === generation &&
    ticket.server === getApiBaseUrl() &&
    ticket.credential === credentialMode() &&
    ticketTokens.get(ticket) === getSessionToken()
  );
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
