import { useInfiniteQuery } from "@tanstack/react-query";
import { useEffect } from "react";
import type { Bot, ConversationListItem } from "@botyard/core";
import { api } from "../../lib/api.ts";
import { useViewer } from "../../lib/viewer.tsx";
import { useConversations } from "../chat/hooks.ts";

/**
 * Keyed by when the bot was archived, so a restore and a new archive look again. Under `conversations`
 * (not `conversations.list`, which refetches on every message) so archiving and restoring refresh it.
 */
export const archivedChatKey = (botId: string, archivedAt: number | undefined) => ["conversations", "archived-direct", botId, archivedAt ?? 0] as const;

/** CONVERSATION_PAGE_MAX in @botyard/core, which the client imports only types from (a test keeps them equal). */
export const PAGE_LIMIT = 200;

/** Pages read without asking. Past them the viewer chooses to keep looking, so a huge inbox is never read all at once. */
export const AUTO_PAGES = 5;

export type ArchivedChat =
  | { state: "loading" }
  | { state: "found"; id: string }
  | { state: "none" }
  | { state: "more"; searched: number; more: () => void }
  | { state: "error"; message: string; retry: () => void };

/**
 * The viewer's direct chat with an archived bot. The inbox is paged by recent
 * activity, so an old chat may not be in the loaded pages; then the viewer's
 * direct chats are paged with `GET /api/conversations?kind=direct`, which only
 * reads. (`POST /api/conversations` would find it too, but if the bot is
 * restored meanwhile it starts a new chat, so it is never sent without a click.)
 */
export function useArchivedChat(bot: Bot): ArchivedChat {
  const { user } = useViewer();
  // The viewer's own chat; ownerless ones from before accounts are shared and listed separately.
  const mine = (c: ConversationListItem) => c.kind === "direct" && c.botIds[0] === bot.id && c.ownerId === user.id;
  const inbox = useConversations();
  const listed = inbox.data?.items.find(mine);
  // Look further only when the loaded pages can't settle it: more pages remain, or the inbox failed to load.
  const look = !listed && !!bot.archived && (inbox.isError || (inbox.isSuccess && inbox.hasNextPage));

  const lookup = useInfiniteQuery({
    queryKey: archivedChatKey(bot.id, bot.archived?.at),
    queryFn: ({ pageParam, signal }) => api.conversations.list({ kind: "direct", limit: PAGE_LIMIT, cursor: pageParam }, signal),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.cursor || undefined,
    enabled: look,
    staleTime: 60_000,
  });
  const pages = lookup.data?.pages ?? [];
  const found = pages.flatMap((p) => p.items).find(mine);
  const busy = lookup.isPending || lookup.isFetching;
  const keepGoing = look && !found && lookup.hasNextPage && !busy && !lookup.isError && pages.length < AUTO_PAGES;
  const { fetchNextPage } = lookup;
  // Keyed by the page count too: a fast page can settle without `keepGoing` ever reading false in between.
  useEffect(() => {
    if (keepGoing) void fetchNextPage();
  }, [keepGoing, pages.length, fetchNextPage]);

  if (listed) return { state: "found", id: listed.id };
  if (inbox.isPending) return { state: "loading" };
  if (!look) return { state: "none" };
  if (found) return { state: "found", id: found.id };
  if (busy || keepGoing) return { state: "loading" };
  if (lookup.isError) {
    // A failed later page keeps the earlier ones: carry on from it. A failed first load or refresh starts over.
    const retry = lookup.isFetchNextPageError ? () => void fetchNextPage() : () => void lookup.refetch();
    return { state: "error", message: "Couldn't look for your chat.", retry };
  }
  if (lookup.hasNextPage) return { state: "more", searched: pages.length * PAGE_LIMIT, more: () => void fetchNextPage() };
  return { state: "none" };
}
