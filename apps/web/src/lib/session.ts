/**
 * Session lifetime events. The api client reports a 401 here; the auth gate
 * listens, clears cached data and sends the person to the sign-in screen,
 * remembering where they were.
 */
import { getApiBaseUrl, setSessionToken } from "./connection.ts";

export type SignedOutReason = "expired" | "signed-out";
type Listener = (reason: SignedOutReason) => void;
const listeners = new Set<Listener>();

export function onSignedOut(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * Set while this device is signing itself out, so the event stream's
 * `signed-out` notice (which can arrive before the logout response) reads as
 * "you're signed out" rather than "your session ended".
 */
let signingOut = false;
export function beginSignOut(): () => void {
  signingOut = true;
  return () => {
    signingOut = false;
  };
}

/**
 * Counts session boundaries (an end, or a sign-in) in this tab. State kept
 * outside the query cache keys itself by `sessionScope()` and listens with
 * `onSessionBoundary`, so nothing one person did survives into the next
 * person's session on this tab, or onto another server.
 */
let generation = 0;
const boundaryListeners = new Set<() => void>();

export function onSessionBoundary(listener: () => void): () => void {
  boundaryListeners.add(listener);
  return () => boundaryListeners.delete(listener);
}

function crossBoundary(): void {
  generation++;
  for (const l of boundaryListeners) l();
}

/** Changes on every sign-in, sign-out, expiry and server change. */
export function sessionScope(): string {
  return `${generation}@${getApiBaseUrl()}`;
}

/** A new session has started in this tab (sign-in, setup, or a switch of accounts). */
export function beginSession(): void {
  crossBoundary();
}

/** Forgets this device's session and tells the app. */
export function endSession(reason: SignedOutReason): void {
  setSessionToken(null);
  crossBoundary();
  const why = signingOut ? "signed-out" : reason;
  for (const l of listeners) l(why);
}

/**
 * Where to go after signing in. Only same-app paths are accepted, so a link
 * cannot bounce someone to another site after they sign in.
 */
export function safeRedirect(value: unknown): string {
  if (typeof value !== "string" || !value.startsWith("/") || value.startsWith("//") || value.startsWith("/\\")) return "/chats";
  if (/^\/(sign-in|setup|auth)(\/|\?|$)/.test(value)) return "/chats";
  return value;
}
