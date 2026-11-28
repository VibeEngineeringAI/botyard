import { afterEach, expect, it, vi } from "vitest";
import { idTimePart, keys, MemoryDocumentStore, newId, type WorkspaceEvent } from "@botyard/core";
import { createSharedEventBus, type SharedEventBus } from "./events.ts";

const buses: SharedEventBus[] = [];
afterEach(async () => {
  await Promise.all(buses.splice(0).map((bus) => bus.stop()));
});

function bus(docs: MemoryDocumentStore, hostId: string, log = vi.fn()) {
  const created = createSharedEventBus({ docs, hostId, now: Date.now, log, pollMs: { min: 5, max: 40 } });
  created.start();
  buses.push(created);
  const got: WorkspaceEvent[] = [];
  created.subscribe((event) => got.push(event));
  return { bus: created, got, log };
}

const changed = (conversationId: string): WorkspaceEvent => ({ type: "conversation.changed", conversationId });

it("delivers locally at once and to other processes once, never back to the publisher", async () => {
  const docs = new MemoryDocumentStore();
  const a = bus(docs, "host_a");
  const b = bus(docs, "host_b");
  a.bus.publish(changed("c1"));
  expect(a.got).toEqual([changed("c1")]);
  await vi.waitFor(() => expect(b.got).toEqual([changed("c1")]));
  b.bus.publish(changed("c2"));
  await vi.waitFor(() => expect(a.got).toEqual([changed("c1"), changed("c2")]));
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(a.got).toHaveLength(2);
  expect(b.got).toHaveLength(2);
});

it("does not replay events published before it started", async () => {
  const docs = new MemoryDocumentStore();
  const a = bus(docs, "host_a");
  a.bus.publish(changed("old"));
  await vi.waitFor(async () => expect((await docs.query(keys.workspaceEvents)).items).toHaveLength(1));
  const late = bus(docs, "host_late");
  a.bus.publish(changed("new"));
  await vi.waitFor(() => expect(late.got).toEqual([changed("new")]));
});

it("delivers a record that lands behind one already seen", async () => {
  const docs = new MemoryDocumentStore();
  const b = bus(docs, "host_b");
  const write = (id: string, conversationId: string) =>
    docs.put(keys.workspaceEvents, keys.workspaceEvent(id), { host: "host_a", event: changed(conversationId) }, { expiresAt: Date.now() + 60_000 });
  const earlier = newId("evt");
  const later = newId("evt");
  await write(later, "second");
  await vi.waitFor(() => expect(b.got).toEqual([changed("second")]));
  await write(earlier, "first");
  await vi.waitFor(() => expect(b.got).toEqual([changed("second"), changed("first")]));
});

it("keeps publishing locally and logs when the shared write fails", async () => {
  const docs = new MemoryDocumentStore();
  const a = bus(docs, "host_a");
  vi.spyOn(docs, "put").mockRejectedValueOnce(new Error("throttled"));
  expect(() => a.bus.publish(changed("c1"))).not.toThrow();
  expect(a.got).toEqual([changed("c1")]);
  await vi.waitFor(() => expect(a.log).toHaveBeenCalledWith("events", expect.stringContaining("could not share"), expect.objectContaining({ error: "throttled" })));
});

it("stops polling on stop and waits for pending writes", async () => {
  const docs = new MemoryDocumentStore();
  const a = bus(docs, "host_a");
  a.bus.publish(changed("c1"));
  await a.bus.stop();
  expect((await docs.query(keys.workspaceEvents)).items).toHaveLength(1);
  const query = vi.spyOn(docs, "query");
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(query).not.toHaveBeenCalled();
});

it("retires the idle lookback after collecting late writes and still tails new keys", async () => {
  vi.useFakeTimers();
  try {
    const docs = new MemoryDocumentStore();
    const query = vi.spyOn(docs, "query");
    const b = bus(docs, "reader");
    const at = Date.now();
    const write = (id: string, value: string) => docs.put(keys.workspaceEvents, keys.workspaceEvent(id),
      { host: "writer", event: changed(value) });
    // Fixed, ordered ids at the same millisecond.
    const prefix = "evt_" + idTimePart(at);
    await write(prefix + "b", "second");
    await vi.advanceTimersByTimeAsync(4995);
    await write(prefix + "a", "first");
    await vi.advanceTimersByTimeAsync(100);
    expect(b.got).toEqual([changed("second"), changed("first")]);
    expect(query.mock.calls.at(-1)?.[1]?.from).toBe(keys.workspaceEvent(prefix + "b") + "#");
    await write(prefix + "c", "third");
    await vi.advanceTimersByTimeAsync(100);
    expect(b.got).toEqual([changed("second"), changed("first"), changed("third")]);
  } finally { vi.useRealTimers(); }
});
