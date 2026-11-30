import type { InfiniteData, QueryClient } from "@tanstack/react-query";
import type { Message } from "@botyard/core";
import { api, type List } from "./api.ts";
import { qk } from "./queryKeys.ts";

export const MESSAGE_PAGE_SIZE = 50;
type History = InfiniteData<List<Message>, string | undefined>;

// Events and stream completion can overlap. Apply refreshes for a query in request order.
const pending = new WeakMap<object, Promise<void>>();

export function refreshHistory(client: QueryClient, id: string, updatedIds: ReadonlySet<string> = new Set(), newest = true): Promise<void> {
  const queryKey = qk.conversations.messages(id);
  const query = client.getQueryCache().find({ queryKey, exact: true });
  if (!query?.isActive()) return client.invalidateQueries({ queryKey, refetchType: "none" });
  const refresh = async () => {
    const data = client.getQueryData<History>(queryKey);
    if (!data || data.pages.length <= 1) {
      await client.invalidateQueries({ queryKey });
      return;
    }
    const indices = new Set<number>();
    if (newest) indices.add(0);
    for (const messageId of updatedIds) {
      const index = data.pages.findIndex((page) => page.items.some((m) => m.id === messageId));
      indices.add(Math.max(0, index));
    }
    for (const index of [...indices].sort((a, b) => b - a)) {
      const cursor = data.pageParams[index];
      // Partial interior pages contain the messages displaced from the latest page.
      const limit = index && index < data.pages.length - 1 ? data.pages[index]!.items.length : MESSAGE_PAGE_SIZE;
      const fresh = await api.conversations.messages(id, { latest: true, cursor, limit });
      const previous = data.pages[index]!;
      const replacement = [fresh];
      const params = [cursor];
      // Keep the older boundary anchored. Messages pushed out of the newest
      // page still belong between the fresh page and the next cached one.
      if (index === 0 && previous.cursor !== fresh.cursor) {
        const oldIds = new Map(previous.items.map((message, i) => [message.id, i]));
        let edge = fresh;
        while (edge.cursor) {
          const overlap = oldIds.get(edge.items[0]?.id ?? "");
          if (overlap !== undefined) {
            if (overlap > 0) {
              const displaced = previous.items.slice(0, overlap);
              const fragment = displaced.some(message => updatedIds.has(message.id))
                ? await api.conversations.messages(id, { latest: true, cursor: edge.cursor, limit: overlap })
                : { items: displaced, cursor: previous.cursor };
              replacement.push(fragment);
              params.push(edge.cursor);
            }
            break;
          }
          // An entire page arrived between refreshes. Bridge the gap to the
          // cached history using the server's opaque cursor.
          if (edge.cursor === previous.cursor) break;
          const next = edge.cursor;
          edge = await api.conversations.messages(id, { latest: true, limit: MESSAGE_PAGE_SIZE, cursor: next });
          params.push(next);
          replacement.push(edge);
        }
      }
      // A concurrently loading older page commits its own snapshot of the pages.
      if (query.state.fetchStatus === "fetching") await query.promise;
      if (client.getQueryCache().find({ queryKey, exact: true }) !== query) return;
      client.setQueryData<History>(queryKey, (old) => {
        if (!old) return old;
        const at = old.pageParams.indexOf(cursor);
        if (at < 0 || old.pages[at] !== data.pages[index]) return old;
        const pages = [...old.pages];
        const pageParams = [...old.pageParams];
        const remove = index === 0 && !replacement.at(-1)?.cursor ? pages.length : 1;
        pages.splice(at, remove, ...replacement);
        pageParams.splice(at, remove, ...params);
        // Coalesce adjacent displaced fragments so a long-running thread
        // doesn't accumulate a separate history page for each new message.
        if (at === 0 && replacement.length > 1) {
          const i = replacement.length - 1;
          const tail = pages[i + 1];
          if (tail && pages[i]!.items.length + tail.items.length <= MESSAGE_PAGE_SIZE) {
            pages.splice(i, 2, { ...tail, items: [...tail.items, ...pages[i]!.items] });
            pageParams.splice(i + 1, 1);
          }
        }
        return { pages, pageParams };
      });
    }
  };
  const next = (pending.get(query) ?? Promise.resolve()).then(refresh).catch(async () => {
    // Keep the loaded history usable offline. Focus and reconnect retry stale queries.
    await client.invalidateQueries({ queryKey, refetchType: "none" });
  });
  pending.set(query, next);
  return next;
}
