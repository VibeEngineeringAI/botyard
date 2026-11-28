import type { LoginResult } from "@botyard/core";
import type { QueryClient } from "@tanstack/react-query";
import { ApiError, errorMessage, SESSION_ENDED_MESSAGE } from "../../lib/api.ts";
import { rememberSession } from "../../lib/connection.ts";
import { beginSession } from "../../lib/session.ts";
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

/**
 * Removes unsent composer drafts from this tab. Only for a deliberate sign-out:
 * after an expired session the same person signs back in and expects their draft.
 * Drafts are keyed by user, so they never show up for someone else either way.
 */
export function clearDrafts(): void {
  try {
    const storage = window.sessionStorage;
    const keys = Array.from({ length: storage.length }, (_, index) => storage.key(index));
    for (const key of keys) {
      if (key?.startsWith("botyard.chat.draft.")) storage.removeItem(key);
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
  if (err instanceof ApiError) {
    // The server's own sentence when it sent one (it may say how long to wait).
    if (err.status === 429) return err.message || "Too many sign-in attempts. Wait a minute and try again.";
    // A bare 401 gets the generic "session ended" sentence, which is wrong here.
    if (err.status === 401 && err.message === SESSION_ENDED_MESSAGE) return fallback401;
  }
  return errorMessage(err);
}
