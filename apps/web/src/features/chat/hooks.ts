import { replaceEqualDeep, useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import type { Bot, Computer } from "@botyard/core";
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
    structuralSharing: keepRowsById,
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

export function useConversation(id: string) {
  return useQuery({ queryKey: qk.conversations.detail(id), queryFn: () => api.conversations.get(id) });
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
export function useMessageHistory(conversationId: string) {
  const query = useInfiniteQuery({
    queryKey: qk.conversations.messages(conversationId),
    queryFn: ({ pageParam, signal }) => api.conversations.messages(conversationId, { latest: true, limit: MESSAGE_PAGE_SIZE, cursor: pageParam }, signal),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.cursor || undefined,
  });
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
