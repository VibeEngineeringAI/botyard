/**
 * Sign-in settings read from the environment, and the request checks that sit
 * in front of every module: CORS, CSRF and the caller's address.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { isIPv6 } from "node:net";
import type { Context, MiddlewareHandler } from "hono";
import type { Config } from "../context.ts";

const DAY = 86_400_000;

/**
 * Native shells. They authenticate with bearer tokens, so they get CORS but never cookies.
 * Not `http://localhost`: any program on the visitor's machine can serve a page there.
 * An Android build for plain-http servers (androidScheme "http") needs it in BOTYARD_APP_ORIGINS.
 */
const DEFAULT_APP_ORIGINS = ["app://botyard", "capacitor://localhost", "https://localhost"];
const DEFAULT_APP_REDIRECTS = ["botyard://auth"];

export interface OidcSettings {
  issuer: string;
  clientId: string;
  clientSecret?: string;
  name: string;
  scopes: string;
  adminClaim?: string;
  adminValue?: string;
  adminEmails: Set<string>;
  /** Treat the provider's email as verified even without `email_verified: true`. */
  trustEmail: boolean;
  autoCreate: boolean;
}

export interface AuthSettings {
  sessionIdleMs: number;
  sessionMaxMs: number;
  secureCookies: boolean;
  /** `__Host-` prefixed on https, so the cookie cannot be set by a sibling subdomain or over http. */
  cookieName: string;
  oidcCookieName: string;
  publicOrigin: string;
  /** Origins whose pages may use the session cookie: the public URL and BOTYARD_TRUSTED_ORIGINS. */
  trustedOrigins: Set<string>;
  /** Origins that may call the API cross-origin with a bearer token (no cookies). */
  appOrigins: Set<string>;
  /** Exact deep links single sign-on may return to. */
  appRedirects: Set<string>;
  localLogin: boolean;
  oidc?: OidcSettings;
  /** Take the client address from the last X-Forwarded-For entry (set it only behind a proxy you run). */
  trustProxy: boolean;
}

function list(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function duration(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined || value === "") return fallback;
  const hours = Number(value);
  if (!Number.isFinite(hours) || hours <= 0) throw new Error(`${name} must be a positive number of hours.`);
  return Math.round(hours * 3_600_000);
}

function origin(value: string, name: string): string {
  const url = URL.parse(value);
  // URL.origin is "null" for non-special schemes like app:// and capacitor://, so build it by hand.
  if (!url || !url.host || url.username || url.password || (url.pathname !== "/" && url.pathname !== "") || url.search || url.hash) {
    throw new Error(`${name} must list origins like https://example.org (got ${value}).`);
  }
  return `${url.protocol}//${url.host}`;
}

export function loadAuthSettings(config: Pick<Config, "publicUrl" | "env">): AuthSettings {
  const env = config.env;
  const publicOrigin = origin(new URL(config.publicUrl).origin, "BOTYARD_PUBLIC_URL");
  const secureCookies = publicOrigin.startsWith("https:");
  const sessionIdleMs = duration(env.BOTYARD_SESSION_IDLE_HOURS, 7 * DAY, "BOTYARD_SESSION_IDLE_HOURS");
  const sessionMaxMs = duration(env.BOTYARD_SESSION_MAX_HOURS, 30 * DAY, "BOTYARD_SESSION_MAX_HOURS");
  const appOrigins = env.BOTYARD_APP_ORIGINS === undefined ? DEFAULT_APP_ORIGINS : list(env.BOTYARD_APP_ORIGINS);
  const appRedirects = env.BOTYARD_APP_REDIRECTS === undefined ? DEFAULT_APP_REDIRECTS : list(env.BOTYARD_APP_REDIRECTS);
  for (const redirect of appRedirects) {
    const url = URL.parse(redirect);
    if (!url || ["http:", "https:", "javascript:", "data:", "file:"].includes(url.protocol) || url.search || url.hash) {
      throw new Error(`BOTYARD_APP_REDIRECTS must list app deep links like botyard://auth (got ${redirect}).`);
    }
  }
  let oidc: OidcSettings | undefined;
  if (env.BOTYARD_OIDC_ISSUER) {
    if (!env.BOTYARD_OIDC_CLIENT_ID) throw new Error("BOTYARD_OIDC_CLIENT_ID is required when BOTYARD_OIDC_ISSUER is set.");
    const issuer = env.BOTYARD_OIDC_ISSUER.replace(/\/+$/, "");
    const issuerUrl = URL.parse(issuer);
    if (!issuerUrl || !(issuerUrl.protocol === "https:" || (issuerUrl.protocol === "http:" && isLoopback(issuerUrl.hostname)))) {
      throw new Error("BOTYARD_OIDC_ISSUER must be an https URL (http is allowed only for localhost).");
    }
    oidc = {
      issuer,
      clientId: env.BOTYARD_OIDC_CLIENT_ID,
      ...(env.BOTYARD_OIDC_CLIENT_SECRET ? { clientSecret: env.BOTYARD_OIDC_CLIENT_SECRET } : {}),
      name: env.BOTYARD_OIDC_NAME || "Single sign-on",
      scopes: env.BOTYARD_OIDC_SCOPES || "openid email profile",
      ...(env.BOTYARD_OIDC_ADMIN_CLAIM ? { adminClaim: env.BOTYARD_OIDC_ADMIN_CLAIM } : {}),
      ...(env.BOTYARD_OIDC_ADMIN_VALUE ? { adminValue: env.BOTYARD_OIDC_ADMIN_VALUE } : {}),
      adminEmails: new Set(list(env.BOTYARD_ADMIN_EMAILS).map((email) => email.toLowerCase())),
      trustEmail: env.BOTYARD_OIDC_TRUST_EMAIL === "1",
      autoCreate: env.BOTYARD_OIDC_AUTO_CREATE !== "0",
    };
    if (!oidc.scopes.split(/\s+/).includes("openid")) oidc.scopes = `openid ${oidc.scopes}`;
  }
  return {
    sessionIdleMs,
    sessionMaxMs: Math.max(sessionMaxMs, sessionIdleMs),
    secureCookies,
    cookieName: secureCookies ? "__Host-botyard_session" : "botyard_session",
    oidcCookieName: secureCookies ? "__Host-botyard_oidc" : "botyard_oidc",
    publicOrigin,
    trustedOrigins: new Set([publicOrigin, ...list(env.BOTYARD_TRUSTED_ORIGINS).map((value) => origin(value, "BOTYARD_TRUSTED_ORIGINS"))]),
    appOrigins: new Set(appOrigins.map((value) => origin(value, "BOTYARD_APP_ORIGINS"))),
    appRedirects: new Set(appRedirects),
    // Turning local sign-in off is honoured only when single sign-on is there to replace it.
    localLogin: !(env.BOTYARD_LOCAL_LOGIN === "0" && oidc),
    ...(oidc ? { oidc } : {}),
    trustProxy: env.BOTYARD_TRUST_PROXY === "1",
  };
}

/** Whether single sign-on decides who is an admin (at every sign-in, both ways). */
export function ssoNamesAdmins(oidc: OidcSettings | undefined): boolean {
  return Boolean(oidc && (oidc.adminEmails.size || (oidc.adminClaim && oidc.adminValue !== undefined)));
}

/** Whether an admin it names gets in without an account made here first, so it can bring in the first one. */
export function ssoAdmitsAdmins(oidc: OidcSettings | undefined): boolean {
  return ssoNamesAdmins(oidc) && Boolean(oidc!.adminEmails.size || oidc!.autoCreate);
}

function isLoopback(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

const UNSAFE = new Set(["POST", "PUT", "PATCH", "DELETE"]);
export const isUnsafeMethod = (method: string) => UNSAFE.has(method.toUpperCase());

/**
 * CORS for /api. Trusted origins (the public URL and BOTYARD_TRUSTED_ORIGINS)
 * may send cookies; app origins may send a bearer token but no cookies; every
 * other origin gets no CORS headers at all, so browsers block the response.
 */
export function corsMiddleware(settings: AuthSettings): MiddlewareHandler {
  return async (c, next) => {
    const requestOrigin = c.req.header("origin");
    const trusted = requestOrigin !== undefined && settings.trustedOrigins.has(requestOrigin);
    const allowed = trusted || (requestOrigin !== undefined && settings.appOrigins.has(requestOrigin));
    const apply = (headers: Headers) => {
      headers.append("Vary", "Origin");
      if (!allowed) return;
      headers.set("Access-Control-Allow-Origin", requestOrigin!);
      if (trusted) headers.set("Access-Control-Allow-Credentials", "true");
      headers.set("Access-Control-Expose-Headers", "x-vercel-ai-ui-message-stream");
    };
    if (c.req.method === "OPTIONS" && c.req.header("access-control-request-method")) {
      const headers = new Headers();
      apply(headers);
      if (allowed) {
        headers.set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE");
        // if-match: a webhook retry names the failure it is for, so a repeat cannot start a second run.
        headers.set("Access-Control-Allow-Headers", "authorization, content-type, if-match");
        headers.set("Access-Control-Max-Age", "600");
      }
      return new Response(null, { status: 204, headers });
    }
    await next();
    apply(c.res.headers);
  };
}

/**
 * Whether an unsafe request that carries the session cookie came from one of
 * our own pages. `Sec-Fetch-Site: same-origin` is the browser's own statement
 * (pages cannot set it) and also holds behind a same-origin proxy such as the
 * Vite dev server; otherwise `Origin` must be trusted. Browsers send one or the
 * other on every unsafe fetch, so a request with neither is refused.
 */
export function sameOriginRequest(c: Context, settings: AuthSettings): boolean {
  if (c.req.header("sec-fetch-site") === "same-origin") return true;
  const requestOrigin = c.req.header("origin");
  return requestOrigin !== undefined && settings.trustedOrigins.has(requestOrigin);
}

/**
 * A public unsafe request (sign-in, setup, exchange) sent by a page on an
 * origin we do not know is refused, so another site cannot sign a visitor
 * into an account of its choosing.
 */
export function knownOriginOrNone(c: Context, settings: AuthSettings): boolean {
  const requestOrigin = c.req.header("origin");
  // No Origin: not a browser page (browsers send it on every unsafe fetch), unless the browser says otherwise.
  if (requestOrigin === undefined) return c.req.header("sec-fetch-site") !== "cross-site";
  return settings.trustedOrigins.has(requestOrigin) || settings.appOrigins.has(requestOrigin);
}

/** `value` when it is exactly a plain http(s) origin of reasonable length, else null. */
function plainWebOrigin(value: string | undefined): string | null {
  const url = value && value.length <= 300 ? URL.parse(value) : null;
  return url && (url.protocol === "http:" || url.protocol === "https:") && url.origin === value ? value : null;
}

/**
 * Whether a page on `origin` may sign in, as `knownOriginOrNone` would decide its
 * unsafe requests; undefined when `origin` is not a plain http(s) origin. Answers
 * for one origin at a time, so the public sign-in options never list the trusted
 * origins: anyone can already learn the same yes or no by sending a sign-in with
 * that Origin.
 */
export function webOriginAccepted(settings: AuthSettings, origin: string | undefined): boolean | undefined {
  const page = plainWebOrigin(origin);
  if (!page) return undefined;
  return settings.trustedOrigins.has(page) || settings.appOrigins.has(page);
}

/**
 * Why a public request was refused by `knownOriginOrNone`, and how to fix it:
 * most often Botyard was opened at a LAN address, a tailnet name or through a
 * proxy while BOTYARD_PUBLIC_URL still names localhost. The page's own origin is
 * echoed only when it is a plain http(s) origin, so nothing odd from the header
 * ends up in the message.
 */
export function forbiddenOrigin(c: Context, publicUrl: string): { message: string; details: { origin: string | null; publicUrl: string } } {
  const pageOrigin = plainWebOrigin(c.req.header("origin"));
  const message = pageOrigin
    ? `Botyard does not accept requests from ${pageOrigin}: it expects to be opened at ${publicUrl}. ` +
      `If people open Botyard at ${pageOrigin}, set BOTYARD_PUBLIC_URL=${pageOrigin} on the server ` +
      `(or add ${pageOrigin} to BOTYARD_TRUSTED_ORIGINS) and restart it.`
    : `Botyard does not accept requests from this page: it expects to be opened at ${publicUrl}. ` +
      "Open it there, or set BOTYARD_PUBLIC_URL to the address you use and restart the server.";
  return { message, details: { origin: pageOrigin, publicUrl } };
}

/** The caller's address, for throttling. */
export function clientAddress(c: Context, settings: AuthSettings): string {
  if (settings.trustProxy) {
    const forwarded = c.req.header("x-forwarded-for");
    const last = forwarded?.split(",").map((part) => part.trim()).filter(Boolean).at(-1);
    if (last) return last;
  }
  const incoming = (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming;
  return incoming?.socket?.remoteAddress ?? "unknown";
}

/**
 * The caller as rate limits count it. One IPv6 subscriber usually holds a
 * whole /64 and can pick any address in it, so IPv6 addresses count per /64;
 * IPv4 addresses (also when written IPv4-mapped) count one by one.
 */
export function clientBucket(c: Context, settings: AuthSettings): string {
  return addressBucket(clientAddress(c, settings));
}

export function addressBucket(address: string): string {
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address);
  if (mapped) return mapped[1]!;
  const bare = address.split("%")[0]!;
  if (!isIPv6(bare)) return address;
  // An embedded IPv4 tail stands for two groups; only the first four groups matter here.
  const groups = (part: string) => (part ? part.split(":").flatMap((group) => (group.includes(".") ? ["0", "0"] : [group])) : []);
  const [head = "", tail] = bare.split("::");
  const left = groups(head);
  const right = tail === undefined ? [] : groups(tail);
  const all = [...left, ...Array<string>(8 - left.length - right.length).fill("0"), ...right];
  return `${all.slice(0, 4).map((group) => parseInt(group, 16).toString(16)).join(":")}::/64`;
}

/**
 * Headers on every response this server sends (the API, webhook ingest and
 * error answers). Set before the handler runs so they survive thrown errors.
 * API answers carry sessions and personal data, so no cache may keep them; a
 * handler that chose its own Cache-Control keeps it.
 */
export function securityHeaders(): MiddlewareHandler {
  return async (c, next) => {
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "no-referrer");
    c.header("Cache-Control", "no-store");
    await next();
    if (!c.res.headers.has("Cache-Control")) c.res.headers.set("Cache-Control", "no-store");
    c.res.headers.set("X-Content-Type-Options", "nosniff");
    c.res.headers.set("Referrer-Policy", "no-referrer");
  };
}

/** Compares two secrets without leaking where they differ or how long the expected one is. */
export function secretEquals(actual: string, expected: string): boolean {
  return timingSafeEqual(createHash("sha256").update(actual).digest(), createHash("sha256").update(expected).digest());
}
