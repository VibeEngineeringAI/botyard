import { InfiniteQueryObserver, QueryClient, QueryObserver } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Computer, ComputerEvent } from "@botyard/core";
import { applyEventToCache, dispatchWorkspaceEvent, readEventStream, resetWorkingBots, useWorkingBots } from "./events.ts";
import { api } from "./api.ts";
import { memoryQk } from "./memory.ts";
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

  it("webhook.changed refreshes the endpoint and every bot's webhook list", () => {
    const { client, keys } = setup();
    applyEventToCache(client, { type: "webhook.changed", endpointId: "hook_bot_1" });
    expect(keys()).toEqual([qk.webhooks.list, qk.webhooks.detail("hook_bot_1")]);
  });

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

  it("approval.changed refetches pending approvals, that conversation, and the list", () => {
    const { client, keys } = setup();
    applyEventToCache(client, { type: "approval.changed", conversationId: "c1", userIds: ["u1"], pending: true });
    expect(keys()).toEqual([qk.approvals.list, qk.conversations.detail("c1"), qk.conversations.list]);
  });

  it("memory.changed invalidates memory lists globally", () => {
    const { client, keys } = setup();
    applyEventToCache(client, { type: "memory.changed", scope: "bot", botId: "bot_1", entryId: "mem_1" });
    expect(keys()).toEqual([memoryQk.lists]);
  });

  it("computer.changed patches the state in place before refetching", () => {
    const { client, keys } = setup();
    client.setQueryData(qk.computers.list, { items: [{ id: "k1", state: "ready" } as Computer, { id: "k2", state: "idle" } as Computer] });
    applyEventToCache(client, { type: "computer.changed", computerId: "k1", state: "busy" });
    expect(client.getQueryData<{ items: Computer[] }>(qk.computers.list)!.items.map((c) => c.state)).toEqual(["busy", "idle"]);
    expect(keys()).toEqual([qk.computers.list, qk.computers.detail("k1")]);
  });

  it("computer.event prepends into matching caches without invalidating, dedupes, and caps at 100", () => {
    const { client, keys } = setup();
    const makeEvt = (id: string, computerId = "k1"): ComputerEvent => ({
      id,
      computerId,
      botId: "b1",
      type: "booted",
      at: 1000,
    });
    const seed = Array.from({ length: 100 }, (_, i) => makeEvt(`evt_${i}`, i % 2 === 0 ? "k1" : "k2"));
    client.setQueryData([...qk.computers.events, "all"], { items: seed });
    client.setQueryData([...qk.computers.events, "k1"], { items: [makeEvt("evt_0", "k1")] });
    client.setQueryData([...qk.computers.events, "k2"], { items: [makeEvt("evt_1", "k2")] });

    const fresh = makeEvt("evt_new", "k1");
    applyEventToCache(client, { type: "computer.event", event: fresh });
    // Duplicate delivery is ignored.
    applyEventToCache(client, { type: "computer.event", event: fresh });

    const all = client.getQueryData<{ items: ComputerEvent[] }>([...qk.computers.events, "all"])!.items;
    const k1 = client.getQueryData<{ items: ComputerEvent[] }>([...qk.computers.events, "k1"])!.items;
    const k2 = client.getQueryData<{ items: ComputerEvent[] }>([...qk.computers.events, "k2"])!.items;
    expect(all).toHaveLength(100);
    expect(all[0]!.id).toBe("evt_new");
    expect(all.filter((e) => e.id === "evt_new")).toHaveLength(1);
    expect(k1.map((e) => e.id)).toEqual(["evt_new", "evt_0"]);
    expect(k2.map((e) => e.id)).toEqual(["evt_1"]);
    expect(keys()).toEqual([]);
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

  it("aborts a silent stream after 45s, resets on ping comments, and refetches on focus when stale", async () => {
    const { setFetch, getFetch } = await import("./api.ts");
    const { QueryClientProvider } = await import("@tanstack/react-query");
    const { createElement } = await import("react");
    const { shouldRefetchOnFocus, useWorkspaceEvents } = await import("./events.ts");
    const original = getFetch();
    const signals: AbortSignal[] = [];
    const controllers: ReadableStreamDefaultController<Uint8Array>[] = [];
    vi.useFakeTimers();
    setFetch(async (_input, init) => {
      const signal = init!.signal!;
      signals.push(signal);
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          controllers.push(c);
          signal.addEventListener("abort", () => c.error(new DOMException("aborted", "AbortError")));
        },
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    });
    const client = new QueryClient();
    const { unmount } = renderHook(() => useWorkspaceEvents(), {
      wrapper: ({ children }) => createElement(QueryClientProvider, { client }, children),
    });
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(signals).toHaveLength(1);
      expect(shouldRefetchOnFocus()).toBe(false);

      // A comment keep-alive at 30s resets the 45s watchdog.
      await vi.advanceTimersByTimeAsync(30_000);
      controllers[0]!.enqueue(new TextEncoder().encode(": ping\n\n"));
      await vi.advanceTimersByTimeAsync(30_000);
      expect(signals[0]!.aborted).toBe(false);
      expect(shouldRefetchOnFocus()).toBe(false);

      // 45s of silence after the last ping aborts the fetch and marks focus refetch stale.
      await vi.advanceTimersByTimeAsync(15_001);
      expect(signals[0]!.aborted).toBe(true);
      expect(shouldRefetchOnFocus()).toBe(true);
    } finally {
      unmount();
      setFetch(original);
      vi.useRealTimers();
    }
  });
});

describe("event stream reconnects", () => {
  it("aborts and retries a connection that stalls before its response headers", async () => {
    const { setFetch, getFetch } = await import("./api.ts");
    const { QueryClientProvider } = await import("@tanstack/react-query");
    const { createElement } = await import("react");
    const { eventStreamOpen, useWorkspaceEvents } = await import("./events.ts");
    const original = getFetch();
    const signals: AbortSignal[] = [];
    vi.useFakeTimers();
    setFetch((_input, init) => {
      const signal = init!.signal!;
      signals.push(signal);
      // The first request never gets headers back; the retry connects.
      if (signals.length === 1) {
        return new Promise<Response>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason));
        });
      }
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          signal.addEventListener("abort", () => c.error(new DOMException("aborted", "AbortError")));
        },
      });
      return Promise.resolve(new Response(body, { headers: { "content-type": "text/event-stream" } }));
    });
    const client = new QueryClient();
    const { unmount } = renderHook(() => useWorkspaceEvents(), {
      wrapper: ({ children }) => createElement(QueryClientProvider, { client }, children),
    });
    try {
      await vi.advanceTimersByTimeAsync(44_000);
      expect(signals).toHaveLength(1);
      expect(signals[0]!.aborted).toBe(false);
      expect(eventStreamOpen()).toBe(false);
      await vi.advanceTimersByTimeAsync(1_001);
      expect(signals[0]!.aborted).toBe(true);
      // First backoff is at most 1.25s.
      await vi.advanceTimersByTimeAsync(1_300);
      expect(signals).toHaveLength(2);
      expect(eventStreamOpen()).toBe(true);
      // Headers arrived, so the silence timer starts over from here.
      await vi.advanceTimersByTimeAsync(44_000);
      expect(signals[1]!.aborted).toBe(false);
    } finally {
      unmount();
      setFetch(original);
      vi.useRealTimers();
    }
  });

  it("does not pile up abort listeners across backoff waits", async () => {
    const { setFetch, getFetch } = await import("./api.ts");
    const { QueryClientProvider } = await import("@tanstack/react-query");
    const { createElement } = await import("react");
    const { useWorkspaceEvents } = await import("./events.ts");
    const original = getFetch();
    // Live "abort" listeners per signal.
    const live = new Map<EventTarget, Set<unknown>>();
    const add = AbortSignal.prototype.addEventListener;
    const remove = AbortSignal.prototype.removeEventListener;
    const addSpy = vi.spyOn(AbortSignal.prototype, "addEventListener").mockImplementation(function (this: AbortSignal, type, listener, options) {
      if (type === "abort") {
        if (!live.has(this)) live.set(this, new Set());
        live.get(this)!.add(listener);
      }
      return add.call(this, type, listener, options);
    });
    const removeSpy = vi.spyOn(AbortSignal.prototype, "removeEventListener").mockImplementation(function (this: AbortSignal, type, listener, options) {
      if (type === "abort") live.get(this)?.delete(listener);
      return remove.call(this, type, listener, options);
    });
    let connects = 0;
    vi.useFakeTimers();
    // Every attempt fails at once, so the stream spends its time in backoff.
    setFetch(() => {
      connects++;
      return Promise.reject(new TypeError("network down"));
    });
    const client = new QueryClient();
    const { unmount } = renderHook(() => useWorkspaceEvents(), {
      wrapper: ({ children }) => createElement(QueryClientProvider, { client }, children),
    });
    try {
      // 1s + 2s + 4s + 8s of backoff (each at most 1.25×) fits in 20s.
      await vi.advanceTimersByTimeAsync(20_000);
      expect(connects).toBeGreaterThanOrEqual(5);
      const most = Math.max(0, ...[...live.values()].map((set) => set.size));
      expect(most).toBeLessThanOrEqual(1);
    } finally {
      unmount();
      setFetch(original);
      vi.useRealTimers();
      addSpy.mockRestore();
      removeSpy.mockRestore();
    }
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
