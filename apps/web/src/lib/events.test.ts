import { QueryClient } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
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
  const setup = () => {
    const client = new QueryClient();
    const spy = vi.spyOn(client, "invalidateQueries");
    const keys = () => spy.mock.calls.map((c) => c[0]?.queryKey);
    return { client, keys };
  };

  it("message.created refetches that conversation's messages and the list", () => {
    const { client, keys } = setup();
    applyEventToCache(client, { type: "message.created", conversationId: "c1", messageId: "m1" });
    expect(keys()).toEqual([qk.conversations.messages("c1"), qk.conversations.list]);
  });

  it("message.updated (an extended message) refetches like message.created", () => {
    const { client, keys } = setup();
    applyEventToCache(client, { type: "message.updated", conversationId: "c1", messageId: "m1" });
    expect(keys()).toEqual([qk.conversations.messages("c1"), qk.conversations.list]);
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
    const { restartEventStream, useWorkspaceEvents } = await import("./events.ts");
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
      await vi.waitFor(() => expect(signals).toHaveLength(1));
      const before = invalidate.mock.calls.filter((c) => c.length === 0).length;
      restartEventStream();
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
