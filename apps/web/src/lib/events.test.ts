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
