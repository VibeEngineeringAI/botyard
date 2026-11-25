import type { LoginResult } from "@botyard/core";
import type { QueryClient } from "@tanstack/react-query";
import { ApiError, errorMessage, SESSION_ENDED_MESSAGE } from "../../lib/api.ts";
import { rememberSession } from "../../lib/connection.ts";
import { qk } from "../../lib/queryKeys.ts";

/** Starts a fresh session in this tab: nothing cached from before survives. */
export function completeSignIn(client: QueryClient, result: LoginResult): void {
  rememberSession(result.token);
  client.clear();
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
