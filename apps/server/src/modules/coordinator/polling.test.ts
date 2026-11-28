// Store traffic of the coordinator's background sweep, on SQLite with an injected clock, and the
// recovery deadlines it must keep while doing less.
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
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
  async function host(hostId: string) {
    const mock = new MockProvider();
    const server = await createTestApp({ modules: [coordinatorModule(mock)], docs, objects, now: () => now,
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
  return { docs: sqlite, dir, counts, lostAck, gates, failPuts, duringPut, hooks, lostTransact, host, bot, reset, advance, now: () => now,
    stepClock: (ms: number) => { now += ms; } };
}

it("spends 24 queries, no reads and 12 writes a minute on an empty coordinator", async () => {
  const f = await fixture();
  await f.host("one");
  f.reset();
  await f.advance(60_000);
  // Each 5 s sweep lists staged events and computers, and renews the host record without reading it.
  expect(f.counts).toEqual({ get: 0, put: 12, query: 24, transact: 0, delete: 0 });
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
  expect(f.counts).toEqual({ get: 36, put: 12, query: 24, transact: 0, delete: 0 });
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
  // The next process's claim, then the renewal its start makes before clearing working copies.
  expect((await f.docs.get(keys.workspace, "host#one"))!.version).toBe(running.version + 3);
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

it("keeps sweeping when a renewal's answer is lost: staged events and silent hosts are handled that sweep", async () => {
  const f = await fixture();
  await f.host("one");
  const at = f.now();
  await f.docs.put(keys.workspace, "host#gone", { session: "gone", at: at - 25_000 });
  const c: Computer = { id: "cmp_x", name: "x", botId: "x", hostId: "gone", state: "ready", provider: "mock", distro: "alpine",
    memoryMiB: 256, leases: [], createdAt: at, updatedAt: at };
  await f.docs.put(keys.workspace, keys.computer(c.id), c);
  const id = newId("evt", at);
  await f.docs.put(keys.workspace, "coordinator-event#" + id, { id, computerId: "cmp_x", botId: "x", at, type: "stopped" });
  f.lostAck.add("host#one");
  await f.advance(5000);
  expect(await f.docs.get(keys.workspace, "coordinator-event#" + id)).toBeNull();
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
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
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
  const id = newId("evt", at);
  await f.docs.put(keys.workspace, "coordinator-event#" + id, { id, computerId: "cmp_x", botId: "x", at, type: "stopped" });
  const slow = latch();
  f.gates.set("host#one", { open: slow.opened, fail: false });
  await f.advance(5000);
  // The renewal is still waiting on the store; the rest of the sweep went ahead.
  expect(await f.docs.get(keys.workspace, "coordinator-event#" + id)).toBeNull();
  slow.open();
  await flush();
  expect((await f.docs.get<{ at: number }>(keys.workspace, "host#one"))!.data.at).toBe(f.now());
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
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
  const f = await fixture();
  const stalled = latch(), reached = latch();
  let holding = true;
  f.hooks.before = async (name, args) => {
    if (holding && name === "query" && (args[1] as { prefix?: string } | undefined)?.prefix === "computer#") {
      holding = false;
      reached.open();
      await stalled.opened;
    }
  };
  const first = f.host("one");
  const firstOutcome = first.then(() => "started", (error: { code?: string }) => error.code ?? "error");
  await reached.opened;
  await f.advance(30_000);
  // The first start's lease is long gone; a new process on this host id starts and begins a copy.
  await f.host("one");
  const folder = join(f.dir, "computers", "cmp_a");
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "mock-disk.json.snap_live"), "copy in progress");
  stalled.open();
  expect(await firstOutcome).toBe("not_running");
  expect(await readdir(folder)).toEqual(["mock-disk.json.snap_live"]);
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
// renewals that stay slow across a sweep, and wall-clock steps. Whatever the order, a host whose
// store answers is never fenced, and every staged event is delivered within one sweep.
// BOTYARD_POLL_SEED, BOTYARD_POLL_RUNS and BOTYARD_POLL_STEPS widen or replay it.
it("keeps a healthy host and delivers staged events under random renewal faults and clock steps", async () => {
  vi.useRealTimers();
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
  const base = Number(process.env.BOTYARD_POLL_SEED ?? 1);
  const runs = Number(process.env.BOTYARD_POLL_RUNS ?? 12);
  const steps = Number(process.env.BOTYARD_POLL_STEPS ?? 14);
  for (let run = 0; run < runs; run++) {
    const seed = base + run;
    const random = rng(seed);
    const f = await fixture();
    await f.bot("a");
    const { service } = await f.host("one");
    const lease = await service.acquire("a", { holder: "test" });
    let slow: ReturnType<typeof latch> | undefined;
    const log: string[] = [];
    for (let step = 0; step < steps; step++) {
      const pick = random();
      const id = newId("evt", f.now());
      await f.docs.put(keys.workspace, "coordinator-event#" + id, { id, computerId: "cmp_x", botId: "x", at: f.now(), type: "stopped" });
      if (pick < 0.25) { f.lostAck.add("host#one"); log.push("lost-answer"); }
      else if (pick < 0.45 && !slow) { slow = latch(); f.gates.set("host#one", { open: slow.opened, fail: false }); log.push("slow"); }
      else if (pick < 0.6) { const ms = Math.round((random() - 0.5) * 20_000); f.stepClock(ms); log.push(`clock ${ms}`); }
      else log.push("plain");
      await f.advance(5000);
      // A slow renewal answers by the next sweep.
      if (slow && log.at(-1) !== "slow") { slow.open(); slow = undefined; await flush(); }
      const where = `seed ${seed}, step ${step}: ${log.join(", ")}`;
      expect(await f.docs.get(keys.workspace, "coordinator-event#" + id), where).toBeNull();
      expect((await lease.exec("true").then(() => "up", (error: { code?: string }) => error.code)), where).toBe("up");
      await lease.heartbeat();
    }
    slow?.open();
    await flush();
    for (const app of apps.splice(0)) await app.close();
  }
}, 60_000);
