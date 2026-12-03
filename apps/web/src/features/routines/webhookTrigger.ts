import type { QueryClient } from "@tanstack/react-query";
import type { PublicWebhookEndpoint, RoutineWithWebhook } from "@botyard/core";
import { qk } from "../../lib/queryKeys.ts";
import { isCurrentSession, type SessionTicket } from "../../lib/session.ts";
import { stashSecret, stashSecretNotShown } from "../webhooks/model.ts";

/**
 * Hands the endpoint a routine save provisioned to the trigger card: its one-time
 * secret goes to the in-memory hand-over (never a query cache or storage), the
 * rest to the endpoint's cached detail. Returns the routine without it.
 *
 * When `session` is provided, a late response arriving after sign-out or an account
 * switch is stripped without stashing the secret or writing into the new session's cache.
 */
export function receiveWebhook(
  client: QueryClient,
  saved: RoutineWithWebhook,
  session?: SessionTicket,
): RoutineWithWebhook {
  const { webhook, ...routine } = saved;
  if (!webhook) return routine;
  if (session && !isCurrentSession(session)) return routine;
  const { secret, secretShown, ...view } = webhook;
  if (secret) stashSecret(view.id, secret);
  else if (secretShown === false) stashSecretNotShown(view.id);
  client.setQueryData<PublicWebhookEndpoint>(qk.webhooks.detail(view.id), view);
  void client.invalidateQueries({ queryKey: qk.webhooks.list });
  return routine;
}
