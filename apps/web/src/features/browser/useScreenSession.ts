import { useEffect } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { ScreenSession } from "@botyard/core";
import { subscribeEvents } from "../../lib/events.ts";
import { browserApi } from "./api.ts";

export function screenQueryKey(conversationId: string, botId?: string) {
  return ["conversations", "browser", conversationId, botId ?? "default"] as const;
}

/** Tracks the live ScreenSession for a conversation, refreshing on `screen.changed` SSE events. */
export function useScreenSession(conversationId: string, options: { botId?: string; enabled?: boolean } = {}) {
  const { botId, enabled = true } = options;
  const client = useQueryClient();
  const key = screenQueryKey(conversationId, botId);

  useEffect(() => {
    if (!enabled) return;
    return subscribeEvents((event) => {
      if (event.type === "screen.changed" && event.conversationId === conversationId) {
        void client.invalidateQueries({ queryKey: screenQueryKey(conversationId, botId) });
      }
    });
  }, [botId, client, conversationId, enabled]);

  return useQuery<ScreenSession | null>({
    queryKey: key,
    queryFn: async () => {
      try {
        return await browserApi.getSession(conversationId, botId);
      } catch {
        return null;
      }
    },
    enabled,
    staleTime: 10_000,
  });
}
