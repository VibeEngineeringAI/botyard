import type { LoginResult } from "@botyard/core";
import type { QueryClient } from "@tanstack/react-query";
import { ApiError, errorMessage, SESSION_ENDED_MESSAGE } from "../../lib/api.ts";
import { rememberSession } from "../../lib/connection.ts";
import { beginSession, isSessionChanged } from "../../lib/session.ts";
import { qk } from "../../lib/queryKeys.ts";

/**
 * Drops every cached answer that belonged to a session. The server's sign-in
 * options are kept: the sign-in screen may be reading them at this moment,
 * and removing a query out from under a mounted observer leaves it pending.
 */
export function dropSessionData(client: QueryClient): void {
  const isConfig = (key: readonly unknown[]) => key[0] === qk.auth.config[0] && key[1] === qk.auth.config[1];
  client.removeQueries({ predicate: (q) => !isConfig(q.queryKey) });
}

/** Whose drafts: one person's on one server (the API address as `getApiBaseUrl()` gives it). */
export interface DraftOwner {
  server: string;
  userId: string;
}

const DRAFT_PREFIX = "botyard.chat.draft.";

/** The owner a composer draft key names (see features/chat/Composer.tsx), or null for a key in another shape. */
function draftOwnerOf(key: string): DraftOwner | null {
  try {
    const parts: unknown = JSON.parse(key.slice(DRAFT_PREFIX.length));
    if (Array.isArray(parts) && typeof parts[0] === "string" && typeof parts[1] === "string") return { server: parts[0], userId: parts[1] };
  } catch {
    // Not one of ours.
  }
  return null;
}

/**
 * Removes unsent composer drafts from this tab. Only for a deliberate sign-out:
 * after an expired session the same person signs back in and expects their draft.
 * With `owner`, that person's drafts on that server go (and drafts in an older
 * key shape, which name no owner), so a sign-out that finishes after someone
 * else signed in leaves their drafts alone. Without it, every draft goes.
 */
export function clearDrafts(owner?: DraftOwner): void {
  try {
    const storage = window.sessionStorage;
    const keys = Array.from({ length: storage.length }, (_, index) => storage.key(index));
    for (const key of keys) {
      if (!key?.startsWith(DRAFT_PREFIX)) continue;
      if (owner) {
        const of = draftOwnerOf(key);
        if (of && (of.server !== owner.server || of.userId !== owner.userId)) continue;
      }
      storage.removeItem(key);
    }
  } catch {
    // Blocked storage must still allow sign-out.
  }
}

/** Starts a fresh session in this tab: nothing cached from before survives. */
export function completeSignIn(client: QueryClient, result: LoginResult): void {
  rememberSession(result.token);
  beginSession();
  dropSessionData(client);
  client.setQueryData(qk.auth.me, result.user);
}

/** A sentence for a failed sign-in, setup or code exchange. */
export function signInError(err: unknown, fallback401 = "That email and password don't match an account."): string {
  if (isSessionChanged(err)) return "The server address or the account on this device changed while signing in. Sign in again.";
  if (err instanceof ApiError) {
    // The server's own sentence when it sent one (it may say how long to wait).
    if (err.status === 429) return err.message || "Too many sign-in attempts. Wait a minute and try again.";
    // A bare 401 gets the generic "session ended" sentence, which is wrong here.
    if (err.status === 401 && err.message === SESSION_ENDED_MESSAGE) return fallback401;
  }
  return errorMessage(err);
}
