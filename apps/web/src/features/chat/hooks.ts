import { infiniteQueryOptions, replaceEqualDeep, useInfiniteQuery, useQuery, useQueryClient, type InfiniteData } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";
import type { Bot, Computer, Conversation, Message } from "@botyard/core";
import { api } from "../../lib/api.ts";
import { MESSAGE_PAGE_SIZE } from "../../lib/history.ts";
import { qk } from "../../lib/queryKeys.ts";
import { useNow as useSharedNow } from "../computers/time.ts";
import { fetchInboxPage, type Inbox } from "./inbox.ts";
import { toChatMessage, type ChatMessage } from "./types.ts";

export function useBots() {
  const query = useQuery({ queryKey: qk.bots.list, queryFn: api.bots.list });
  const byId = useMemo(() => new Map<string, Bot>((query.data?.items ?? []).map((b) => [b.id, b])), [query.data]);
  return { ...query, byId };
}

/** One inbox section's query, for the chat list and for anything that reads the same cache another way. */
export const inboxOptions = (section: "personal" | "bot-dm" | "shared") =>
  infiniteQueryOptions({
    queryKey: qk.conversations.inbox(section),
    queryFn: ({ pageParam, signal, client }) => fetchInboxPage(client, section, pageParam, signal),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.cursor || undefined,
    structuralSharing: keepRowsById,
  });

export function useConversations(section: "personal" | "bot-dm" | "shared" = "personal") {
  const query = useInfiniteQuery(inboxOptions(section));
  const data = useMemo(() => {
    if (!query.data) return undefined;
    const seen = new Set<string>();
    const items = query.data.pages.flatMap((page) => page.items).filter((row) => {
      if (seen.has(row.id)) return false;
      seen.add(row.id);
      return true;
    });
    return { items, firstPage: query.data.pages[0]!.items };
  }, [query.data]);
  return { ...query, data };
}

/**
 * Structural sharing for the inbox that matches rows by id, not by position:
 * a new message moves its chat to the top, and the default (by index) would
 * then hand every row below it a new object and redraw it.
 */
export function keepRowsById(old: unknown, next: unknown): unknown {
  const prev = old as Inbox | undefined;
  const fresh = next as Inbox;
  if (!prev) return next;
  // First wins, as in useConversations: a row seen twice across pages is shown from the earlier page.
  const byId = new Map<string, Inbox["pages"][number]["items"][number]>();
  for (const page of prev.pages) for (const row of page.items) if (!byId.has(row.id)) byId.set(row.id, row);
  let same = prev.pages.length === fresh.pages.length && replaceEqualDeep(prev.pageParams, fresh.pageParams) === prev.pageParams;
  const pages = fresh.pages.map((page, i) => {
    const items = page.items.map((row) => {
      const was = byId.get(row.id);
      return was ? replaceEqualDeep(was, row) : row;
    });
    const before = prev.pages[i];
    if (before && before.cursor === page.cursor && before.items.length === items.length && items.every((row, j) => row === before.items[j])) return before;
    same = false;
    return { ...page, items };
  });
  return same ? prev : { ...fresh, pages };
}

export function useBotToBotChats() {
  return useConversations("bot-dm");
}

/**
 * One conversation. While it loads, its row from an inbox page already in the
 * cache stands in, so a chat opened from the list shows at once; the server's
 * answer still replaces it, and a 404 still ends on "Chat not found".
 */
export function useConversation(id: string) {
  const client = useQueryClient();
  return useQuery({
    queryKey: qk.conversations.detail(id),
    queryFn: () => api.conversations.get(id),
    placeholderData: () => listedConversation(client.getQueriesData<Inbox>({ queryKey: qk.conversations.inboxPages }), id),
  });
}

function listedConversation(pages: [unknown, Inbox | undefined][], id: string): Conversation | undefined {
  for (const [, data] of pages) {
    for (const page of data?.pages ?? []) {
      const row = page.items.find((item) => item.id === id);
      if (row) {
        const { unread: _unread, ...conversation } = row;
        return conversation;
      }
    }
  }
  return undefined;
}

/** Computers keyed by bot id (each bot has at most one). */
export function useComputersByBot() {
  const query = useQuery({ queryKey: qk.computers.list, queryFn: api.computers.list });
  const byBot = useMemo(() => new Map<string, Computer>((query.data?.items ?? []).map((c) => [c.botId, c])), [query.data]);
  return { ...query, byBot };
}

/**
 * Whether a bot is answering in the conversation, asked of the server. Live
 * events say the same sooner; this is the truth after they were missed.
 * `watch` re-asks every so often while something is shown as working, in case
 * the event that would end it never arrives.
 */
export function useTurnState(conversationId: string, watch: boolean) {
  return useQuery({
    queryKey: qk.conversations.turn(conversationId),
    queryFn: async () => {
      const askedAt = Date.now();
      return { ...(await api.conversations.turn(conversationId)), askedAt };
    },
    staleTime: watch ? 0 : 10_000,
    refetchInterval: watch ? 15_000 : false,
  });
}

export { MESSAGE_PAGE_SIZE } from "../../lib/history.ts";

/** One page of stored messages, newest first by page: the history query and its page retry ask the same way. */
function fetchHistoryPage(conversationId: string, cursor: string | undefined, signal?: AbortSignal) {
  return api.conversations.messages(conversationId, { latest: true, limit: MESSAGE_PAGE_SIZE, cursor }, signal);
}

/**
 * Stored messages, newest page first in `pages`; `history` is oldest-first.
 * `fetchNextPage()` loads older messages.
 */
export const messageHistoryOptions = (conversationId: string) =>
  infiniteQueryOptions({
    queryKey: qk.conversations.messages(conversationId),
    queryFn: ({ pageParam, signal }) => fetchHistoryPage(conversationId, pageParam, signal),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.cursor || undefined,
    structuralSharing: keepMessagesById,
  });

type HistoryPage = { items: Message[]; cursor?: string } & Record<string, unknown>;
type HistoryData = InfiniteData<HistoryPage, string | undefined>;

/**
 * Structural sharing for message history that matches messages by id, not by position. Pages are
 * a fixed size counted back from the newest message, so one new message shifts every page by one,
 * and the default (by index) would hand all 50 messages of a page new objects and redraw each.
 * A message keeps its object while its content is unchanged; anything else on a page (`waiting`,
 * the cursor) is shared as usual.
 */
export function keepMessagesById(old: unknown, next: unknown): unknown {
  const prev = old as HistoryData | undefined;
  const fresh = next as HistoryData | undefined;
  if (!prev?.pages || !fresh?.pages) return next;
  const byId = new Map<string, Message>();
  for (const page of prev.pages) for (const m of page.items) if (!byId.has(m.id)) byId.set(m.id, m);
  const pageParams = replaceEqualDeep(prev.pageParams, fresh.pageParams);
  let same = prev.pages.length === fresh.pages.length && pageParams === prev.pageParams;
  const pages = fresh.pages.map((page, i) => {
    const items = page.items.map((m) => {
      const was = byId.get(m.id);
      return was ? replaceEqualDeep(was, m) : m;
    });
    const { items: _items, ...rest } = page;
    const before = prev.pages[i];
    if (before) {
      const { items: beforeItems, ...beforeRest } = before;
      const sharedRest = replaceEqualDeep(beforeRest, rest);
      if (sharedRest === beforeRest && beforeItems.length === items.length && items.every((m, j) => m === beforeItems[j])) return before;
      same = false;
      return { ...sharedRest, items } as HistoryPage;
    }
    same = false;
    return { ...rest, items } as HistoryPage;
  });
  return same ? prev : { ...fresh, pages, pageParams };
}

export function useMessageHistory(conversationId: string) {
  const query = useInfiniteQuery(messageHistoryOptions(conversationId));
  const history = useMemo<ChatMessage[]>(() => {
    const pages = query.data?.pages ?? [];
    const seen = new Set<string>();
    const out: ChatMessage[] = [];
    for (let i = pages.length - 1; i >= 0; i--) {
      for (const m of pages[i]!.items) {
        if (seen.has(m.id)) continue;
        seen.add(m.id);
        out.push(toChatMessage(m));
      }
    }
    return out;
  }, [query.data]);
  const client = useQueryClient();
  const { refetch, fetchNextPage, isFetchNextPageError } = query;
  /**
   * Asks again for exactly the page holding `messageId`, with the cursor it was first fetched with,
   * and puts it in that page's place. The newest page is refetched with everything after it, since
   * new messages move its boundary; so is any page whose boundary changed meanwhile.
   */
  const retryPageOf = useCallback(async (messageId: string) => {
    const key = qk.conversations.messages(conversationId);
    type Pages = InfiniteData<Awaited<ReturnType<typeof fetchHistoryPage>>, string | undefined>;
    const data = client.getQueryData<Pages>(key);
    const index = data?.pages.findIndex((page) => page.items.some((m: Message) => m.id === messageId)) ?? -1;
    // Not cached (still placeholder data) or the newest page: refetch from the top.
    if (!data || index <= 0) {
      await refetch({ throwOnError: true });
      return;
    }
    const cursor = data.pageParams[index];
    const page = await fetchHistoryPage(conversationId, cursor);
    let placed = false;
    client.setQueryData<Pages>(key, (old) => {
      if (!old || old.pageParams[index] !== cursor || old.pages[index]?.cursor !== page.cursor) return old;
      placed = true;
      return { ...old, pages: old.pages.map((p, i) => (i === index ? page : p)) };
    });
    if (!placed) await refetch({ throwOnError: true });
  }, [client, conversationId, refetch]);
  /**
   * After an older page failed, fetch that same page again (the last loaded page's cursor), not
   * the newest page: `refetch()` would only reload what is already shown.
   */
  const retry = useCallback(() => {
    void (isFetchNextPageError ? fetchNextPage() : refetch());
  }, [isFetchNextPageError, fetchNextPage, refetch]);
  return { ...query, history, retryPageOf, retry };
}

export function useBotCapabilities(botId: string | undefined) {
  return useQuery({
    queryKey: qk.bots.capabilities(botId ?? ""),
    queryFn: () => api.bots.capabilities(botId!),
    enabled: !!botId,
  });
}

export function useRoutines() {
  return useQuery({ queryKey: qk.routines.list, queryFn: api.routines.list });
}

/** Current time, backed by the shared one-second clock. For uptime and countdowns. */
export function useNow(intervalMs = 1000): number {
  return useSharedNow(intervalMs > 0);
}
