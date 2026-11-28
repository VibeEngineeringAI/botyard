import { InfiniteQueryObserver, QueryClient, QueryObserver } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Computer } from "@botyard/core";
import { applyEventToCache, dispatchWorkspaceEvent, readEventStream, resetWorkingBots, useWorkingBots } from "./events.ts";
import { api } from "./api.ts";
import { qk } from "./queryKeys.ts";

function streamOf(...chunks: string[]) {
  const enc = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(c) {
      for (const ch of chunks) c.enqueue(enc.encode(ch));
      c.close();
    },
  });
}

describe("readEventStream", () => {
  it("parses events split across chunks and ignores comments", async () => {
    const got: string[] = [];
    await readEventStream(streamOf(': keep-alive\n\ndata: {"type":"a"', '}\n\nda', 'ta: line1\ndata: line2\n\n', "event: x\ndata: last\r\n\r\n"), (d) => got.push(d));
    expect(got).toEqual(['{"type":"a"}', "line1\nline2", "last"]);
  });

  it("treats a lone CR as a line end, including at the end of the stream", async () => {
    const got: string[] = [];
    await readEventStream(streamOf("data: a\r\rdata: b\r", "\r"), (d) => got.push(d));
    expect(got).toEqual(["a", "b"]);
  });
});

describe("applyEventToCache", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  const setup = () => {
    const client = new QueryClient();
    const spy = vi.spyOn(client, "invalidateQueries");
    const keys = () => {
      vi.advanceTimersByTime(100);
      return spy.mock.calls.map((c) => c[0]?.queryKey);
    };
    return { client, keys };
  };

  it("message.created refetches that conversation's messages", () => {
    const { client, keys } = setup();
    applyEventToCache(client, { type: "message.created", conversationId: "c1", messageId: "m1" });
    expect(keys()).toEqual([qk.conversations.messages("c1"), qk.conversations.list]);
  });

  it("standalone message.updated refreshes history and the list", () => {
    const { client, keys } = setup();
    applyEventToCache(client, { type: "message.updated", conversationId: "c1", messageId: "m1" });
    expect(keys()).toEqual([qk.conversations.messages("c1"), qk.conversations.list]);
  });

  it("refreshes the list for a waiting message with no paired conversation change", () => {
    const { client, keys } = setup();
    applyEventToCache(client, { type: "message.created", conversationId: "c1", messageId: "wait_1" });
    expect(keys()).toEqual([qk.conversations.messages("c1"), qk.conversations.list]);
  });

  it.each([1, 3])("refetches each active query once for %i stored message pairs in a burst", async (count) => {
    const client = new QueryClient();
    const queries = [
      qk.conversations.list,
      [...qk.conversations.list, "bot-dm"],
      qk.conversations.detail("c1"),
    ].map((queryKey) => {
      const queryFn = vi.fn(async () => "fresh");
      const observer = new QueryObserver(client, { queryKey, queryFn, initialData: "cached", staleTime: Infinity });
      return { queryFn, unsubscribe: observer.subscribe(() => {}) };
    });
    const pages = ["first", "second", "third", "fourth"].map((cursor) => ({ items: [], cursor }));
    const fetchHistoryPage = vi.spyOn(api.conversations, "messages").mockResolvedValue(pages[0]!);
    const history = new InfiniteQueryObserver(client, {
      queryKey: qk.conversations.messages("c1"),
      queryFn: ({ pageParam }) => api.conversations.messages("c1", { latest: true, cursor: pageParam }),
      initialPageParam: undefined as string | undefined,
      getNextPageParam: (last) => last.cursor,
      initialData: { pages, pageParams: [undefined, "first", "second", "third"] },
      staleTime: Infinity,
    });
    const unsubscribeHistory = history.subscribe(() => {});
    try {
      for (let i = 0; i < count; i++) {
        applyEventToCache(client, { type: "message.created", conversationId: "c1", messageId: String(i) });
        applyEventToCache(client, { type: "conversation.changed", conversationId: "c1" });
        await vi.advanceTimersByTimeAsync(10);
      }
      await vi.advanceTimersByTimeAsync(100);
      expect(queries.map(({ queryFn }) => queryFn.mock.calls.length)).toEqual([1, 1, 1]);
      expect(fetchHistoryPage.mock.calls.map(([, params]) => params?.cursor)).toEqual([undefined]);
      expect(history.getCurrentResult().data?.pages).toEqual(pages);
    } finally {
      fetchHistoryPage.mockRestore();
      unsubscribeHistory();
      for (const query of queries) query.unsubscribe();
      client.clear();
    }
  });

  it("conversation.changed refetches the list and that conversation", () => {
    const { client, keys } = setup();
    applyEventToCache(client, { type: "conversation.changed", conversationId: "c1" });
    expect(keys()).toEqual([qk.conversations.list, qk.conversations.detail("c1")]);
  });

  it("computer.changed patches the state in place before refetching", () => {
    const { client, keys } = setup();
    client.setQueryData(qk.computers.list, { items: [{ id: "k1", state: "ready" } as Computer, { id: "k2", state: "idle" } as Computer] });
    applyEventToCache(client, { type: "computer.changed", computerId: "k1", state: "busy" });
    expect(client.getQueryData<{ items: Computer[] }>(qk.computers.list)!.items.map((c) => c.state)).toEqual(["busy", "idle"]);
    expect(keys()).toEqual([qk.computers.list, qk.computers.detail("k1")]);
  });

  it("maps the other events to their keys", () => {
    const { client, keys } = setup();
    applyEventToCache(client, { type: "bot.changed", botId: "b1" });
    applyEventToCache(client, { type: "routine.run", routineId: "r1", runId: "x", status: "running" });
    applyEventToCache(client, { type: "webhook.delivery", endpointId: "w1", deliveryId: "d1", status: "processed" });
    applyEventToCache(client, { type: "install.changed", itemId: "github-mcp" });
    applyEventToCache(client, { type: "bot.working", conversationId: "c1", botId: "b1", active: true });
    expect(keys()).toEqual([
      qk.bots.list,
      qk.bots.detail("b1"),
      qk.routines.runs("r1"),
      qk.routines.list,
      qk.routines.detail("r1"),
      qk.webhooks.deliveries("w1"),
      qk.marketplace.all,
      qk.bots.capabilitiesAll,
    ]);
  });
});

describe("invalidating a query that is already fetching", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  /** A query whose fetch takes 300 ms and answers with the version current when it started. */
  function slowQuery(client: QueryClient, queryKey: readonly unknown[]) {
    let version = 0;
    const started: number[] = [];
    const queryFn = vi.fn(async () => {
      const v = version;
      started.push(v);
      await new Promise((r) => setTimeout(r, 300));
      return v;
    });
    const observer = new QueryObserver(client, { queryKey, queryFn, staleTime: Infinity });
    const unsubscribe = observer.subscribe(() => {});
    return { started, observer, unsubscribe, bump: () => ++version };
  }

  it("lets the running fetch finish and refreshes once more afterwards", async () => {
    const client = new QueryClient();
    const q = slowQuery(client, qk.webhooks.deliveries("w1"));
    await vi.advanceTimersByTimeAsync(300);
    expect(q.observer.getCurrentResult().data).toBe(0);
    // Six events 50 ms apart, faster than the server answers.
    for (let i = 0; i < 6; i++) {
      q.bump();
      applyEventToCache(client, { type: "webhook.delivery", endpointId: "w1", deliveryId: String(i), status: "received" });
      await vi.advanceTimersByTimeAsync(50);
    }
    await vi.advanceTimersByTimeAsync(1_000);
    // The first load, the refetch the first 100 ms batch started, and one trailing refresh for the rest.
    expect(q.started).toEqual([0, 2, 6]);
    expect(q.observer.getCurrentResult().data).toBe(6);
    q.unsubscribe();
  });

  it("does not refresh again when nothing changed during the fetch", async () => {
    const client = new QueryClient();
    const q = slowQuery(client, qk.routines.runs("r1"));
    await vi.advanceTimersByTimeAsync(300);
    q.bump();
    applyEventToCache(client, { type: "routine.run", routineId: "r1", runId: "x", status: "running" });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(q.started).toEqual([0, 1]);
    q.unsubscribe();
  });

  it("keeps a page being loaded and refreshes the list after it", async () => {
    const client = new QueryClient();
    let version = 0;
    const calls: (string | undefined)[] = [];
    const observer = new InfiniteQueryObserver(client, {
      queryKey: qk.webhooks.deliveries("w1"),
      queryFn: async ({ pageParam }: { pageParam: string | undefined }) => {
        calls.push(pageParam);
        const v = version;
        await new Promise((r) => setTimeout(r, 300));
        return { items: [`${pageParam ?? "first"}@${v}`], cursor: pageParam ? undefined : "older" };
      },
      initialPageParam: undefined as string | undefined,
      getNextPageParam: (last) => last.cursor,
      staleTime: Infinity,
    });
    const unsubscribe = observer.subscribe(() => {});
    await vi.advanceTimersByTimeAsync(300);
    void observer.fetchNextPage();
    version = 1;
    applyEventToCache(client, { type: "webhook.delivery", endpointId: "w1", deliveryId: "d", status: "received" });
    await vi.advanceTimersByTimeAsync(2_000);
    // The older page loads, then both pages refresh.
    expect(calls).toEqual([undefined, "older", undefined, "older"]);
    expect(observer.getCurrentResult().data?.pages.flatMap((p) => p.items)).toEqual(["first@1", "older@1"]);
    unsubscribe();
  });
});

describe("useWorkingBots", () => {
  it("tracks bot.working per conversation", () => {
    resetWorkingBots();
    const { result } = renderHook(() => useWorkingBots("c1"));
    expect([...result.current]).toEqual([]);
    act(() => dispatchWorkspaceEvent({ type: "bot.working", conversationId: "c1", botId: "b_wren", active: true }));
    act(() => dispatchWorkspaceEvent({ type: "bot.working", conversationId: "c2", botId: "b_juno", active: true }));
    expect([...result.current]).toEqual(["b_wren"]);
    act(() => dispatchWorkspaceEvent({ type: "bot.working", conversationId: "c1", botId: "b_wren", active: false }));
    expect([...result.current]).toEqual([]);
  });
});

describe("restartEventStream", () => {
  it("drops a suspended connection and reconnects at once, refetching everything", async () => {
    resetWorkingBots(); // An earlier test left a conversation working; its recovery request would count here.
    const { setFetch, getFetch } = await import("./api.ts");
    const { QueryClientProvider } = await import("@tanstack/react-query");
    const { createElement } = await import("react");
    const { restartEventStream, shouldRefetchOnFocus, useWorkspaceEvents } = await import("./events.ts");
    const original = getFetch();
    const signals: AbortSignal[] = [];
    setFetch(async (_input, init) => {
      const signal = init!.signal!;
      signals.push(signal);
      // A stream that never sends anything, like one the OS froze in the background.
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          signal.addEventListener("abort", () => c.error(new DOMException("aborted", "AbortError")));
        },
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    });
    const client = new QueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");
    const { unmount } = renderHook(() => useWorkspaceEvents(), {
      wrapper: ({ children }) => createElement(QueryClientProvider, { client }, children),
    });
    try {
      await vi.waitFor(() => expect(shouldRefetchOnFocus()).toBe(false));
      expect(signals).toHaveLength(1);
      const before = invalidate.mock.calls.filter((c) => c.length === 0).length;
      restartEventStream(true);
      await vi.waitFor(() => expect(signals).toHaveLength(2));
      expect(signals[0]!.aborted).toBe(true);
      expect(signals[1]!.aborted).toBe(false);
      await vi.waitFor(() => expect(invalidate.mock.calls.filter((c) => c.length === 0).length).toBe(before + 1));
    } finally {
      unmount();
      setFetch(original);
    }
    expect(signals[1]!.aborted).toBe(true);
  });
});

describe("a reconnect while a refresh is waiting", () => {
  it("refetches once and drops the waiting trailing refresh", async () => {
    const { setFetch, getFetch } = await import("./api.ts");
    const { QueryClientProvider } = await import("@tanstack/react-query");
    const { createElement } = await import("react");
    const { restartEventStream, shouldRefetchOnFocus, useWorkspaceEvents } = await import("./events.ts");
    const original = getFetch();
    let connects = 0;
    setFetch(async (_input, init) => {
      connects++;
      const signal = init!.signal!;
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          signal.addEventListener("abort", () => c.error(new DOMException("aborted", "AbortError")));
        },
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    });
    const client = new QueryClient();
    let resolveFetch: ((v: number) => void)[] = [];
    const queryFn = vi.fn(() => new Promise<number>((r) => resolveFetch.push(r)));
    const observer = new QueryObserver(client, { queryKey: qk.webhooks.deliveries("w1"), queryFn, initialData: 0, staleTime: Infinity });
    const unsubscribe = observer.subscribe(() => {});
    const { unmount } = renderHook(() => useWorkspaceEvents(), {
      wrapper: ({ children }) => createElement(QueryClientProvider, { client }, children),
    });
    try {
      await vi.waitFor(() => expect(shouldRefetchOnFocus()).toBe(false));
      const event = { type: "webhook.delivery", endpointId: "w1", deliveryId: "d", status: "received" } as const;
      applyEventToCache(client, event);
      await vi.waitFor(() => expect(queryFn).toHaveBeenCalledTimes(1));
      // Another event while that refetch runs leaves a trailing refresh waiting on it.
      applyEventToCache(client, event);
      await new Promise((r) => setTimeout(r, 150));
      expect(queryFn).toHaveBeenCalledTimes(1);
      restartEventStream(true);
      await vi.waitFor(() => expect(connects).toBe(2));
      // The reconnect's refetch replaces the running load.
      await vi.waitFor(() => expect(queryFn).toHaveBeenCalledTimes(2));
      for (const r of resolveFetch) r(7);
      resolveFetch = [];
      await vi.waitFor(() => expect(observer.getCurrentResult().data).toBe(7));
      await new Promise((r) => setTimeout(r, 50));
      expect(queryFn).toHaveBeenCalledTimes(2);
    } finally {
      unsubscribe();
      unmount();
      setFetch(original);
    }
  });
});

describe("admin-only events and the end of a session", () => {
  it("handles models.changed and routing.decision centrally", async () => {
    const client = new QueryClient();
    const spy = vi.spyOn(client, "invalidateQueries");
    vi.useFakeTimers();
    try {
      applyEventToCache(client, { type: "models.changed" });
      applyEventToCache(client, { type: "routing.decision", decisionId: "d1" });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(spy.mock.calls.map((c) => c[0]?.queryKey)).toEqual([qk.models.all, qk.providers.all, qk.routing.all, qk.usage.all]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("models.changed refetches provider lists and provider models, which provider changes affect", async () => {
    vi.useFakeTimers();
    try {
      const client = new QueryClient();
      const fns = [qk.providers.all, qk.providers.models("prv_1"), qk.models.profiles].map((queryKey) => {
        const queryFn = vi.fn(async () => "fresh");
        const unsubscribe = new QueryObserver(client, { queryKey, queryFn, initialData: "cached", staleTime: Infinity }).subscribe(() => {});
        return { queryFn, unsubscribe };
      });
      applyEventToCache(client, { type: "models.changed" });
      await vi.advanceTimersByTimeAsync(100);
      expect(fns.map((f) => f.queryFn.mock.calls.length)).toEqual([1, 1, 1]);
      for (const f of fns) f.unsubscribe();
    } finally {
      vi.useRealTimers();
    }
  });

  it("passes the event name along", async () => {
    const got: [string, string][] = [];
    await readEventStream(streamOf("event: ready\ndata: {}\n\ndata: {\"type\":\"a\"}\n\nevent: signed-out\ndata: {}\n\n"), (d, e) => got.push([d, e]));
    expect(got).toEqual([["{}", "ready"], ['{"type":"a"}', ""], ["{}", "signed-out"]]);
  });

  it("goes to sign-in on `signed-out` and does not reconnect", async () => {
    const { setFetch, getFetch } = await import("./api.ts");
    const { onSignedOut } = await import("./session.ts");
    const { QueryClientProvider } = await import("@tanstack/react-query");
    const { createElement } = await import("react");
    const { useWorkspaceEvents } = await import("./events.ts");
    const original = getFetch();
    let connects = 0;
    setFetch(async () => {
      connects++;
      return new Response(streamOf("event: ready\ndata: {}\n\n", "event: signed-out\ndata: {}\n\n"), { headers: { "content-type": "text/event-stream" } });
    });
    const reasons: string[] = [];
    const off = onSignedOut((r) => reasons.push(r));
    const client = new QueryClient();
    const { unmount } = renderHook(() => useWorkspaceEvents(), {
      wrapper: ({ children }) => createElement(QueryClientProvider, { client }, children),
    });
    try {
      await vi.waitFor(() => expect(reasons).toEqual(["expired"]));
      // A normal end of stream would reconnect after about a second; a signed-out one never does.
      await new Promise((r) => setTimeout(r, 1500));
      expect(connects).toBe(1);
    } finally {
      off();
      unmount();
      setFetch(original);
    }
  });
});
