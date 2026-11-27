import { useEffect, useRef } from "react";
import { useQueryClient, type InfiniteData } from "@tanstack/react-query";
import type { ConversationListItem } from "@botyard/core";
import { api, errorMessage, type List } from "../../lib/api.ts";
import { qk } from "../../lib/queryKeys.ts";
import { subscribeEvents } from "../../lib/events.ts";
import { useToast } from "../../ui/index.ts";

type Inbox = InfiniteData<List<ConversationListItem>>;

/** A deep link can open a conversation beyond the loaded inbox pages. */
export function useMarkRead(id: string | undefined, ready: boolean, unread: number | undefined) {
  const client = useQueryClient();
  const toast = useToast();
  const failed = useRef<string | undefined>(undefined);
  const marked = useRef<string | undefined>(undefined);
  useEffect(() => {
    failed.current = undefined;
    marked.current = undefined;
  }, [id]);

  useEffect(() => {
    if (!id || !ready) return;
    let timer: ReturnType<typeof setTimeout>;
    const schedule = () => {
      clearTimeout(timer);
      if (document.visibilityState !== "visible" || unread === 0 || failed.current === id) return;
      if (unread === undefined && marked.current === id) return;
      timer = setTimeout(() => {
        if (document.visibilityState !== "visible") return;
        const filter = { queryKey: qk.conversations.inboxPages };
        const cached = client.getQueriesData<Inbox>(filter);
        const rows = cached.flatMap(([, data]) => data?.pages.flatMap((page) => page.items.filter((item) => item.id === id)) ?? []);
        if (rows.length && rows.every((row) => row.unread === 0)) return;
        marked.current = id;
        client.setQueriesData<Inbox>(filter, (old) => {
          if (!old?.pages.some((page) => page.items.some((row) => row.id === id && row.unread))) return old;
          return { ...old, pages: old.pages.map((page) => ({
            ...page, items: page.items.map((row) => row.id === id ? { ...row, unread: 0 } : row),
          })) };
        });
        void api.conversations.read(id).catch((err) => {
          failed.current = id;
          if (marked.current === id) marked.current = undefined;
          toast.error(errorMessage(err));
          void client.invalidateQueries(filter);
        });
      }, 180);
    };
    schedule();
    const retry = () => {
      failed.current = undefined;
      schedule();
    };
    document.addEventListener("visibilitychange", retry);
    const off = subscribeEvents((event) => {
      if (event.type === "message.created" && event.conversationId === id) {
        marked.current = undefined;
        retry();
      }
    });
    return () => {
      clearTimeout(timer);
      off();
      document.removeEventListener("visibilitychange", retry);
    };
  }, [client, id, ready, toast, unread]);
}
