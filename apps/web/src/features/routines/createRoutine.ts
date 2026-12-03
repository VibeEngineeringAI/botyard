import type { RoutineInput, RoutineWithWebhook } from "@botyard/core";
import { ApiError, request } from "../../lib/api.ts";

/**
 * Creating a routine safely when the answer can get lost. Each new-routine
 * form keeps one idempotency key for as long as it resubmits the same input
 * and the earlier outcome is unknown, so the server answers a retry with the
 * routine it already made instead of making a second one. Opening the form
 * again, or changing what it submits, gets a new key: a routine the person
 * really means to make twice is made twice.
 *
 * The key goes in the body, not an `Idempotency-Key` header, because the
 * desktop and mobile apps call the API cross-origin and its CORS preflight
 * allows only the authorization and content-type headers.
 */
export function createRoutine(input: RoutineInput, idempotencyKey: string): Promise<RoutineWithWebhook> {
  return request<RoutineWithWebhook>("POST", "/api/routines", { body: { ...input, idempotencyKey } });
}

/** 128 random bits. `crypto.getRandomValues` also works on plain-http pages, where `randomUUID` is missing. */
export function newIdempotencyKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return "rtn-create-" + Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * The key for one form. `keyFor` reuses the key while the input is the same.
 * `failed` forgets it when the server refused that input (a 4xx answer other
 * than 408): nothing was made, so the next attempt is a new request. Without
 * an answer, after a timeout or a server error, the routine may exist, so the
 * key is kept. A success keeps it too: pressing Create again before the page
 * moves on finds the same routine.
 */
export function createKeys() {
  let current: { key: string; input: string } | undefined;
  return {
    keyFor(input: RoutineInput): string {
      const serialized = JSON.stringify(input);
      if (current?.input !== serialized) current = { key: newIdempotencyKey(), input: serialized };
      return current.key;
    },
    failed(error: unknown, input: RoutineInput) {
      // An answer to an earlier submission of other input must not discard the key of a later one still in doubt.
      if (current?.input !== JSON.stringify(input)) return;
      if (error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 408) current = undefined;
    },
  };
}
