/**
 * Session lifetime events. The api client reports a 401 here; the auth gate
 * listens, clears cached data and sends the person to the sign-in screen,
 * remembering where they were.
 */
import { setSessionToken } from "./connection.ts";

export type SignedOutReason = "expired" | "signed-out";
type Listener = (reason: SignedOutReason) => void;
const listeners = new Set<Listener>();

export function onSignedOut(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Forgets this device's session and tells the app. */
export function endSession(reason: SignedOutReason): void {
  setSessionToken(null);
  for (const l of listeners) l(reason);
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

/** Remembered across the trip to the identity provider in the desktop and mobile apps. */
const PENDING_REDIRECT_KEY = "botyard.pendingRedirect";
export function setPendingRedirect(path: string | null): void {
  try {
    if (path === null) sessionStorage.removeItem(PENDING_REDIRECT_KEY);
    else sessionStorage.setItem(PENDING_REDIRECT_KEY, path);
  } catch {
    // Storage unavailable: the app opens Chats after signing in.
  }
}
export function takePendingRedirect(): string {
  let value: string | null = null;
  try {
    value = sessionStorage.getItem(PENDING_REDIRECT_KEY);
    sessionStorage.removeItem(PENDING_REDIRECT_KEY);
  } catch {
    // As above.
  }
  return safeRedirect(value);
}
