import { QueryClient, type Query, type QueryKey } from "@tanstack/react-query";
import { ApiError } from "./api.ts";
import { eventStreamOpen, shouldRefetchOnFocus, shouldRefetchOnReconnect } from "./events.ts";
import { memoryQk } from "./memory.ts";
import { qk } from "./queryKeys.ts";

/** How long an answer counts as fresh when no live event says otherwise. */
export const DEFAULT_STALE_MS = 15_000;
/** How long an answer the live events keep current counts as fresh while the event stream is open. */
export const EVENT_COVERED_STALE_MS = 5 * 60_000;

/**
 * Query keys (prefixes) that lib/events.ts marks stale on every change the server announces, and that a
 * reconnect refetches. While the stream is open these need no refetch on mount, so switching chats does
 * not ask for them again. Anything not announced (people in a group, a bot's capabilities, the turn in
 * progress, voice status, provider catalogues…) keeps the short default. queryClient.test.ts checks that
 * an event invalidates each of these.
 */
export const EVENT_COVERED_KEYS: readonly QueryKey[] = [
  qk.bots.list, // bot.changed
  qk.bots.detail("").slice(0, 2), // bot.changed
  qk.conversations.list, // conversation.changed, message.*, approval.changed (includes the inbox pages)
  qk.conversations.detail("").slice(0, 2), // conversation.changed, approval.changed, checkpoint.created
  qk.conversations.messages("").slice(0, 2), // message.* (lib/history.ts marks an unwatched history stale)
  qk.conversations.checkpoints("").slice(0, 2), // checkpoint.created
  qk.approvals.list, // approval.changed
  qk.computers.list, // computer.changed
  qk.computers.detail("").slice(0, 2), // computer.changed
  qk.routines.all, // routine.changed, routine.run
  qk.webhooks.all, // webhook.changed, webhook.delivery
  memoryQk.lists, // memory.changed
];

/** When the event stream was first seen open since it was last seen down (never earlier than it opened). */
let openSeenAt: number | undefined;

/**
 * Long only for an answer fetched while events were arriving: with the stream down or reconnecting the
 * short default applies, and so it does to an answer from before the stream opened, since a change
 * between that answer and the stream opening was announced to no one. (A reconnect refetches everything.)
 */
export function coveredStaleTime(query: Query): number {
  if (!eventStreamOpen()) {
    openSeenAt = undefined;
    return DEFAULT_STALE_MS;
  }
  openSeenAt ??= Date.now();
  return query.state.dataUpdatedAt >= openSeenAt ? EVENT_COVERED_STALE_MS : DEFAULT_STALE_MS;
}

export function createQueryClient(): QueryClient {
  const client = new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: DEFAULT_STALE_MS,
        // Live events invalidate what changed, so refetch-on-focus is just a safety net.
        refetchOnWindowFocus: shouldRefetchOnFocus,
        // The event stream refetches once it is back; see shouldRefetchOnReconnect.
        refetchOnReconnect: shouldRefetchOnReconnect,
        // A 4xx won't fix itself by retrying (404 = route not built yet, 401 = no token).
        retry: (count, err) => !(err instanceof ApiError && err.status >= 400 && err.status < 500) && count < 2,
      },
      mutations: { retry: false },
    },
  });
  for (const queryKey of EVENT_COVERED_KEYS) client.setQueryDefaults(queryKey, { staleTime: coveredStaleTime });
  return client;
}
