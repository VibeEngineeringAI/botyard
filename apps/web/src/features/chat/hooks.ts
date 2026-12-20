import { infiniteQueryOptions, useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import type { Bot, Computer, Conversation } from "@botyard/core";
import { api } from "../../lib/api.ts";
import { MESSAGE_PAGE_SIZE } from "../../lib/history.ts";
import { qk } from "../../lib/queryKeys.ts";
import { fetchInboxPage, type Inbox } from "./inbox.ts";
import { toChatMessage, type ChatMessage } from "./types.ts";

export function useBots() {
  const query = useQuery({ queryKey: qk.bots.list, queryFn: api.bots.list });
  const byId = useMemo(() => new Map<string, Bot>((query.data?.items ?? []).map((b) => [b.id, b])), [query.data]);
  return { ...query, byId };
}

export function useConversations(section: "personal" | "bot-dm" | "shared" = "personal") {
  const query = useInfiniteQuery({
    queryKey: qk.conversations.inbox(section),
    queryFn: ({ pageParam, signal, client }) => fetchInboxPage(client, section, pageParam, signal),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.cursor || undefined,
  });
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
    staleTime: 0,
    refetchInterval: watch ? 15_000 : false,
  });
}

export { MESSAGE_PAGE_SIZE } from "../../lib/history.ts";

/**
 * Stored messages, newest page first in `pages`; `history` is oldest-first.
 * `fetchNextPage()` loads older messages.
 */
export const messageHistoryOptions = (conversationId: string) =>
  infiniteQueryOptions({
    queryKey: qk.conversations.messages(conversationId),
    queryFn: ({ pageParam, signal }) => api.conversations.messages(conversationId, { latest: true, limit: MESSAGE_PAGE_SIZE, cursor: pageParam }, signal),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.cursor || undefined,
  });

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
  return { ...query, history };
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

/** Current time, updated every `intervalMs` while mounted. For uptime and countdowns. */
export function useNow(intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}
