import { useQueries, useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import type { Bot, Computer } from "@botyard/core";
import { api } from "../../lib/api.ts";
import { qk } from "../../lib/queryKeys.ts";
import { unlabelledChatIds, type ConversationRef } from "./model.ts";

/** Bots, plus a lookup by id. Shared by the computers, routines and webhooks screens. */
export function useBotMap() {
  const query = useQuery({ queryKey: qk.bots.list, queryFn: api.bots.list });
  const byId = useMemo(() => new Map<string, Bot>((query.data?.items ?? []).map((b) => [b.id, b])), [query.data]);
  return { ...query, bots: query.data?.items ?? [], byId };
}

/**
 * Titles for chat leases the server did not label. Leases carrying
 * `holderLabel` need no lookup, which saves a request per lease (and a 404 for
 * chats the viewer cannot open). Several leases can refer to the same chat.
 */
export function useConversationRefs(computers: Computer[]): ReadonlyMap<string, ConversationRef> {
  const ids = useMemo(() => unlabelledChatIds(computers), [computers]);
  const refs = useQueries({
    queries: ids.map((id) => ({
      queryKey: qk.conversations.holder(id),
      queryFn: () => api.conversations.get(id),
      staleTime: 5 * 60_000,
    })),
  });
  const byId = new Map<string, ConversationRef>();
  for (const { data } of refs) {
    if (data) byId.set(data.id, data);
  }
  return byId;
}
