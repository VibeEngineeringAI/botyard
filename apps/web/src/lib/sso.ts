/**
 * App sign-in through single sign-on (desktop and mobile, and any client that
 * comes back through `/auth?code=…`).
 *
 * Starting a flow makes a random verifier and keeps it in this tab's
 * sessionStorage; the server is sent only its SHA-256 (`challenge`). The
 * one-time code that comes back can only be traded together with that
 * verifier, so a `botyard://auth?code=…` link made on someone else's device
 * does nothing here: no flow is pending, and the code is ignored.
 *
 * The verifier is single use: `takeSsoFlow()` removes it before the exchange
 * is sent, whatever the outcome.
 */
import { getApiBaseUrl } from "./connection.ts";
import { safeRedirect } from "./session.ts";

const FLOW_KEY = "botyard.ssoFlow";
/** A flow not finished within this long is forgotten. The server's own state lasts less. */
export const SSO_FLOW_MAX_AGE_MS = 15 * 60_000;

export interface SsoFlow {
  verifier: string;
  /** Where to go after signing in (an app path). */
  redirect: string;
  startedAt: number;
  /** The API address the flow was started against. Its code and verifier go to no other server. */
  server: string;
}

function session(): Storage | null {
  try {
    return globalThis.sessionStorage ?? null;
  } catch {
    return null;
  }
}

function read(): SsoFlow | null {
  let raw: string | null = null;
  try {
    raw = session()?.getItem(FLOW_KEY) ?? null;
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<SsoFlow>;
    if (typeof v.verifier !== "string" || typeof v.startedAt !== "number" || typeof v.redirect !== "string" || typeof v.server !== "string") return null;
    if (Date.now() - v.startedAt > SSO_FLOW_MAX_AGE_MS || v.startedAt > Date.now() + 60_000) return null;
    if (v.server !== getApiBaseUrl()) return null;
    return { verifier: v.verifier, redirect: safeRedirect(v.redirect), startedAt: v.startedAt, server: v.server };
  } catch {
    return null;
  }
}

/** Is a sign-in flow that this tab started still waiting for its code? */
export function hasPendingSsoFlow(): boolean {
  return read() !== null;
}

/** The page the pending flow (started against this server) was for, without forgetting the flow. */
export function pendingSsoRedirect(): string | undefined {
  return read()?.redirect;
}

/** Forgets any pending flow (cancelled, failed, or finished). */
export function clearSsoFlow(): void {
  try {
    session()?.removeItem(FLOW_KEY);
  } catch {
    // Storage unavailable: nothing was kept.
  }
}

/** Returns the pending flow and forgets it, so its verifier is used at most once. */
export function takeSsoFlow(): SsoFlow | null {
  const flow = read();
  clearSsoFlow();
  return flow;
}

/**
 * Starts a flow: makes and keeps a verifier, and returns the challenge to send.
 * Throws when this device cannot keep it (storage blocked): then the code
 * could never be traded, so it is better not to leave for the browser at all.
 */
export async function beginSsoFlow(redirect: string): Promise<{ challenge: string }> {
  const store = session();
  if (!store) throw new Error("This device can't keep the sign-in in progress (storage is blocked). Sign in with a password instead.");
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const verifier = base64url(bytes);
  const flow: SsoFlow = { verifier, redirect: safeRedirect(redirect), startedAt: Date.now(), server: getApiBaseUrl() };
  try {
    store.setItem(FLOW_KEY, JSON.stringify(flow));
  } catch {
    throw new Error("This device can't keep the sign-in in progress (storage is blocked). Sign in with a password instead.");
  }
  return { challenge: await challengeFor(verifier) };
}

/** base64url(SHA-256(verifier)), as the server expects. */
export async function challengeFor(verifier: string): Promise<string> {
  const data = new TextEncoder().encode(verifier);
  // The desktop app's `app://` origin is not a secure context, so WebCrypto's digest is missing there.
  const subtle = globalThis.crypto?.subtle;
  const digest = subtle ? new Uint8Array(await subtle.digest("SHA-256", data)) : sha256(data);
  return base64url(digest);
}

export function base64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// --- SHA-256 for contexts without WebCrypto (FIPS 180-4) ----------------------

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

export function sha256(message: Uint8Array): Uint8Array {
  const bitLength = message.length * 8;
  const padded = new Uint8Array(Math.ceil((message.length + 9) / 64) * 64);
  padded.set(message);
  padded[message.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor(bitLength / 2 ** 32));
  view.setUint32(padded.length - 4, bitLength >>> 0);
  const h = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));
  for (let off = 0; off < padded.length; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4);
    for (let i = 16; i < 64; i++) {
      const a = w[i - 15]!;
      const b = w[i - 2]!;
      const s0 = rotr(a, 7) ^ rotr(a, 18) ^ (a >>> 3);
      const s1 = rotr(b, 17) ^ rotr(b, 19) ^ (b >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, hh] = h as unknown as [number, number, number, number, number, number, number, number];
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (hh + S1 + ch + K[i]! + w[i]!) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      hh = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    h[0] = (h[0]! + a) >>> 0;
    h[1] = (h[1]! + b) >>> 0;
    h[2] = (h[2]! + c) >>> 0;
    h[3] = (h[3]! + d) >>> 0;
    h[4] = (h[4]! + e) >>> 0;
    h[5] = (h[5]! + f) >>> 0;
    h[6] = (h[6]! + g) >>> 0;
    h[7] = (h[7]! + hh) >>> 0;
  }
  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  for (let i = 0; i < 8; i++) outView.setUint32(i * 4, h[i]!);
  return out;
}

// --- Single sign-on failures ---------------------------------------------------

/** A sentence for the `authError` code the server sends back after a failed sign-in. */
export function authErrorMessage(code: string): string {
  switch (code) {
    case "sso_cancelled":
      return "Single sign-on was cancelled. Try again when you're ready.";
    case "invalid_state":
      return "That sign-in attempt expired or was started somewhere else. Start again from this screen.";
    case "provider_unreachable":
      return "The identity provider couldn't be reached. Try again in a moment.";
    case "provider_misconfigured":
    case "provider_error":
      return "The identity provider isn't set up correctly for Botyard. Ask whoever runs your workspace.";
    case "token_expired":
    case "token_invalid":
      return "The identity provider's answer couldn't be verified. Try again.";
    case "no_account":
      return "There's no Botyard account for you yet. Ask your workspace admin to add you.";
    case "account_disabled":
      return "Your account is turned off. Ask your workspace admin.";
    case "account_linked":
      return "That email is already linked to a different sign-in. Ask your workspace admin.";
    case "email_missing":
    case "email_unverified":
      return "The identity provider didn't confirm your email address, so Botyard can't match it to an account.";
    case "email_taken":
      return "An account with that email already exists. Sign in with its password, or ask your workspace admin.";
    case "invalid_challenge":
      return "This app's sign-in request was incomplete. Start again from this screen.";
    default:
      return "Single sign-on didn't finish. Try again, or ask your workspace admin if it keeps happening.";
  }
}

/** Only short code-shaped values are shown (as a known sentence); anything else is a generic failure. */
export function parseAuthError(value: unknown): string | undefined {
  return typeof value === "string" && /^[a-z0-9_]{1,64}$/.test(value) ? value : typeof value === "string" && value ? "unknown" : undefined;
}
