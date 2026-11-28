import { useInfiniteQuery, useQuery, useQueryClient, type QueryKey } from "@tanstack/react-query";
import { api } from "../../lib/api.ts";
import { qk } from "../../lib/queryKeys.ts";

/** Only the newest page is live. Older pages follow the cursor the reader actually opened. */
export function useDecisionPages(key: QueryKey, filters: Parameters<typeof api.routing.decisions>[0]) {
  const client = useQueryClient();
  const head = useQuery({ queryKey: key, queryFn: () => api.routing.decisions(filters) });
  const historyKey = qk.routing.history(key);
  const history = useInfiniteQuery({
    queryKey: historyKey,
    enabled: false,
    queryFn: ({ pageParam }) => api.routing.decisions({ ...filters, cursor: pageParam }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.cursor,
  });

  const first = head.data;
  const snapshot = history.data?.pages[0];
  const archived = history.data?.pages.flatMap((page) => page.items) ?? [];
  const boundary = first?.items.at(-1)?.id;
  const overlap = first?.cursor && boundary ? archived.findIndex((item) => item.id === boundary) : -1;
  // A filtered page may be empty and still carry a continuation cursor.
  const sameCursor = snapshot !== undefined && first?.cursor !== undefined && first.cursor === snapshot.cursor;
  const connected = sameCursor || overlap >= 0;
  const offset = sameCursor ? snapshot.items.length : overlap + 1;
  const items = [...(first?.items ?? []), ...(connected ? archived.slice(offset) : [])];

  function fetchNextPage() {
    if (!first?.cursor) return;
    // Start from the displayed page if the entire previous window has rolled off.
    if (!connected) client.setQueryData(historyKey, { pages: [first], pageParams: [undefined] });
    return history.fetchNextPage();
  }
  return {
    query: head,
    items,
    hasNextPage: connected ? history.hasNextPage : Boolean(first?.cursor),
    isFetchingNextPage: history.isFetchingNextPage,
    fetchNextPage,
    historyError: history.error,
  };
}
