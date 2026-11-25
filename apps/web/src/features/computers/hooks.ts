import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import type { Bot } from "@botyard/core";
import { api } from "../../lib/api.ts";
import { qk } from "../../lib/queryKeys.ts";
import type { ConversationRef } from "./model.ts";

/** Bots, plus a lookup by id. Shared by the computers, routines and webhooks screens. */
export function useBotMap() {
  const query = useQuery({ queryKey: qk.bots.list, queryFn: api.bots.list });
  const byId = useMemo(() => new Map<string, Bot>((query.data?.items ?? []).map((b) => [b.id, b])), [query.data]);
  return { ...query, bots: query.data?.items ?? [], byId };
}

/**
 * Conversation titles and kinds by id, including routine-run conversations, so lease
 * holders like `chat:<id>` can be shown by name. The keys sit under
 * `qk.conversations.list`, so live events refresh them.
 */
export function useConversationRefs(): ReadonlyMap<string, ConversationRef> {
  const chats = useQuery({ queryKey: qk.conversations.list, queryFn: () => api.conversations.list() });
  const runs = useQuery({ queryKey: [...qk.conversations.list, "run"], queryFn: () => api.conversations.list({ kind: "run" }) });
  return useMemo(() => {
    const m = new Map<string, ConversationRef>();
    for (const c of [...(chats.data?.items ?? []), ...(runs.data?.items ?? [])]) m.set(c.id, { title: c.title, kind: c.kind });
    return m;
  }, [chats.data, runs.data]);
}
