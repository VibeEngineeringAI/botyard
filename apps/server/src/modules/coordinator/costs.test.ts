// Store calls, broadcasts and uploads per coordinator action, counted with the mock provider.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { ComputerSpec, MemoryDocumentStore, MemoryObjectStore, keys, type WorkspaceEvent } from "@botyard/core";
import { createTestApp, type BotyardApp } from "../../app.ts";
import { TEST_VIEWER_HEADER } from "../../lib/auth.ts";
import { coordinatorModule } from "./index.ts";
import { MockProvider } from "./mock.ts";
import { deliveriesSettled } from "./records.ts";

const apps: BotyardApp[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

type Counts = Record<string, number>;
function counting<T extends object>(target: T, names: string[], counts: Counts): T {
  return new Proxy(target, {
    get(object, name, receiver) {
      const value = Reflect.get(object, name, receiver);
      if (typeof name !== "string" || !names.includes(name) || typeof value !== "function") return value;
      return (...args: unknown[]) => {
        counts[name] = (counts[name] ?? 0) + 1;
        return (value as (...a: unknown[]) => unknown).apply(object, args);
      };
    },
  });
}

async function setup() {
  let now = 1_800_000_000_000;
  const docCalls: Counts = {};
  const objectCalls: Counts = {};
  const docs = counting(new MemoryDocumentStore({ now: () => now }), ["get", "put", "delete", "transact", "query"], docCalls);
  const objects = counting(new MemoryObjectStore({ now: () => now }), ["put", "get", "head", "delete", "list"], objectCalls);
  const dataDir = await mkdtemp(join(tmpdir(), "botyard-costs-"));
  dirs.push(dataDir);
  const server = await createTestApp({ modules: [coordinatorModule(new MockProvider())], docs, objects, now: () => now,
    config: { dataDir, hostId: "one", env: { BOTYARD_COMPUTERS: "mock" } } });
  apps.push(server);
  const broadcasts: WorkspaceEvent["type"][] = [];
  server.ctx.events.subscribe(event => { broadcasts.push(event.type); });
  const service = server.ctx.services.coordinator!;
  const bot = (id: string) => docs.put(keys.workspace, keys.bot(id), { id, name: id, computer: ComputerSpec.parse({}), createdBy: "usr_owner" });
  /** Counts the calls `work` makes. */
  const measure = async (work: () => Promise<unknown>) => {
    // Event delivery runs after a transition returns; settle it so each measurement counts only its own work.
    await deliveriesSettled(server.ctx);
    for (const counts of [docCalls, objectCalls]) for (const key of Object.keys(counts)) delete counts[key];
    broadcasts.length = 0;
    await work();
    await deliveriesSettled(server.ctx);
    return { docs: { ...docCalls }, objects: { ...objectCalls }, broadcasts: [...broadcasts] };
  };
  const exec = (computerId: string) => server.app.request(`/api/computers/${computerId}/exec`, {
    method: "POST", body: JSON.stringify({ command: "echo hi" }),
    headers: { "content-type": "application/json", [TEST_VIEWER_HEADER]: JSON.stringify({ userId: "usr_owner", role: "member" }) },
  });
  return { service, bot, measure, exec, advance: (ms: number) => { now += ms; } };
}

it("runs a command under a held lease without writing, and records activity at most every 30 seconds", async () => {
  const t = await setup();
  await t.bot("a");
  const lease = await t.service.acquire("a", { holder: "chat:c" });
  // Before: 2 gets, 2 transactions and 2 computer.changed broadcasts per command; then one get to check the lease.
  // The lease is now checked from this host's own record of it.
  const command = await t.measure(() => lease.exec("true"));
  expect(command).toEqual({ docs: {}, objects: {}, broadcasts: [] });
  const tenMore = await t.measure(async () => { for (let i = 0; i < 10; i++) await lease.exec("true"); });
  expect(tenMore.docs).toEqual({});
  t.advance(30_000);
  // After 30 s the wall clock says the host lease ran out, so the command renews it (put) and records activity (transact).
  expect((await t.measure(() => lease.exec("true"))).docs).toEqual({ put: 1, transact: 1 });
  await lease.release();
});

it("costs a whole exec request fewer store calls than before", async () => {
  const t = await setup();
  await t.bot("a");
  const computer = await t.service.start("a");
  const request = await t.measure(async () => expect((await t.exec(computer.id)).status).toBe(200));
  // Before: 11 gets, 4 transactions, 10 puts and 3 deletes. Each published event is a put (the fan-out between
  // server processes): two fewer change broadcasts, and three more puts for writing each event to its computer's log.
  // The policy is read from memory, not the store, once per acquire, release and the route itself.
  expect(request.docs).toEqual({ get: 5, transact: 2, put: 11, delete: 3 });
  expect(request.broadcasts.filter(type => type === "computer.changed")).toEqual(["computer.changed", "computer.changed"]);
});

it("starts an already running computer without writing anything", async () => {
  const t = await setup();
  await t.bot("a");
  await t.service.start("a");
  // Before: a transaction, three puts, a delete and two broadcasts on every call (bots that auto-start call it each turn).
  const again = await t.measure(() => t.service.start("a"));
  expect(again.docs.transact ?? 0).toBe(0);
  expect(again.docs.put ?? 0).toBe(0);
  expect(again.docs.delete ?? 0).toBe(0);
  expect(again.broadcasts).toEqual([]);
});

it("uploads a disk at stop only when it may have changed since the last snapshot", async () => {
  const t = await setup();
  await t.bot("a");
  const lease = await t.service.acquire("a", { holder: "test" });
  await lease.writeFile("note", "kept");
  await lease.release();
  const id = lease.computerId;
  expect((await t.measure(() => t.service.stop(id))).objects.put).toBe(1);
  // Started and stopped with nobody using it: the snapshot still holds the disk.
  for (let i = 0; i < 3; i++) {
    await t.service.start("a");
    expect((await t.measure(() => t.service.stop(id))).objects.put ?? 0).toBe(0);
  }
  // A lease may change the disk.
  await (await t.service.acquire("a", { holder: "test" })).release();
  expect((await t.measure(() => t.service.stop(id))).objects.put).toBe(1);
  // A snapshot of the running disk is crash-consistent only; the stop after it saves the powered-off disk.
  await t.service.start("a");
  await t.service.snapshot(id);
  expect((await t.measure(() => t.service.stop(id))).objects.put).toBe(1);
  // Each snapshot replaced the one before, so exactly one is stored.
  const next = await t.service.acquire("a", { holder: "test" });
  expect(Buffer.from(await next.readFile("note")).toString()).toBe("kept");
  await next.release();
});

it("uploads at stop after a boot that replaced the disk with an upgraded copy, lease or not", async () => {
  const mock = new MockProvider();
  let upgrade = false;
  const provider = {
    name: "mock" as const,
    currentImage: (distro: string) => mock.currentImage(distro),
    async boot(...args: Parameters<MockProvider["boot"]>) {
      const guest = await mock.boot(...args);
      return { ...guest, disk: { bytes: 64 * 1024 ** 2, change: "unchanged" as const, ...(upgrade ? { upgraded: true } : {}) } };
    },
  };
  const dataDir = await mkdtemp(join(tmpdir(), "botyard-costs-"));
  dirs.push(dataDir);
  const objects = new MemoryObjectStore();
  let puts = 0;
  const put = objects.put.bind(objects);
  objects.put = (...args) => { puts++; return put(...args); };
  const server = await createTestApp({ modules: [coordinatorModule(provider)], objects, config: { dataDir, hostId: "one", env: { BOTYARD_COMPUTERS: "mock" } } });
  apps.push(server);
  const service = server.ctx.services.coordinator!;
  await server.ctx.docs.put(keys.workspace, keys.bot("a"), { id: "a", name: "a", computer: ComputerSpec.parse({}) });
  await (await service.acquire("a", { holder: "test" })).release();
  const id = (await service.getForBot("a"))!.id;
  await service.stop(id);
  await service.start("a");
  await service.stop(id);
  expect(puts).toBe(1);
  upgrade = true;
  await service.start("a");
  await service.stop(id);
  expect(puts).toBe(2);
});

it("reads one computer's events from its own log", async () => {
  const t = await setup();
  for (const id of ["busy", "quiet"]) await t.bot(id);
  await t.service.start("quiet");
  for (let i = 0; i < 300; i++) await (await t.service.acquire("busy", { holder: "chat:x" })).release();
  // Before: every page of the workspace log until enough of this computer's events were found.
  const read = await t.measure(async () => {
    expect((await t.service.events({ computerId: "cmp_quiet" })).map(event => event.type)).toEqual(["idle", "booted", "booting"]);
  });
  expect(read.docs).toEqual({ query: 1 });
  expect(await t.service.events({ computerId: "nope/../x" })).toEqual([]);
});
