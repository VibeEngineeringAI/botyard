import { useInfiniteQuery, useQuery, useQueryClient, type InfiniteData, type QueryKey } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import type { RoutingDecision } from "@botyard/core";
import { api, type List } from "../../lib/api.ts";
import { qk } from "../../lib/queryKeys.ts";

// From the zod-free entry: `@botyard/core` itself would build every schema into this page.
export { idTime } from "@botyard/core/rules";
import { idTime } from "@botyard/core/rules";

type Filters = NonNullable<Parameters<typeof api.routing.decisions>[0]>;
/** `fetchedAt` is when the request was made, by this device's clock. */
type Page = List<RoutingDecision> & { fetchedAt: number };
type History = InfiniteData<Page, string | undefined>;

/**
 * The server reads a bounded number of decisions per request and filters them afterwards, so a filtered page can be
 * empty and still carry a cursor. One click follows at most this many pages before handing control back to the reader.
 */
export const SCAN_PAGES_PER_STEP = 10;
/** How far before the first loaded page a gap fill starts when the loaded pages hold no decision to date it by. */
const CLOCK_SKEW_MS = 10 * 60_000;

interface Bridge {
  /** The live page the fill started below; it becomes the top of the history once the fill meets it. */
  start: Page;
  pages: Page[];
  cursor: string | undefined;
}

/**
 * Only the newest page is live. Older pages follow the cursor the reader actually opened and are kept when the live
 * page moves past them: the list then shows a gap the reader can fill, a bounded number of requests at a time.
 */
export function useDecisionPages(key: QueryKey, filters: Filters) {
  const client = useQueryClient();
  const head = useQuery({ queryKey: key, queryFn: () => api.routing.decisions(filters) });
  const historyKey = qk.routing.history(key);
  const history = useInfiniteQuery({
    queryKey: historyKey,
    enabled: false,
    queryFn: async ({ pageParam }): Promise<Page> => ({ ...(await api.routing.decisions({ ...filters, cursor: pageParam })), fetchedAt: Date.now() }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.cursor,
  });
  const keyId = JSON.stringify(key);
  // Everything below belongs to one set of filters; a change of filters or leaving the page ends any loop in flight.
  const [bridgeState, setBridge] = useState<{ keyId: string; bridge: Bridge } | null>(null);
  const bridge = bridgeState?.keyId === keyId ? bridgeState.bridge : null;
  const [busyState, setBusy] = useState<{ keyId: string; what: "scan" | "fill" } | null>(null);
  const busy = busyState?.keyId === keyId ? busyState.what : null;
  const [gapErrorState, setGapError] = useState<{ keyId: string; error: unknown } | null>(null);
  const gapError = gapErrorState?.keyId === keyId ? gapErrorState.error : null;
  const current = useRef<string | null>(keyId);
  useEffect(() => {
    current.current = keyId;
    return () => void (current.current = null);
  }, [keyId]);
  const stillHere = () => current.current === keyId;

  const first = head.data;
  const pages = history.data?.pages ?? [];
  const archived = pages.flatMap((page) => page.items);
  // Decisions are filed under when their call began but written when it ends, so the live page's last row may be a
  // late write the older pages never saw: join on the oldest row both share.
  const archivedAt = new Map(archived.map((item, i) => [item.id, i]));
  const shared = first?.cursor ? first.items.findLast((item) => archivedAt.has(item.id)) : undefined;
  const overlap = shared ? archivedAt.get(shared.id)! : -1;
  // A filtered page may be empty and still carry a continuation cursor.
  const sameCursor = pages[0] !== undefined && first?.cursor !== undefined && first.cursor === pages[0].cursor;
  const connected = !first?.cursor || sameCursor || overlap >= 0;
  // Pages the reader opened that the live page no longer reaches: keep showing them below a gap.
  const gap = first !== undefined && !connected && pages.length > 0;
  const offset = sameCursor ? pages[0]!.items.length : overlap + 1;
  const items = dedupe([...(first?.items ?? []), ...(connected ? archived.slice(offset) : gap ? archived : [])]);

  const tail = gap || connected ? pages : [];
  const hasNextPage = tail.length > 0 ? history.hasNextPage : Boolean(first?.cursor);
  const lastMatch = tail.findLastIndex((page) => page.items.length > 0);
  const scan = {
    /** Requests searched so far, the live page included. */
    pages: Math.max(1, tail.length + (gap ? 1 : 0)),
    /** Older pages searched since the last one with a match. */
    emptySinceMatch: tail.length === 0 ? 0 : tail.length - 1 - lastMatch,
  };

  async function fetchNextPage() {
    // One request chain at a time: a gap fill rebases the very pages a scan appends to.
    if (!first?.cursor || busy) return;
    setBusy({ keyId, what: "scan" });
    try {
      // With nothing older opened yet, start below the displayed page.
      if (tail.length === 0) client.setQueryData<History>(historyKey, { pages: [{ ...first, fetchedAt: head.dataUpdatedAt }], pageParams: [undefined] });
      for (let step = 0; step < SCAN_PAGES_PER_STEP; step++) {
        const result = await history.fetchNextPage();
        const last = result.data?.pages.at(-1);
        if (result.error || !last || last.items.length > 0 || !result.hasNextPage || !stillHere()) break;
      }
    } finally {
      setBusy((state) => (state?.keyId === keyId ? null : state));
    }
  }

  /** Loads what arrived between the live page and the older pages, then joins them. */
  async function fillGap() {
    if (!gap || busy || !first) return;
    const old = client.getQueryData<History>(historyKey);
    if (!old) return;
    setBusy({ keyId, what: "fill" });
    setGapError(null);
    try {
      const top = old.pages.flatMap((page) => page.items)[0];
      // Nothing that began before the newest loaded decision (or before the scan began) belongs in the gap. The server
      // orders and filters by when a call began, which its id carries; `at` is when it ended.
      // Never reach before the list's own range.
      const since = Math.max(top ? idTime(top.id) : old.pages[0]!.fetchedAt - CLOCK_SKEW_MS, filters.since ?? 0);
      let progress: Bridge = bridge ?? { start: { ...first, fetchedAt: head.dataUpdatedAt }, pages: [], cursor: first.cursor };
      for (let step = 0; step < SCAN_PAGES_PER_STEP && progress.cursor; step++) {
        const page = await api.routing.decisions({ ...filters, since, cursor: progress.cursor });
        if (!stillHere()) return;
        progress = { ...progress, pages: [...progress.pages, { ...page, fetchedAt: Date.now() }], cursor: page.cursor };
        if (top && page.items.some((item) => item.id === top.id)) progress = { ...progress, cursor: undefined };
      }
      if (progress.cursor) {
        setBridge({ keyId, bridge: progress });
        return;
      }
      // Joined: the history now starts at the live page the fill began from, so the merge above finds it again.
      const latest = client.getQueryData<History>(historyKey) ?? old;
      client.setQueryData<History>(historyKey, {
        pages: [progress.start, ...progress.pages, ...latest.pages],
        pageParams: [undefined, ...progress.pages.map(() => undefined), ...latest.pageParams],
      });
      setBridge(null);
    } catch (error) {
      if (stillHere()) setGapError({ keyId, error });
    } finally {
      setBusy((state) => (state?.keyId === keyId ? null : state));
    }
  }

  return {
    query: head,
    items,
    /** Index in `items` of the first row below the unloaded gap, when there is one. */
    gapAt: gap ? (first?.items.length ?? 0) : undefined,
    fillGap,
    isFillingGap: busy === "fill",
    /** True while either request chain runs; the other one waits for it. */
    isBusy: busy !== null,
    gapProgress: bridge?.pages.length ?? 0,
    gapError,
    hasNextPage,
    isFetchingNextPage: busy === "scan" || history.isFetchingNextPage,
    fetchNextPage,
    scan,
    historyError: history.error,
  };
}

function dedupe(items: RoutingDecision[]): RoutingDecision[] {
  const seen = new Set<string>();
  return items.filter((item) => !seen.has(item.id) && Boolean(seen.add(item.id)));
}
