import { afterEach, expect, it, vi } from "vitest";
import { idTimePart, keys, MemoryDocumentStore, newId, type DocumentStore, type WorkspaceEvent } from "@botyard/core";
import { createSharedEventBus, type SharedEventBus } from "./events.ts";
import { forEachSeed, pickInt, pickOne, simulationParams } from "./seeded.ts";

const buses: SharedEventBus[] = [];
afterEach(async () => {
  await Promise.all(buses.splice(0).map((bus) => bus.stop()));
});

function bus(docs: MemoryDocumentStore, hostId: string, log = vi.fn()) {
  const created = createSharedEventBus({ docs, hostId, now: Date.now, log, pollMs: { min: 5, max: 40 }, sweepMs: 20, lookbackMs: 5_000 });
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
    // Production timing: 100 ms polls, an 8 s lookback window re-read every 3 s.
    const reader = createSharedEventBus({ docs, hostId: "reader", now: Date.now, log: vi.fn() });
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
    // Re-reading the window on every poll read each record about 80 times; every 3 s, about 4.
    const perRecord = reads / (events + 1);
    expect(perRecord).toBeLessThan(5);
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

/** Counts queries and the records they return. */
function counting(docs: MemoryDocumentStore) {
  const counter = { queries: 0, records: 0 };
  const query = docs.query.bind(docs);
  vi.spyOn(docs, "query").mockImplementation(async (pk, options) => {
    const page = await query(pk, options);
    counter.queries++;
    counter.records += page.items.length;
    return page;
  });
  return counter;
}

it("backs off to a few seconds when idle, and its own publishes do not speed polling up", async () => {
  vi.useFakeTimers();
  try {
    const docs = new MemoryDocumentStore();
    const counter = counting(docs);
    const a = createSharedEventBus({ docs, hostId: "a", now: Date.now, log: vi.fn() });
    a.start();
    buses.push(a);
    a.subscribe(() => undefined);
    // 100, 200, 400 ... 3200 ms, then every 4 s.
    await vi.advanceTimersByTimeAsync(30_000);
    const idle = counter.queries;
    expect(idle).toBeLessThan(15);
    // A single replica publishing steadily: one poll per 4 s, as when idle.
    for (let i = 0; i < 200; i++) {
      a.publish(changed(`c${i}`));
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(counter.queries - idle).toBeLessThanOrEqual(6);
    // Its own records are read back only by the occasional sweep of the lookback window, not by every poll.
    expect(counter.records / 200).toBeLessThan(4);
  } finally {
    vi.useRealTimers();
  }
});

it("still hears another process within the idle interval, then polls fast while it talks", async () => {
  vi.useFakeTimers();
  try {
    const docs = new MemoryDocumentStore();
    const a = createSharedEventBus({ docs, hostId: "a", now: Date.now, log: vi.fn() });
    const b = createSharedEventBus({ docs, hostId: "b", now: Date.now, log: vi.fn() });
    for (const bus of [a, b]) {
      bus.start();
      buses.push(bus);
    }
    const got: { event: WorkspaceEvent; at: number }[] = [];
    a.subscribe((event) => got.push({ event, at: Date.now() }));
    await vi.advanceTimersByTimeAsync(60_000);
    const sent = Date.now();
    b.publish(changed("first"));
    while (!got.length && Date.now() - sent <= 4_000) await vi.advanceTimersByTimeAsync(50);
    expect(got.map((entry) => entry.event)).toEqual([changed("first")]);
    expect(got[0]!.at - sent).toBeLessThanOrEqual(4_000);
    // Once it has heard something it polls every 100 ms again.
    b.publish(changed("second"));
    await vi.advanceTimersByTimeAsync(200);
    expect(got.map((entry) => entry.event)).toEqual([changed("first"), changed("second")]);
  } finally {
    vi.useRealTimers();
  }
});

it("backs off further while nothing here listens, and polls promptly again once something does", async () => {
  vi.useFakeTimers();
  try {
    const docs = new MemoryDocumentStore();
    const counter = counting(docs);
    const a = createSharedEventBus({ docs, hostId: "a", now: Date.now, log: vi.fn(), unwatchedPollMs: 30_000 });
    const b = createSharedEventBus({ docs, hostId: "b", now: Date.now, log: vi.fn() });
    for (const bus of [a, b]) {
      bus.start();
      buses.push(bus);
    }
    await vi.advanceTimersByTimeAsync(120_000);
    const before = counter.queries;
    await vi.advanceTimersByTimeAsync(120_000);
    // Only bus a polls here (b has no listener either): 30 s apart.
    expect(counter.queries - before).toBeLessThanOrEqual(2 * 4 + 1);
    const got: WorkspaceEvent[] = [];
    const unsubscribe = a.subscribe((event) => got.push(event));
    b.publish(changed("hello"));
    await vi.advanceTimersByTimeAsync(4_000);
    expect(got).toEqual([changed("hello")]);
    unsubscribe();
    unsubscribe();
    // Unsubscribing twice counts once: the next listener again gets prompt polling.
    await vi.advanceTimersByTimeAsync(120_000);
    a.subscribe((event) => got.push(event));
    b.publish(changed("again"));
    await vi.advanceTimersByTimeAsync(4_000);
    expect(got).toEqual([changed("hello"), changed("again")]);
  } finally {
    vi.useRealTimers();
  }
});

// Two or three processes share one store and publish at random. Some shared writes are lost before
// landing (other processes never hear of those), some land but report a failure, some land up to
// 1.5 s late (behind records already read), some reads fail, process clocks step by up to ±1 s, and
// listeners join late or throw. Every event whose write landed reaches every listener in the other
// processes exactly once, within the stated bound; the publisher's own listeners get each of its
// events once, at once. Order across processes is what it was before: a record that lands behind one
// already read (a late write, a publisher whose clock is behind another's, two publishers in the same
// millisecond) is delivered by the next sweep, after later ones. So publisher order is checked in the
// runs without late writes or clock steps where no two processes publish in the same millisecond.
// BOTYARD_EVENTS_BUS_SEED / _RUNS / _STEPS replay or widen it.
const BUS = "BOTYARD_EVENTS_BUS";
const busParams = simulationParams(BUS, { runs: 12, steps: 80 });
const POLL_MAX = 4_000;
const SWEEP = 3_000;
const MAX_SKEW = 1_000;
/** Late landing (sweep) + one idle poll + one failed read + the most a clock step can delay a sweep, plus slack. */
const BOUND = SWEEP + POLL_MAX + POLL_MAX + 2 * MAX_SKEW + 200;

it("delivers every landed event exactly once, in publisher order, within the bound, under random faults", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  try {
    await forEachSeed(BUS, busParams, async (seed, random) => {
      const inner = new MemoryDocumentStore();
      const count = 2 + pickInt(random, 2);
      const ordered = random() < 0.4;
      type Listener = { bus: number; joinedAt: number; got: string[] };
      type Sent = { id: string; bus: number; seq: number; landedAt?: number; lost: boolean };
      const sent = new Map<string, Sent>();
      const listeners: Listener[] = [];
      const log: string[] = [];
      const processes = Array.from({ length: count }, (_, index) => {
        const faults = { failRead: false, lastReadFault: Number.NEGATIVE_INFINITY, nextPut: "ok" as "ok" | "lost" | "unacked" | "late" };
        let skew = 0;
        // newId keeps one clock per module, which these processes would share: each record is stored
        // under an id from this process's own (skewed, per-process monotonic) clock instead.
        const ids = { last: 0, counter: 0 };
        const ownId = () => {
          const time = Math.max(Date.now() + skew, ids.last);
          ids.counter = time === ids.last ? ids.counter + 1 : 0;
          ids.last = time;
          const counter = idTimePart(ids.counter).slice(-4);
          const tail = Array.from({ length: 11 }, () => "0123456789abcdefghjkmnpqrstvwxyz"[pickInt(random, 32)]).join("");
          return keys.workspaceEvent(`evt_${idTimePart(time)}${counter}${index}${tail}`);
        };
        const docs: DocumentStore = {
          get: (pk, sk) => inner.get(pk, sk),
          delete: (pk, sk, options) => inner.delete(pk, sk, options),
          transact: (pk, ops) => inner.transact(pk, ops),
          ping: () => inner.ping(),
          close: async () => undefined,
          async query(pk, options) {
            if (faults.failRead) {
              faults.failRead = false;
              throw new Error("The store did not answer in time.");
            }
            return inner.query(pk, options);
          },
          async put(pk, _sk, data, options) {
            const sk = ownId();
            const record = data as { event: { botId: string } };
            const entry = sent.get(record.event.botId)!;
            const fault = faults.nextPut;
            faults.nextPut = "ok";
            if (fault === "lost") {
              entry.lost = true;
              throw new Error("The store is unreachable.");
            }
            if (fault === "late") {
              await new Promise((resolve) => setTimeout(resolve, 200 + pickInt(random, 1_300)));
            }
            const doc = await inner.put(pk, sk, data, options);
            entry.landedAt = Date.now();
            if (fault === "unacked") throw new Error("The store did not answer in time.");
            return doc;
          },
        } as DocumentStore;
        const bus = createSharedEventBus({ docs, hostId: `host_${index}`, now: () => Date.now() + skew, log: () => undefined });
        bus.start();
        return { bus, faults, seq: 0, step: (ms: number) => (skew = Math.max(-MAX_SKEW, Math.min(MAX_SKEW, skew + ms))) };
      });
      const listen = (bus: number) => {
        const listener: Listener = { bus, joinedAt: Date.now(), got: [] };
        listeners.push(listener);
        processes[bus]!.bus.subscribe((event) => listener.got.push((event as { botId: string }).botId));
      };
      for (let i = 0; i < count; i++) {
        listen(i);
        // A broken listener must not cost the others anything.
        processes[i]!.bus.subscribe(() => {
          throw new Error("broken listener");
        });
      }
      await vi.advanceTimersByTimeAsync(500);

      const check = (final: boolean) => {
        for (const listener of listeners) {
          const where = `seed ${seed}, listener on host_${listener.bus} joined ${listener.joinedAt}: ${log.slice(-15).join("; ")}`;
          expect(new Set(listener.got).size, `duplicates; ${where}`).toBe(listener.got.length);
          for (const entry of sent.values()) {
            const here = listener.got.includes(entry.id);
            if (entry.bus === listener.bus) {
              if (entry.seq >= 0 && listener.joinedAt <= sentAt.get(entry.id)!) expect(here, `own ${entry.id}; ${where}`).toBe(true);
              continue;
            }
            if (entry.landedAt === undefined) {
              if (entry.lost) expect(here, `lost write ${entry.id} delivered; ${where}`).toBe(false);
              continue;
            }
            if (entry.landedAt < listener.joinedAt) continue;
            if (final || entry.landedAt <= Date.now() - BOUND) expect(here, `${entry.id} landed at ${entry.landedAt}, now ${Date.now()}; ${where}`).toBe(true);
          }
          for (let bus = 0; ordered && bus < count; bus++) {
            const order = listener.got.map((id) => sent.get(id)!).filter((entry) => entry.bus === bus).map((entry) => entry.seq);
            expect(order, `order from host_${bus}; ${where}`).toEqual([...order].sort((x, y) => x - y));
          }
        }
      };
      const sentAt = new Map<string, number>();

      for (let step = 0; step < busParams.steps; step++) {
        const pick = random();
        const index = pickInt(random, count);
        const process = processes[index]!;
        if (pick < 0.45) {
          // A burst of events from one process, some with faulty writes.
          const burst = 1 + pickInt(random, 4);
          for (let i = 0; i < burst; i++) {
            const faultPick = random();
            process.faults.nextPut = faultPick < 0.08 ? "lost" : faultPick < 0.16 ? "unacked" : faultPick < 0.28 && !ordered ? "late" : "ok";
            const id = `host_${index}:${process.seq}`;
            sent.set(id, { id, bus: index, seq: process.seq++, lost: false });
            sentAt.set(id, Date.now());
            process.bus.publish({ type: "bot.changed", botId: id });
            // Writes start one at a time here, so each takes its own fault.
            await vi.advanceTimersByTimeAsync(0);
          }
          log.push(`host_${index} published ${burst}`);
        } else if (pick < 0.55) {
          if (Date.now() - process.faults.lastReadFault > BOUND) {
            process.faults.failRead = true;
            process.faults.lastReadFault = Date.now();
            log.push(`host_${index} read fails`);
          }
        } else if (pick < 0.65 && !ordered) {
          const ms = Math.round((random() - 0.5) * 1_600);
          process.step(ms);
          log.push(`host_${index} clock ${ms}`);
        } else if (pick < 0.7) {
          listen(index);
          log.push(`listener joins host_${index}`);
        }
        const ms = 1 + pickInt(random, 1_500);
        await vi.advanceTimersByTimeAsync(ms);
        log.push(`+${ms}ms`);
        check(false);
      }
      await vi.advanceTimersByTimeAsync(BOUND);
      check(true);
      await Promise.all(processes.map((process) => process.bus.stop()));
    });
  } finally {
    vi.useRealTimers();
  }
  // A deep run gets time in proportion, so only its invariants can fail it.
}, Math.max(30_000, busParams.runs * busParams.steps * 10));
