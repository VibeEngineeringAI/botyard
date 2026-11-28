// Store traffic of the coordinator's background sweep, on SQLite with an injected clock, and the
// recovery deadlines it must keep while doing less.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ComputerSpec, CoordinatorPolicy, MemoryObjectStore, keys, newId, type Computer, type DocumentStore } from "@botyard/core";
import { SqliteDocumentStore } from "@botyard/storage-local";
import { createTestApp, type BotyardApp } from "../../app.ts";
import { coordinatorModule } from "./index.ts";
import { MockProvider } from "./mock.ts";

const apps: BotyardApp[] = [];
const dirs: string[] = [];
const stores: DocumentStore[] = [];
beforeEach(() => { vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] }); });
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
  /** While set, every store call fails as if the database were unreachable. */
  const outage = { on: false };
  /** Holds puts of a sort key until the gate opens, then lets them land or fail. */
  const gates = new Map<string, { open: Promise<void>; fail: boolean }>();
  /** Fails the next query whose prefix is listed. */
  const failQuery = new Set<string>();
  /** Prefixes of the queries the coordinator's sweep makes, counted apart from other modules' traffic. */
  const sweepQueries = { count: 0 };
  const docs = new Proxy(sqlite, {
    get(target, name, receiver) {
      const value = Reflect.get(target, name, receiver);
      if (typeof value !== "function") return value;
      return async (...args: unknown[]) => {
        if (name in counts) counts[name as Op]++;
        const prefix = name === "query" ? (args[1] as { prefix?: string } | undefined)?.prefix : undefined;
        if (prefix === "computer#" || prefix === "coordinator-event#") sweepQueries.count++;
        if (outage.on && name !== "close") throw new Error("The store is unreachable.");
        if (name === "query" && failQuery.delete((args[1] as { prefix?: string } | undefined)?.prefix ?? "")) throw new Error("The store is unreachable.");
        const gate = name === "put" ? gates.get(args[1] as string) : undefined;
        if (gate) {
          gates.delete(args[1] as string);
          await gate.open;
          if (gate.fail) throw new Error("The store did not answer in time.");
        }
        const result = await value.apply(target, args);
        if (name === "put" && lostAck.delete(args[1] as string)) throw new Error("The store did not answer in time.");
        return result;
      };
    },
  }) as DocumentStore;
  const objects = new MemoryObjectStore({ now: () => now });
  async function host(hostId: string) {
    const mock = new MockProvider();
    const server = await createTestApp({ modules: [coordinatorModule(mock)], docs, objects, now: () => now,
      config: { dataDir: dir, hostId, env: { BOTYARD_COMPUTERS: "mock" } } });
    apps.push(server);
    return { ...server, service: server.ctx.services.coordinator!, mock };
  }
  const reset = () => {
    for (const op of Object.keys(counts) as Op[]) counts[op] = 0;
    sweepQueries.count = 0;
  };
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
  return { docs: sqlite, counts, sweepQueries, lostAck, outage, gates, failQuery, host, bot, reset, advance, now: () => now };
}

it("spends 24 queries, no reads and 6 writes a minute on an empty coordinator", async () => {
  const f = await fixture();
  await f.host("one");
  f.reset();
  await f.advance(60_000);
  // Each 5 s sweep lists staged events and computers; the host record is written every 10 s without a read.
  // Queries counted are the coordinator's own; the app's shared event tail polls on a real timer.
  expect({ ...f.counts, query: f.sweepQueries.count }).toEqual({ get: 0, put: 6, query: 24, transact: 0, delete: 0 });
});

it("keeps an idle computer's sweep to one record read and one bot read", async () => {
  const f = await fixture();
  await f.bot("a");
  const { service } = await f.host("one");
  await service.setPolicy(CoordinatorPolicy.parse({ idleTimeoutSeconds: 3600 }));
  await service.start("a");
  f.reset();
  await f.advance(60_000);
  // Per sweep: the policy, the computer record and its bot.
  expect({ ...f.counts, query: f.sweepQueries.count }).toEqual({ get: 36, put: 6, query: 24, transact: 0, delete: 0 });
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

it("renews on real time when the injected clock stands still", async () => {
  const f = await fixture();
  await f.host("one");
  const before = (await f.docs.get(keys.workspace, "host#one"))!.version;
  for (let i = 0; i < 2; i++) {
    await vi.advanceTimersByTimeAsync(5000);
    for (let j = 0; j < 50; j++) await new Promise(resolve => setImmediate(resolve));
  }
  expect((await f.docs.get(keys.workspace, "host#one"))!.version).toBe(before + 1);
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

it("keeps renewing every second sweep when a boot renews in between", async () => {
  const f = await fixture();
  await f.bot("a");
  const { service } = await f.host("one");
  await f.advance(5000);
  await service.start("a");
  await f.advance(5000);
  expect((await f.docs.get<{ at: number }>(keys.workspace, "host#one"))?.data.at).toBe(f.now());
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

/** Fakes the watchdog's timeouts too, so a lost lease fences on the test's clock. */
function fakeAllTimers() {
  vi.useRealTimers();
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "performance"] });
}
type HostRecord = { session: string; at: number };

it("fences after a storage outage outlasts its lease, then registers a fresh session and starts computers again", async () => {
  fakeAllTimers();
  const f = await fixture();
  await f.bot("a");
  const { service, mock } = await f.host("one");
  const lease = await service.acquire("a", { holder: "test" });
  const old = (await f.docs.get<HostRecord>(keys.workspace, "host#one"))!.data.session;
  f.outage.on = true;
  await f.advance(30_000);
  f.outage.on = false;
  // The watchdog fired 25 s after the last renewal and killed the guest.
  await expect(lease.exec("true")).rejects.toMatchObject({ code: "not_running" });
  await expect(service.start("a")).rejects.toThrow(/registering again/);
  await f.advance(5000);
  const record = (await f.docs.get<HostRecord>(keys.workspace, "host#one"))!.data;
  expect(record.session).not.toBe(old);
  expect(record.at).toBe(f.now());
  expect(await f.docs.get(keys.workspace, "coordinator-session#" + old)).toBeNull();
  expect(await f.docs.get(keys.workspace, "coordinator-session#" + record.session)).not.toBeNull();
  for (let i = 0; i < 3; i++) expect(await service.start("a")).toMatchObject({ hostId: "one", state: "idle" });
  expect(mock.boots).toBe(2);
  // The new session keeps renewing.
  await f.advance(10_000);
  expect((await f.docs.get<HostRecord>(keys.workspace, "host#one"))!.data).toMatchObject({ session: record.session, at: f.now() });
});

it("stays fenced while another live process holds its host id, and takes it back once that one falls silent", async () => {
  fakeAllTimers();
  const f = await fixture();
  await f.bot("a");
  const { service } = await f.host("one");
  const current = (await f.docs.get<HostRecord>(keys.workspace, "host#one"))!;
  const other = { session: "host_other", at: f.now() + 1 };
  await f.docs.transact(keys.workspace, [
    { type: "put", sk: "host#one", data: other, condition: { version: current.version } },
    { type: "put", sk: "coordinator-session#host_other", data: {}, condition: "absent" },
  ]);
  await f.advance(10_000);
  await expect(service.start("a")).rejects.toMatchObject({ code: "not_running" });
  await f.advance(15_000);
  expect((await f.docs.get<HostRecord>(keys.workspace, "host#one"))!.data.session).toBe("host_other");
  await expect(service.start("a")).rejects.toMatchObject({ code: "not_running" });
  // 30 s after the other process last renewed, the record is free again.
  await f.advance(10_000);
  const record = (await f.docs.get<HostRecord>(keys.workspace, "host#one"))!.data;
  expect(record.session).not.toBe("host_other");
  expect(await f.docs.get(keys.workspace, "coordinator-session#host_other")).toBeNull();
  expect(await service.start("a")).toMatchObject({ hostId: "one" });
});

it("shuts down cleanly while fenced", async () => {
  fakeAllTimers();
  const f = await fixture();
  await f.bot("a");
  const { service } = await f.host("one");
  f.outage.on = true;
  await f.advance(30_000);
  f.outage.on = false;
  // The watchdog armed at the claim fenced it, though no renewal ever got through.
  await expect(service.start("a")).rejects.toThrow(/registering again/);
  await service.shutdown();
  await f.advance(10_000);
  expect((await f.docs.get<HostRecord>(keys.workspace, "host#one"))!.data.session).toBe("");
});

it("ignores the release of a lease from a fenced session, before and after it registers again", async () => {
  fakeAllTimers();
  const f = await fixture();
  await f.bot("a");
  await f.bot("b");
  const { service } = await f.host("one");
  const before = await service.acquire("a", { holder: "test" });
  const after = await service.acquire("b", { holder: "test" });
  f.outage.on = true;
  await f.advance(30_000);
  f.outage.on = false;
  const fenced = (await f.docs.get<Computer>(keys.workspace, keys.computer(before.computerId)))!;
  await before.release();
  // Left for recovery: not marked idle under the fenced session, whose key survived the outage.
  expect((await f.docs.get<Computer>(keys.workspace, keys.computer(before.computerId)))!.version).toBe(fenced.version);
  await f.advance(5000);
  // Registered again, before any sweep recovered the computer: its record still names the old lease.
  const fresh = (await f.docs.get<Computer>(keys.workspace, keys.computer(after.computerId)))!;
  expect(fresh.data.leases.map(l => l.id)).toEqual([after.leaseId]);
  await after.release();
  expect((await f.docs.get<Computer>(keys.workspace, keys.computer(after.computerId)))!.version).toBe(fresh.version);
  expect(await service.start("b")).toMatchObject({ hostId: "one", leases: [] });
});

it("gives its registration up and stops renewing when startup fails after the claim", async () => {
  fakeAllTimers();
  const f = await fixture();
  f.failQuery.add("computer#");
  await expect(f.host("one")).rejects.toThrow(/unreachable/);
  expect((await f.docs.get<HostRecord>(keys.workspace, "host#one"))!.data.session).toBe("");
  f.reset();
  await f.advance(60_000);
  // A failed setup leaves the app's own event tail polling; the coordinator itself does nothing.
  expect({ ...f.counts, query: f.sweepQueries.count }).toEqual({ get: 0, put: 0, query: 0, transact: 0, delete: 0 });
});

it("fails a startup that outlasts its lease instead of recovering under it", async () => {
  fakeAllTimers();
  const f = await fixture();
  let resume: () => void = () => {};
  // Hold startup in its computer listing until the watchdog has fenced it.
  const docs = f.docs as unknown as { query: (...args: unknown[]) => Promise<unknown> };
  const query = docs.query.bind(f.docs);
  docs.query = async (...args: unknown[]) => {
    if ((args[1] as { prefix?: string } | undefined)?.prefix === "computer#") await new Promise<void>(r => { resume = r; });
    return query(...args);
  };
  const starting = f.host("one");
  const failed = expect(starting).rejects.toMatchObject({ code: "not_running" });
  // Past the fence and a recovery attempt's time: none may run while startup is under way.
  await f.advance(45_000);
  docs.query = query;
  resume();
  await failed;
  f.reset();
  await f.advance(60_000);
  // A failed setup leaves the app's own event tail polling; the coordinator itself does nothing.
  expect({ ...f.counts, query: f.sweepQueries.count }).toEqual({ get: 0, put: 0, query: 0, transact: 0, delete: 0 });
});

it("dates the renewal schedule from a slow renewal's start, so it renews again in time", async () => {
  fakeAllTimers();
  const f = await fixture();
  await f.bot("a");
  const { service } = await f.host("one");
  const lease = await service.acquire("a", { holder: "test" });
  let open!: () => void;
  f.gates.set("host#one", { open: new Promise<void>(r => { open = r; }), fail: false });
  await f.advance(20_000);
  // The renewal started at 10 s is still waiting on the store at 20 s.
  open();
  await f.advance(10_000);
  expect((await f.docs.get<HostRecord>(keys.workspace, "host#one"))!.data.at).toBe(f.now() - 5000);
  expect((await lease.exec("echo up")).stdout).toBe("up\n");
});

it("keeps sweeping when a renewal's answer is lost", async () => {
  const f = await fixture();
  await f.host("one");
  const id = newId("evt", f.now());
  await f.advance(5000);
  await f.docs.put(keys.workspace, "coordinator-event#" + id, { id, computerId: "cmp_x", botId: "x", at: f.now(), type: "stopped" });
  f.lostAck.add("host#one");
  await f.advance(5000);
  expect(await f.docs.get(keys.workspace, "coordinator-event#" + id)).toBeNull();
});

it("unregisters on shutdown although the renewal under way fails", async () => {
  const f = await fixture();
  const one = await f.host("one");
  let open!: () => void;
  f.gates.set("host#one", { open: new Promise<void>(r => { open = r; }), fail: true });
  await f.advance(10_000);
  const stopping = one.service.shutdown();
  // Shutdown is now waiting on the renewal, which then fails.
  for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
  open();
  await stopping;
  expect((await f.docs.get<HostRecord>(keys.workspace, "host#one"))!.data.session).toBe("");
});
