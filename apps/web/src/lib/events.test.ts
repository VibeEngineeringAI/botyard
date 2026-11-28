import { InfiniteQueryObserver, QueryClient, QueryObserver } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Computer } from "@botyard/core";
import { applyEventToCache, dispatchWorkspaceEvent, readEventStream, resetWorkingBots, useWorkingBots } from "./events.ts";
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
    expect(keys()).toEqual([qk.conversations.messages("c1")]);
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
      qk.conversations.botDms,
      qk.conversations.detail("c1"),
    ].map((queryKey) => {
      const data = { items: queryKey === qk.conversations.list ? [{ id: "c1" }] : [] };
      const queryFn = vi.fn(async () => data);
      const observer = new QueryObserver(client, { queryKey, queryFn, initialData: data, staleTime: Infinity });
      return { queryFn, unsubscribe: observer.subscribe(() => {}) };
    });
    const fetchHistoryPage = vi.fn(async ({ pageParam }: { pageParam: number }) => pageParam);
    const history = new InfiniteQueryObserver(client, {
      queryKey: qk.conversations.messages("c1"),
      queryFn: fetchHistoryPage,
      initialPageParam: 0,
      getNextPageParam: (last) => last + 1,
      initialData: { pages: [0, 1, 2, 3], pageParams: [0, 1, 2, 3] },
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
      expect(queries.map(({ queryFn }) => queryFn.mock.calls.length)).toEqual([1, 0, 1]);
      expect(fetchHistoryPage.mock.calls.map(([page]) => page.pageParam)).toEqual([0, 1, 2, 3]);
    } finally {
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

  it("batches discovery of new bot DMs for stored messages in unlisted conversations", async () => {
    const client = new QueryClient();
    client.setQueryData(qk.conversations.list, { items: [] });
    const queryFn = vi.fn(async () => ({ items: [{ id: "dm" }] }));
    const observer = new QueryObserver(client, { queryKey: qk.conversations.botDms, queryFn, initialData: { items: [] }, staleTime: Infinity });
    const off = observer.subscribe(() => {});
    try {
      for (let i = 0; i < 30; i++) {
        applyEventToCache(client, { type: "message.created", conversationId: "dm", messageId: String(i) });
        applyEventToCache(client, { type: "conversation.changed", conversationId: "dm" });
        await vi.advanceTimersByTimeAsync(1000);
      }
      expect(queryFn).toHaveBeenCalledTimes(1);
    } finally {
      off();
      client.clear();
    }
  });

  it("refreshes the bot DM list when a source chat can have changed membership", () => {
    const { client, keys } = setup();
    client.setQueryData(qk.conversations.list, { items: [{ id: "group" }] });
    client.setQueryData(qk.conversations.botDms, { items: [{ id: "dm", sourceConversationId: "group" }] });
    applyEventToCache(client, { type: "conversation.changed", conversationId: "group" });
    expect(keys()).toContainEqual(qk.conversations.botDms);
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

describe("admin-only events and the end of a session", () => {
  it("handles models.changed and routing.decision centrally", async () => {
    const client = new QueryClient();
    const spy = vi.spyOn(client, "invalidateQueries");
    vi.useFakeTimers();
    try {
      applyEventToCache(client, { type: "models.changed" });
      applyEventToCache(client, { type: "routing.decision", decisionId: "d1" });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(spy.mock.calls.map((c) => c[0]?.queryKey)).toEqual([qk.models.all, qk.routing.all, qk.usage.all]);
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
