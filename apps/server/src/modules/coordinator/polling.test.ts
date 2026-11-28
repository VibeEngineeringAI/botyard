// Store traffic of the coordinator's background sweep, on SQLite with an injected clock, and the
// recovery deadlines it must keep while doing less.
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ComputerSpec, CoordinatorPolicy, MemoryObjectStore, keys, newId, type Computer, type DocumentStore } from "@botyard/core";
import { SqliteDocumentStore } from "@botyard/storage-local";
import { createTestApp, type BotyardApp } from "../../app.ts";
import { Coordinator } from "./coordinator.ts";
import { coordinatorModule } from "./index.ts";
import { MockProvider } from "./mock.ts";
import type { ComputerProvider, Guest } from "./provider.ts";

const apps: BotyardApp[] = [];
const dirs: string[] = [];
const stores: DocumentStore[] = [];
beforeEach(() => { vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] }); });
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  for (const store of stores.splice(0)) await store.close();
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

type Op = "get" | "put" | "query" | "transact" | "delete";
async function fixture() {
  let now = 1_800_000_000_000;
  const dir = await mkdtemp(join(tmpdir(), "botyard-polling-"));
  dirs.push(dir);
  const sqlite = new SqliteDocumentStore({ path: join(dir, "docs.sqlite"), now: () => now });
  stores.push(sqlite);
  const counts: Record<Op, number> = { get: 0, put: 0, query: 0, transact: 0, delete: 0 };
  /** Makes the next put of this sort key land and then report a failure, like a timed-out request. */
  const lostAck = new Set<string>();
  /** Holds puts of a sort key until the gate opens, then lets them land or fail. */
  const gates = new Map<string, { open: Promise<void>; fail: boolean }>();
  /** Puts of these sort keys fail without landing, as when the store is unreachable. */
  const failPuts = new Set<string>();
  /** Runs once while the next put of this sort key is under way, after it lands. */
  const duringPut = new Map<string, () => void>();
  /** Called before every store call; may hold it by returning a promise. */
  const hooks: { before?: (name: string, args: unknown[]) => void | Promise<void> } = {};
  /** Transactions writing these sort keys land, then report a failure, like a timed-out request. */
  const lostTransact = new Set<string>();
  const docs = new Proxy(sqlite, {
    get(target, name, receiver) {
      const value = Reflect.get(target, name, receiver);
      if (typeof value !== "function") return value;
      return async (...args: unknown[]) => {
        if (name in counts) counts[name as Op]++;
        await hooks.before?.(String(name), args);
        const sk = args[1] as string;
        if (name === "put" && failPuts.has(sk)) throw new Error("The store is unreachable.");
        const gate = name === "put" ? gates.get(sk) : undefined;
        if (gate) {
          gates.delete(sk);
          await gate.open;
          if (gate.fail) throw new Error("The store did not answer in time.");
        }
        const result = await value.apply(target, args);
        if (name === "put") {
          duringPut.get(sk)?.();
          duringPut.delete(sk);
        }
        if (name === "put" && lostAck.delete(sk)) throw new Error("The store did not answer in time.");
        if (name === "transact" && (args[1] as { sk: string }[]).some(op => lostTransact.delete(op.sk))) throw new Error("The store did not answer in time.");
        return result;
      };
    },
  }) as DocumentStore;
  const objects = new MemoryObjectStore({ now: () => now });
  async function app(hostId: string) {
    const server = await createTestApp({ modules: [], docs, objects, now: () => now,
      config: { dataDir: dir, hostId, env: { BOTYARD_COMPUTERS: "mock" } } });
    apps.push(server);
    return server;
  }
  async function host(hostId: string, provider?: ComputerProvider) {
    const mock = new MockProvider();
    const server = await createTestApp({ modules: [coordinatorModule(provider ?? mock)], docs, objects, now: () => now,
      config: { dataDir: dir, hostId, env: { BOTYARD_COMPUTERS: "mock" } } });
    apps.push(server);
    return { ...server, service: server.ctx.services.coordinator!, mock };
  }
  const reset = () => { for (const op of Object.keys(counts) as Op[]) counts[op] = 0; };
  /** Moves the clock and the sweep timer of every process on by `ms`, letting each sweep finish. */
  async function advance(ms: number) {
    for (let step = 0; step < ms; step += 5000) {
      now += Math.min(5000, ms - step);
      await vi.advanceTimersByTimeAsync(Math.min(5000, ms - step));
      for (let i = 0; i < 50; i++) await new Promise(resolve => setImmediate(resolve));
    }
  }
  async function bot(id: string) {
    await sqlite.put(keys.workspace, keys.bot(id), { id, name: id, computer: ComputerSpec.parse({}) });
  }
  return { docs: sqlite, objects, dir, counts, lostAck, gates, failPuts, duringPut, hooks, lostTransact, app, host, bot, reset, advance, now: () => now,
    stepClock: (ms: number) => { now += ms; } };
}

it("spends 25 queries, no reads and 12 writes a minute on an empty coordinator", async () => {
  const f = await fixture();
  await f.host("one");
  f.reset();
  await f.advance(60_000);
  // Each 5 s sweep lists staged events and computers and renews the host record without reading it,
  // plus one initial orphan/dead-host cleanup query on the first sweep.
  expect(f.counts).toEqual({ get: 0, put: 12, query: 25, transact: 0, delete: 0 });
});

it("keeps an idle computer's sweep to one record read and one bot read", async () => {
  const f = await fixture();
  await f.bot("a");
  const { service } = await f.host("one");
  await service.setPolicy(CoordinatorPolicy.parse({ idleTimeoutSeconds: 3600 }));
  await service.start("a");
  f.reset();
  await f.advance(60_000);
  // Per sweep: the computer record and its bot (the policy is cached across sweeps), plus one initial cleanup query.
  expect(f.counts).toEqual({ get: 24, put: 12, query: 25, transact: 0, delete: 0 });
});

it("recovers a silent host's computer at the first sweep after its host times out", async () => {
  const f = await fixture();
  await f.host("one");
  const at = f.now();
  await f.docs.put(keys.workspace, "host#gone", { session: "gone", at });
  const c: Computer = { id: "cmp_x", name: "x", botId: "x", hostId: "gone", state: "ready", provider: "mock", distro: "alpine",
    memoryMiB: 256, leases: [], createdAt: at, updatedAt: at };
  await f.docs.put(keys.workspace, keys.computer(c.id), c);
  await f.advance(25_000);
  expect((await f.docs.get<Computer>(keys.workspace, keys.computer(c.id)))?.data.state).toBe("ready");
  await f.advance(5000);
  expect((await f.docs.get<Computer>(keys.workspace, keys.computer(c.id)))?.data).toMatchObject({ state: "stopped" });
  expect(f.now() - at).toBe(30_000);
});

it("delivers an event a crashed process staged within one sweep", async () => {
  const f = await fixture();
  await f.host("one");
  const id = newId("evt", f.now());
  await f.docs.put(keys.workspace, "coordinator-event#" + id, { id, computerId: "cmp_x", botId: "x", at: f.now(), type: "stopped" });
  await f.advance(5000);
  expect(await f.docs.get(keys.workspace, "coordinator-event#" + id)).toBeNull();
  expect((await f.docs.query(keys.computerEvents)).items.map(i => i.sk)).toEqual([keys.computerEvent(id)]);
});

it("admits the first lease at once and keeps it across renewals", async () => {
  const f = await fixture();
  await f.bot("a");
  const { service, mock } = await f.host("one");
  await service.setPolicy(CoordinatorPolicy.parse({ leaseTtlSeconds: 20 }));
  const lease = await service.acquire("a", { holder: "test" });
  expect(mock.boots).toBe(1);
  for (let i = 0; i < 6; i++) {
    await f.advance(10_000);
    await lease.heartbeat();
  }
  expect((await lease.exec("echo up")).stdout).toBe("up\n");
  expect(await service.get(lease.computerId)).toMatchObject({ state: "busy", hostId: "one", leases: [{ id: lease.leaseId }] });
});

it("keeps its host after a renewal that landed but reported an error", async () => {
  const f = await fixture();
  await f.bot("a");
  const { service } = await f.host("one");
  const lease = await service.acquire("a", { holder: "test" });
  f.lostAck.add("host#one");
  await f.advance(10_000);
  expect(f.lostAck.size).toBe(0);
  // Unacknowledged, so retried at the next sweep: it finds the version moved on, reads the record,
  // sees its own session and carries on.
  await f.advance(5000);
  await lease.heartbeat();
  expect((await lease.exec("echo up")).stdout).toBe("up\n");
  expect((await f.docs.get<{ at: number }>(keys.workspace, "host#one"))?.data.at).toBe(f.now());
});

it("fences a process whose host was taken over, at its next renewal", async () => {
  const f = await fixture();
  await f.bot("a");
  const one = await f.host("one");
  const lease = await one.service.acquire("a", { holder: "test" });
  // Another process found this host silent (a stalled event loop) and recovered its computer.
  const record = (await f.docs.get<{ session: string; at: number }>(keys.workspace, "host#one"))!;
  await f.docs.put(keys.workspace, "host#one", { session: "", at: record.data.at }, { condition: { version: record.version } });
  // Only the host record changed, so nothing but the renewal can stop this lease.
  expect((await lease.exec("echo still")).stdout).toBe("still\n");
  await f.advance(10_000);
  await expect(lease.exec("true")).rejects.toMatchObject({ code: "not_running" });
  await expect(one.service.acquire("a", { holder: "test" })).rejects.toMatchObject({ code: "not_running" });
});

it("empties its host record on shutdown, so the record's version only rises", async () => {
  const f = await fixture();
  const one = await f.host("one");
  await f.advance(10_000);
  const running = (await f.docs.get(keys.workspace, "host#one"))!;
  await one.service.shutdown();
  const left = (await f.docs.get<{ session: string }>(keys.workspace, "host#one"))!;
  expect(left).toMatchObject({ version: running.version + 1, data: { session: "" } });
  await f.host("one");
  expect((await f.docs.get(keys.workspace, "host#one"))!.version).toBe(running.version + 2);
});

it("recovers at once a computer whose host shut down cleanly without stopping it", async () => {
  const f = await fixture();
  const one = await f.host("one");
  await f.advance(10_000);
  await one.service.shutdown();
  const at = f.now();
  const c: Computer = { id: "cmp_x", name: "x", botId: "x", hostId: "one", state: "stopping", provider: "mock", distro: "alpine",
    memoryMiB: 256, leases: [], createdAt: at, updatedAt: at };
  await f.docs.put(keys.workspace, keys.computer(c.id), c);
  await f.host("two");
  expect((await f.docs.get<Computer>(keys.workspace, keys.computer(c.id)))?.data.state).toBe("stopped");
});

it("keeps sweeping when a renewal fails: staged events and silent hosts are handled that sweep", async () => {
  const f = await fixture();
  await f.host("one");
  const at = f.now();
  await f.docs.put(keys.workspace, "host#gone", { session: "gone", at: at - 25_000 });
  const c: Computer = { id: "cmp_x", name: "x", botId: "x", hostId: "gone", state: "ready", provider: "mock", distro: "alpine",
    memoryMiB: 256, leases: [], createdAt: at, updatedAt: at };
  await f.docs.put(keys.workspace, keys.computer(c.id), c);
  const id = newId("evt", at);
  await f.docs.put(keys.workspace, "coordinator-event#" + id, { id, computerId: "cmp_x", botId: "x", at, type: "stopped" });
  f.failPuts.add("host#one");
  await f.advance(5000);
  // The renewal genuinely failed (host#one was not renewed), yet staged events and silent-host recovery still ran.
  expect((await f.docs.get<{ at: number }>(keys.workspace, "host#one"))!.data.at).toBe(at);
  expect(await f.docs.get(keys.workspace, "coordinator-event#" + id)).toBeNull();
  expect((await f.docs.query(keys.computerEvents)).items.map(i => i.sk)).toContain(keys.computerEvent(id));
  expect((await f.docs.get<Computer>(keys.workspace, keys.computer(c.id)))?.data.state).toBe("stopped");
});

it("unregisters on shutdown although the renewal under way fails", async () => {
  const f = await fixture();
  const one = await f.host("one");
  let open!: () => void;
  f.gates.set("host#one", { open: new Promise<void>(resolve => { open = resolve; }), fail: true });
  await f.advance(5000);
  const stopping = one.service.shutdown();
  // Shutdown is now waiting on the renewal, which then fails, and so does its retry.
  for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
  f.failPuts.add("host#one");
  open();
  await stopping;
  expect((await f.docs.get<{ session: string }>(keys.workspace, "host#one"))!.data.session).toBe("");
});

it("still fences 25 s after its last renewal when the wall clock steps back during that renewal", async () => {
  vi.useRealTimers();
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "performance"] });
  const f = await fixture();
  await f.bot("a");
  const { service } = await f.host("one");
  const lease = await service.acquire("a", { holder: "test" });
  // The next renewal lands, and the clock is set back a minute while it is under way.
  f.duringPut.set("host#one", () => f.stepClock(-60_000));
  await f.advance(5000);
  // From then on the store takes no writes of the host record.
  f.failPuts.add("host#one");
  await f.advance(20_000);
  expect((await lease.exec("echo up")).stdout).toBe("up\n");
  await f.advance(5000);
  await expect(lease.exec("true")).rejects.toMatchObject({ code: "not_running" });
});

/** A promise and the function that settles it. */
function latch() {
  let open!: () => void;
  const opened = new Promise<void>(resolve => { open = resolve; });
  return { opened, open };
}
const flush = async () => { for (let i = 0; i < 50; i++) await new Promise(resolve => setImmediate(resolve)); };

it("handles staged events and silent hosts in a sweep whose renewal is slow", async () => {
  const f = await fixture();
  await f.host("one");
  const at = f.now();
  await f.docs.put(keys.workspace, "host#gone1", { session: "gone1", at: at - 25_000 });
  await f.docs.put(keys.workspace, "host#gone2", { session: "gone2", at: at - 20_000 });
  const c1: Computer = { id: "cmp_x1", name: "x1", botId: "x1", hostId: "gone1", state: "ready", provider: "mock", distro: "alpine",
    memoryMiB: 256, leases: [], createdAt: at, updatedAt: at };
  const c2: Computer = { id: "cmp_x2", name: "x2", botId: "x2", hostId: "gone2", state: "ready", provider: "mock", distro: "alpine",
    memoryMiB: 256, leases: [], createdAt: at, updatedAt: at };
  await f.docs.put(keys.workspace, keys.computer(c1.id), c1);
  await f.docs.put(keys.workspace, keys.computer(c2.id), c2);
  const id1 = newId("evt", at);
  await f.docs.put(keys.workspace, "coordinator-event#" + id1, { id: id1, computerId: "cmp_x1", botId: "x1", at, type: "stopped" });
  const slow = latch();
  f.gates.set("host#one", { open: slow.opened, fail: false });
  await f.advance(5000);
  // Sweep 1: renewal is still waiting on the store; staged events and silent-host recovery went ahead.
  expect((await f.docs.get<{ at: number }>(keys.workspace, "host#one"))!.data.at).toBe(at);
  expect(await f.docs.get(keys.workspace, "coordinator-event#" + id1)).toBeNull();
  expect((await f.docs.get<Computer>(keys.workspace, keys.computer(c1.id)))?.data.state).toBe("stopped");
  expect((await f.docs.get<Computer>(keys.workspace, keys.computer(c2.id)))?.data.state).toBe("ready");
  // Sweep 2: the same renewal is still held; newly staged events and the second silent host are still handled.
  const id2 = newId("evt", f.now());
  await f.docs.put(keys.workspace, "coordinator-event#" + id2, { id: id2, computerId: "cmp_x2", botId: "x2", at: f.now(), type: "stopped" });
  await f.advance(5000);
  expect((await f.docs.get<{ at: number }>(keys.workspace, "host#one"))!.data.at).toBe(at);
  expect(await f.docs.get(keys.workspace, "coordinator-event#" + id2)).toBeNull();
  expect((await f.docs.get<Computer>(keys.workspace, keys.computer(c2.id)))?.data.state).toBe("stopped");
  slow.open();
  await flush();
  expect((await f.docs.get<{ at: number }>(keys.workspace, "host#one"))!.data.at).toBeGreaterThan(at);
});

it("starts although the answer to its claim was lost, once the store shows the claim landed", async () => {
  const f = await fixture();
  await f.bot("a");
  f.lostTransact.add("host#one");
  const { service } = await f.host("one");
  expect(await service.start("a")).toMatchObject({ hostId: "one" });
  await f.advance(5000);
  expect((await f.docs.get<{ at: number }>(keys.workspace, "host#one"))!.data.at).toBe(f.now());
});

it("refuses a lease whose guest a fence killed while the lease was being written", async () => {
  const f = await fixture();
  await f.bot("a");
  const { service } = await f.host("one");
  const held = latch(), reached = latch();
  f.hooks.before = async (name, args) => {
    const ops = name === "transact" ? args[1] as { sk: string; data?: { state?: string } }[] : [];
    if (ops.some(op => op.sk === keys.computer("cmp_a") && op.data?.state === "busy")) {
      f.hooks.before = undefined;
      reached.open();
      await held.opened;
    }
  };
  const acquiring = service.acquire("a", { holder: "test" });
  const outcome = acquiring.then(() => "leased", (error: { code?: string }) => error.code);
  await reached.opened;
  // Another process recovered this host meanwhile; the next renewal finds out and fences.
  const record = (await f.docs.get<{ session: string; at: number }>(keys.workspace, "host#one"))!;
  await f.docs.put(keys.workspace, "host#one", { session: "", at: record.data.at }, { condition: { version: record.version } });
  await f.advance(5000);
  held.open();
  expect(await outcome).toBe("not_running");
});

it("does not clear working copies after its host was claimed by a newer process during a stalled start", async () => {
  vi.useRealTimers();
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "performance"] });
  const f = await fixture();
  const stalled = latch(), reached = latch();
  let holding = true;
  let stalling = true;
  f.hooks.before = async (name, args) => {
    if (holding && name === "query" && (args[1] as { prefix?: string } | undefined)?.prefix === "computer#") {
      holding = false;
      reached.open();
      await stalled.opened;
    }
    // Startup keeps its lease renewed while it works: the store not answering those renewals
    // either is what lets the lease run out during the stall.
    if (stalling && name === "put" && args[1] === "host#one") await stalled.opened;
  };
  const first = f.host("one");
  const firstOutcome = first.then(() => "started", (error: { code?: string }) => error.code ?? "error");
  await reached.opened;
  await f.advance(30_000);
  // The first start's lease is long gone; a new process on this host id starts and begins a copy.
  stalling = false;
  await f.host("one");
  const folder = join(f.dir, "computers", "cmp_a");
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "mock-disk.json.snap_live"), "copy in progress");
  stalled.open();
  expect(await firstOutcome).toBe("not_running");
  expect(await readdir(folder)).toEqual(["mock-disk.json.snap_live"]);
});

it("keeps working copies newer than its claim while clearing older leftovers at startup", async () => {
  const f = await fixture();
  const folder = join(f.dir, "computers", "cmp_a");
  await mkdir(folder, { recursive: true });
  const oldCopy = join(folder, "mock-disk.json.snap_old");
  const liveCopy = join(folder, "mock-disk.json.snap_live");
  await writeFile(oldCopy, "left over from killed process");
  await writeFile(liveCopy, "copy started by newer process");
  const past = new Date(Date.now() - 10_000);
  const future = new Date(Date.now() + 35_000);
  await utimes(oldCopy, past, past);
  await utimes(liveCopy, future, future);
  await f.host("one");
  expect(await readdir(folder)).toEqual(["mock-disk.json.snap_live"]);
});

it("starts even when host record puts fail immediately after the claim", async () => {
  const f = await fixture();
  await f.bot("a");
  f.failPuts.add("host#one");
  const { service } = await f.host("one");
  f.failPuts.delete("host#one");
  await f.advance(5000);
  expect((await f.docs.get<{ at: number }>(keys.workspace, "host#one"))!.data.at).toBe(f.now());
  expect(await service.start("a")).toMatchObject({ hostId: "one" });
});

it("releases its host claim and leaves no timers running when startup fails after claiming", async () => {
  vi.useRealTimers();
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "performance"] });
  const f = await fixture();
  const base = await f.app("one");
  await flush();
  let failOnce = true;
  f.hooks.before = (name, args) => {
    if (failOnce && name === "query" && (args[1] as { prefix?: string } | undefined)?.prefix === "computer#") {
      failOnce = false;
      throw new Error("Transient store failure during startup.");
    }
  };
  const beforeTimers = vi.getTimerCount();
  await expect(new Coordinator(base.ctx, new MockProvider()).initialize()).rejects.toThrow("Transient store failure during startup.");
  expect(vi.getTimerCount()).toBe(beforeTimers);
  const left = (await f.docs.get<{ session: string }>(keys.workspace, "host#one"))!;
  expect(left.data.session).toBe("");
  expect((await f.docs.query(keys.workspace, { prefix: "coordinator-session#" })).items).toEqual([]);
  // Immediate retry succeeds without waiting 30 s.
  await f.host("one");
  const claimed = (await f.docs.get<{ session: string; at: number }>(keys.workspace, "host#one"))!;
  expect(claimed.data.session).not.toBe("");
  // Advancing 30 s keeps the healthy second host alive with no leftover timer or watchdog from the failed first start.
  await f.advance(30_000);
  const after = (await f.docs.get<{ session: string; at: number }>(keys.workspace, "host#one"))!;
  expect(after.data.session).toBe(claimed.data.session);
  expect(after.data.at).toBe(f.now());
});

it("delivers staged events and recovers silent hosts while computer maintenance is stalled", async () => {
  const f = await fixture();
  await f.bot("a");
  const { service } = await f.host("one");
  await service.setPolicy(CoordinatorPolicy.parse({ idleTimeoutSeconds: 3600 }));
  await service.start("a");
  const at = f.now();
  await f.docs.put(keys.workspace, "host#gone", { session: "gone", at: at - 25_000 });
  const c: Computer = { id: "cmp_x", name: "x", botId: "x", hostId: "gone", state: "ready", provider: "mock", distro: "alpine",
    memoryMiB: 256, leases: [], createdAt: at, updatedAt: at };
  await f.docs.put(keys.workspace, keys.computer(c.id), c);
  const stuck = latch();
  let botGets = 0;
  f.hooks.before = async (name, args) => {
    if (name === "get" && args[1] === keys.bot("a")) {
      botGets++;
      await stuck.opened;
    }
  };
  try {
    const id1 = newId("evt", at);
    await f.docs.put(keys.workspace, "coordinator-event#" + id1, { id: id1, computerId: "cmp_x", botId: "x", at, type: "stopped" });
    await f.advance(5000);
    // Sweep 1 started maintenance (stalled on get bot#a), and still delivered id1 and recovered cmp_x.
    expect(botGets).toBe(1);
    expect(await f.docs.get(keys.workspace, "coordinator-event#" + id1)).toBeNull();
    expect((await f.docs.get<Computer>(keys.workspace, keys.computer(c.id)))?.data.state).toBe("stopped");
    // Sweep 2 while get bot#a is STILL held: newly staged event and another silent host are still handled,
    // without starting a second overlapping maintenance pass.
    const id2 = newId("evt", f.now());
    await f.docs.put(keys.workspace, "coordinator-event#" + id2, { id: id2, computerId: "cmp_y", botId: "y", at: f.now(), type: "stopped" });
    await f.docs.put(keys.workspace, "host#gone2", { session: "gone2", at: f.now() - 25_000 });
    const c2: Computer = { id: "cmp_y", name: "y", botId: "y", hostId: "gone2", state: "ready", provider: "mock", distro: "alpine",
      memoryMiB: 256, leases: [], createdAt: at, updatedAt: at };
    await f.docs.put(keys.workspace, keys.computer(c2.id), c2);
    await f.advance(5000);
    expect(botGets).toBe(1);
    expect(await f.docs.get(keys.workspace, "coordinator-event#" + id2)).toBeNull();
    expect((await f.docs.get<Computer>(keys.workspace, keys.computer(c2.id)))?.data.state).toBe("stopped");
  } finally {
    f.hooks.before = undefined;
    stuck.open();
    await flush();
  }
});

it("delivers staged events while computer recovery query is stalled", async () => {
  const f = await fixture();
  await f.host("one");
  const stuck = latch();
  let queries = 0;
  f.hooks.before = async (name, args) => {
    if (name === "query" && (args[1] as { prefix?: string } | undefined)?.prefix === "computer#") {
      queries++;
      await stuck.opened;
    }
  };
  try {
    const id1 = newId("evt", f.now());
    await f.docs.put(keys.workspace, "coordinator-event#" + id1, { id: id1, computerId: "cmp_x", botId: "x", at: f.now(), type: "stopped" });
    await f.advance(5000);
    expect(queries).toBe(1);
    expect(await f.docs.get(keys.workspace, "coordinator-event#" + id1)).toBeNull();
    const id2 = newId("evt", f.now());
    await f.docs.put(keys.workspace, "coordinator-event#" + id2, { id: id2, computerId: "cmp_x", botId: "x", at: f.now(), type: "stopped" });
    await f.advance(5000);
    expect(queries).toBe(1);
    expect(await f.docs.get(keys.workspace, "coordinator-event#" + id2)).toBeNull();
  } finally {
    f.hooks.before = undefined;
    stuck.open();
    await flush();
  }
});

it("refuses to seed a computer record after another process took over its host", async () => {
  const f = await fixture();
  await f.bot("a");
  const one = await f.host("one");
  // Simulate takeover before one's next renewal: its session key is deleted and another host claims host#one.
  const record = (await f.docs.get<{ session: string; at: number }>(keys.workspace, "host#one"))!;
  await f.docs.transact(keys.workspace, [
    { type: "put", sk: "host#one", data: { session: "host_newer", at: f.now() }, condition: { version: record.version } },
    { type: "delete", sk: "coordinator-session#" + record.data.session },
    { type: "put", sk: "coordinator-session#host_newer", data: {}, condition: "absent" },
  ]);
  await expect(one.service.start("a")).rejects.toMatchObject({ code: "not_running" });
  expect(await f.docs.get(keys.workspace, keys.computer("cmp_a"))).toBeNull();
});

it("refuses a lease when the guest exits on its own while the lease is being written", async () => {
  const f = await fixture();
  await f.bot("a");
  const mock = new MockProvider();
  let lastGuest: Guest | undefined;
  const provider: ComputerProvider = {
    name: mock.name,
    currentImage: distro => mock.currentImage(distro),
    async boot(spec, disk, signal) {
      lastGuest = await mock.boot(spec, disk, signal);
      return lastGuest;
    },
  };
  const { service } = await f.host("one", provider);
  const held = latch(), reached = latch();
  f.hooks.before = async (name, args) => {
    const ops = name === "transact" ? args[1] as { sk: string; data?: { state?: string } }[] : [];
    if (ops.some(op => op.sk === keys.computer("cmp_a") && op.data?.state === "busy")) {
      f.hooks.before = undefined;
      reached.open();
      await held.opened;
    }
  };
  const acquiring = service.acquire("a", { holder: "test" });
  const outcome = acquiring.then(() => "leased", (error: { code?: string }) => error.code);
  await reached.opened;
  // Guest exits on its own (no fence, no shutdown) while the lease write is in flight.
  await lastGuest!.kill();
  held.open();
  expect(await outcome).toBe("not_running");
});

it("refuses to report a computer as started when fenced while finishing start", async () => {
  const f = await fixture();
  await f.bot("a");
  const { service } = await f.host("one");
  const held = latch(), reached = latch();
  f.hooks.before = async (name, args) => {
    const ops = name === "transact" ? args[1] as { sk: string; data?: { state?: string } }[] : [];
    if (ops.some(op => op.sk === keys.computer("cmp_a") && op.data?.state === "idle")) {
      f.hooks.before = undefined;
      reached.open();
      await held.opened;
    }
  };
  const starting = service.start("a");
  const outcome = starting.then(() => "started", (error: { code?: string }) => error.code);
  await reached.opened;
  // Another process took over host#one; the next renewal notices and fences while idle() is in flight.
  const record = (await f.docs.get<{ session: string; at: number }>(keys.workspace, "host#one"))!;
  await f.docs.put(keys.workspace, "host#one", { session: "", at: record.data.at }, { condition: { version: record.version } });
  await f.advance(5000);
  held.open();
  expect(await outcome).toBe("not_running");
});

/** Small seeded generator (mulberry32), so a failing sequence can be replayed from its seed. */
function rng(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Random sequences of the faults a reachable store still produces: renewals whose answer is lost,
// renewals that fail twice in a row before succeeding, renewals that stay slow across a sweep,
// held store calls inside a sweep, and wall-clock steps. Whatever the order, a host whose store
// answers in time is never fenced, and every staged event is delivered within one sweep.
// BOTYARD_POLL_SEED, BOTYARD_POLL_RUNS and BOTYARD_POLL_STEPS widen or replay it.
const pollBase = Number(process.env.BOTYARD_POLL_SEED ?? 1);
const pollRuns = Number(process.env.BOTYARD_POLL_RUNS ?? 12);
const pollSteps = Number(process.env.BOTYARD_POLL_STEPS ?? 14);
it("keeps a healthy host and delivers staged events under random renewal faults and clock steps", async () => {
  vi.useRealTimers();
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "performance"] });
  const base = pollBase, runs = pollRuns, steps = pollSteps;
  for (let run = 0; run < runs; run++) {
    const seed = base + run;
    const random = rng(seed);
    const f = await fixture();
    await f.bot("a");
    await f.bot("b");
    const { service } = await f.host("one");
    await service.setPolicy(CoordinatorPolicy.parse({ idleTimeoutSeconds: 86_400 }));
    const lease = await service.acquire("a", { holder: "test" });
    await service.start("b");
    let slow: ReturnType<typeof latch> | undefined;
    let sweepHold: { gate: ReturnType<typeof latch>; kind: string } | undefined;
    let failLeft = 0;
    let mustRenew = false;
    const log: string[] = [];
    for (let step = 0; step < steps; step++) {
      const pick = random();
      const id = newId("evt", f.now());
      await f.docs.put(keys.workspace, "coordinator-event#" + id, { id, computerId: "cmp_x", botId: "x", at: f.now(), type: "stopped" });
      if (failLeft > 0) {
        f.failPuts.add("host#one");
        failLeft--;
        if (failLeft === 0) mustRenew = true;
        log.push("fail-renew");
      } else if (mustRenew) {
        mustRenew = false;
        log.push("recover-renew");
      } else if (pick < 0.18) {
        f.lostAck.add("host#one");
        log.push("lost-answer");
      } else if (pick < 0.34 && !slow) {
        slow = latch();
        f.gates.set("host#one", { open: slow.opened, fail: false });
        log.push("slow-renew");
      } else if (pick < 0.50 && !slow) {
        f.failPuts.add("host#one");
        failLeft = 1;
        log.push("fail-renew");
      } else if (pick < 0.70 && !sweepHold) {
        const gate = latch();
        const holdPick = random();
        const kind = holdPick < 0.34 ? "hold-bot" : holdPick < 0.67 ? "hold-computers" : "hold-policy";
        sweepHold = { gate, kind };
        let armed = true;
        f.hooks.before = async (name, args) => {
          if (!armed) return;
          const match = (kind === "hold-bot" && name === "get" && args[1] === keys.bot("b"))
            || (kind === "hold-computers" && name === "query" && (args[1] as { prefix?: string } | undefined)?.prefix === "computer#")
            || (kind === "hold-policy" && name === "get" && args[1] === keys.coordinatorPolicy);
          if (match) {
            armed = false;
            f.hooks.before = undefined;
            await gate.opened;
          }
        };
        log.push(kind);
      } else if (pick < 0.85) {
        const ms = Math.round((random() - 0.5) * 20_000);
        f.stepClock(ms);
        log.push(`clock ${ms}`);
      } else {
        log.push("plain");
      }
      await f.advance(5000);
      f.failPuts.delete("host#one");
      // A slow renewal answers by the next sweep, followed by a clean renewal before any failure burst.
      if (slow && log.at(-1) !== "slow-renew") { slow.open(); slow = undefined; mustRenew = true; await flush(); }
      // A held sweep store call answers by the next sweep.
      if (sweepHold && log.at(-1) !== sweepHold.kind) { sweepHold.gate.open(); sweepHold = undefined; await flush(); }
      const where = `seed ${seed}, step ${step}: ${log.join(", ")}`;
      expect(await f.docs.get(keys.workspace, "coordinator-event#" + id), where).toBeNull();
      expect(await f.docs.get(keys.computerEvents, keys.computerEvent(id)), where).toMatchObject({ data: { id, computerId: "cmp_x", type: "stopped" } });
      expect((await lease.exec("true").then(() => "up", (error: { code?: string }) => error.code)), where).toBe("up");
      await lease.heartbeat();
    }
    f.hooks.before = undefined;
    slow?.open();
    sweepHold?.gate.open();
    await flush();
    for (const app of apps.splice(0)) await app.close();
  }
  // A deep run (BOTYARD_POLL_RUNS/STEPS) gets time in proportion, so only its invariants can fail it.
}, Math.max(60_000, pollRuns * pollSteps * 100));

it("recovers all computers of a silent host in the same sweep", async () => {
  const f = await fixture();
  await f.host("one");
  const at = f.now();
  await f.docs.put(keys.workspace, "host#gone", { session: "gone", at });
  await f.docs.put(keys.workspace, "coordinator-session#gone", {});
  for (const id of ["cmp_a", "cmp_b", "cmp_c"]) {
    const c: Computer = { id, name: id, botId: id, hostId: "gone", state: "ready", provider: "mock", distro: "alpine",
      memoryMiB: 256, leases: [], createdAt: at, updatedAt: at };
    await f.docs.put(keys.workspace, keys.computer(id), c);
  }
  await f.advance(25_000);
  for (const id of ["cmp_a", "cmp_b", "cmp_c"]) {
    expect((await f.docs.get<Computer>(keys.workspace, keys.computer(id)))?.data.state).toBe("ready");
  }
  await f.advance(5000);
  for (const id of ["cmp_a", "cmp_b", "cmp_c"]) {
    expect((await f.docs.get<Computer>(keys.workspace, keys.computer(id)))?.data).toMatchObject({ state: "stopped" });
  }
  expect((await f.docs.get<{ session: string }>(keys.workspace, "host#gone"))?.data.session).toBe("");
  expect(await f.docs.get(keys.workspace, "coordinator-session#gone")).toBeNull();
});

it("does not recover a silent host's computers if the host renews before takeover", async () => {
  const f = await fixture();
  await f.host("one");
  const at = f.now();
  await f.docs.put(keys.workspace, "host#slow", { session: "slow", at: at - 25_000 });
  await f.docs.put(keys.workspace, "coordinator-session#slow", {});
  for (const id of ["cmp_a", "cmp_b"]) {
    const c: Computer = { id, name: id, botId: id, hostId: "slow", state: "ready", provider: "mock", distro: "alpine",
      memoryMiB: 256, leases: [], createdAt: at, updatedAt: at };
    await f.docs.put(keys.workspace, keys.computer(id), c);
  }
  let renewed = false;
  f.hooks.before = async (name, args) => {
    const ops = name === "transact" ? args[1] as { sk: string; type: string }[] : [];
    if (!renewed && ops.some(op => op.type === "put" && op.sk === "host#slow")) {
      renewed = true;
      const cur = (await f.docs.get<{ session: string; at: number }>(keys.workspace, "host#slow"))!;
      await f.docs.put(keys.workspace, "host#slow", { session: "slow", at: f.now() }, { condition: { version: cur.version } });
    }
  };
  await f.advance(5000);
  expect(renewed).toBe(true);
  for (const id of ["cmp_a", "cmp_b"]) {
    expect((await f.docs.get<Computer>(keys.workspace, keys.computer(id)))?.data).toMatchObject({ state: "ready", hostId: "slow" });
  }
  expect((await f.docs.get<{ session: string }>(keys.workspace, "host#slow"))?.data.session).toBe("slow");
  expect(await f.docs.get(keys.workspace, "coordinator-session#slow")).not.toBeNull();
});

it("recovers another silent host's computer while one host read is stalled", async () => {
  const f = await fixture();
  await f.host("one");
  const at = f.now();
  await f.docs.put(keys.workspace, "host#slow", { session: "slow", at: at - 25_000 });
  const cSlow: Computer = { id: "cmp_slow", name: "slow", botId: "slow", hostId: "slow", state: "ready", provider: "mock", distro: "alpine",
    memoryMiB: 256, leases: [], createdAt: at, updatedAt: at };
  await f.docs.put(keys.workspace, keys.computer(cSlow.id), cSlow);
  const stuck = latch();
  let slowHostGets = 0;
  f.hooks.before = async (name, args) => {
    if (name === "get" && args[1] === "host#slow") {
      slowHostGets++;
      await stuck.opened;
    }
  };
  try {
    await f.advance(5000);
    expect(slowHostGets).toBe(1);
    expect((await f.docs.get<Computer>(keys.workspace, keys.computer(cSlow.id)))?.data.state).toBe("ready");
    await f.docs.put(keys.workspace, "host#gone", { session: "gone", at: f.now() - 25_000 });
    const cGone: Computer = { id: "cmp_gone", name: "gone", botId: "gone", hostId: "gone", state: "ready", provider: "mock", distro: "alpine",
      memoryMiB: 256, leases: [], createdAt: at, updatedAt: at };
    await f.docs.put(keys.workspace, keys.computer(cGone.id), cGone);
    await f.advance(5000);
    expect(slowHostGets).toBe(1);
    expect((await f.docs.get<Computer>(keys.workspace, keys.computer(cGone.id)))?.data.state).toBe("stopped");
    expect((await f.docs.get<Computer>(keys.workspace, keys.computer(cSlow.id)))?.data.state).toBe("ready");
  } finally {
    f.hooks.before = undefined;
    stuck.open();
    await flush();
  }
  expect((await f.docs.get<Computer>(keys.workspace, keys.computer(cSlow.id)))?.data.state).toBe("stopped");
});

it("delivers other staged events while the first event's append is stalled", async () => {
  const f = await fixture();
  await f.host("one");
  const at = f.now();
  const id1 = newId("evt", at);
  const id2 = newId("evt", at + 1);
  await f.docs.put(keys.workspace, "coordinator-event#" + id1, { id: id1, computerId: "cmp_x", botId: "x", at, type: "stopped" });
  await f.docs.put(keys.workspace, "coordinator-event#" + id2, { id: id2, computerId: "cmp_y", botId: "y", at: at + 1, type: "stopped" });
  const stuck = latch();
  let id1Puts = 0;
  f.hooks.before = async (name, args) => {
    if (name === "put" && args[0] === keys.computerEvents && args[1] === keys.computerEvent(id1)) {
      id1Puts++;
      await stuck.opened;
    }
  };
  try {
    await f.advance(5000);
    expect(id1Puts).toBe(1);
    expect(await f.docs.get(keys.workspace, "coordinator-event#" + id1)).not.toBeNull();
    expect(await f.docs.get(keys.workspace, "coordinator-event#" + id2)).toBeNull();
    expect(await f.docs.get(keys.computerEvents, keys.computerEvent(id2))).toMatchObject({ data: { id: id2, computerId: "cmp_y", type: "stopped" } });
    const id3 = newId("evt", f.now());
    await f.docs.put(keys.workspace, "coordinator-event#" + id3, { id: id3, computerId: "cmp_z", botId: "z", at: f.now(), type: "stopped" });
    await f.advance(5000);
    expect(id1Puts).toBe(1);
    expect(await f.docs.get(keys.workspace, "coordinator-event#" + id3)).toBeNull();
    expect(await f.docs.get(keys.computerEvents, keys.computerEvent(id3))).toMatchObject({ data: { id: id3, computerId: "cmp_z", type: "stopped" } });
  } finally {
    f.hooks.before = undefined;
    stuck.open();
    await flush();
  }
  expect(await f.docs.get(keys.workspace, "coordinator-event#" + id1)).toBeNull();
  expect(await f.docs.get(keys.computerEvents, keys.computerEvent(id1))).toMatchObject({ data: { id: id1, computerId: "cmp_x", type: "stopped" } });
});

it("maintains another local computer while one computer's maintenance is stalled", async () => {
  const f = await fixture();
  await f.bot("a");
  await f.bot("b");
  const { service } = await f.host("one");
  await service.setPolicy(CoordinatorPolicy.parse({ idleTimeoutSeconds: 10, snapshotOnShutdown: false }));
  await service.start("a");
  await service.start("b");
  const stuck = latch();
  let botAGets = 0;
  f.hooks.before = async (name, args) => {
    if (name === "get" && args[1] === keys.bot("a")) {
      botAGets++;
      await stuck.opened;
    }
  };
  try {
    await f.advance(5000);
    expect(botAGets).toBe(1);
    await f.advance(5000);
    expect(botAGets).toBe(1);
    await vi.waitFor(async () => expect((await f.docs.get<Computer>(keys.workspace, keys.computer("cmp_b")))?.data.state).toBe("stopped"));
    expect((await f.docs.get<Computer>(keys.workspace, keys.computer("cmp_a")))?.data.state).toBe("idle");
  } finally {
    f.hooks.before = undefined;
    stuck.open();
    await flush();
  }
  await vi.waitFor(async () => expect((await f.docs.get<Computer>(keys.workspace, keys.computer("cmp_a")))?.data.state).toBe("stopped"));
});

it("recovers a silent host while a local stop is still uploading its snapshot", async () => {
  const f = await fixture();
  await f.bot("a");
  const { service } = await f.host("one");
  await service.setPolicy(CoordinatorPolicy.parse({ idleTimeoutSeconds: 3600 }));
  const lease = await service.acquire("a", { holder: "test" });
  await lease.release();
  const uploadReached = latch(), uploadStuck = latch();
  const originalPut = f.objects.put.bind(f.objects);
  const putSpy = vi.spyOn(f.objects, "put").mockImplementation(async (...args) => {
    uploadReached.open();
    await uploadStuck.opened;
    return originalPut(...args);
  });
  const stopping = service.stop("cmp_a", { snapshot: true });
  try {
    await uploadReached.opened;
    expect((await f.docs.get<Computer>(keys.workspace, keys.computer("cmp_a")))?.data).toMatchObject({ state: "stopping", hostId: "one" });
    const at = f.now();
    await f.docs.put(keys.workspace, "host#gone1", { session: "gone1", at: at - 25_000 });
    await f.docs.put(keys.workspace, keys.computer("cmp_gone1"), {
      id: "cmp_gone1", name: "gone1", botId: "gone1", hostId: "gone1", state: "ready", provider: "mock", distro: "alpine",
      memoryMiB: 256, leases: [], createdAt: at, updatedAt: at,
    } satisfies Computer);
    await f.advance(5000);
    expect((await f.docs.get<Computer>(keys.workspace, keys.computer("cmp_gone1")))?.data.state).toBe("stopped");
    expect((await f.docs.get<Computer>(keys.workspace, keys.computer("cmp_a")))?.data).toMatchObject({ state: "stopping", hostId: "one" });
    await f.docs.put(keys.workspace, "host#gone2", { session: "gone2", at: f.now() - 25_000 });
    await f.docs.put(keys.workspace, keys.computer("cmp_gone2"), {
      id: "cmp_gone2", name: "gone2", botId: "gone2", hostId: "gone2", state: "ready", provider: "mock", distro: "alpine",
      memoryMiB: 256, leases: [], createdAt: at, updatedAt: at,
    } satisfies Computer);
    await f.advance(5000);
    expect((await f.docs.get<Computer>(keys.workspace, keys.computer("cmp_gone2")))?.data.state).toBe("stopped");
    expect((await f.docs.get<Computer>(keys.workspace, keys.computer("cmp_a")))?.data).toMatchObject({ state: "stopping", hostId: "one" });
    // A direct tick() must also finish without waiting behind cmp_a's in-flight upload.
    await f.docs.put(keys.workspace, "host#gone3", { session: "gone3", at: f.now() - 30_000 });
    await f.docs.put(keys.workspace, keys.computer("cmp_gone3"), {
      id: "cmp_gone3", name: "gone3", botId: "gone3", hostId: "gone3", state: "ready", provider: "mock", distro: "alpine",
      memoryMiB: 256, leases: [], createdAt: at, updatedAt: at,
    } satisfies Computer);
    const ticked = await Promise.race([service.tick().then(() => "done"), flush().then(() => "blocked")]);
    expect(ticked).toBe("done");
    expect((await f.docs.get<Computer>(keys.workspace, keys.computer("cmp_gone3")))?.data.state).toBe("stopped");
  } finally {
    uploadStuck.open();
    await stopping;
    putSpy.mockRestore();
  }
  expect((await f.docs.get<Computer>(keys.workspace, keys.computer("cmp_a")))?.data.state).toBe("stopped");
});

it("refuses to remove a computer after another process took over its host or while closing", async () => {
  const f = await fixture();
  await f.bot("a");
  await f.bot("b");
  const one = await f.host("one");
  const lease = await one.service.acquire("a", { holder: "test" });
  await lease.release();
  const stopped = await one.service.stop("cmp_a", { snapshot: true });
  expect(stopped.state).toBe("stopped");
  const snapshotKey = stopped.lastSnapshot!.key;
  // Simulate takeover before one's next renewal: its session key is deleted and another host claims host#one.
  const record = (await f.docs.get<{ session: string; at: number }>(keys.workspace, "host#one"))!;
  await f.docs.transact(keys.workspace, [
    { type: "put", sk: "host#one", data: { session: "host_newer", at: f.now() }, condition: { version: record.version } },
    { type: "delete", sk: "coordinator-session#" + record.data.session },
    { type: "put", sk: "coordinator-session#host_newer", data: {}, condition: "absent" },
  ]);
  await expect(one.service.remove!("cmp_a")).rejects.toMatchObject({ code: "not_running" });
  expect((await f.docs.get<Computer>(keys.workspace, keys.computer("cmp_a")))?.data.state).toBe("stopped");
  expect((await f.objects.head(snapshotKey))?.size).toBeGreaterThan(0);
  expect(await readdir(join(f.dir, "computers"))).toContain("cmp_a");
  // Also refuses while closing.
  const two = await f.host("two");
  await two.service.start("b");
  await two.service.stop("cmp_b", { snapshot: false });
  await two.service.shutdown();
  await expect(two.service.remove!("cmp_b")).rejects.toMatchObject({ code: "not_running" });
  expect((await f.docs.get<Computer>(keys.workspace, keys.computer("cmp_b")))?.data.state).toBe("stopped");
});

it("waits in tick() for the work of a pass the timer already started", async () => {
  const f = await fixture();
  const { service } = await f.host("one");
  const id = newId("evt", f.now());
  await f.docs.put(keys.workspace, "coordinator-event#" + id, { id, computerId: "cmp_x", botId: "x", at: f.now(), type: "stopped" });
  const listing = latch(), listed = latch(), append = latch();
  let holdListing = true, holdAppend = true;
  f.hooks.before = async (name, args) => {
    if (holdListing && name === "query" && (args[1] as { prefix?: string } | undefined)?.prefix === "coordinator-event#") {
      holdListing = false;
      listed.open();
      await listing.opened;
    }
    if (holdAppend && name === "put" && args[0] === keys.computerEvents) {
      holdAppend = false;
      await append.opened;
    }
  };
  try {
    // The timer's pass lists the staged events and is held there; tick() starts meanwhile.
    await f.advance(5000);
    await listed.opened;
    let done = false;
    const ticking = service.tick().then(() => { done = true; });
    listing.open();
    await flush();
    // The event's delivery is held: tick() has not finished the sweep it promises.
    expect(done).toBe(false);
    append.open();
    await ticking;
    expect(await f.docs.get(keys.workspace, "coordinator-event#" + id)).toBeNull();
  } finally {
    f.hooks.before = undefined;
    listing.open();
    append.open();
    await flush();
  }
});

it("keeps a working copy made after a backward wall-clock step at startup", async () => {
  const f = await fixture();
  const folder = join(f.dir, "computers", "cmp_a");
  await mkdir(folder, { recursive: true });
  const copy = join(folder, "mock-disk.json.snap_fresh");
  const realNow = Date.now.bind(Date);
  let stepped = false;
  f.hooks.before = async (name, args) => {
    // Startup has taken its reading of the wall clock and reads this computer's record: the clock
    // steps back a minute, and another process on the volume makes a copy just then.
    if (!stepped && name === "get" && args[1] === keys.computer("cmp_a")) {
      stepped = true;
      vi.spyOn(Date, "now").mockImplementation(() => realNow() - 60_000);
      await writeFile(copy, "copy in progress");
      const at = new Date(Date.now());
      await utimes(copy, at, at);
    }
  };
  try {
    await f.host("one");
  } finally {
    f.hooks.before = undefined;
    vi.mocked(Date.now).mockRestore?.();
  }
  expect(stepped).toBe(true);
  expect(await readdir(folder)).toEqual(["mock-disk.json.snap_fresh"]);
});
