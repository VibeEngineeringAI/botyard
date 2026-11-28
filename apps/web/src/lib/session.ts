/**
 * Session lifetime events. The api client reports a 401 here; the auth gate
 * listens, clears cached data and sends the person to the sign-in screen,
 * remembering where they were.
 */
import { captureSession, getApiBaseUrl, isCurrentSession, nextSessionGeneration, setSessionToken, type SessionTicket } from "./connection.ts";

export type { SessionTicket } from "./connection.ts";
export { captureSession, isCurrentSession } from "./connection.ts";

export type SignedOutReason = "expired" | "signed-out";
/** `ended` is the session that just ended (its server), captured before anything was forgotten. */
type Listener = (reason: SignedOutReason, ended: SessionTicket) => void;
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
let signingOut: number | null = null;
export function beginSignOut(): () => void {
  // Only the session that is signing itself out: a 401 in a session that comes after it is still "expired".
  const mine = captureSession().generation;
  signingOut = mine;
  return () => {
    if (signingOut === mine) signingOut = null;
  };
}

/**
 * Counts session boundaries (an end, or a sign-in) in this tab. State kept
 * outside the query cache keys itself by `sessionScope()` and listens with
 * `onSessionBoundary`, so nothing one person did survives into the next
 * person's session on this tab, or onto another server.
 */
let boundaryGeneration = 0;
const boundaryListeners = new Set<() => void>();

export function onSessionBoundary(listener: () => void): () => void {
  boundaryListeners.add(listener);
  return () => boundaryListeners.delete(listener);
}

function crossBoundary(): void {
  boundaryGeneration++;
  for (const l of boundaryListeners) l();
}

/** Changes on every sign-in, sign-out, expiry and server change. */
export function sessionScope(): string {
  return `${boundaryGeneration}@${getApiBaseUrl()}`;
}

/** A new session has started in this tab (sign-in, setup, or a switch of accounts). */
export function beginSession(): void {
  crossBoundary();
}

/**
 * Forgets this device's session and tells the app. With `from`, only when
 * that is still the current session: a 401 or a sign-out that answers a
 * request made before someone signed in again (or before the server changed)
 * says nothing about the session this device has now. Returns whether it ended.
 */
export function endSession(reason: SignedOutReason, from?: SessionTicket): boolean {
  if (from && !isCurrentSession(from)) return false;
  const ended = captureSession();
  setSessionToken(null);
  nextSessionGeneration();
  crossBoundary();
  const why = signingOut === ended.generation ? "signed-out" : reason;
  for (const l of listeners) l(why, ended);
  return true;
}

/** Thrown in place of a result that arrived after the session it was asked for had ended. Not shown to anyone. */
export class SessionChangedError extends Error {
  constructor() {
    super("The session changed before this finished.");
    this.name = "SessionChangedError";
  }
}

export function isSessionChanged(err: unknown): boolean {
  return err instanceof SessionChangedError;
}

/**
 * Runs work for the current session and lets its outcome through only if
 * that session is still current when it finishes; otherwise rejects with
 * `SessionChangedError` (whether the work succeeded or failed), so callers
 * neither cache another account's answer nor show its errors to someone else.
 * Long preparation should pass `session.signal` along and call
 * `assertCurrentSession(session)` before each request.
 */
export async function withinSession<T>(work: (session: SessionTicket) => Promise<T>): Promise<T> {
  const session = captureSession();
  let result: T;
  try {
    result = await work(session);
  } catch (err) {
    if (!isCurrentSession(session)) throw new SessionChangedError();
    throw err;
  }
  if (!isCurrentSession(session)) throw new SessionChangedError();
  return result;
}

export function assertCurrentSession(session: SessionTicket): void {
  if (!isCurrentSession(session)) throw new SessionChangedError();
}

/** Stands in for this app's origin when checking a path: only the path part of the result is used. */
const REDIRECT_BASE = "https://botyard.invalid";

/**
 * Where to go after signing in. Only same-app paths are accepted, so a link
 * cannot bounce someone to another site after they sign in.
 */
export function safeRedirect(value: unknown): string {
  // URL parsers drop tabs and newlines and read "\" as "/", so "/\t/host" or "/\host" would mean another site.
  if (typeof value !== "string" || !value.startsWith("/") || /[\\\u0000-\u001f\u007f-\u009f]/.test(value)) return "/chats";
  // Resolve dot segments the way a browser will: "/.//host" and "/%2e//host" become "//host".
  const url = URL.parse(value, REDIRECT_BASE);
  if (!url || url.origin !== REDIRECT_BASE || url.pathname.startsWith("//")) return "/chats";
  const path = url.pathname + url.search + url.hash;
  if (/^\/(sign-in|setup|auth)(\/|\?|#|$)/.test(path)) return "/chats";
  return path;
}

