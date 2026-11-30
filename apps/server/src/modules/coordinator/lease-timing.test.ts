// The host lease's local timing: the watchdog that fences this process, the renewals that feed it,
// and shutdown giving the lease up. SQLite with an injected wall clock; the timers and the
// monotonic clock (performance.now) are fake and move on together, while the wall clock can step.
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ComputerSpec, CoordinatorPolicy, MemoryObjectStore, computerIdForBot, keys, newId, type DocumentStore, type TransactOp } from "@botyard/core";
import { SqliteDocumentStore } from "@botyard/storage-local";
import { createTestApp, type BotyardApp } from "../../app.ts";
import { coordinatorModule } from "./index.ts";
import type { Coordinator } from "./coordinator.ts";
import { MockProvider } from "./mock.ts";
import { sessionKey } from "./records.ts";

const apps: BotyardApp[] = [];
const dirs: string[] = [];
const stores: DocumentStore[] = [];
beforeEach(() => { vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "performance"] }); });
afterEach(async () => {
  vi.useRealTimers();
  for (const app of apps.splice(0)) await app.close();
  for (const store of stores.splice(0)) await store.close();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const flush = async () => { for (let i = 0; i < 50; i++) await new Promise(resolve => setImmediate(resolve)); };
function latch() {
  let open!: () => void;
  const opened = new Promise<void>(resolve => { open = resolve; });
  return { opened, open };
}

interface FixtureOptions {
  /** Writes to the store and the data folder before the server starts. */
  seed?(docs: DocumentStore, dir: string): Promise<void>;
  /** Faults in place from the start, before the host is claimed. */
  faults?: Partial<Faults>;
  /** Runs while startup is under way, with the clocks it can move on. */
  duringStartup?(helpers: { advance(ms: number): Promise<void>; faults: Faults }): Promise<void>;
  /** Resolve with the startup error instead of throwing it. */
  startupMayFail?: boolean;
}
interface Faults {
  /** Every put of the host record lands and then reports a failure. */
  loseAnswers: boolean;
  /** Puts of the host record fail without landing. */
  refuse: boolean;
  /** The next put of the host record fails without landing. */
  refuseOnce: boolean;
  /** Holds the next put of the host record before it reaches the store. */
  holdBefore: Promise<void> | undefined;
  /** Holds the next put of the host record's answer after it landed. */
  holdAnswer: Promise<void> | undefined;
  /** Runs once after the next put of the host record lands. */
  afterLanding: (() => void) | undefined;
  /** This many reads of the host record fail. */
  failGets: number;
  /** The next transaction writing the host record lands, then reports a failure and fails the read after it. */
  loseClaimAnswer: boolean;
  /** Holds the next transaction writing the host record before it reaches the store. */
  holdTransact: Promise<void> | undefined;
  /** Holds the next query of computer records before it reaches the store. */
  holdRecords: Promise<void> | undefined;
  /** Called when that query is reached and held, so a test moves time on only once startup is there. */
  recordsHeld?: () => void;
  /** Every put of the host record takes this long (on the fake timers) before it lands and answers. */
  putDelayMs: number;
}

async function fixture(options: FixtureOptions = {}) {
  let now = 1_800_000_000_000;
  const dir = await mkdtemp(join(tmpdir(), "botyard-lease-timing-"));
  dirs.push(dir);
  const sqlite = new SqliteDocumentStore({ path: join(dir, "docs.sqlite"), now: () => now });
  stores.push(sqlite);
  const puts = { host: 0 };
  /** When each put of the host record that landed was sent, on the monotonic clock. */
  const landedSent: number[] = [];
  const faults: Faults = {
    loseAnswers: false, refuse: false, refuseOnce: false, holdBefore: undefined, holdAnswer: undefined, afterLanding: undefined,
    failGets: 0, loseClaimAnswer: false, holdTransact: undefined, holdRecords: undefined, putDelayMs: 0, ...options.faults,
  };
  const docs = new Proxy(sqlite, {
    get(target, name, receiver) {
      const value = Reflect.get(target, name, receiver);
      if (typeof value !== "function") return value;
      return async (...args: unknown[]) => {
        if (name === "get" && args[1] === "host#one" && faults.failGets > 0) {
          faults.failGets--;
          throw new Error("The store did not answer in time.");
        }
        if (name === "query" && (args[1] as { prefix?: string } | undefined)?.prefix === "computer#" && faults.holdRecords) {
          const hold = faults.holdRecords;
          faults.holdRecords = undefined;
          faults.recordsHeld?.();
          await hold;
        }
        if (name === "transact" && (args[1] as TransactOp[]).some(op => op.sk === "host#one")) {
          const hold = faults.holdTransact;
          faults.holdTransact = undefined;
          if (hold) await hold;
          const result = await value.apply(target, args);
          if (faults.loseClaimAnswer) {
            faults.loseClaimAnswer = false;
            faults.failGets = 1;
            throw new Error("The store did not answer in time.");
          }
          return result;
        }
        const host = name === "put" && args[1] === "host#one";
        if (!host) return value.apply(target, args);
        puts.host++;
        const sent = performance.now();
        const before = faults.holdBefore;
        faults.holdBefore = undefined;
        if (before) await before;
        if (faults.putDelayMs) await new Promise(resolve => setTimeout(resolve, faults.putDelayMs));
        if (faults.refuse || faults.refuseOnce) {
          faults.refuseOnce = false;
          throw new Error("The store is unreachable.");
        }
        const result = await value.apply(target, args);
        landedSent.push(sent);
        const after = faults.afterLanding;
        faults.afterLanding = undefined;
        after?.();
        const answer = faults.holdAnswer;
        faults.holdAnswer = undefined;
        if (answer) await answer;
        if (faults.loseAnswers) throw new Error("The store did not answer in time.");
        return result;
      };
    },
  }) as DocumentStore;
  const objects = new MemoryObjectStore({ now: () => now });
  await sqlite.put(keys.workspace, keys.bot("a"), { id: "a", name: "a", computer: ComputerSpec.parse({}) });
  await options.seed?.(sqlite, dir);
  const mock = new MockProvider() as MockProvider & { renewHostLease(ms: number): void };
  const renewals: number[] = [];
  mock.renewHostLease = ms => { renewals.push(ms); };
  /** Moves the wall clock, the monotonic clock and the timers on by `ms`, letting each sweep finish. */
  async function advance(ms: number) {
    for (let step = 0; step < ms; step += 1000) {
      const by = Math.min(1000, ms - step);
      now += by;
      await vi.advanceTimersByTimeAsync(by);
      await flush();
    }
  }
  const starting = createTestApp({ modules: [coordinatorModule(mock)], docs, objects, now: () => now,
    config: { dataDir: dir, hostId: "one", env: { BOTYARD_COMPUTERS: "mock" } } });
  const [started] = await Promise.allSettled([starting, options.duringStartup?.({ advance, faults })]);
  if (started.status === "rejected" && !options.startupMayFail) throw started.reason;
  const server = started.status === "fulfilled" ? started.value : undefined;
  if (server) apps.push(server);
  const service = server?.ctx.services.coordinator as Coordinator;
  if (service) await service.setPolicy(CoordinatorPolicy.parse({ leaseTtlSeconds: 600, idleTimeoutSeconds: 3600 }));
  const alive = (lease: { exec(command: string): Promise<unknown> }) =>
    lease.exec("true").then(() => "up", (error: { code?: string }) => error.code ?? "error");
  const hostRecord = async () => (await sqlite.get<{ session: string; at: number }>(keys.workspace, "host#one"))!;
  return {
    docs: sqlite, dir, faults, puts, landedSent, renewals, service, startError: started.status === "rejected" ? started.reason as Error : undefined,
    advance, alive, hostRecord, now: () => now, stepClock: (ms: number) => { now += ms; },
  };
}

it("keeps a healthy host whose wall clock steps forward while a renewal is under way", async () => {
  const f = await fixture();
  const lease = await f.service.acquire("a", { holder: "test" });
  await f.advance(4000);
  f.faults.afterLanding = () => f.stepClock(26_000);
  await f.advance(1000);
  expect(f.faults.afterLanding).toBeUndefined();
  await f.advance(1000);
  expect(await f.alive(lease)).toBe("up");
});

it("fences 25 s after a slow renewal was sent, although the wall clock stepped back while it was slow", async () => {
  const f = await fixture();
  const lease = await f.service.acquire("a", { holder: "test" });
  await f.advance(4000);
  const slow = latch();
  f.faults.holdBefore = slow.opened;
  await f.advance(1000); // The renewal is sent now and waits 15 s for the store.
  await f.advance(15_000);
  f.stepClock(-20_000);
  // From the moment it lands the store takes no writes of the host record, so that renewal is the
  // last one (a slow renewal is followed at once by another, which must not land).
  f.faults.afterLanding = () => { f.faults.refuse = true; };
  slow.open();
  await flush();
  await f.advance(9000);
  expect(await f.alive(lease)).toBe("up");
  await f.advance(1000);
  expect(await f.alive(lease)).toBe("not_running");
});

it("keeps its host when every renewal lands but its answer is lost, taking the read as confirmation", async () => {
  const f = await fixture();
  const lease = await f.service.acquire("a", { holder: "test" });
  f.faults.loseAnswers = true;
  const before = f.puts.host;
  await f.advance(60_000);
  expect(await f.alive(lease)).toBe("up");
  // One write a renewal: the read showing it landed is enough.
  expect(f.puts.host - before).toBe(12);
  expect((await f.docs.get<{ at: number }>(keys.workspace, "host#one"))!.data.at).toBe(f.now());
});

it("unregisters on shutdown although the renewal under way never answers", async () => {
  const f = await fixture();
  await f.advance(4000);
  f.faults.holdBefore = new Promise(() => {});
  await f.advance(1000);
  let outcome: string | undefined;
  void f.service.shutdown().then(() => { outcome = "done"; }, (error: Error) => { outcome = error.message; });
  await f.advance(6000);
  expect(outcome).toBe("done");
  expect((await f.docs.get<{ session: string }>(keys.workspace, "host#one"))!.data.session).toBe("");
});

it("arms nothing when a renewal's answer arrives after shutdown gave the host up", async () => {
  const f = await fixture();
  await f.advance(4000);
  const answer = latch();
  f.faults.holdAnswer = answer.opened;
  await f.advance(1000); // The renewal lands; its answer is held.
  let outcome: string | undefined;
  void f.service.shutdown().then(() => { outcome = "done"; }, (error: Error) => { outcome = error.message; });
  await f.advance(6000);
  expect(outcome).toBeDefined();
  const renewals = f.renewals.length;
  const timers = vi.getTimerCount();
  answer.open();
  await flush();
  expect(f.renewals.length).toBe(renewals);
  expect(vi.getTimerCount()).toBe(timers);
});

/** Advances a second at a time until the lease's guest is gone, and returns the monotonic time it went. */
async function fencedAt(f: Awaited<ReturnType<typeof fixture>>, lease: { exec(command: string): Promise<unknown> }, within: number) {
  for (let waited = 0; waited < within; waited += 1000) {
    if (await f.alive(lease) !== "up") return performance.now();
    await f.advance(1000);
  }
  throw new Error("The host was never fenced.");
}

it("never takes a refused renewal for its own: a stale record whose `at` matches after a clock step does not extend the lease", async () => {
  const f = await fixture();
  const lease = await f.service.acquire("a", { holder: "test" });
  await f.advance(4000);
  // Renewal 1 lands, its answer is lost and the read after it fails: this process still holds the older version.
  f.faults.afterLanding = () => { f.faults.loseAnswers = true; f.faults.failGets = 1; };
  await f.advance(1000);
  f.faults.loseAnswers = false;
  const renewal1 = await f.hostRecord();
  // The wall clock steps back so renewal 2 reads the same time as renewal 1. Its put, on the older
  // version, fails its condition; the record it reads then shows renewal 1's `at`.
  f.stepClock(-5000);
  await f.advance(5000);
  expect(f.now()).toBe(renewal1.data.at);
  // From then on nothing lands. The guest must be gone within 25 s of the last write that landed.
  f.faults.refuse = true;
  const gone = await fencedAt(f, lease, 40_000);
  expect(gone - f.landedSent.at(-1)!).toBeLessThanOrEqual(25_000);
});

it("writes nothing once its watchdog fenced it, even when a slow renewal then finds the record still its own", async () => {
  const f = await fixture();
  const lease = await f.service.acquire("a", { holder: "test" });
  await f.advance(4000);
  const slow = latch();
  f.faults.holdBefore = slow.opened;
  await f.advance(1000); // This renewal waits for the store past the watchdog.
  await f.advance(26_000);
  expect(await f.alive(lease)).toBe("not_running");
  const before = await f.hostRecord();
  f.faults.refuseOnce = true;
  slow.open();
  await flush();
  const after = await f.hostRecord();
  expect(after.version).toBe(before.version);
  expect(after.data.at).toBe(before.data.at);
});

it("keeps its lease renewed through a slow startup", async () => {
  const f = await fixture({
    async duringStartup({ advance, faults }) {
      const slow = latch(), held = latch();
      faults.holdRecords = slow.opened;
      faults.recordsHeld = held.open;
      // Startup reads its host and namespace from real files first; time moves on only once it waits on the store.
      await held.opened;
      await advance(40_000);
      slow.open();
    },
  });
  const lease = await f.service.acquire("a", { holder: "test" });
  expect(await f.alive(lease)).toBe("up");
});

it("makes no further writes when its watchdog fences it during startup", async () => {
  const id = computerIdForBot("a");
  const f = await fixture({
    async seed(docs) {
      await docs.put(keys.workspace, keys.computer(id), {
        id, botId: "a", name: "a", state: "running", provider: "mock", memoryMiB: 256, distro: "none", leases: [], hostId: "one", startedAt: 0,
      });
    },
    startupMayFail: true,
    async duringStartup({ advance, faults }) {
      const slow = latch(), held = latch();
      faults.holdRecords = slow.opened;
      faults.recordsHeld = held.open;
      // Startup reads its host and namespace from real files first; time moves on only once it waits on the store.
      await held.opened;
      faults.refuse = true; // No renewal lands, so the watchdog fences while the records are read.
      await advance(30_000);
      slow.open();
    },
  });
  expect(f.startError?.message).toMatch(/not running/);
  const record = await f.docs.get<{ state: string }>(keys.workspace, keys.computer(id));
  expect(record!.data.state).toBe("running");
});

it("gives its claim up when startup fails after a claim whose answer and confirming read were both lost", async () => {
  const f = await fixture({ faults: { loseClaimAnswer: true }, startupMayFail: true });
  expect(f.startError).toBeDefined();
  expect((await f.hostRecord()).data.session).toBe("");
});

it("feeds the claim's lease to the provider, as a renewal does", async () => {
  const f = await fixture();
  expect(f.renewals).toHaveLength(1);
  expect(f.renewals[0]).toBeGreaterThan(24_000);
  expect(f.renewals[0]).toBeLessThanOrEqual(25_000);
});

it("at startup removes only working copies no live process can still use", async () => {
  const live = newId("host");
  const dead = newId("host");
  const old = new Date(Date.now() - 3_600_000);
  const disk = (dir: string) => join(dir, "computers", computerIdForBot("a"), "mock-disk.json");
  const f = await fixture({
    async seed(docs, dir) {
      await mkdir(join(dir, "computers", computerIdForBot("a")), { recursive: true });
      // Another process on this data volume still runs under `live`; `dead` gave its session up.
      await docs.put(keys.workspace, sessionKey(live), {});
      const copies: [string, Date][] = [
        [live, old], [dead, old], [`${dead}-fresh`, new Date()], ["snap_old", old], ["snap_recent", new Date(Date.now() - 1000)],
        ["snap_future", new Date(Date.now() + 3_600_000)],
      ];
      for (const [suffix, mtime] of copies) {
        const path = `${disk(dir)}.${suffix.replace(`${dead}-fresh`, newId("host"))}`;
        await writeFile(path, "copy");
        await utimes(path, mtime, mtime);
      }
    },
  });
  const left = (await readdir(join(f.dir, "computers", computerIdForBot("a")))).map(name => name.slice("mock-disk.json.".length)).sort();
  expect(left).toEqual([live, "snap_future", "snap_recent"].sort());
});

it("waits, for a bounded time, for the sweep passes under way before shutdown finishes", async () => {
  const f = await fixture();
  const slow = latch();
  f.faults.holdRecords = slow.opened;
  await f.advance(5000);
  expect(f.faults.holdRecords).toBeUndefined(); // A pass is reading the computer records now.
  let outcome: string | undefined;
  void f.service.shutdown().then(() => { outcome = "done"; }, (error: Error) => { outcome = error.message; });
  await f.advance(1000);
  expect(outcome).toBeUndefined();
  slow.open();
  await flush();
  expect(outcome).toBe("done");
});

it("finishes shutdown although a sweep pass never ends", async () => {
  const f = await fixture();
  f.faults.holdRecords = new Promise(() => {});
  await f.advance(5000);
  let outcome: string | undefined;
  void f.service.shutdown().then(() => { outcome = "done"; }, (error: Error) => { outcome = error.message; });
  await f.advance(6000);
  expect(outcome).toBe("done");
});

it("fences rather than arming a lease already run out when a renewal's answer comes after a stall", async () => {
  const f = await fixture();
  const lease = await f.service.acquire("a", { holder: "test" });
  await f.advance(4000);
  const answer = latch();
  f.faults.holdAnswer = answer.opened;
  await f.advance(1000);
  const renewals = f.renewals.length;
  // The event loop stalled: by the time the answer is handled the monotonic clock is 26 s on, though no timer ran.
  const stalled = performance.now() + 26_000;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => stalled);
  answer.open();
  await flush();
  clock.mockRestore();
  expect(f.renewals.length).toBe(renewals);
  expect(await f.alive(lease)).toBe("not_running");
});

it("writes nothing when asked to renew after shutdown gave the host up but could not unregister", async () => {
  const f = await fixture();
  await f.advance(4000);
  f.faults.holdTransact = new Promise(() => {});
  let outcome: string | undefined;
  void f.service.shutdown().then(() => { outcome = "done"; }, (error: Error) => { outcome = error.message; });
  await f.advance(6000);
  expect(outcome).toMatch(/Timed out unregistering/);
  const puts = f.puts.host;
  await expect((f.service as unknown as { heartbeatHost(): Promise<void> }).heartbeatHost()).rejects.toThrow();
  expect(f.puts.host).toBe(puts);
});

it("renews again at once when the wall clock stepped forward during a renewal", async () => {
  const f = await fixture();
  await f.advance(4000);
  f.faults.afterLanding = () => f.stepClock(26_000);
  await f.advance(1000);
  expect(f.now() - (await f.hostRecord()).data.at).toBeLessThan(1000);
});

it("keeps a host whose store answers every renewal, slowly, by renewing again as soon as a slow one answers", async () => {
  const f = await fixture();
  const lease = await f.service.acquire("a", { holder: "test" });
  // 11 s a write: a renewal sent on the next 5 s tick after a slow one would land after the 25 s lease.
  f.faults.putDelayMs = 11_000;
  await f.advance(120_000);
  expect(await f.alive(lease)).toBe("up");
  // Above 12.5 s two writes in a row no longer fit in a lease: fencing is then the safe outcome.
  f.faults.putDelayMs = 14_000;
  await f.advance(60_000);
  expect(await f.alive(lease)).toBe("not_running");
});

it("confirms a fallback renewal whose answer was lost by its token, so a store that loses answers does not fence the host", async () => {
  const f = await fixture();
  const lease = await f.service.acquire("a", { holder: "test" });
  // One write that fails before landing sends the next renewal down the read-and-write-again path;
  // from then on every write lands and loses its answer, while reads succeed.
  f.faults.refuseOnce = true;
  f.faults.loseAnswers = true;
  await f.advance(60_000);
  expect(await f.alive(lease)).toBe("up");
  expect((await f.hostRecord()).data.at).toBeGreaterThan(f.now() - 6000);
});
