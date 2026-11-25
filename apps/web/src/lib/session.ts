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

/** Forgets this device's session and tells the app. */
export function endSession(reason: SignedOutReason): void {
  setSessionToken(null);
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
