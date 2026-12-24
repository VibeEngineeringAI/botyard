import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { keys, MemoryDocumentStore, type WorkspaceEvent } from "@botyard/core";
import { createSharedEventBus, MAX_WAKE_KEYS, type SharedEventBus, type Wake } from "./events.ts";
import { forEachSeed, pickInt, pickOne, simulationParams } from "./seeded.ts";

const changed = (conversationId: string): WorkspaceEvent => ({ type: "conversation.changed", conversationId });
const timing = { pollMs: { min: 5, max: 40 }, sweepMs: 20, lookbackMs: 2_000 };
const presenceTiming = { everyMs: 300, discoverMs: 100, fallbackPollMs: 1_000, batchMs: 5 };

// newId never goes back in time within a process, so each test starts its clock after where the last one stopped.
let clock = Date.now();
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(clock + 60_000);
});
afterEach(() => {
  clock = Date.now();
  vi.useRealTimers();
});

/** Buses on one store that wake each other in process; `deliver` decides whether a wake-up gets through. */
function cluster(docs = new MemoryDocumentStore()) {
  const byUrl = new Map<string, SharedEventBus>();
  const all: SharedEventBus[] = [];
  const sent: { from: string; to: string; wake: Wake }[] = [];
  let deliver: (from: string, to: string) => boolean = () => true;
  const sendWake = async (url: string, wake: Wake) => {
    const target = byUrl.get(url);
    sent.push({ from: wake.from, to: url, wake });
    if (!target || !deliver(wake.from, url)) return false;
    await Promise.resolve();
    target.receiveWake(wake);
    return true;
  };
  function node(hostId: string, options: { presence?: boolean; url?: boolean } = {}) {
    const log = vi.fn();
    const url = options.url === false ? undefined : `http://${hostId}`;
    const bus = createSharedEventBus({
      docs,
      hostId,
      now: Date.now,
      log,
      ...timing,
      ...(options.presence === false ? {} : { presence: { ...presenceTiming, ...(url ? { url } : {}), sendWake } }),
    });
    if (url) byUrl.set(url, bus);
    const got: WorkspaceEvent[] = [];
    bus.subscribe((event) => got.push(event));
    bus.start();
    all.push(bus);
    return { bus, got, log, hostId, url };
  }
  return {
    docs,
    node,
    sent,
    setDeliver(fn: typeof deliver) { deliver = fn; },
    async stopAll() { await Promise.all(all.splice(0).map((bus) => bus.stop())); },
  };
}

const eventRecords = async (docs: MemoryDocumentStore) => (await docs.query<{ host: string; event?: WorkspaceEvent; events?: WorkspaceEvent[] }>(keys.workspaceEvents)).items;

it("writes and polls no events while it is the only process", async () => {
  const c = cluster();
  const query = vi.spyOn(c.docs, "query");
  const a = c.node("host_a");
  await vi.advanceTimersByTimeAsync(50);
  a.bus.publish(changed("c1"));
  expect(a.got).toEqual([changed("c1")]);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(await eventRecords(c.docs)).toEqual([]);
  // Discovery reads the peers and looks for writers from before presence: two reads per 100 ms here, no tailing.
  const tails = query.mock.calls.filter(([pk, options]) => pk === keys.workspaceEvents && options && !options.reverse);
  expect(tails).toEqual([]);
  expect((await c.docs.get(keys.workspacePeers, keys.workspacePeer("host_a")))?.data).toMatchObject({ host: "host_a", v: 2, url: "http://host_a" });
  await c.stopAll();
  expect(await c.docs.get(keys.workspacePeers, keys.workspacePeer("host_a"))).toBeNull();
});

it("delivers through wake-ups at once, batches what is published together, and polls only as a fallback", async () => {
  const c = cluster();
  const a = c.node("host_a");
  const b = c.node("host_b");
  await vi.advanceTimersByTimeAsync(20);
  const query = vi.spyOn(c.docs, "query");
  a.bus.publish(changed("c1"));
  a.bus.publish(changed("c2"));
  a.bus.publish(changed("c3"));
  await vi.advanceTimersByTimeAsync(6);
  expect(b.got).toEqual([changed("c1"), changed("c2"), changed("c3")]);
  const records = await eventRecords(c.docs);
  expect(records).toHaveLength(1);
  expect(records[0]!.data.events).toHaveLength(3);
  b.bus.publish(changed("c4"));
  await vi.advanceTimersByTimeAsync(6);
  expect(a.got).toEqual([changed("c1"), changed("c2"), changed("c3"), changed("c4")]);
  // Ten seconds later each process has tailed about once per fallback interval, not every 5-40 ms.
  await vi.advanceTimersByTimeAsync(10_000);
  const tails = query.mock.calls.filter(([pk, options]) => pk === keys.workspaceEvents && options && !options.reverse);
  expect(tails.length).toBeLessThanOrEqual(2 * 12);
  expect(a.got).toHaveLength(4);
  expect(b.got).toHaveLength(4);
  await c.stopAll();
});

it("greets a new process so it is written for at once, not at the next discovery", async () => {
  const c = cluster();
  const a = c.node("host_a");
  await vi.advanceTimersByTimeAsync(50);
  const b = c.node("host_b");
  // One round of b's presence write and peer read, and a's discovery on b's greeting; well inside discoverMs.
  await vi.advanceTimersByTimeAsync(1);
  a.bus.publish(changed("c1"));
  await vi.advanceTimersByTimeAsync(6);
  expect(b.got).toEqual([changed("c1")]);
  expect(c.sent.some(({ from, wake }) => from === "host_b" && wake.keys.length === 0)).toBe(true);
  await c.stopAll();
});

it("falls back to polling when wake-ups stop arriving, and back once they arrive again", async () => {
  const c = cluster();
  const a = c.node("host_a");
  const b = c.node("host_b");
  await vi.advanceTimersByTimeAsync(20);
  c.setDeliver(() => false);
  a.bus.publish(changed("lost"));
  // Found by b's fallback poll, after which b polls quickly again.
  await vi.advanceTimersByTimeAsync(1_100);
  expect(b.got).toEqual([changed("lost")]);
  expect(b.log).toHaveBeenCalledWith("events", expect.stringContaining("not arriving"), { host: "host_a" });
  // One failed wake-up is expected while a new process starts listening; two in a row are worth a line.
  expect(a.log).not.toHaveBeenCalledWith("events", expect.stringContaining("could not wake"), { host: "host_b" });
  a.bus.publish(changed("polled"));
  await vi.advanceTimersByTimeAsync(100);
  expect(b.got).toEqual([changed("lost"), changed("polled")]);
  expect(a.log).toHaveBeenCalledWith("events", expect.stringContaining("could not wake"), { host: "host_b" });
  c.setDeliver(() => true);
  a.bus.publish(changed("woken"));
  await vi.advanceTimersByTimeAsync(6);
  expect(b.got).toEqual([changed("lost"), changed("polled"), changed("woken")]);
  expect(b.log).toHaveBeenCalledWith("events", expect.stringContaining("arrive again"), { host: "host_a" });
  expect(a.log).toHaveBeenCalledWith("events", expect.stringContaining("works again"), { host: "host_b" });
  await c.stopAll();
});

it("polls for a peer that has no address to be woken at", async () => {
  const c = cluster();
  const a = c.node("host_a");
  const b = c.node("host_b", { url: false });
  await vi.advanceTimersByTimeAsync(20);
  a.bus.publish(changed("c1"));
  await vi.advanceTimersByTimeAsync(60);
  expect(b.got).toEqual([changed("c1")]);
  expect(c.sent.filter(({ wake }) => wake.keys.length)).toEqual([]);
  await c.stopAll();
});

it("writes one event per record, and polls, while a process from before presence shares the store", async () => {
  const c = cluster();
  const old = c.node("host_old", { presence: false });
  old.bus.publish(changed("hello"));
  await vi.advanceTimersByTimeAsync(10);
  const a = c.node("host_a");
  await vi.advanceTimersByTimeAsync(150);
  expect(a.log).toHaveBeenCalledWith("events", expect.stringContaining("older version"), { host: "host_old" });
  a.bus.publish(changed("c1"));
  a.bus.publish(changed("c2"));
  await vi.advanceTimersByTimeAsync(100);
  expect(old.got).toEqual([changed("hello"), changed("c1"), changed("c2")]);
  expect((await eventRecords(c.docs)).every((record) => record.data.event && !record.data.events)).toBe(true);
  old.bus.publish(changed("c3"));
  await vi.advanceTimersByTimeAsync(100);
  expect(a.got).toEqual([changed("c1"), changed("c2"), changed("c3")]);
  await c.stopAll();
});

it("tells later processes about an older one, and does not take a stopped new one for an older one", async () => {
  const c = cluster();
  const old = c.node("host_old", { presence: false });
  const gone = c.node("host_gone");
  const a = c.node("host_a");
  await vi.advanceTimersByTimeAsync(20);
  gone.bus.publish(changed("before-stop"));
  await vi.advanceTimersByTimeAsync(10);
  await gone.bus.stop();
  old.bus.publish(changed("old"));
  await vi.advanceTimersByTimeAsync(1_200);
  expect(a.log).toHaveBeenCalledWith("events", expect.stringContaining("older version"), { host: "host_old" });
  expect(a.log).not.toHaveBeenCalledWith("events", expect.stringContaining("older version"), { host: "host_gone" });
  expect((await c.docs.get(keys.workspacePeers, keys.workspaceLegacyPeer("host_old")))?.data).toMatchObject({ host: "host_old", legacy: true });
  // b never reads a record of host_old's, yet writes single events from its first publish.
  const b = c.node("host_b");
  await vi.advanceTimersByTimeAsync(5);
  expect(b.log).toHaveBeenCalledWith("events", expect.stringContaining("older version"), { host: "host_old" });
  b.bus.publish(changed("b1"));
  b.bus.publish(changed("b2"));
  await vi.advanceTimersByTimeAsync(100);
  expect(old.got.slice(-2)).toEqual([changed("b1"), changed("b2")]);
  await c.stopAll();
});

it("goes quiet again once the only peer stops", async () => {
  const c = cluster();
  const a = c.node("host_a");
  const b = c.node("host_b");
  await vi.advanceTimersByTimeAsync(20);
  await b.bus.stop();
  await vi.advanceTimersByTimeAsync(150);
  const before = (await eventRecords(c.docs)).length;
  a.bus.publish(changed("c1"));
  await vi.advanceTimersByTimeAsync(50);
  expect((await eventRecords(c.docs)).length).toBe(before);
  await c.stopAll();
});

it("splits a long run of keys over several wake-ups", async () => {
  const c = cluster();
  const a = c.node("host_a");
  const b = c.node("host_b");
  await vi.advanceTimersByTimeAsync(20);
  // Hold b's wake-ups so a's keys pile up behind the one in flight.
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  c.setDeliver(() => true);
  const send = c.sent.length;
  const put = c.docs.put.bind(c.docs);
  vi.spyOn(c.docs, "put").mockImplementation(async (...args) => {
    const result = await put(...args);
    if (args[0] === keys.workspaceEvents) await Promise.race([held, Promise.resolve()]);
    return result;
  });
  for (let i = 0; i < 600; i++) {
    a.bus.publish(changed(`c${i}`));
    if (i % 100 === 99) await vi.advanceTimersByTimeAsync(0);
  }
  release();
  await vi.advanceTimersByTimeAsync(100);
  expect(b.got).toHaveLength(600);
  expect(c.sent.slice(send).every(({ wake }) => wake.keys.length <= MAX_WAKE_KEYS)).toBe(true);
  await c.stopAll();
});

const peersParams = simulationParams("BOTYARD_EVENTS_PEERS", { runs: 25, steps: 60 });
// About 0.1 ms of real time per simulated step; wide runs set the env vars above.
it("delivers every event exactly once across seeded runs of joins, stops, publishes and lost wake-ups", { timeout: 10_000 + peersParams.runs * peersParams.steps }, async () => {
  const params = peersParams;
  await forEachSeed("BOTYARD_EVENTS_PEERS", params, async (seed, random) => {
    const { steps } = params;
    const c = cluster();
    let lossRate = 0;
    c.setDeliver(() => random() >= lossRate);
    type Node = ReturnType<typeof c.node> & { running: boolean; joinedAt: number; presence: boolean; firstPublishAt?: number };
    const nodes: Node[] = [];
    const published: { id: string; by: string; at: number }[] = [];
    let counter = 0;
    const join = (presence: boolean) => {
      const node = c.node(`host_${nodes.length}`, { presence, url: random() < 0.85 }) as Node;
      node.running = true;
      node.presence = presence;
      node.joinedAt = Date.now();
      nodes.push(node);
    };
    join(true);
    join(random() < 0.8);
    for (let step = 0; step < steps; step++) {
      const roll = random();
      const live = nodes.filter((n) => n.running);
      if (roll < 0.05 && nodes.length < 6) join(random() < 0.8);
      else if (roll < 0.08 && live.length > 2) {
        const node = pickOne(random, live);
        node.running = false;
        await node.bus.stop();
      } else if (roll < 0.12) lossRate = random() < 0.5 ? 0 : 0.5;
      else {
        const node = pickOne(random, live);
        const id = `e${counter++}`;
        node.bus.publish(changed(id));
        published.push({ id, by: node.hostId, at: Date.now() });
        node.firstPublishAt ??= Date.now();
      }
      await vi.advanceTimersByTimeAsync(pickInt(random, 61));
    }
    // Let lost wake-ups be made up by fallback polls and late joiners finish discovery.
    lossRate = 0;
    await vi.advanceTimersByTimeAsync(3_000);
    for (const node of nodes) {
      const ids = node.got.map((event) => (event as { conversationId: string }).conversationId);
      expect(new Set(ids).size, `seed ${seed}: ${node.hostId} got an event twice`).toBe(ids.length);
      if (!node.running) continue;
      const got = new Set(ids);
      for (const event of published) {
        // A process misses what was published before every peer knew of it (one discovery round, at most 100 ms here).
        if (event.at < node.joinedAt + presenceTiming.discoverMs + 20) continue;
        const publisher = nodes.find((n) => n.hostId === event.by)!;
        if (publisher.hostId !== node.hostId && event.at < publisher.joinedAt + presenceTiming.discoverMs + 20) continue;
        // A process from before presence is written for only once one that announces itself has seen it write
        // (a fallback poll) and the publisher has read that note (a discovery).
        if (!node.presence && publisher.presence) {
          const seenBy = (node.firstPublishAt ?? Infinity) + presenceTiming.fallbackPollMs + presenceTiming.discoverMs + 20;
          if (event.at < seenBy) continue;
        }
        expect(got.has(event.id), `seed ${seed}: ${node.hostId} missed ${event.id} from ${event.by}`).toBe(true);
      }
    }
    await c.stopAll();
  });
});
