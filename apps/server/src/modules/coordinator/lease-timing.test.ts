// The host lease's local timing: the watchdog that fences this process, the renewals that feed it,
// and shutdown giving the lease up. SQLite with an injected wall clock; the timers and the
// monotonic clock (performance.now) are fake and move on together, while the wall clock can step.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ComputerSpec, CoordinatorPolicy, MemoryObjectStore, keys, type DocumentStore } from "@botyard/core";
import { SqliteDocumentStore } from "@botyard/storage-local";
import { createTestApp, type BotyardApp } from "../../app.ts";
import { coordinatorModule } from "./index.ts";
import { MockProvider } from "./mock.ts";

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

async function fixture() {
  let now = 1_800_000_000_000;
  const dir = await mkdtemp(join(tmpdir(), "botyard-lease-timing-"));
  dirs.push(dir);
  const sqlite = new SqliteDocumentStore({ path: join(dir, "docs.sqlite"), now: () => now });
  stores.push(sqlite);
  const puts = { host: 0 };
  const faults = {
    /** Every put of the host record lands and then reports a failure. */
    loseAnswers: false,
    /** Puts of the host record fail without landing. */
    refuse: false,
    /** Holds the next put of the host record before it reaches the store. */
    holdBefore: undefined as Promise<void> | undefined,
    /** Holds the next put of the host record's answer after it landed. */
    holdAnswer: undefined as Promise<void> | undefined,
    /** Runs once after the next put of the host record lands. */
    afterLanding: undefined as (() => void) | undefined,
  };
  const docs = new Proxy(sqlite, {
    get(target, name, receiver) {
      const value = Reflect.get(target, name, receiver);
      if (typeof value !== "function") return value;
      return async (...args: unknown[]) => {
        const host = name === "put" && args[1] === "host#one";
        if (!host) return value.apply(target, args);
        puts.host++;
        const before = faults.holdBefore;
        faults.holdBefore = undefined;
        if (before) await before;
        if (faults.refuse) throw new Error("The store is unreachable.");
        const result = await value.apply(target, args);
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
  const mock = new MockProvider() as MockProvider & { renewHostLease(ms: number): void };
  const renewals: number[] = [];
  mock.renewHostLease = ms => { renewals.push(ms); };
  const server = await createTestApp({ modules: [coordinatorModule(mock)], docs, objects, now: () => now,
    config: { dataDir: dir, hostId: "one", env: { BOTYARD_COMPUTERS: "mock" } } });
  apps.push(server);
  const service = server.ctx.services.coordinator!;
  await service.setPolicy(CoordinatorPolicy.parse({ leaseTtlSeconds: 600, idleTimeoutSeconds: 3600 }));
  /** Moves the wall clock, the monotonic clock and the timers on by `ms`, letting each sweep finish. */
  async function advance(ms: number) {
    for (let step = 0; step < ms; step += 1000) {
      const by = Math.min(1000, ms - step);
      now += by;
      await vi.advanceTimersByTimeAsync(by);
      await flush();
    }
  }
  const alive = (lease: { exec(command: string): Promise<unknown> }) =>
    lease.exec("true").then(() => "up", (error: { code?: string }) => error.code ?? "error");
  return { docs: sqlite, faults, puts, renewals, service, advance, alive, now: () => now, stepClock: (ms: number) => { now += ms; } };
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
  slow.open();
  await flush();
  // From then on the store takes no writes of the host record, so that renewal is the last one.
  f.faults.refuse = true;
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
