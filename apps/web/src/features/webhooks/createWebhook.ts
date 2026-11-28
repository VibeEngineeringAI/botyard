import type { PublicWebhookEndpoint, WebhookInput } from "@botyard/core";
import { ApiError, request } from "../../lib/api.ts";

/**
 * What a create answers. `secretShown` is false when the server answered a
 * retry with the endpoint an earlier attempt made: its secret went only to
 * that earlier answer and is never sent again, so `secret` is missing.
 */
export type CreatedWebhook = PublicWebhookEndpoint & { secret?: string; secretShown?: boolean };

/**
 * Creating an endpoint safely when the answer can get lost. Each new-endpoint
 * form sends one idempotency key with every Create until the server
 * definitely refuses one (a 4xx answer other than 408): nothing was made
 * then, so the next attempt is a new request with a new key. After a lost
 * connection, a timeout or a server error the endpoint may exist, so the key
 * is kept, also when the form is edited before trying again: the server then
 * answers with the endpoint the first attempt made, or says the key already
 * made one with other settings. A success keeps it too, so pressing Create
 * again before the page moves on finds the same endpoint. Opening the form
 * again gets a new key: an endpoint the person really means to make twice is
 * made twice.
 *
 * The key goes in the body, not an `Idempotency-Key` header, because the
 * desktop and mobile apps call the API cross-origin and its CORS preflight
 * allows only the authorization and content-type headers.
 */
export function webhookCreator() {
  let current: string | undefined;
  return {
    async create(input: WebhookInput): Promise<CreatedWebhook> {
      const key = (current ??= newIdempotencyKey());
      try {
        return await request<CreatedWebhook>("POST", "/api/webhooks", { body: { ...input, idempotencyKey: key } });
      } catch (error) {
        if (key === current && error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 408) current = undefined;
        throw explained(error);
      }
    },
  };
}

/** 128 random bits. `crypto.getRandomValues` also works on plain-http pages, where `randomUUID` is missing. */
function newIdempotencyKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return "hook-create-" + Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** The two refusals only a retried create gets, said in terms of the form instead of the key. */
function explained(error: unknown): unknown {
  if (!(error instanceof ApiError)) return error;
  if (error.code === "idempotency_key_conflict") {
    return new ApiError(error.status, error.code, "An earlier attempt from this form already created an endpoint, with the settings it had then. Find it under All endpoints, or press Create again to make another one.");
  }
  if (error.code === "idempotency_key_used") {
    return new ApiError(error.status, error.code, "The endpoint an earlier attempt from this form created has since been deleted. Press Create again to make a new one.");
  }
  return error;
}
