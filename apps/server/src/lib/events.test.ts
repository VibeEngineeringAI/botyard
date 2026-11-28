import { afterEach, expect, it, vi } from "vitest";
import { idTimePart, keys, MemoryDocumentStore, newId, type WorkspaceEvent } from "@botyard/core";
import { createSharedEventBus, type SharedEventBus } from "./events.ts";

const buses: SharedEventBus[] = [];
afterEach(async () => {
  await Promise.all(buses.splice(0).map((bus) => bus.stop()));
});

function bus(docs: MemoryDocumentStore, hostId: string, log = vi.fn()) {
  const created = createSharedEventBus({ docs, hostId, now: Date.now, log, pollMs: { min: 5, max: 40 }, sweepMs: 20 });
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

it("reads each record a few times under steady traffic, not once per poll, and still catches late ones", async () => {
  vi.useFakeTimers();
  try {
    const docs = new MemoryDocumentStore();
    let reads = 0;
    const query = docs.query.bind(docs);
    vi.spyOn(docs, "query").mockImplementation(async (pk, options) => {
      const page = await query(pk, options);
      reads += page.items.length;
      return page;
    });
    // Production timing: 100 ms polls, a 5 s lookback window re-read once a second.
    const reader = createSharedEventBus({ docs, hostId: "reader", now: Date.now, log: vi.fn(), pollMs: { min: 100, max: 1000 } });
    reader.start();
    buses.push(reader);
    const got: WorkspaceEvent[] = [];
    reader.subscribe((event) => got.push(event));
    const write = (id: string, value: string) =>
      docs.put(keys.workspaceEvents, keys.workspaceEvent(id), { host: "writer", event: changed(value) }, { expiresAt: Date.now() + 120_000 });
    // Ten seconds of an event every 50 ms; the window always holds about 100 of them.
    const events = 200;
    for (let i = 0; i < events; i++) {
      await write(newId("evt", Date.now()), `c${i}`);
      // A write that took two seconds to land, behind ones already read.
      if (i === 100) await write(newId("evt", Date.now() - 2_000), "late");
      await vi.advanceTimersByTimeAsync(50);
    }
    await vi.advanceTimersByTimeAsync(2_000);
    expect(got).toHaveLength(events + 1);
    expect(got).toContainEqual(changed("late"));
    expect(got.filter((event) => event.type === "conversation.changed" && event.conversationId === "c0")).toHaveLength(1);
    // Re-reading the window on every poll read each record about 50 times.
    const perRecord = reads / (events + 1);
    expect(perRecord).toBeLessThan(8);
  } finally {
    vi.useRealTimers();
  }
});

it("bounds shared writes in flight and drops the oldest waiting ones past the queue limit", async () => {
  const docs = new MemoryDocumentStore();
  const put = docs.put.bind(docs);
  let held = true;
  const gates: (() => void)[] = [];
  vi.spyOn(docs, "put").mockImplementation((async (...args: Parameters<typeof docs.put>) => {
    if (held) await new Promise<void>((resolve) => gates.push(resolve));
    return put(...args);
  }) as typeof docs.put);
  const log = vi.fn();
  const a = createSharedEventBus({ docs, hostId: "a", now: Date.now, log, pollMs: { min: 5, max: 40 }, maxConcurrentWrites: 2, maxQueuedWrites: 3 });
  a.start();
  buses.push(a);
  const got: WorkspaceEvent[] = [];
  a.subscribe((event) => got.push(event));
  for (let i = 0; i < 10; i++) a.publish(changed(`c${i}`));
  // Local delivery is never held back.
  expect(got).toHaveLength(10);
  expect(gates).toHaveLength(2);
  const dropping = log.mock.calls.filter(([, message]) => String(message).includes("dropping the oldest"));
  expect(dropping).toHaveLength(1);
  const stopped = a.stop();
  held = false;
  for (const release of gates.splice(0)) release();
  await stopped;
  const stored = (await docs.query<{ event: { conversationId: string } }>(keys.workspaceEvents)).items.map((item) => item.data.event.conversationId);
  expect(stored).toEqual(["c0", "c1", "c7", "c8", "c9"]);
  expect(log).toHaveBeenCalledWith("events", expect.stringContaining("caught up"), { dropped: 5 });
});
