import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { afterEach, expect, it, vi } from "vitest";
import { ComputerSpec, CoordinatorError, CoordinatorPolicy, MemoryDocumentStore, computerIdForBot, MemoryObjectStore, keys, type Computer, type WorkspaceEvent } from "@botyard/core";
import { createTestApp, type BotyardApp } from "../../app.ts";
import coordinator, { coordinatorModule, maxExecRequestMs } from "./index.ts";
import type { UpdateBackups } from "./backups.ts";
import { maxExecMs, parseDetachGraceMs, writeAll } from "./coordinator.ts";
import { MockProvider } from "./mock.ts";
import type { ComputerProvider, Guest, RunnerDiskInfo, SnapshotImport } from "./provider.ts";
import { RemoteComputerProvider } from "./remote-provider.ts";
import { packImage, sparseSnapshotEncoding } from "./snapshot.ts";

const apps: BotyardApp[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
function cluster() {
  let now = 1_800_000_000_000;
  const docs = new MemoryDocumentStore({ now: () => now });
  const objects = new MemoryObjectStore({ now: () => now });
  async function host(hostId: string, useEnv = false, backups?: UpdateBackups, env: Record<string, string> = {}) {
    const mock = new MockProvider();
    const dataDir = await mkdtemp(join(tmpdir(), "botyard-coordinator-"));
    dirs.push(dataDir);
    const server = await createTestApp({ modules: [useEnv ? coordinator : coordinatorModule(mock, backups)], docs, objects, now: () => now,
      config: { dataDir, hostId, env: { BOTYARD_COMPUTERS: "mock", ...env } } });
    apps.push(server);
    contexts.set(server.ctx.services.coordinator!, server.ctx);
    return { ...server, service: server.ctx.services.coordinator!, mock, dataDir };
  }
  async function bot(id: string, spec: Partial<ComputerSpec> = {}) {
    await docs.put(keys.workspace, keys.bot(id), { id, name: id, computer: ComputerSpec.parse(spec) });
  }
  const contexts = new Map<object, BotyardApp["ctx"]>();
  const ctxOf = (service: object) => contexts.get(service)!;
  return { docs, objects, host, bot, ctxOf, now: () => now, advance: (ms: number) => { now += ms; } };
}
const holder = { holder: "test" };

it("shares one boot, publishes each transition, renews and expires leases at their deadlines", async () => {
  const f = cluster();
  await f.bot("a");
  const { service, ctx, mock } = await f.host("one");
  const events: WorkspaceEvent[] = [];
  ctx.events.subscribe(e => events.push(e));
  mock.bootDelayMs = 5;
  await service.setPolicy(CoordinatorPolicy.parse({ idleTimeoutSeconds: 10, leaseTtlSeconds: 5 }));
  const [one, two] = await Promise.all([service.acquire("a", holder), service.acquire("a", holder)]);
  expect(mock.boots).toBe(1);
  expect(one.leaseId).not.toBe(two.leaseId);
  expect((await service.getForBot("a"))?.state).toBe("busy");
  f.advance(3000);
  await two.heartbeat();
  await one.release();
  await one.release();
  f.advance(4999);
  await service.tick();
  expect((await service.get(one.computerId))?.leases).toHaveLength(1);
  f.advance(1);
  await service.tick();
  expect(await service.get(one.computerId)).toMatchObject({ state: "idle", leases: [], idleSince: f.now(), shutdownAt: f.now() + 10000 });
  await expect(two.exec("true")).rejects.toMatchObject({ code: "not_running" });
  f.advance(9999);
  await service.tick();
  expect((await service.get(one.computerId))?.state).toBe("idle");
  f.advance(1);
  await service.tick();
  expect((await service.get(one.computerId))?.state).toBe("stopped");
  const history = await service.events({ computerId: one.computerId });
  expect(history.map(e => e.type).reverse()).toEqual(["booting", "booted", "leased", "leased", "released", "lease-expired", "idle", "stopping", "snapshot", "stopped"]);
  expect(events.filter(e => e.type === "computer.event")).toHaveLength(history.length);
  const states = events.filter(e => e.type === "computer.changed").map(e => e.state);
  expect([...new Set(states)]).toEqual(["booting", "ready", "busy", "idle", "stopping", "stopped"]);
  f.advance(7 * 86400_000);
  expect(await service.events()).toEqual([]);
});

it("uses the bot's idle timeout, clears the deadline on acquisition and restarts it after activity", async () => {
  const f = cluster();
  await f.bot("a", { idleShutdownSeconds: 12 });
  const { service } = await f.host("one");
  const first = await service.start("a");
  expect(first.shutdownAt).toBe(f.now() + 12000);
  f.advance(11000);
  const lease = await service.acquire("a", holder);
  expect((await service.get(first.id))?.shutdownAt).toBeUndefined();
  f.advance(2000);
  await service.tick();
  // Activity under a held lease is recorded at most every 30 seconds.
  const leasedAt = (await service.get(first.id))?.lastActivityAt;
  await lease.exec("echo alive");
  expect((await service.get(first.id))?.lastActivityAt).toBe(leasedAt);
  f.advance(30_000);
  await lease.exec("echo alive");
  expect((await service.get(first.id))?.lastActivityAt).toBe(f.now());
  await lease.release();
  expect((await service.get(first.id))?.shutdownAt).toBe(f.now() + 12000);
  f.advance(12000);
  await service.tick();
  expect((await service.get(first.id))?.state).toBe("stopped");
});

it("enforces capacity, evicts the oldest idle guest and never evicts a lease", async () => {
  const f = cluster();
  for (const id of ["a","b","c","d"]) await f.bot(id);
  const { service } = await f.host("one");
  const policy = CoordinatorPolicy.parse({ maxConcurrent: 2, snapshotOnShutdown: false });
  await service.setPolicy(policy);
  const a = await service.acquire("a", holder);
  f.advance(1);
  const b = await service.acquire("b", holder);
  await expect(service.start("c")).rejects.toMatchObject({ code: "capacity", message: expect.stringMatching(/2 .*All are in use/) });
  await b.release();
  f.advance(1);
  await a.release();
  await service.setPolicy({ ...policy, evictLruWhenFull: false });
  await expect(service.start("c")).rejects.toMatchObject({ code: "capacity" });
  await service.setPolicy(policy);
  const c = await service.acquire("c", holder);
  expect((await service.get(b.computerId))?.state).toBe("stopped");
  expect((await service.get(a.computerId))?.state).toBe("idle");
  expect((await service.events({ computerId: b.computerId })).some(e => e.type === "evicted")).toBe(true);
  await service.start("d");
  expect((await service.get(c.computerId))?.state).toBe("busy");
  await expect(service.stop(c.computerId)).rejects.toMatchObject({ code: "leased" });
  expect((await service.stop(c.computerId, { force: true })).state).toBe("stopped");
  await expect(c.exec("echo")).rejects.toMatchObject({ code: "not_running" });
});

it("defers max-lifetime shutdown until the last lease is gone", async () => {
  const f = cluster();
  await f.bot("a");
  const { service } = await f.host("one");
  await service.setPolicy(CoordinatorPolicy.parse({ maxLifetimeSeconds: 10 }));
  const handle = await service.acquire("a", holder);
  f.advance(10000);
  await service.tick();
  expect((await service.get(handle.computerId))?.state).toBe("busy");
  await handle.release();
  await service.tick();
  expect((await service.get(handle.computerId))?.state).toBe("stopped");
});

it("streams a shutdown snapshot and restores its contents on another host", async () => {
  const f = cluster();
  await f.bot("a");
  const one = await f.host("one");
  const lease = await one.service.acquire("a", holder);
  const spy = vi.spyOn(f.objects, "put");
  await lease.writeFile("/home/user/data", Uint8Array.from([0, 128, 255]));
  await one.service.shutdown();
  expect(spy.mock.calls[0]?.[1]).toBeInstanceOf(ReadableStream);
  const saved = (await one.service.get(lease.computerId))?.lastSnapshot;
  expect(saved?.bytes).toBeGreaterThan(0);
  expect(saved?.key).toMatch(/^computers\/cmp_a\/disk-snap_\w+\.img$/);
  const two = await f.host("two");
  const next = await two.service.acquire("a", holder);
  expect([...await next.readFile("/home/user/data")]).toEqual([0, 128, 255]);
  expect(await two.service.events()).toContainEqual(expect.objectContaining({ type: "restored" }));
});

it("records failed boot and unexpected exit, and permits a subsequent boot", async () => {
  const f = cluster();
  await f.bot("a");
  const { service, mock } = await f.host("one");
  mock.failBoots = 1;
  const log = vi.spyOn(f.ctxOf(service), "log");
  const attempts = await Promise.allSettled([service.start("a"), service.acquire("a", holder)]);
  expect(attempts).toMatchObject([
    { status: "rejected", reason: { code: "boot_failed" } },
    { status: "rejected", reason: { code: "boot_failed" } },
  ]);
  expect(mock.boots).toBe(1);
  expect(await service.getForBot("a")).toMatchObject({ state: "failed", error: "The computer failed to boot: Mock boot failed." });
  expect(log).toHaveBeenCalledWith("coordinator", "computer failed to boot", { computerId: "cmp_a", error: expect.stringContaining("Mock boot failed.") });
  const lease = await service.acquire("a", holder);
  await expect(lease.exec("poweroff")).rejects.toMatchObject({ code: "not_running" });
  await service.tick();
  expect(await service.getForBot("a")).toMatchObject({ state: "failed", leases: [] });
  expect((await service.start("a")).state).toBe("idle");
});

it("allows exactly one host to win a boot race and protects it during peer startup", async () => {
  const f = cluster();
  const a = await f.host("one");
  const b = await f.host("two");
  await f.bot("a");
  a.mock.bootDelayMs = b.mock.bootDelayMs = 10;
  const results = await Promise.allSettled([a.service.acquire("a", holder), b.service.acquire("a", holder)]);
  expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
  expect(results.find(r => r.status === "rejected")?.reason).toMatchObject({ code: "not_running", message: expect.stringMatching(/hosted elsewhere/) });
  expect(a.mock.boots + b.mock.boots).toBe(1);
  const observer = await f.host("three");
  expect((await observer.service.getForBot("a"))?.state).toBe("busy");
  await expect(observer.service.start("a")).rejects.toMatchObject({ code: "not_running" });
});

it("reconciles orphaned, stale, and own-host computers", async () => {
  const f = cluster();
  for (const [id, hostId] of [["a", "one"], ["b", "other"], ["c", undefined]] as const) {
    await f.bot(id);
    const c: Computer = { id: "cmp_" + id, name: id, botId: id, hostId, state: "booting", provider: "mock", distro: "alpine",
      memoryMiB: 256, leases: [], createdAt: f.now(), updatedAt: f.now() };
    await f.docs.put(keys.workspace, keys.computer(c.id), c);
  }
  await f.docs.put(keys.workspace, "host#other", { session: "gone", at: f.now() - 30000 });
  const { service } = await f.host("one");
  expect((await service.list()).map(c => c.state)).toEqual(["stopped", "stopped", "stopped"]);
  // The dead host's record is emptied (not deleted, so its version only rises) and its session is cleared.
  expect((await f.docs.get<{ session: string }>(keys.workspace, "host#other"))?.data.session).toBe("");
  expect((await service.start("b")).hostId).toBe("one");
});

it("serves every coordinator route and returns the HTTP contract's error shape", async () => {
  const f = cluster();
  await f.bot("a");
  await f.bot("off", { enabled: false });
  const { app, service } = await f.host("one", true);
  const call = async (path: string, method = "GET", body?: unknown) => {
    const res = await app.request("/api/" + path, { method,
      headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, data: await res.json() };
  };
  const policy = CoordinatorPolicy.parse({ maxConcurrent: 1 });
  expect((await call("coordinator/policy")).data).toEqual(CoordinatorPolicy.parse({}));
  expect((await call("coordinator/policy", "PUT", policy)).data).toEqual(policy);
  expect(await call("coordinator/policy", "PUT", { maxConcurrent: 0 })).toMatchObject({ status: 400, data: { error: { code: "invalid_request" } } });
  expect((await call("coordinator/policy")).data).toEqual(policy);
  expect(await call("bots/absent/computer/start", "POST")).toMatchObject({ status: 404, data: { error: { code: "not_found" } } });
  expect(await call("bots/off/computer/start", "POST")).toMatchObject({ status: 409, data: { error: { code: "disabled" } } });
  await f.docs.put(keys.workspace, keys.bot("shelved"), { id: "shelved", name: "Quill", computer: ComputerSpec.parse({}), archived: { at: 0, by: "u", byName: "U", purgeAt: 1 } });
  expect(await call("bots/shelved/computer/start", "POST")).toMatchObject({ status: 409,
    data: { error: { code: "disabled", message: "Quill is archived, so its computer stays off. Restore the bot to use it." } } });
  expect(await call("computers/no")).toMatchObject({ status: 404, data: { error: { code: "not_found" } } });
  const base = "computers/cmp_a";
  const started = await call("bots/a/computer/start", "POST");
  expect(started.data).toMatchObject({ id: "cmp_a", state: "idle" });
  expect((await call(base)).data).toEqual(started.data);
  expect((await call("computers")).data).toEqual({ items: [started.data] });
  expect((await call(base + "/exec", "POST", { command: "echo hi; exit 6" })).data).toEqual({ stdout: "hi\n", stderr: "", timedOut: false, exitCode: 6 });
  expect((await call(base)).data.leases).toEqual([]);
  expect((await call(base + "/exec", "POST", { command: "" })).status).toBe(400);
  expect((await call(base + "/snapshot", "POST")).data.lastSnapshot.bytes).toBeGreaterThan(0);
  expect((await call("computers/events?limit=1&computerId=cmp_a")).data.items).toMatchObject([{ type: "snapshot" }]);
  expect((await call("computers/events?limit=0")).status).toBe(400);
  await service.acquire("a", holder);
  expect(await call(base + "/stop", "POST")).toMatchObject({ status: 409, data: { error: { code: "leased" } } });
  expect((await call(base + "/stop", "POST", { force: true })).data.state).toBe("stopped");
  expect(await call(base + "/snapshot", "POST")).toMatchObject({ status: 409, data: { error: { code: "not_running" } } });
});


it("restores the latest snapshot when a computer returns to a previous host", async () => {
  const f = cluster();
  await f.bot("a");
  const one = await f.host("one");
  const two = await f.host("two");
  for (const [server, content] of [[one, "original"], [two, "changed"]] as const) {
    const handle = await server.service.acquire("a", holder);
    await handle.writeFile("state", content);
    await handle.release();
    await server.service.stop(handle.computerId);
  }
  const handle = await one.service.acquire("a", holder);
  expect(Buffer.from(await handle.readFile("state")).toString()).toBe("changed");
});

it("retries interrupted event delivery exactly once", async () => {
  const f = cluster();
  await f.bot("a");
  const { service } = await f.host("one");
  const lease = await service.acquire("a", holder);
  vi.spyOn(f.docs, "put").mockRejectedValueOnce(new Error("Object temporarily unavailable."));
  await lease.release();
  await service.tick();
  await service.tick();
  expect((await service.events()).filter(e => e.type === "released")).toHaveLength(1);
  expect((await f.docs.query(keys.workspace, { prefix: "coordinator-event#" })).items).toHaveLength(0);
});

it("serves live leases while another guest boots and cancels that boot at shutdown", async () => {
  const f = cluster();
  await f.bot("a");
  await f.bot("b");
  const { service, mock } = await f.host("one");
  const lease = await service.acquire("a", holder);
  mock.bootDelayMs = 120_000;
  const pending = expect(service.acquire("b", holder)).rejects.toMatchObject({ code: "boot_failed" });
  await vi.waitFor(() => expect(mock.boots).toBe(2), { timeout: 1000, interval: 1 });
  await lease.heartbeat();
  expect((await lease.exec("echo live")).stdout).toBe("live\n");
  await service.shutdown();
  await pending;
  expect((await service.list()).map(c => c.state)).toEqual(["stopped", "failed"]);
});

it("prevents a reclaimed host from changing its successor's computer", async () => {
  const f = cluster();
  await f.bot("a");
  const one = await f.host("one");
  const original = await one.service.acquire("a", holder);
  f.advance(30_000);
  // Host one's disk is the latest and was never saved: another host starts the computer only once an admin gives it up.
  const { diskWriter } = (await f.docs.get<{ diskWriter: { generation: string } }>(keys.workspace, keys.computer(original.computerId)))!.data;
  const two = await f.host("two", false, undefined, { BOTYARD_COMPUTER_ABANDON_DISK: `cmp_a:${diskWriter.generation}` });
  const next = await two.service.acquire("a", holder);
  // The command finds the host lease stale by the wall clock, renews it, and so learns of the takeover and fences.
  await expect(original.exec("true")).rejects.toMatchObject({ code: "not_running" });
  expect(one.service.health?.()).toMatchObject({ fenced: true });
  await one.service.tick();
  expect(await two.service.get(next.computerId)).toMatchObject({ hostId: "two", state: "busy", leases: [{ id: next.leaseId }] });
});


it("keeps the local disk when the snapshot after poweroff fails, and boots from it again", async () => {
  const f = cluster();
  await f.bot("a");
  const { service } = await f.host("one");
  const lease = await service.acquire("a", holder);
  await lease.writeFile("file", "recoverable");
  vi.spyOn(f.objects, "put").mockRejectedValueOnce(new Error("Upload failed."));
  await expect(service.stop(lease.computerId, { force: true })).rejects.toThrow("saving its disk failed");
  expect(await service.get(lease.computerId)).toMatchObject({ state: "failed",
    error: "The computer powered off but saving its disk failed. Its latest changes are only in the local disk on the data volume; any copy saved earlier in object storage is kept." });
  const again = await service.acquire("a", holder);
  expect(Buffer.from(await again.readFile("file")).toString()).toBe("recoverable");
  expect((await service.stop(again.computerId, { force: true })).state).toBe("stopped");
});

it("boots the mock on a data folder that holds a real VM disk and foreign mock data", async () => {
  const f = cluster();
  await f.bot("a");
  const { service, dataDir } = await f.host("one");
  const folder = join(dataDir, "computers", "cmp_a");
  await mkdir(folder, { recursive: true });
  const ext4 = Buffer.alloc(4096);
  ext4.writeUInt16LE(0xef53, 1024 + 56);
  await writeFile(join(folder, "data.img"), ext4);
  await writeFile(join(folder, "mock-disk.json"), ext4);
  const lease = await service.acquire("a", holder);
  await lease.writeFile("note", "kept");
  await service.stop(lease.computerId, { force: true, snapshot: false });
  // The unkernel image is untouched; the mock's own file now holds its data.
  expect((await stat(join(folder, "data.img"))).size).toBe(4096);
  const again = await service.acquire("a", holder);
  expect(Buffer.from(await again.readFile("note")).toString()).toBe("kept");
});

it("removes a stopped computer's record, snapshot and local disk folder", async () => {
  const f = cluster();
  await f.bot("a");
  const { service, dataDir } = await f.host("one");
  const lease = await service.acquire("a", holder);
  await service.remove!(lease.computerId);
  expect(await service.get(lease.computerId)).toMatchObject({ state: "busy" });
  await service.stop(lease.computerId, { force: true, snapshot: true });
  expect(await readdir(join(dataDir, "computers"))).toEqual(["cmp_a"]);
  await service.remove!(lease.computerId);
  expect(await service.get(lease.computerId)).toBeNull();
  expect(await f.objects.head("computers/cmp_a/disk.img")).toBeNull();
  expect(await readdir(join(dataDir, "computers"))).toEqual([]);
});

it("deletes the bot's local computer folder when the bot is deleted", async () => {
  const { default: botsModule } = await import("../bots/index.ts");
  const dataDir = await mkdtemp(join(tmpdir(), "botyard-coordinator-"));
  dirs.push(dataDir);
  const server = await createTestApp({ modules: [botsModule, coordinatorModule(new MockProvider())], config: { dataDir, env: { BOTYARD_SEED: "off" } } });
  apps.push(server);
  await server.ctx.docs.put(keys.workspace, keys.provider("prv_demo"), { id: "prv_demo", name: "Demo", kind: "mock", headers: {}, createdAt: 0, updatedAt: 0 });
  const call = async (path: string, method = "GET", body?: unknown) => {
    const res = await server.app.request("/api/" + path, { method, ...(body ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}) });
    expect(res.status, await res.clone().text()).toBeLessThan(300);
    return res.json();
  };
  const bot = await call("bots", "POST", { name: "Pike", routing: { primary: { provider: "prv_demo", model: "demo" } }, computer: { enabled: true } });
  await call(`bots/${bot.id}/computer/start`, "POST");
  expect(await readdir(join(dataDir, "computers"))).toEqual([`cmp_${bot.id}`]);
  await call(`bots/${bot.id}`, "DELETE");
  expect(await readdir(join(dataDir, "computers"))).toEqual([]);
  expect(await server.ctx.services.coordinator!.getForBot(bot.id)).toBeNull();
});

it("stops an archived bot's computer on its next sweep, even while it is leased, and saves its files", async () => {
  const f = cluster();
  await f.bot("a");
  const { service } = await f.host("one");
  const lease = await service.acquire("a", holder);
  const bot = await f.docs.get<Record<string, unknown>>(keys.workspace, keys.bot("a"));
  await f.docs.put(keys.workspace, keys.bot("a"), { ...bot!.data, archived: { at: 0, by: "u", byName: "U", purgeAt: 1 } });
  await service.tick();
  const computer = await service.get(lease.computerId);
  expect(computer).toMatchObject({ state: "stopped", lastSnapshot: expect.any(Object) });
  await expect(service.acquire("a", holder)).rejects.toThrow("a is archived, so its computer stays off.");
});

it("stops eviction victims outside the capacity lock, so other admissions are decided meanwhile", async () => {
  const f = cluster();
  for (const id of ["a", "b", "c", "d"]) await f.bot(id);
  const { service } = await f.host("one");
  await service.setPolicy(CoordinatorPolicy.parse({ maxConcurrent: 2 }));
  await (await service.acquire("a", holder)).release();
  f.advance(1);
  await (await service.acquire("b", holder)).release();
  // Every upload waits until both evictions have started theirs.
  let open!: () => void;
  const gate = new Promise<void>(resolve => { open = resolve; });
  const put = f.objects.put.bind(f.objects);
  let uploads = 0;
  vi.spyOn(f.objects, "put").mockImplementation(async (...args: Parameters<typeof put>) => {
    uploads++;
    await gate;
    return put(...args);
  });
  const c = service.start("c");
  const d = service.start("d");
  await vi.waitFor(() => expect(uploads).toBe(2), { timeout: 2000, interval: 5 });
  open();
  expect((await Promise.all([c, d])).map(x => x.state)).toEqual(["idle", "idle"]);
  expect((await service.list()).map(x => [x.id, x.state])).toEqual([["cmp_a", "stopped"], ["cmp_b", "stopped"], ["cmp_c", "idle"], ["cmp_d", "idle"]]);
});

it("delivers the other events when one cannot be delivered, and sets that one aside after repeated failures", async () => {
  const f = cluster();
  await f.bot("a");
  const { service } = await f.host("one");
  const event = (id: string) => ({ id, computerId: "cmp_a", botId: "a", type: "idle", at: f.now() });
  for (const id of ["evt_bad", "evt_good"]) await f.docs.put(keys.workspace, "coordinator-event#" + id, event(id));
  const put = f.docs.put.bind(f.docs);
  vi.spyOn(f.docs, "put").mockImplementation(async (...args: Parameters<typeof put>) => {
    if (args[1] === keys.computerEvent("evt_bad")) throw new Error("The store refused this event.");
    return put(...args);
  });
  await service.tick();
  expect((await service.events()).map(e => e.id)).toEqual(["evt_good"]);
  expect((await f.docs.get(keys.workspace, "coordinator-event#evt_bad"))?.data).toMatchObject({ deliveryAttempts: 1 });
  for (let i = 0; i < 19; i++) await service.tick();
  expect(await f.docs.get(keys.workspace, "coordinator-event#evt_bad")).toBeNull();
  expect((await f.docs.get(keys.workspace, "coordinator-event-failed#evt_bad"))?.data).toMatchObject({ id: "evt_bad", deliveryAttempts: 20 });
});

it("clears folders of computers that no longer exist and markers of dead hosts", async () => {
  const f = cluster();
  await f.bot("a");
  const { service, dataDir } = await f.host("one");
  await service.start("a");
  await mkdir(join(dataDir, "computers", "cmp_ghost"), { recursive: true });
  await writeFile(join(dataDir, "computers", "cmp_ghost", "mock-disk.json"), "[]");
  await f.docs.put(keys.workspace, "host#dead", { session: "host_dead", at: f.now() - 60_000 });
  await f.docs.put(keys.workspace, "host#alive", { session: "host_alive", at: f.now() });
  await service.tick();
  expect(await readdir(join(dataDir, "computers"))).toEqual(["cmp_a"]);
  expect((await f.docs.get<{ session: string }>(keys.workspace, "host#dead"))?.data.session).toBe("");
  expect((await f.docs.get<{ session: string }>(keys.workspace, "host#alive"))?.data.session).toBe("host_alive");
});

it("records resource use, the host and durations, and reports health", async () => {
  const f = cluster();
  await f.bot("a");
  const { service, mock } = await f.host("one");
  expect(service.health!()).toEqual({ ok: true, fenced: false, closing: false });
  mock.stats = { rssMiB: 200, diskAllocatedBytes: 4096 };
  const started = await service.start("a");
  expect(started).toMatchObject({ bootKind: "cold" });
  expect(started.phase).toBeUndefined();
  await service.tick();
  expect(await service.get(started.id)).toMatchObject({ rssMiB: 200, diskAllocatedBytes: 4096 });
  const stopped = await service.stop(started.id);
  expect(stopped.rssMiB).toBeUndefined();
  const events = await service.events({ computerId: started.id });
  expect(events.every(e => e.hostId === "one")).toBe(true);
  expect(events.find(e => e.type === "booted")?.durationMs).toEqual(expect.any(Number));
  expect(events.find(e => e.type === "stopped")?.durationMs).toEqual(expect.any(Number));
});

it("takes back guests a remote runner still runs when the server restarts", async () => {
  const f = cluster();
  await f.bot("a");
  const dataDir = await mkdtemp(join(tmpdir(), "botyard-coordinator-"));
  dirs.push(dataDir);
  const mock = new MockProvider();
  await mkdir(join(dataDir, "computers", "cmp_a"), { recursive: true });
  const running = await mock.boot(ComputerSpec.parse({}), join(dataDir, "computers", "cmp_a", "mock-disk.json"), new AbortController().signal);
  await running.writeFile("note", "still here");
  const at = f.now();
  await f.docs.put(keys.workspace, keys.computer("cmp_a"), {
    id: "cmp_a", botId: "a", name: "a-01", state: "idle", provider: "mock", distro: "alpine", memoryMiB: 256, leases: [],
    hostId: "one", startedAt: at, idleSince: at, shutdownAt: at + 600_000, createdAt: at, updatedAt: at,
  } satisfies Computer);
  const provider: ComputerProvider = {
    name: "mock", remote: true,
    boot: (spec, disk, signal) => mock.boot(spec, disk, signal),
    listRunning: async () => [{ computerId: "cmp_a", hostId: "runner-1", memoryMiB: 256 }],
    attach: async id => id === "cmp_a" ? running : null,
  };
  const server = await createTestApp({ modules: [coordinatorModule(provider)], docs: f.docs, objects: f.objects, now: f.now,
    config: { dataDir, hostId: "one", env: { BOTYARD_COMPUTERS: "mock" } } });
  apps.push(server);
  const service = server.ctx.services.coordinator!;
  expect((await service.getForBot("a"))?.state).toBe("idle");
  const lease = await service.acquire("a", holder);
  expect(Buffer.from(await lease.readFile("note")).toString()).toBe("still here");
  expect(mock.boots).toBe(1);
  await lease.release();
});

/**
 * Runners as the remote provider sees them: each keeps its own disks in its own folder, and
 * snapshots travel between those folders and the object store only through export and import.
 */
class FakeRunners implements ComputerProvider {
  readonly name = "mock" as const;
  readonly remote = true;
  readonly usesLocalDisk = false;
  readonly mock = new MockProvider();
  readonly unreachable = new Set<string>();
  readonly full = new Set<string>();
  readonly running = new Map<string, { runner: string; guest: Guest; owner?: string }>();
  readonly owners: (string | undefined)[] = [];
  /** The owner session each takeover claimed the guest from. */
  readonly expectedOwners: (string | undefined)[] = [];
  readonly renewals: (string | undefined)[] = [];
  readonly renewalCalls: { ms: number; ownerSession?: string }[] = [];
  readonly imports: string[] = [];
  readonly importChecksums: Pick<SnapshotImport, "sha256" | "checksumOf">[] = [];
  /** Each runner's stamp of its disk: a saved snapshot it is unchanged from, or the incarnation that last booted it. */
  readonly stamps = new Map<string, NonNullable<RunnerDiskInfo["stamp"]>>();
  /** The fence each export named. */
  readonly exports: { live?: boolean; incarnation?: string; ownerSession?: string }[] = [];
  /** Boots to refuse before they reach the disk, as a runner that cannot start one would. */
  failBoots = 0;
  readonly root: string;
  readonly runners: string[];
  constructor(root: string, runners: string[]) { this.root = root; this.runners = runners; }
  disk(runner: string, id: string) { return join(this.root, runner, id + ".json"); }
  /** The runner restarts on a new, empty volume under the same name. */
  async wipe(runner: string) {
    await rm(join(this.root, runner), { recursive: true, force: true });
    for (const key of this.stamps.keys()) if (key.startsWith(runner + "/")) this.stamps.delete(key);
  }
  async inspectDisk(id: string, runner: string): Promise<RunnerDiskInfo> {
    this.reach(runner);
    const info = await stat(this.disk(runner, id)).catch(() => undefined);
    if (!info) return { exists: false };
    const stamp = this.stamps.get(`${runner}/${id}`);
    return { exists: true, bytes: info.size, ...(stamp ? { stamp } : {}) };
  }
  private reach(runner: string) {
    if (this.unreachable.has(runner)) throw new Error(`The computer runner ${runner} could not be reached.`);
  }
  renewHostLease(ms: number, ownerSession?: string) {
    this.renewals.push(ownerSession);
    this.renewalCalls.push({ ms, ...(ownerSession ? { ownerSession } : {}) });
  }
  async discoverRunning() {
    const items = [...this.running].filter(([, g]) => !this.unreachable.has(g.runner))
      .map(([computerId, g]) => ({ computerId, hostId: g.runner, ...(g.owner ? { ownerSession: g.owner } : {}) }));
    return { items, unreachable: [...this.unreachable] };
  }
  async attach(id: string, runner: string, ownerSession?: string, expectedOwnerSession?: string) {
    this.reach(runner);
    const entry = this.running.get(id);
    if (!entry || entry.runner !== runner) return null;
    this.expectedOwners.push(expectedOwnerSession);
    if (expectedOwnerSession && entry.owner !== expectedOwnerSession) throw new CoordinatorError("not_running", "Another server process already took over this computer.");
    entry.owner = ownerSession;
    this.owners.push(ownerSession);
    return entry.guest;
  }
  async selectRunner(options: { preferredRunnerId?: string; requiredRunnerId?: string } = {}) {
    if (options.requiredRunnerId) { this.reach(options.requiredRunnerId); return options.requiredRunnerId; }
    const ready = this.runners.filter(r => !this.unreachable.has(r) && !this.full.has(r));
    if (options.preferredRunnerId && ready.includes(options.preferredRunnerId)) return options.preferredRunnerId;
    if (!ready[0]) throw new CoordinatorError("capacity", "Every computer runner is full or unhealthy.");
    return ready[0];
  }
  async boot(spec: ComputerSpec, _disk: string, signal: AbortSignal,
    options: { computerId?: string; cold?: boolean; hostId?: string; ownerSession?: string; incarnation?: string } = {}) {
    const runner = options.hostId!;
    this.reach(runner);
    if (!options.incarnation || !options.ownerSession) throw new Error("A remote boot names its incarnation and owner session.");
    if (this.failBoots > 0) { this.failBoots--; throw new Error("The runner could not start the guest."); }
    const disk = this.disk(runner, options.computerId!);
    await mkdir(dirname(disk), { recursive: true });
    if (options.cold) await rm(disk, { force: true });
    // As the runner does: the disk is marked as changed by this incarnation before the guest can write to it.
    this.stamps.set(`${runner}/${options.computerId!}`, { dirty: true, generation: options.incarnation });
    const guest = await this.mock.boot(spec, disk, signal);
    const tracked: Guest = { ...guest, hostId: runner, incarnation: options.incarnation };
    this.running.set(options.computerId!, { runner, guest: tracked, ...(options.ownerSession ? { owner: options.ownerSession } : {}) });
    this.owners.push(options.ownerSession);
    void guest.exited.then(() => { if (this.running.get(options.computerId!)?.guest === tracked) this.running.delete(options.computerId!); });
    return tracked;
  }
  async exportSnapshot(id: string, runner: string, options: { live?: boolean; incarnation?: string; ownerSession?: string } = {}) {
    this.reach(runner);
    this.exports.push({ ...(options.live ? { live: true } : {}),
      ...(options.incarnation ? { incarnation: options.incarnation } : {}), ...(options.ownerSession ? { ownerSession: options.ownerSession } : {}) });
    const disk = this.disk(runner, id);
    if (options.live) {
      const entry = this.running.get(id)!;
      if (options.incarnation !== entry.guest.incarnation || options.ownerSession !== entry.owner) throw new Error("Guest incarnation does not match.");
      await entry.guest.sync(disk + ".copy");
    }
    const image = await readFile(options.live ? disk + ".copy" : disk);
    const packed = zstdCompressSync(image);
    const sha256 = createHash("sha256").update(packed).digest("hex");
    // A powered-off disk keeps any dirty generation stamp alongside the exported checksum until the snapshot record is durable.
    if (!options.live) this.stamps.set(`${runner}/${id}`, { ...this.stamps.get(`${runner}/${id}`), sha256 });
    return {
      stream: new Blob([packed]).stream(), bytes: image.length, sha256, encoding: "zstd",
      close: async () => { await rm(disk + ".copy", { force: true }); },
    };
  }
  async importSnapshot(id: string, runner: string, snapshot: SnapshotImport) {
    this.reach(runner);
    const packed = Buffer.from(await new Response(snapshot.stream).arrayBuffer());
    const image = snapshot.encoding === "zstd" ? zstdDecompressSync(packed) : packed;
    const sha256 = createHash("sha256").update(snapshot.checksumOf === "image" ? image : packed).digest("hex");
    if (snapshot.sha256 && sha256 !== snapshot.sha256) throw new Error("Checksum mismatch.");
    if (image.length !== snapshot.bytes) throw new Error("Size mismatch.");
    const disk = this.disk(runner, id);
    await mkdir(dirname(disk), { recursive: true });
    await writeFile(disk, image);
    this.stamps.set(`${runner}/${id}`, { key: snapshot.key, sha256 });
    this.imports.push(runner);
    this.importChecksums.push({ ...(snapshot.sha256 ? { sha256: snapshot.sha256 } : {}), ...(snapshot.checksumOf ? { checksumOf: snapshot.checksumOf } : {}) });
    return { hostId: runner };
  }
}

async function remoteHost(f: ReturnType<typeof cluster>, runners = ["r1", "r2"]) {
  const dataDir = await mkdtemp(join(tmpdir(), "botyard-coordinator-"));
  dirs.push(dataDir);
  const fake = new FakeRunners(join(dataDir, "runners"), runners);
  const apiDir = join(dataDir, "api");
  const start = async () => {
    const server = await createTestApp({ modules: [coordinatorModule(fake)], docs: f.docs, objects: f.objects, now: f.now,
      config: { dataDir: apiDir, hostId: "one", env: { BOTYARD_COMPUTERS: "mock" } } });
    apps.push(server);
    return server.ctx.services.coordinator!;
  };
  return { fake, apiDir, start };
}
const stored = async (f: ReturnType<typeof cluster>, id: string) =>
  (await f.docs.get<Record<string, unknown>>(keys.workspace, keys.computer(id)))!.data;

it("saves a remote computer's disk from its runner and restores it onto another runner, never through the server's own disk", async () => {
  const f = cluster();
  await f.bot("a");
  const { fake, apiDir, start } = await remoteHost(f);
  const service = await start();
  const lease = await service.acquire("a", holder);
  await lease.writeFile("note", "kept");
  await lease.release();
  expect(await stored(f, lease.computerId)).toMatchObject({ runnerId: "r1", dirtyRunnerId: "r1", dirtyLocal: true });
  // A live snapshot is taken from the runner and leaves the runner's disk marked newer.
  const live = await service.snapshot(lease.computerId);
  expect(live.lastSnapshot?.sha256).toMatch(/^[0-9a-f]{64}$/);
  expect(await stored(f, lease.computerId)).toMatchObject({ dirtyLocal: true, dirtyRunnerId: "r1", snapshotCurrent: false });
  const stoppedView = await service.stop(lease.computerId);
  expect(stoppedView.dirtyLocal).toBe(false);
  const record = await stored(f, lease.computerId);
  expect(record).toMatchObject({ runnerId: "r1", runnerSnapshotKey: stoppedView.lastSnapshot!.key, snapshotCurrent: true });
  expect(record.dirtyRunnerId).toBeUndefined();
  const saved = await f.objects.get(stoppedView.lastSnapshot!.key);
  expect(createHash("sha256").update(await saved!.bytes()).digest("hex")).toBe(stoppedView.lastSnapshot!.sha256);
  // Back on the same runner, whose disk already is that snapshot: nothing is copied.
  await service.start("a");
  expect(fake.imports).toEqual([]);
  await service.stop(lease.computerId);
  // r1 has no room: the snapshot is streamed onto r2's own disk before booting there.
  fake.full.add("r1");
  const moved = await service.acquire("a", holder);
  expect(fake.imports).toEqual(["r2"]);
  expect(Buffer.from(await moved.readFile("note")).toString()).toBe("kept");
  expect(await stored(f, lease.computerId)).toMatchObject({ runnerId: "r2", bootKind: "warm" });
  await moved.release();
  await expect(readdir(join(apiDir, "computers", lease.computerId))).rejects.toThrow();
});

it("boots a disk with unsaved changes only on the runner that holds it", async () => {
  const f = cluster();
  await f.bot("a");
  const { fake, start } = await remoteHost(f);
  const service = await start();
  const lease = await service.acquire("a", holder);
  await lease.writeFile("note", "unsaved");
  await lease.release();
  await service.stop(lease.computerId, { snapshot: false });
  expect(await stored(f, lease.computerId)).toMatchObject({ state: "stopped", dirtyLocal: true, dirtyRunnerId: "r1", runnerId: "r1" });
  fake.unreachable.add("r1");
  await expect(service.start("a")).rejects.toMatchObject({ code: "not_running", message: expect.stringContaining("r1") });
  expect(await stored(f, lease.computerId)).toMatchObject({ state: "stopped", dirtyRunnerId: "r1" });
  expect(fake.running.size).toBe(0);
  fake.unreachable.delete("r1");
  const again = await service.acquire("a", holder);
  expect(Buffer.from(await again.readFile("note")).toString()).toBe("unsaved");
  expect(fake.imports).toEqual([]);
  await again.release();
});

it("keeps computers whose runner is unreachable at startup, and takes them back once it answers", async () => {
  const f = cluster();
  await f.bot("a");
  await f.bot("b");
  const { fake, start } = await remoteHost(f);
  const first = await start();
  const a = await first.acquire("a", holder);
  await a.writeFile("note", "alive");
  await a.release();
  const b = await first.acquire("b", holder);
  await b.release();
  expect(fake.running.get(b.computerId)?.runner).toBe("r1");
  // The process ends without stopping its guests (a rollout); its runner is unreachable when the next one starts.
  await apps.pop()!.close();
  expect(fake.running.size).toBe(2);
  fake.unreachable.add("r1");
  f.advance(31_000);
  const second = await start();
  expect((await second.getForBot("a"))?.state).toBe("idle");
  await expect(second.acquire("a", holder)).rejects.toMatchObject({ code: "not_running" });
  await second.tick();
  expect((await second.getForBot("a"))?.state).toBe("idle");
  fake.unreachable.delete("r1");
  // b's guest ended on the runner meanwhile; the runner says so once it answers.
  await fake.running.get(b.computerId)!.guest.kill();
  await second.tick();
  const lease = await second.acquire("a", holder);
  expect(Buffer.from(await lease.readFile("note")).toString()).toBe("alive");
  expect(fake.mock.boots).toBe(2);
  expect(await stored(f, b.computerId)).toMatchObject({ state: "stopped", dirtyLocal: true, dirtyRunnerId: "r1" });
  await lease.release();
});

it("keeps a computer whose runner never answers pinned to it until the runner answers or a cold boot gives it up", async () => {
  const f = cluster();
  await f.bot("a");
  const { fake, start } = await remoteHost(f);
  const first = await start();
  const lease = await first.acquire("a", holder);
  await lease.writeFile("note", "unsaved");
  await lease.release();
  await apps.pop()!.close();
  fake.unreachable.add("r1");
  f.advance(31_000);
  const second = await start();
  // Long past any watchdog: still nothing says the guest is gone, so the record is not given up.
  for (let i = 0; i < 4; i++) {
    f.advance(60_000);
    await second.tick();
  }
  expect(await stored(f, lease.computerId)).toMatchObject({ state: "idle", hostId: "one", runnerId: "r1" });
  await expect(second.acquire("a", holder)).rejects.toMatchObject({ code: "not_running", message: expect.stringContaining("cold") });
  expect(fake.running.get(lease.computerId)?.runner).toBe("r1");
  // An explicit cold boot gives up that disk and starts over on a runner that answers.
  const fresh = await second.restart!(lease.computerId, { cold: true });
  expect(fresh).toMatchObject({ state: "idle", bootKind: "cold" });
  expect(await stored(f, lease.computerId)).toMatchObject({ runnerId: "r2" });
});

it("records a computer whose runner comes back without its guest as stopped, with its disk pinned to that runner", async () => {
  const f = cluster();
  await f.bot("a");
  const { fake, start } = await remoteHost(f);
  const first = await start();
  const lease = await first.acquire("a", holder);
  await lease.release();
  await apps.pop()!.close();
  fake.unreachable.add("r1");
  f.advance(31_000);
  const second = await start();
  f.advance(120_000);
  await second.tick();
  expect((await second.getForBot("a"))?.state).toBe("idle");
  // The runner's watchdog ended the guest while it was unreachable; once it answers it says so.
  await fake.running.get(lease.computerId)!.guest.kill();
  fake.unreachable.delete("r1");
  await second.tick();
  expect(await stored(f, lease.computerId)).toMatchObject({ state: "stopped", dirtyLocal: true, dirtyRunnerId: "r1" });
});

it("boots, reattaches and renews remote guests as this process's own session", async () => {
  const f = cluster();
  await f.bot("a");
  const { fake, start } = await remoteHost(f);
  const first = await start();
  await first.start("a");
  const [booted] = fake.owners;
  expect(booted).toMatch(/^host/);
  expect(fake.renewals).toContain(booted);
  expect(fake.renewals.every(session => session === booted)).toBe(true);
  await apps.pop()!.close();
  f.advance(31_000);
  fake.renewals.length = 0;
  const second = await start();
  await second.tick();
  const attached = fake.owners.at(-1);
  expect(attached).toMatch(/^host/);
  expect(attached).not.toBe(booted);
  expect(fake.running.values().next().value?.owner).toBe(attached);
  expect(fake.renewals.length).toBeGreaterThan(0);
  expect(fake.renewals.every(session => session === attached)).toBe(true);
  // The takeover claimed the guest only from the session the record named as its owner.
  expect(fake.expectedOwners.at(-1)).toBe(booted);
  expect(await stored(f, computerIdForBot("a"))).toMatchObject({ ownerSession: attached });
  expect((await second.getForBot("a")) as Record<string, unknown>).not.toHaveProperty("ownerSession");
});

it("boots local guests as this process's session, the one its watchdog renewals name", async () => {
  const f = cluster();
  await f.bot("a");
  const dataDir = await mkdtemp(join(tmpdir(), "botyard-coordinator-"));
  dirs.push(dataDir);
  const mock = new MockProvider();
  const boots: { ownerSession?: string; computerId?: string }[] = [];
  const renewals: (string | undefined)[] = [];
  const provider: ComputerProvider = {
    name: "mock",
    boot: (spec, disk, signal, options = {}) => { boots.push(options); return mock.boot(spec, disk, signal); },
    renewHostLease: (_ms, ownerSession) => { renewals.push(ownerSession); },
  };
  const server = await createTestApp({ modules: [coordinatorModule(provider)], docs: f.docs, objects: f.objects, now: f.now,
    config: { dataDir, hostId: "one", env: { BOTYARD_COMPUTERS: "mock" } } });
  apps.push(server);
  await server.ctx.services.coordinator!.start("a");
  expect(boots).toHaveLength(1);
  expect(boots[0]).toMatchObject({ computerId: computerIdForBot("a"), ownerSession: expect.stringMatching(/^host/) });
  expect(renewals.length).toBeGreaterThan(0);
  expect(renewals.every(session => session === boots[0]!.ownerSession)).toBe(true);
});

it("restores the snapshot again when the runner restarted on an empty volume, and refuses to boot over unsaved changes it lost", async () => {
  const f = cluster();
  await f.bot("a");
  const { fake, start } = await remoteHost(f);
  const service = await start();
  const lease = await service.acquire("a", holder);
  await lease.writeFile("note", "saved");
  await lease.release();
  const saved = await service.stop(lease.computerId);
  // The runner's disk carries the stamp of the snapshot it was just saved to: a restart there copies nothing.
  await service.start("a");
  expect(fake.imports).toEqual([]);
  await service.stop(lease.computerId);
  // Same runner name, empty volume: the snapshot is streamed back rather than a blank disk booted.
  await fake.wipe("r1");
  const back = await service.acquire("a", holder);
  expect(fake.imports).toEqual(["r1"]);
  expect(Buffer.from(await back.readFile("note")).toString()).toBe("saved");
  expect(await stored(f, lease.computerId)).toMatchObject({ runnerId: "r1", bootKind: "warm" });
  // A disk whose stamp names another snapshot is not taken for this one.
  await back.release();
  await service.stop(lease.computerId);
  fake.stamps.set(`r1/${lease.computerId}`, { sha256: "0".repeat(64) });
  await service.start("a");
  expect(fake.imports).toEqual(["r1", "r1"]);
  // Unsaved changes on a runner that has since lost its volume: the boot is refused, the snapshot kept.
  const dirty = await service.acquire("a", holder);
  await dirty.writeFile("note", "unsaved");
  await dirty.release();
  await service.stop(lease.computerId, { snapshot: false });
  const before = await stored(f, lease.computerId);
  expect(before).toMatchObject({ state: "stopped", dirtyLocal: true, dirtyRunnerId: "r1" });
  await fake.wipe("r1");
  await expect(service.start("a")).rejects.toMatchObject({ code: "not_running", message: expect.stringContaining("no longer has") });
  expect(await stored(f, lease.computerId)).toMatchObject({ state: "stopped", dirtyLocal: true, dirtyRunnerId: "r1", lastSnapshot: before.lastSnapshot });
  expect(fake.running.size).toBe(0);
  expect(fake.imports).toEqual(["r1", "r1"]);
  expect(saved.lastSnapshot).toBeDefined();
});

it("refuses to fall back to the snapshot over unsaved changes whose runner is not known", async () => {
  const f = cluster();
  await f.bot("a");
  const { fake, start } = await remoteHost(f);
  const service = await start();
  const lease = await service.acquire("a", holder);
  await lease.release();
  await service.stop(lease.computerId);
  // A record from before runners were tracked: changes newer than the snapshot, on no named runner.
  const doc = (await f.docs.get<Record<string, unknown>>(keys.workspace, keys.computer(lease.computerId)))!;
  const { dirtyRunnerId: _r, runnerId: _n, runnerSnapshotKey: _k, ...legacy } = doc.data;
  await f.docs.put(keys.workspace, keys.computer(lease.computerId), { ...legacy, dirtyLocal: true, dirtyHostId: "one" }, { condition: { version: doc.version } });
  await expect(service.start("a")).rejects.toMatchObject({
    code: "not_running", message: "This computer has unsaved local disk changes from an unknown runner. Use an explicit cold boot to discard them or restore from a backup.",
  });
  expect(await stored(f, lease.computerId)).toMatchObject({ state: "stopped", dirtyLocal: true });
  expect(fake.running.size).toBe(0);
  expect(fake.imports).toEqual([]);
  expect(await service.start("a", { cold: true })).toMatchObject({ bootKind: "cold" });
});

it("forwards the image checksum of snapshots saved before stored checksums were kept", async () => {
  const f = cluster();
  await f.bot("a");
  const { fake, start } = await remoteHost(f);
  const id = computerIdForBot("a");
  const image = Buffer.from(JSON.stringify([["note", Buffer.from("legacy").toString("base64")]]));
  const imageSha = createHash("sha256").update(image).digest("hex");
  const key = `computers/${id}/disk-legacy.img`;
  const object = await f.objects.put(key, zstdCompressSync(image), { metadata: { encoding: "zstd", sha256: imageSha } });
  const at = f.now();
  await f.docs.put(keys.workspace, keys.computer(id), {
    id, botId: "a", name: "a-01", state: "stopped", provider: "mock", distro: "alpine", memoryMiB: 256, leases: [],
    createdAt: at, updatedAt: at, lastSnapshot: { key, bytes: image.length, storedBytes: object.size, at },
  } satisfies Computer);
  const service = await start();
  await service.start("a");
  expect(fake.importChecksums).toEqual([{ sha256: imageSha, checksumOf: "image" }]);
  // Snapshots with a stored checksum name it as such.
  await service.stop(id);
  await fake.wipe("r1");
  await service.start("a");
  const current = (await service.get(id))!.lastSnapshot!;
  expect(fake.importChecksums.at(-1)).toEqual({ sha256: current.sha256, checksumOf: "stored" });
});

it("refuses a dirty computer's disk when the runner's volume is an older copy of it", async () => {
  const f = cluster();
  await f.bot("a");
  const { fake, start } = await remoteHost(f);
  const service = await start();
  const first = await service.acquire("a", holder);
  await first.writeFile("note", "saved");
  await first.release();
  const saved = (await service.stop(first.computerId)).lastSnapshot!;
  const id = first.computerId;
  const lease = await service.acquire("a", holder);
  await lease.writeFile("note", "unsaved");
  await lease.release();
  await service.stop(id, { snapshot: false });
  const record = await stored(f, id);
  const newest = fake.stamps.get(`r1/${id}`)!;
  // The record names the run whose changes the runner's disk holds, the same one the runner stamped it with.
  expect(newest).toEqual({ dirty: true, generation: expect.any(String) });
  expect(record).toMatchObject({ dirtyLocal: true, dirtyRunnerId: "r1", dirtyGeneration: newest.generation });
  expect(await service.get(id) as Record<string, unknown>).not.toHaveProperty("dirtyGeneration");
  // The volume restored from a backup taken when the disk was that clean snapshot.
  fake.stamps.set(`r1/${id}`, { key: saved.key, sha256: saved.sha256! });
  await expect(service.start("a")).rejects.toMatchObject({ code: "not_running", message: expect.stringContaining("older copy") });
  // Or from one taken during an earlier run.
  fake.stamps.set(`r1/${id}`, { dirty: true, generation: "an-earlier-run" });
  await expect(service.start("a")).rejects.toMatchObject({ code: "not_running", message: expect.stringContaining("older copy") });
  expect(fake.running.size).toBe(0);
  expect(fake.imports).toEqual([]);
  expect(await stored(f, id)).toMatchObject({ state: "stopped", dirtyGeneration: newest.generation, lastSnapshot: record.lastSnapshot });
  // Changes recorded before boots were stamped have no generation to match, but a clean snapshot's stamp surely lacks them.
  const doc = (await f.docs.get<Record<string, unknown>>(keys.workspace, keys.computer(id)))!;
  const { dirtyGeneration: _g, ...legacy } = doc.data;
  await f.docs.put(keys.workspace, keys.computer(id), legacy, { condition: { version: doc.version } });
  fake.stamps.set(`r1/${id}`, { key: saved.key, sha256: saved.sha256! });
  await expect(service.start("a")).rejects.toMatchObject({ code: "not_running", message: expect.stringContaining("older copy") });
  // The disk that does hold the changes boots.
  await f.docs.put(keys.workspace, keys.computer(id), doc.data);
  fake.stamps.set(`r1/${id}`, newest);
  const back = await service.acquire("a", holder);
  expect(Buffer.from(await back.readFile("note")).toString()).toBe("unsaved");
  expect(fake.imports).toEqual([]);
  await back.release();
});

it("keeps a dirty disk bootable after a boot that failed before the runner stamped it", async () => {
  const f = cluster();
  await f.bot("a");
  const { fake, start } = await remoteHost(f);
  const service = await start();
  const lease = await service.acquire("a", holder);
  await lease.writeFile("note", "unsaved");
  await lease.release();
  await service.stop(lease.computerId, { snapshot: false });
  const { generation } = fake.stamps.get(`r1/${lease.computerId}`)!;
  fake.failBoots = 1;
  await expect(service.start("a")).rejects.toMatchObject({ code: "boot_failed" });
  const failed = await stored(f, lease.computerId);
  expect(failed.dirtyGeneration).not.toBe(generation);
  expect(failed).toMatchObject({ state: "failed", dirtyLocal: true, priorDirtyGeneration: generation });
  const back = await service.acquire("a", holder);
  expect(Buffer.from(await back.readFile("note")).toString()).toBe("unsaved");
  const booted = await stored(f, lease.computerId);
  expect(booted.priorDirtyGeneration).toBeUndefined();
  expect(booted.dirtyGeneration).toBe(fake.stamps.get(`r1/${lease.computerId}`)!.generation);
  await back.release();
});

it("restores the snapshot over a runner disk cut short even when its stamp still names that snapshot", async () => {
  const f = cluster();
  await f.bot("a");
  const { fake, start } = await remoteHost(f);
  const service = await start();
  const lease = await service.acquire("a", holder);
  await lease.writeFile("note", "whole");
  await lease.release();
  const saved = (await service.stop(lease.computerId)).lastSnapshot!;
  const disk = fake.disk("r1", lease.computerId);
  const image = await readFile(disk);
  expect(image.length).toBe(saved.bytes);
  expect(fake.stamps.get(`r1/${lease.computerId}`)).toMatchObject({ sha256: saved.sha256 });
  await writeFile(disk, image.subarray(0, image.length - 5));
  const back = await service.acquire("a", holder);
  expect(fake.imports).toEqual(["r1"]);
  expect(Buffer.from(await back.readFile("note")).toString()).toBe("whole");
  await back.release();
});

it("names the guest's incarnation and owner session when saving a running computer's disk", async () => {
  const f = cluster();
  await f.bot("a");
  const { fake, start } = await remoteHost(f);
  const service = await start();
  const lease = await service.acquire("a", holder);
  await lease.writeFile("note", "live");
  await service.snapshot(lease.computerId);
  const record = await stored(f, lease.computerId);
  expect(fake.exports).toEqual([{ live: true, incarnation: record.dirtyGeneration, ownerSession: record.ownerSession }]);
  expect(record.ownerSession).toMatch(/^host/);
  await lease.release();
  await service.stop(lease.computerId);
  // A powered-off disk has no run to name.
  expect(fake.exports.at(-1)).toEqual({});
});

/** A runner reached over HTTP, as far as the remote provider's boot, kill and export requests go. */
function wireRunner() {
  const requests: { path: string; body: Record<string, unknown>; headers: Headers }[] = [];
  let running: string | undefined;
  let failNextBoot = false;
  const kills: { body: Record<string, unknown>; deliver: () => void }[] = [];
  const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    const headers = new Headers(init?.headers);
    requests.push({ path, body, headers });
    if (path === "/healthz/live" || path === "/healthz/ready") return answer(200, { ok: true, hostId: "r1", runningCount: 0 });
    if (path.endsWith("/boot")) {
      // The runner goes on booting what it was asked for, whether or not the answer reaches the caller.
      running = body.incarnation as string;
      if (failNextBoot) { failNextBoot = false; return answer(502, { error: { code: "bad_gateway", message: "The proxy dropped the answer." } }); }
      return answer(200, { hostId: "r1", incarnation: body.incarnation });
    }
    if (path.endsWith("/kill")) {
      // Delivered late, after the caller has retried.
      return new Promise<Response>(resolve => kills.push({ body, deliver: () => {
        if (body.incarnation !== running) { resolve(answer(409, { error: { code: "stale_incarnation", message: "Guest incarnation does not match." } })); return; }
        running = undefined;
        resolve(answer(200, { ok: true }));
      } }));
    }
    if (path.endsWith("/snapshot/export")) {
      return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "x-botyard-bytes": "3", "x-botyard-encoding": "zstd" } });
    }
    return answer(404, { error: { code: "not_found", message: "No such route." } });
  }) as typeof globalThis.fetch;
  const provider = new RemoteComputerProvider({ allowInsecureHttp: true, urls: ["http://runner.test"], token: "t", fetch, exitPollMs: 3_600_000 });
  return { provider, requests, kills, running: () => running, failNextBoot: () => { failNextBoot = true; } };
}

it("ends an abandoned remote boot by its own incarnation, never a retry that followed it", async () => {
  const runner = wireRunner();
  const spec = ComputerSpec.parse({});
  const options = { computerId: "cmp_a", hostId: "r1", ownerSession: "host_one" };
  runner.failNextBoot();
  await expect(runner.provider.boot(spec, "disk", new AbortController().signal, options)).rejects.toThrow();
  const abandoned = runner.requests.find(r => r.path.endsWith("/boot"))!.body.incarnation as string;
  expect(abandoned).toMatch(/^[0-9a-f-]{36}$/);
  expect(runner.kills.map(k => k.body)).toEqual([{ incarnation: abandoned, ownerSession: "host_one" }]);
  // The same process retries before the cleanup reaches the runner.
  const retry = await runner.provider.boot(spec, "disk", new AbortController().signal, { ...options, incarnation: "retry-incarnation" });
  expect(retry.incarnation).toBe("retry-incarnation");
  expect(runner.requests.filter(r => r.path.endsWith("/boot")).at(-1)!.body).toMatchObject({ incarnation: "retry-incarnation", ownerSession: "host_one" });
  runner.kills[0]!.deliver();
  await vi.waitFor(() => expect(runner.requests.filter(r => r.path.endsWith("/kill"))).toHaveLength(1));
  await new Promise(resolve => setImmediate(resolve));
  expect(runner.running()).toBe("retry-incarnation");
  expect(runner.kills).toHaveLength(1);
});

it("sends the guest's incarnation and owner session with a live export", async () => {
  const runner = wireRunner();
  const exported = await runner.provider.exportSnapshot("cmp_a", "r1", { live: true, incarnation: "inc-1", ownerSession: "host_one" });
  await exported.close?.();
  const request = runner.requests.find(r => r.path.endsWith("/snapshot/export"))!;
  expect(request.body).toEqual({ live: true, incarnation: "inc-1", ownerSession: "host_one" });
  expect(request.headers.get("x-botyard-incarnation")).toBe("inc-1");
  expect(request.headers.get("x-botyard-owner-session")).toBe("host_one");
});

it("keeps a stopped disk warm-bootable when snapshot upload fails after the runner finishes streaming", async () => {
  const f = cluster();
  await f.bot("a");
  const { fake, start } = await remoteHost(f);
  const service = await start();
  const lease = await service.acquire("a", holder);
  await lease.writeFile("note", "intact-after-failed-put");
  await lease.release();

  // Fail object-store put AFTER consuming the stream (so the runner hits EOF and writes the stamp).
  const realPut = f.objects.put.bind(f.objects);
  let failOnce = true;
  f.objects.put = async (key, body, opts) => {
    if (failOnce) {
      failOnce = false;
      if (body instanceof ReadableStream) {
        const reader = body.getReader();
        while (!(await reader.read()).done) { /* drain stream to EOF */ }
      }
      throw new Error("Simulated object-store commit failure");
    }
    return realPut(key, body, opts);
  };

  await expect(service.stop(lease.computerId)).rejects.toThrow("The computer powered off but its snapshot failed.");
  const afterFail = await stored(f, lease.computerId);
  expect(afterFail).toMatchObject({ state: "failed", dirtyLocal: true, dirtyRunnerId: "r1" });
  const stampAfterFail = fake.stamps.get(`r1/${lease.computerId}`);
  expect(stampAfterFail).toMatchObject({ dirty: true, generation: afterFail.dirtyGeneration, sha256: expect.any(String) });

  // Warm boot must still accept the intact disk instead of rejecting it as an older copy.
  const back = await service.acquire("a", holder);
  expect(Buffer.from(await back.readFile("note")).toString()).toBe("intact-after-failed-put");
  expect(fake.imports).toEqual([]);
  await back.release();
});

it("clears priorDirtyGeneration and pins confirmed incarnation on reattach after a mid-boot coordinator crash", async () => {
  const f = cluster();
  await f.bot("a");
  const { fake, start } = await remoteHost(f);
  const first = await start();
  const lease = await first.acquire("a", holder);
  await lease.writeFile("note", "gen1-data");
  await lease.release();
  await first.stop(lease.computerId, { snapshot: false });
  const id = lease.computerId;
  const gen1 = fake.stamps.get(`r1/${id}`)!.generation!;

  // Boot gen2, then simulate the coordinator crashing AFTER the runner started gen2
  // but BEFORE the coordinator saved the ready state (so priorDirtyGeneration still holds gen1).
  const gen2Lease = await first.acquire("a", holder);
  await gen2Lease.writeFile("note", "gen2-data");
  await gen2Lease.release();
  const live = fake.running.get(id)!;
  const gen2 = live.guest.incarnation!;
  expect(gen2).not.toBe(gen1);

  const doc = (await f.docs.get<Record<string, unknown>>(keys.workspace, keys.computer(id)))!;
  await f.docs.put(
    keys.workspace,
    keys.computer(id),
    { ...doc.data, state: "booting", dirtyGeneration: "stale-record-gen", priorDirtyGeneration: gen1 },
    { condition: { version: doc.version } },
  );

  await apps.pop()!.close();
  f.advance(31_000);

  // Coordinator #2 starts and reattaches via takeBack: must clear priorDirtyGeneration and pin gen2.
  const second = await start();
  const reattached = await stored(f, id);
  expect(reattached.dirtyGeneration).toBe(gen2);
  expect(reattached.priorDirtyGeneration).toBeUndefined();

  // Guest stops without snapshot, then volume is rolled back to gen1: warm boot MUST refuse it!
  await second.stop(id, { snapshot: false });
  fake.stamps.set(`r1/${id}`, { dirty: true, generation: gen1 });
  await expect(second.start("a")).rejects.toMatchObject({ code: "not_running", message: expect.stringContaining("older copy") });
  expect(fake.running.size).toBe(0);
});

it("immediately renews watchdog on takeBack and extends detach grace on remote shutdown", async () => {
  const f = cluster();
  await f.bot("a");
  const dataDir = await mkdtemp(join(tmpdir(), "botyard-coordinator-"));
  dirs.push(dataDir);
  const fake = new FakeRunners(join(dataDir, "runners"), ["r1", "r2"]);
  const apiDir = join(dataDir, "api");
  const startWithEnv = async (env: Record<string, string | undefined>) => {
    const server = await createTestApp({
      modules: [coordinatorModule(fake)],
      docs: f.docs,
      objects: f.objects,
      now: f.now,
      config: { dataDir: apiDir, hostId: "one", env: { BOTYARD_COMPUTERS: "mock", ...env } },
    });
    apps.push(server);
    return server;
  };

  const firstApp = await startWithEnv({ BOTYARD_API_DETACH_GRACE_MS: "240000" });
  const first = firstApp.ctx.services.coordinator!;
  await first.start("a");
  const firstOwner = fake.owners[0]!;
  fake.renewalCalls.length = 0;

  // Remote shutdown grants the configured detach grace window before detaching locally.
  await apps.pop()!.close();
  expect(fake.renewalCalls).toContainEqual({ ms: 240_000, ownerSession: firstOwner });

  // Second coordinator reattaches via takeBack and immediately renews the watchdog (no tick needed).
  f.advance(31_000);
  fake.renewalCalls.length = 0;
  await startWithEnv({});
  const secondOwner = fake.owners.at(-1)!;
  expect(secondOwner).not.toBe(firstOwner);
  expect(fake.renewalCalls).toContainEqual({ ms: 30_000, ownerSession: secondOwner });

  // Default detach grace window (300_000 ms) when env vars are unset.
  fake.renewalCalls.length = 0;
  await apps.pop()!.close();
  expect(fake.renewalCalls).toContainEqual({ ms: 300_000, ownerSession: secondOwner });
});

it("caps local computer shutdown deadline to the remaining budget", async () => {
  const f = cluster();
  await f.bot("a");
  const dataDir = await mkdtemp(join(tmpdir(), "botyard-coordinator-"));
  dirs.push(dataDir);
  const mock = new MockProvider();
  let killed = 0;
  const provider: ComputerProvider = {
    name: "mock",
    async boot(spec, disk, signal) {
      const guest = await mock.boot(spec, disk, signal);
      return {
        ...guest,
        // Never resolves on its own, simulating a hung guest poweroff/snapshot.
        stop: () => new Promise<void>(() => {}),
        kill: async () => { killed++; await guest.kill(); },
      };
    },
  };
  const server = await createTestApp({
    modules: [coordinatorModule(provider)],
    docs: f.docs,
    objects: f.objects,
    now: f.now,
    config: { dataDir, hostId: "one", env: { BOTYARD_COMPUTERS: "mock" } },
  });
  apps.push(server);
  await server.ctx.services.coordinator!.start("a");

  const started = Date.now();
  // With budgetMs = 6_500, halt gets 6_500 - 1_625 (kill) - 1_625 (unregister) = 3_250 ms.
  await expect(server.ctx.services.coordinator!.shutdown(6_500)).rejects.toThrow("Computer shutdown timed out.");
  const elapsed = Date.now() - started;
  expect(elapsed).toBeGreaterThanOrEqual(2_500);
  expect(elapsed).toBeLessThan(6_500);
  expect(killed).toBe(1);
  expect((await f.docs.get<{ session: string }>(keys.workspace, "host#one"))?.data.session).toBe("");
}, 15_000);

it("fits halt, fallback kill, and host unregister inside a tight shutdown(1_200) budget", async () => {
  const f = cluster();
  await f.bot("a");
  const dataDir = await mkdtemp(join(tmpdir(), "botyard-coordinator-"));
  dirs.push(dataDir);
  const mock = new MockProvider();
  let killed = 0;
  const provider: ComputerProvider = {
    name: "mock",
    async boot(spec, disk, signal) {
      const guest = await mock.boot(spec, disk, signal);
      return {
        ...guest,
        stop: () => new Promise<void>(() => {}),
        kill: async () => { killed++; await guest.kill(); },
      };
    },
  };
  const server = await createTestApp({
    modules: [coordinatorModule(provider)],
    docs: f.docs,
    objects: f.objects,
    now: f.now,
    config: { dataDir, hostId: "one", env: { BOTYARD_COMPUTERS: "mock" } },
  });
  apps.push(server);
  await server.ctx.services.coordinator!.start("a");
  expect(await f.docs.get(keys.workspace, "host#one")).not.toBeNull();

  const started = Date.now();
  await expect(server.ctx.services.coordinator!.shutdown(1_200)).rejects.toThrow("Computer shutdown timed out.");
  const elapsed = Date.now() - started;
  expect(killed).toBe(1);
  expect((await f.docs.get<{ session: string }>(keys.workspace, "host#one"))?.data.session).toBe("");
  expect(elapsed).toBeLessThan(1_500);
}, 10_000);

it("keeps the guest handle when both stop() and fallback kill() fail so a retry stop succeeds", async () => {
  const f = cluster();
  await f.bot("a");
  const dataDir = await mkdtemp(join(tmpdir(), "botyard-coordinator-"));
  dirs.push(dataDir);
  const mock = new MockProvider();
  let stopCalls = 0;
  let killCalls = 0;
  const provider: ComputerProvider = {
    name: "mock",
    async boot(spec, disk, signal) {
      const guest = await mock.boot(spec, disk, signal);
      return {
        ...guest,
        stop: async () => {
          stopCalls++;
          if (stopCalls === 1) throw new Error("Transient runner stop error.");
          await guest.stop();
        },
        kill: async () => {
          killCalls++;
          if (killCalls === 1) throw new Error("Transient runner kill error.");
          await guest.kill();
        },
      };
    },
  };
  const server = await createTestApp({
    modules: [coordinatorModule(provider)],
    docs: f.docs,
    objects: f.objects,
    now: f.now,
    config: { dataDir, hostId: "one", env: { BOTYARD_COMPUTERS: "mock" } },
  });
  apps.push(server);
  const service = server.ctx.services.coordinator!;
  const started = await service.start("a");

  await expect(service.stop(started.id, { force: true, snapshot: false })).rejects.toThrow("Transient runner kill error.");
  expect(stopCalls).toBe(1);
  expect(killCalls).toBe(1);
  expect((await service.get(started.id))?.state).toBe("stopping");

  // Because the handle was not forgotten on double failure, retrying stop reaches the guest and finishes cleanly.
  const stopped = await service.stop(started.id, { force: true, snapshot: false });
  expect(stopped.state).toBe("stopped");
  expect(stopCalls).toBe(2);
  expect(killCalls).toBe(1);
});

it("parses detachGraceMs consistently, passes it into RemoteComputerProvider, and allows 0 to disable it", async () => {
  expect(parseDetachGraceMs({})).toBe(300_000);
  expect(parseDetachGraceMs({ BOTYARD_API_DETACH_GRACE_MS: "0", BOTYARD_RUNNER_DETACH_GRACE_MS: "240000" })).toBe(0);
  expect(parseDetachGraceMs({ BOTYARD_RUNNER_DETACH_GRACE_MS: "180000" })).toBe(180_000);
  expect(parseDetachGraceMs({ BOTYARD_API_DETACH_GRACE_MS: "1800000" })).toBe(1_800_000);
  expect(parseDetachGraceMs({ BOTYARD_API_DETACH_GRACE_MS: "   " })).toBe(300_000);
  expect(parseDetachGraceMs({ BOTYARD_API_DETACH_GRACE_MS: "   ", BOTYARD_RUNNER_DETACH_GRACE_MS: "180000" })).toBe(180_000);
  for (const bad of ["-1", "1800001", "1.5", "abc"]) {
    expect(() => parseDetachGraceMs({ BOTYARD_API_DETACH_GRACE_MS: bad })).toThrow("BOTYARD_API_DETACH_GRACE_MS");
    expect(() => parseDetachGraceMs({ BOTYARD_RUNNER_DETACH_GRACE_MS: bad })).toThrow("BOTYARD_RUNNER_DETACH_GRACE_MS");
  }

  const f = cluster();
  await f.bot("a");
  const dataDir = await mkdtemp(join(tmpdir(), "botyard-coordinator-"));
  dirs.push(dataDir);

  // BOTYARD_API_DETACH_GRACE_MS=0 disables the detach grace extension on remote shutdown.
  const fake = new FakeRunners(join(dataDir, "runners"), ["r1"]);
  const zeroApp = await createTestApp({
    modules: [coordinatorModule(fake)],
    docs: f.docs,
    objects: f.objects,
    now: f.now,
    config: { dataDir: join(dataDir, "api-zero"), hostId: "zero", env: { BOTYARD_COMPUTERS: "mock", BOTYARD_API_DETACH_GRACE_MS: "0" } },
  });
  apps.push(zeroApp);
  await zeroApp.ctx.services.coordinator!.start("a");
  fake.renewalCalls.length = 0;
  await apps.pop()!.close();
  expect(fake.renewalCalls).toEqual([]);

  // coordinatorModule() validates and forwards BOTYARD_API_DETACH_GRACE_MS into RemoteComputerProvider.
  await expect(createTestApp({
    modules: [coordinatorModule()],
    docs: f.docs,
    objects: f.objects,
    now: f.now,
    config: {
      dataDir: join(dataDir, "api-bad"),
      hostId: "bad",
      env: { BOTYARD_RUNNER_URLS: "http://runner.test", BOTYARD_RUNNER_TOKEN: "tok", BOTYARD_API_DETACH_GRACE_MS: "1800001" },
    },
  })).rejects.toThrow("BOTYARD_API_DETACH_GRACE_MS");

  const leaseRenewals: { remainingMs: number; ownerSession?: string }[] = [];
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === "/v1/guests") {
      return new Response(JSON.stringify({ hostId: "r1", items: [] }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.pathname === "/v1/lease/renew") {
      leaseRenewals.push(JSON.parse(String(init?.body)) as { remainingMs: number; ownerSession?: string });
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ error: { code: "not_found", message: "No such route." } }), { status: 404 });
  });
  try {
    const remoteApp = await createTestApp({
      modules: [coordinatorModule()],
      docs: f.docs,
      objects: f.objects,
      now: f.now,
      config: {
        dataDir: join(dataDir, "api-remote"),
        hostId: "remote-one",
        env: { BOTYARD_RUNNER_URLS: "http://runner.test", BOTYARD_RUNNER_TOKEN: "tok", BOTYARD_API_DETACH_GRACE_MS: "240000", BOTYARD_RUNNER_ALLOW_INSECURE_HTTP: "1" },
      },
    });
    apps.push(remoteApp);
    await remoteApp.ctx.services.coordinator!.tick();
    await vi.waitFor(() => expect(leaseRenewals.length).toBeGreaterThan(0), { timeout: 1000, interval: 5 });
    expect(leaseRenewals[0]).toMatchObject({ remainingMs: 240_000, ownerSession: expect.stringMatching(/^host/) });
    await apps.pop()!.close();
  } finally {
    fetchSpy.mockRestore();
  }
});

it("recovers from a wiped dirty runner volume via explicit discardDirty while refusing implicit restore", async () => {
  const f = cluster();
  await f.bot("a");
  await f.bot("b");
  const { fake, start } = await remoteHost(f);
  const service = await start();

  // Save a clean snapshot for bot "a".
  const first = await service.acquire("a", holder);
  await first.writeFile("note", "saved-snapshot");
  await first.release();
  const saved = await service.stop(first.computerId);
  const id = first.computerId;
  expect(saved.lastSnapshot).toBeDefined();

  // Write unsaved dirty changes without snapshotting, then wipe r1's volume.
  const dirty = await service.acquire("a", holder);
  await dirty.writeFile("note", "unsaved-changes");
  await dirty.release();
  await service.stop(id, { snapshot: false });
  await fake.wipe("r1");

  // Normal start refuses to silently lose unsaved changes.
  await expect(service.start("a")).rejects.toMatchObject({ code: "not_running", message: expect.stringContaining("no longer has") });
  expect(fake.running.size).toBe(0);

  // Explicit restart with discardDirty restores lastSnapshot cleanly without losing the snapshot.
  const recovered = await service.restart!(id, { discardDirty: true });
  expect(recovered).toMatchObject({ state: "idle", bootKind: "warm", dirtyLocal: false, lastSnapshot: saved.lastSnapshot });
  const afterRestart = await stored(f, id);
  expect(afterRestart.dirtyRunnerId).toBeUndefined();
  expect(afterRestart.dirtyHostId).toBeUndefined();
  const check1 = await service.acquire("a", holder);
  expect(Buffer.from(await check1.readFile("note")).toString()).toBe("saved-snapshot");
  await check1.writeFile("note", "more-unsaved");
  await check1.release();
  await service.stop(id, { snapshot: false });

  // When dirty runner r1 becomes unreachable, start("a", { discardDirty: true }) restores onto healthy r2.
  fake.unreachable.add("r1");
  await expect(service.start("a")).rejects.toMatchObject({ code: "not_running" });
  const startedOnR2 = await service.start("a", { discardDirty: true });
  expect(startedOnR2).toMatchObject({ state: "idle", bootKind: "warm", dirtyLocal: false, lastSnapshot: saved.lastSnapshot });
  expect((await stored(f, id)).runnerId).toBe("r2");
  const check2 = await service.acquire("a", holder);
  expect(Buffer.from(await check2.readFile("note")).toString()).toBe("saved-snapshot");
  await check2.release();

  // A computer with no saved snapshot rejects discardDirty clearly.
  await expect(service.start("b", { discardDirty: true })).rejects.toMatchObject({
    code: "not_running",
    message: "There is no saved snapshot to restore. Use a cold boot to start over from nothing.",
  });
});

it("resolves workerLauncher consistently for mock, local, and remote runner modes", async () => {
  const f = cluster();
  // Mock mode rejects any configured worker disk guard launcher (Landlock, custom, or Shirudo).
  await expect(createTestApp({
    modules: [coordinatorModule()],
    docs: f.docs,
    objects: f.objects,
    config: { env: { BOTYARD_COMPUTERS: "mock", BOTYARD_LANDLOCK_WORKER: "required" } },
  })).rejects.toThrow("requires the unkernel provider");
  await expect(createTestApp({
    modules: [coordinatorModule()],
    docs: f.docs,
    objects: f.objects,
    config: { env: { BOTYARD_COMPUTERS: "mock", BOTYARD_WORKER_LAUNCHER: "/usr/local/bin/custom-guard" } },
  })).rejects.toThrow("requires the unkernel provider");
});

it("keeps dirtyLocal intact when discardDirty fails transiently during snapshot restore", async () => {
  const f = cluster();
  await f.bot("a");
  const { service } = await f.host("one");
  const first = await service.acquire("a", holder);
  await first.writeFile("note", "saved-snapshot");
  await first.release();
  await service.stop(first.computerId);
  const id = first.computerId;

  // Write unsaved local changes without snapshotting so the local disk is dirty.
  const dirty = await service.acquire("a", holder);
  await dirty.writeFile("note", "unsaved-local");
  await dirty.release();
  await service.stop(id, { snapshot: false });
  expect(await stored(f, id)).toMatchObject({ state: "stopped", dirtyLocal: true, dirtyHostId: "one" });

  // Transient object-store failure during discardDirty must NOT clear dirtyLocal or dirtyHostId.
  const getSpy = vi.spyOn(f.objects, "get").mockRejectedValueOnce(new Error("Transient S3 outage."));
  try {
    await expect(service.start("a", { discardDirty: true })).rejects.toMatchObject({
      code: "boot_failed",
      message: expect.stringContaining("Transient S3 outage."),
    });
  } finally {
    getSpy.mockRestore();
  }
  expect(await stored(f, id)).toMatchObject({ state: "failed", dirtyLocal: true, dirtyHostId: "one" });

  // A subsequent normal start still preserves the dirty local disk rather than silently overwriting it.
  const kept = await service.acquire("a", holder);
  expect(Buffer.from(await kept.readFile("note")).toString()).toBe("unsaved-local");
  await kept.release();
  await service.stop(id, { snapshot: false });

  // Once object storage recovers, discardDirty restores the snapshot and clears dirtyLocal.
  const recovered = await service.start("a", { discardDirty: true });
  expect(recovered).toMatchObject({ state: "idle", dirtyLocal: false });
  const check = await service.acquire("a", holder);
  expect(Buffer.from(await check.readFile("note")).toString()).toBe("saved-snapshot");
  await check.release();
});

it("shares one bounded maxExecRequestMs deadline across restore+boot and exec on POST /api/computers/:id/exec", async () => {
  expect(maxExecRequestMs).toBe(1_080_000);
  const f = cluster();
  await f.bot("a");
  const dataDir = await mkdtemp(join(tmpdir(), "botyard-coordinator-"));
  dirs.push(dataDir);

  let wallNow = 1_800_000_000_000;
  const deadlineTimers: { fireAt: number; controller: AbortController }[] = [];
  const advanceWall = (ms: number) => {
    wallNow += ms;
    for (const entry of deadlineTimers) {
      if (!entry.controller.signal.aborted && wallNow >= entry.fireAt) {
        entry.controller.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
      }
    }
  };
  const dateNowSpy = vi.spyOn(Date, "now").mockImplementation(() => wallNow);
  const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
    const controller = new AbortController();
    deadlineTimers.push({ fireAt: wallNow + ms, controller });
    return controller.signal;
  });

  const mock = new MockProvider();
  let nextBootDelayWallMs = 0;
  let bootGate: Promise<void> | undefined;
  let onBootEntered: (() => void) | undefined;
  let onExec: ((command: string, options: { timeoutMs?: number; signal?: AbortSignal }) => Promise<{ stdout: string; stderr: string; exitCode: number | null; timedOut: boolean }>) | undefined;
  const provider: ComputerProvider = {
    name: "mock",
    async boot(spec, disk, signal) {
      onBootEntered?.();
      if (bootGate) await bootGate;
      if (nextBootDelayWallMs > 0) {
        advanceWall(nextBootDelayWallMs);
        nextBootDelayWallMs = 0;
      }
      const guest = await mock.boot(spec, disk, signal);
      return {
        ...guest,
        exec: (command, options) => onExec ? onExec(command, options) : guest.exec(command, options),
      };
    },
  };

  try {
    const server = await createTestApp({
      modules: [coordinatorModule(provider)],
      docs: f.docs,
      objects: f.objects,
      now: () => wallNow,
      config: { dataDir, hostId: "one", env: { BOTYARD_COMPUTERS: "mock" } },
    });
    apps.push(server);
    const service = server.ctx.services.coordinator!;

    // Seed a saved snapshot so subsequent exec requests restore from object storage and boot.
    const seed = await service.acquire("a", holder);
    await seed.writeFile("note", "from-snapshot");
    await seed.release();
    await service.stop(seed.computerId);
    const id = seed.computerId;
    // Remove local file so restore() actually reads the snapshot from object storage.
    await rm(join(dataDir, "computers", id, "mock-disk.json"), { force: true });

    const callExec = async (body: { command: string; timeoutMs?: number }) => {
      const res = await server.app.request(`/api/computers/${id}/exec`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: res.status, data: await res.json() };
    };

    // 1) Restore + boot takes 470s (~7m50s), followed by a full 600s (maxExecMs) command = 1070s < 1080s: completes cleanly.
    const realGet = f.objects.get.bind(f.objects);
    const getSpy = vi.spyOn(f.objects, "get").mockImplementation(async key => {
      advanceWall(300_000);
      return realGet(key);
    });
    nextBootDelayWallMs = 170_000;
    let seenTimeoutMs: number | undefined;
    onExec = async (_command, options) => {
      seenTimeoutMs = options.timeoutMs;
      expect(options.signal?.aborted).toBe(false);
      advanceWall(maxExecMs);
      expect(options.signal?.aborted).toBe(false);
      return { stdout: "completed\n", stderr: "", exitCode: 0, timedOut: false };
    };
    const ok = await callExec({ command: "echo ok", timeoutMs: maxExecMs });
    getSpy.mockRestore();
    expect(ok).toEqual({ status: 200, data: { stdout: "completed\n", stderr: "", exitCode: 0, timedOut: false } });
    expect(seenTimeoutMs).toBe(maxExecMs);
    expect((await service.get(id))?.leases).toEqual([]);

    // 2) Slow restore+boot eats 900s (15m): exec timeoutMs is clamped to remaining 180s, and exceeding maxExecRequestMs aborts cleanly with 504.
    await service.stop(id);
    nextBootDelayWallMs = 900_000;
    seenTimeoutMs = undefined;
    onExec = async (_command, options) => {
      seenTimeoutMs = options.timeoutMs;
      expect(options.signal?.aborted).toBe(false);
      advanceWall(180_000);
      expect(options.signal?.aborted).toBe(true);
      options.signal?.throwIfAborted();
      return { stdout: "", stderr: "", exitCode: 0, timedOut: false };
    };
    const timedOutExec = await callExec({ command: "sleep 600", timeoutMs: maxExecMs });
    expect(timedOutExec).toMatchObject({ status: 504, data: { error: { code: "request_timeout" } } });
    expect(seenTimeoutMs).toBe(180_000);
    await vi.waitFor(async () => {
      expect((await service.get(id))?.leases).toEqual([]);
    }, { timeout: 2000, interval: 5 });

    // 3) Boot itself exceeds maxExecRequestMs: acquire aborts cleanly with 504 and releases any late lease when boot finishes.
    await service.stop(id);
    let releaseBoot!: () => void;
    bootGate = new Promise<void>(resolve => { releaseBoot = resolve; });
    let bootStarted!: () => void;
    const entered = new Promise<void>(resolve => { bootStarted = resolve; });
    onBootEntered = bootStarted;
    onExec = undefined;

    const pendingReq = callExec({ command: "echo never", timeoutMs: 60_000 });
    await entered;
    advanceWall(maxExecRequestMs);
    const timedOutBoot = await pendingReq;
    expect(timedOutBoot).toMatchObject({ status: 504, data: { error: { code: "request_timeout" } } });

    // Once the slow boot eventually finishes, no lease leaks onto the computer.
    bootGate = undefined;
    onBootEntered = undefined;
    releaseBoot();
    await vi.waitFor(async () => {
      const state = await service.get(id);
      expect(state?.state).toBe("ready");
    }, { timeout: 2000, interval: 5 });
    expect((await service.get(id))?.leases).toEqual([]);

    // 4) If an in-flight snapshot holds the per-computer serial queue when exec hits maxExecRequestMs,
    //    the 504 response returns immediately without waiting on handle.release(), and release completes asynchronously once unblocked.
    let unblockPut!: () => void;
    const putGate = new Promise<void>(resolve => { unblockPut = resolve; });
    let putEntered!: () => void;
    const putStarted = new Promise<void>(resolve => { putEntered = resolve; });
    const realPut = f.objects.put.bind(f.objects);
    const putSpy = vi.spyOn(f.objects, "put").mockImplementation(async (key, body, opts) => {
      putEntered();
      await putGate;
      return realPut(key, body, opts);
    });
    let snapshotDone = false;
    let snapshotPromise: Promise<unknown> | undefined;
    onExec = async (_command, options) => {
      // Start a live snapshot while exec holds the lease so the per-computer queue is busy when exec times out.
      snapshotPromise = service.snapshot(id).finally(() => { snapshotDone = true; });
      await putStarted;
      advanceWall(maxExecRequestMs);
      expect(options.signal?.aborted).toBe(true);
      options.signal?.throwIfAborted();
      return { stdout: "", stderr: "", exitCode: 0, timedOut: false };
    };
    const timedOutBehindSnap = await callExec({ command: "sleep 600", timeoutMs: maxExecMs });
    expect(timedOutBehindSnap).toMatchObject({ status: 504, data: { error: { code: "request_timeout" } } });
    // Snapshot is STILL blocked when the 504 arrives!
    expect(snapshotDone).toBe(false);
    unblockPut();
    await snapshotPromise;
    putSpy.mockRestore();
    await vi.waitFor(async () => {
      expect((await service.get(id))?.leases).toEqual([]);
    }, { timeout: 2000, interval: 5 });

    // 5) If the per-computer serial queue is ALREADY blocked by a live snapshot BEFORE handle.exec() enters the guest,
    //    advancing past maxExecRequestMs aborts the queue wait immediately and returns HTTP 504 without waiting for the snapshot.
    let unblockPut2!: () => void;
    const putGate2 = new Promise<void>(resolve => { unblockPut2 = resolve; });
    let putEntered2!: () => void;
    const putStarted2 = new Promise<void>(resolve => { putEntered2 = resolve; });
    const putSpy2 = vi.spyOn(f.objects, "put").mockImplementation(async (key, body, opts) => {
      putEntered2();
      await putGate2;
      return realPut(key, body, opts);
    });
    let guestExecCalled = false;
    onExec = async () => {
      guestExecCalled = true;
      return { stdout: "should-not-run", stderr: "", exitCode: 0, timedOut: false };
    };
    let snap2Done = false;
    const snap2Promise = service.snapshot(id).finally(() => { snap2Done = true; });
    await putStarted2;
    const queuedExecPromise = callExec({ command: "echo queued", timeoutMs: maxExecMs });
    // Let POST /exec reach acquire() -> handle.exec() serial-queue wait, then expire maxExecRequestMs.
    await new Promise(resolve => setTimeout(resolve, 20));
    advanceWall(maxExecRequestMs);
    const timedOutQueued = await queuedExecPromise;
    expect(timedOutQueued).toMatchObject({ status: 504, data: { error: { code: "request_timeout" } } });
    expect(snap2Done).toBe(false);
    expect(guestExecCalled).toBe(false);
    unblockPut2();
    await snap2Promise;
    putSpy2.mockRestore();
    await vi.waitFor(async () => {
      expect((await service.get(id))?.leases).toEqual([]);
    }, { timeout: 2000, interval: 5 });

    // 6) With a lease ALREADY acquired, if a snapshot holds the serial queue before handle.exec() enters the guest,
    //    aborting the request signal rejects immediately from activity()'s first serial() wait without waiting on the snapshot.
    const handlePre = await service.acquire("a", { ...holder, ttlSeconds: 30 });
    let unblockPut3!: () => void;
    const putGate3 = new Promise<void>(resolve => { unblockPut3 = resolve; });
    let putEntered3!: () => void;
    const putStarted3 = new Promise<void>(resolve => { putEntered3 = resolve; });
    const putSpy3 = vi.spyOn(f.objects, "put").mockImplementation(async (key, body, opts) => {
      putEntered3();
      await putGate3;
      return realPut(key, body, opts);
    });
    let guestExecCalled3 = false;
    onExec = async () => {
      guestExecCalled3 = true;
      return { stdout: "should-not-run", stderr: "", exitCode: 0, timedOut: false };
    };
    let snap3Done = false;
    const snap3Promise = service.snapshot(id).finally(() => { snap3Done = true; });
    await putStarted3;
    const acPre = new AbortController();
    const preWaitExec = handlePre.exec("echo blocked-pre", { signal: acPre.signal });
    await new Promise(resolve => setTimeout(resolve, 10));
    acPre.abort(new Error("pre-wait-aborted"));
    await expect(preWaitExec).rejects.toThrow("pre-wait-aborted");
    expect(snap3Done).toBe(false);
    expect(guestExecCalled3).toBe(false);
    unblockPut3();
    await snap3Promise;
    putSpy3.mockRestore();
    await handlePre.release();

    // 7) With a lease ALREADY acquired that expires while guest I/O runs, if a snapshot holds the serial queue when
    //    activity() enters its post-exec idle-restart serial() wait, aborting the signal rejects immediately without waiting.
    const handlePost = await service.acquire("a", { ...holder, ttlSeconds: 5 });
    let unblockPut4!: () => void;
    const putGate4 = new Promise<void>(resolve => { unblockPut4 = resolve; });
    let putEntered4!: () => void;
    const putStarted4 = new Promise<void>(resolve => { putEntered4 = resolve; });
    const putSpy4 = vi.spyOn(f.objects, "put").mockImplementation(async (key, body, opts) => {
      putEntered4();
      await putGate4;
      return realPut(key, body, opts);
    });
    let snap4Done = false;
    let snap4Promise: Promise<unknown> | undefined;
    onExec = async () => {
      // Advance past handlePost's 5_000 ms lease TTL and block the serial queue with a snapshot before returning.
      advanceWall(10_000);
      snap4Promise = service.snapshot(id).finally(() => { snap4Done = true; });
      await putStarted4;
      return { stdout: "ran-before-post-wait", stderr: "", exitCode: 0, timedOut: false };
    };
    const acPost = new AbortController();
    const postWaitExec = handlePost.exec("echo blocked-post", { signal: acPost.signal });
    await putStarted4;
    await new Promise(resolve => setTimeout(resolve, 10));
    acPost.abort(new Error("post-wait-aborted"));
    await expect(postWaitExec).rejects.toThrow("post-wait-aborted");
    expect(snap4Done).toBe(false);
    unblockPut4();
    await snap4Promise;
    putSpy4.mockRestore();
    await handlePost.release();

    // 8) A timed-out exec queued behind an in-progress stop() must NEVER boot the VM after stop() finishes.
    onExec = undefined;
    // Dirty the disk so stop({ snapshot: true }) actually uploads a snapshot through f.objects.put.
    const dirtyBeforeStop = await service.acquire("a", holder);
    await dirtyBeforeStop.writeFile("dirty8", "1");
    await dirtyBeforeStop.release();
    let unblockPut5!: () => void;
    const putGate5 = new Promise<void>(resolve => { unblockPut5 = resolve; });
    let putEntered5!: () => void;
    const putStarted5 = new Promise<void>(resolve => { putEntered5 = resolve; });
    const putSpy5 = vi.spyOn(f.objects, "put").mockImplementation(async (key, body, opts) => {
      putEntered5();
      await putGate5;
      return realPut(key, body, opts);
    });
    const bootsBeforeStop = mock.boots;
    const stopPromise = service.stop(id, { snapshot: true });
    await putStarted5;
    const timedOutBehindStopPromise = callExec({ command: "echo never-boot", timeoutMs: 60_000 });
    await new Promise(resolve => setTimeout(resolve, 15));
    advanceWall(maxExecRequestMs);
    const timedOutBehindStop = await timedOutBehindStopPromise;
    expect(timedOutBehindStop).toMatchObject({ status: 504, data: { error: { code: "request_timeout" } } });
    unblockPut5();
    const stoppedState = await stopPromise;
    expect(stoppedState.state).toBe("stopped");
    putSpy5.mockRestore();
    // Drain any queued microtasks/serial turns and confirm the computer stayed stopped with zero boots.
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(mock.boots).toBe(bootsBeforeStop);
    expect(await service.get(id)).toMatchObject({ state: "stopped", leases: [] });

    // 9) When an aborted acquire() and a live acquire() coalesce behind stop(), canceling the first waiter
    //    rejects only the canceled waiter while the live coalesced waiter still boots the VM and acquires its lease.
    const dirtyBeforeCoalesce = await service.acquire("a", holder);
    await dirtyBeforeCoalesce.writeFile("dirty9", "1");
    await dirtyBeforeCoalesce.release();
    let unblockPut6!: () => void;
    const putGate6 = new Promise<void>(resolve => { unblockPut6 = resolve; });
    let putEntered6!: () => void;
    const putStarted6 = new Promise<void>(resolve => { putEntered6 = resolve; });
    const putSpy6 = vi.spyOn(f.objects, "put").mockImplementation(async (key, body, opts) => {
      putEntered6();
      await putGate6;
      return realPut(key, body, opts);
    });
    const bootsBeforeCoalesce = mock.boots;
    const stopPromise2 = service.stop(id, { snapshot: true });
    await putStarted6;
    const acAborted = new AbortController();
    const abortedAcquire = service.acquire("a", { ...holder, signal: acAborted.signal });
    const liveAcquire = service.acquire("a", holder);
    await new Promise(resolve => setTimeout(resolve, 10));
    acAborted.abort(new Error("coalesced-waiter-aborted"));
    await expect(abortedAcquire).rejects.toThrow("coalesced-waiter-aborted");
    unblockPut6();
    await stopPromise2;
    putSpy6.mockRestore();
    const liveHandle = await liveAcquire;
    expect(mock.boots).toBe(bootsBeforeCoalesce + 1);
    expect(await service.get(id)).toMatchObject({ state: "busy" });
    await liveHandle.release();

    // 10) If reading the record throws mid-drain across 3 coalesced waiters, both remaining waiters
    //     (2 and 3) reject promptly instead of hanging forever. Waiters normally go on from the record as
    //     the waiter before left it; waiter 1's write landing without an answer makes waiter 2 read it.
    const dirtyBeforeThree = await service.acquire("a", holder);
    await dirtyBeforeThree.writeFile("dirty10", "1");
    await dirtyBeforeThree.release();
    let unblockPut7!: () => void;
    const putGate7 = new Promise<void>(resolve => { unblockPut7 = resolve; });
    let putEntered7!: () => void;
    const putStarted7 = new Promise<void>(resolve => { putEntered7 = resolve; });
    const putSpy7 = vi.spyOn(f.objects, "put").mockImplementation(async (key, body, opts) => {
      putEntered7();
      await putGate7;
      return realPut(key, body, opts);
    });
    const snapBeforeThree = service.snapshot(id);
    await putStarted7;
    const acW2 = new AbortController();
    const acW3 = new AbortController();
    const w1 = service.acquire("a", { holder: "w1" });
    const w2 = service.acquire("a", { holder: "w2", signal: acW2.signal });
    const w3 = service.acquire("a", { holder: "w3", signal: acW3.signal });
    const realTransact = f.docs.transact.bind(f.docs);
    let lostAnswer = false;
    const transactSpy = vi.spyOn(f.docs, "transact").mockImplementation(async (pk, ops) => {
      await realTransact(pk, ops);
      const leased = ops.some(op => op.type === "put" && op.sk === `computer#${id}` && (op.data as { leases?: unknown[] }).leases?.length);
      if (leased && !lostAnswer) {
        lostAnswer = true;
        throw new Error("simulated-lost-answer");
      }
    });
    const realDocGet = f.docs.get.bind(f.docs);
    let computerReads = 0;
    const docGetSpy = vi.spyOn(f.docs, "get").mockImplementation(async (pk, sk) => {
      if (sk === `computer#${id}`) {
        computerReads++;
        // Snapshot finishes its own reads, then admission calls running() (1 read); fail on waiter 2's
        // read once waiter 1's lease is in the record.
        const current = await realDocGet(pk, sk);
        if (current && Array.isArray((current.data as { leases?: unknown[] }).leases) && (current.data as { leases: unknown[] }).leases.length >= 1) {
          throw new Error("simulated-store-read-failure");
        }
        return current;
      }
      return realDocGet(pk, sk);
    });
    unblockPut7();
    await snapBeforeThree;
    putSpy7.mockRestore();
    const settled = await Promise.allSettled([w1, w2, w3]);
    docGetSpy.mockRestore();
    transactSpy.mockRestore();
    expect(computerReads).toBeGreaterThan(0);
    expect(settled[0].status).toBe("rejected");
    expect((settled[0] as PromiseRejectedResult).reason).toMatchObject({ message: "simulated-lost-answer" });
    expect(settled[1].status).toBe("rejected");
    expect(settled[2].status).toBe("rejected");
    expect((settled[1] as PromiseRejectedResult).reason).toMatchObject({ message: "simulated-store-read-failure" });
    expect((settled[2] as PromiseRejectedResult).reason).toMatchObject({ message: "simulated-store-read-failure" });
  } finally {
    dateNowSpy.mockRestore();
    timeoutSpy.mockRestore();
  }
}, 15_000);

it("records the booted image and restarts a computer onto a newer one with its files kept", async () => {
  const f = cluster();
  await f.bot("a");
  const { service, mock } = await f.host("one");
  const lease = await service.acquire("a", holder);
  await lease.writeFile("/home/user/notes", "kept");
  expect(await service.get(lease.computerId)).toMatchObject({ image: "mock-alpine:1", updateAvailable: false });
  expect((await service.update!(lease.computerId)).outcome).toBe("current");
  mock.imageVersion = 2;
  expect(await service.get(lease.computerId)).toMatchObject({ image: "mock-alpine:1", updateAvailable: true });
  expect((await service.list())[0]?.updateAvailable).toBe(true);
  await expect(service.update!(lease.computerId)).rejects.toMatchObject({ code: "leased" });
  await lease.release();
  const before = (await service.events({ computerId: lease.computerId })).length;
  const result = await service.update!(lease.computerId);
  expect(result).toMatchObject({ outcome: "updated", computer: { state: "idle", image: "mock-alpine:2", updateAvailable: false } });
  expect(mock.boots).toBe(2);
  const history = (await service.events({ computerId: lease.computerId })).slice(0, -before).map(e => e.type).reverse();
  expect(history).toEqual(["updating", "stopping", "snapshot", "stopped", "booting", "booted", "idle", "updated"]);
  const after = await service.acquire("a", holder);
  expect(Buffer.from(await after.readFile("/home/user/notes")).toString()).toBe("kept");
  // The stored record never carries the per-response flag.
  expect((await f.docs.get<Computer>(keys.workspace, keys.computer(after.computerId)))?.data.updateAvailable).toBeUndefined();
  await after.release();
  await service.stop(after.computerId);
  mock.imageVersion = 3;
  expect(await service.update!(after.computerId)).toMatchObject({ outcome: "next-boot", computer: { state: "stopped" } });
});

it("updates idle computers on its sweep, one at a time, and leaves busy and large ones alone", async () => {
  const f = cluster();
  await f.bot("a");
  await f.bot("b");
  const { service, mock, dataDir } = await f.host("one", false, { store: new MemoryObjectStore({ now: f.now }), retentionMs: 7 * 86_400_000 });
  await service.setPolicy(CoordinatorPolicy.parse({ idleTimeoutSeconds: 3600 }));
  const busy = await service.acquire("a", holder);
  await service.start("b");
  mock.imageVersion = 2;
  await service.setPolicy(CoordinatorPolicy.parse({ idleTimeoutSeconds: 3600, autoUpdateIdle: false }));
  await service.tick();
  // Nothing is queued when the policy is off.
  expect((await service.getForBot("b"))?.image).toBe("mock-alpine:1");
  // Any real disk takes more than zero bytes, so nothing qualifies.
  await service.setPolicy(CoordinatorPolicy.parse({ idleTimeoutSeconds: 3600, autoUpdateMaxDiskMiB: 0 }));
  await writeFile(join(dataDir, "computers", "cmp_b", "mock-disk.json"), JSON.stringify([["/pad", "x".repeat(8192)]]));
  await service.tick();
  expect((await service.getForBot("b"))?.image).toBe("mock-alpine:1");
  await service.setPolicy(CoordinatorPolicy.parse({ idleTimeoutSeconds: 3600 }));
  await service.tick();
  await vi.waitFor(async () => expect(await service.getForBot("b")).toMatchObject({ state: "idle", image: "mock-alpine:2" }));
  expect(await service.getForBot("a")).toMatchObject({ state: "busy", image: "mock-alpine:1", updateAvailable: true });
  expect((await service.events({ computerId: "cmp_b", limit: 1 }))[0]).toMatchObject({ type: "updated" });
  await busy.release();
  await service.tick();
  await vi.waitFor(async () => expect(await service.getForBot("a")).toMatchObject({ state: "idle", image: "mock-alpine:2" }));
});

it("drops the local disk when the new image fails to boot, so the next boot restores the snapshot from before", async () => {
  const f = cluster();
  await f.bot("a");
  const { service, mock } = await f.host("one");
  const lease = await service.acquire("a", holder);
  await lease.writeFile("/home/user/notes", "before the update");
  await lease.release();
  mock.imageVersion = 2;
  mock.failBoots = 1;
  await expect(service.update!(lease.computerId)).rejects.toMatchObject({ code: "boot_failed" });
  expect(await service.get(lease.computerId)).toMatchObject({ state: "failed",
    error: "The computer failed to boot: Mock boot failed. Its disk goes back to the snapshot taken before the update when it next starts." });
  const again = await service.acquire("a", holder);
  expect((await service.events({ computerId: again.computerId, limit: 5 })).map(e => e.type)).toContain("restored");
  expect(Buffer.from(await again.readFile("/home/user/notes")).toString()).toBe("before the update");
  expect((await service.get(again.computerId))?.image).toBe("mock-alpine:2");
});

it("serves the update route and lets only a manager force it", async () => {
  const f = cluster();
  await f.bot("a");
  const { app, service, mock } = await f.host("one");
  const lease = await service.acquire("a", holder);
  mock.imageVersion = 2;
  const call = async (body?: unknown) => {
    const res = await app.request("/api/computers/cmp_a/update", { method: "POST",
      headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, data: await res.json() };
  };
  expect(await call()).toMatchObject({ status: 409, data: { error: { code: "leased" } } });
  expect(await call({ force: 1 })).toMatchObject({ status: 400 });
  // A member who did not create the bot may not end the bot's work.
  const member = { userId: "u", name: "M", role: "member", email: "m@example.org", via: "session" };
  const refused = await app.request("/api/computers/cmp_a/update", { method: "POST",
    headers: { "content-type": "application/json", "x-botyard-test-viewer": JSON.stringify(member) }, body: JSON.stringify({ force: true }) });
  expect(refused.status).toBe(403);
  expect((await refused.json()).error.code).toBe("not_owner");
  expect(mock.boots).toBe(1);
  expect(await call({ force: true })).toMatchObject({ status: 200, data: { outcome: "updated", computer: { image: "mock-alpine:2", leases: [] } } });
  await expect(lease.exec("true")).rejects.toMatchObject({ code: "not_running" });
  expect(await call()).toMatchObject({ status: 200, data: { outcome: "current" } });
});

it("waits at shutdown for an update that has powered its guest off, and loses none of its files", async () => {
  const f = cluster();
  await f.bot("a");
  const one = await f.host("one");
  const lease = await one.service.acquire("a", holder);
  await lease.writeFile("/home/user/notes", "saved");
  await lease.release();
  one.mock.imageVersion = 2;
  // Hold the snapshot upload, when the guest is off and not yet booting again.
  const put = f.objects.put.bind(f.objects);
  let uploading!: () => void;
  const upload = new Promise<void>(resolve => { uploading = resolve; });
  vi.spyOn(f.objects, "put").mockImplementationOnce(async (...args) => {
    uploading();
    await new Promise(resolve => setTimeout(resolve, 50));
    return put(...args);
  });
  let settled = false;
  const updating = one.service.update!(lease.computerId).finally(() => { settled = true; });
  updating.catch(() => {});
  await upload;
  await one.service.shutdown();
  expect(settled).toBe(true);
  await expect(updating).rejects.toBeTruthy();
  expect(one.mock.boots).toBe(1);
  const two = await f.host("two");
  const next = await two.service.acquire("a", holder);
  expect(Buffer.from(await next.readFile("/home/user/notes")).toString()).toBe("saved");
});

const week = 7 * 86_400_000;

it("backs the disk up to the backup bucket before updating, and keeps the old image when that fails", async () => {
  const f = cluster();
  await f.bot("a");
  const bucket = new MemoryObjectStore({ now: f.now });
  const { service, mock } = await f.host("one", false, { store: bucket, retentionMs: week });
  const lease = await service.acquire("a", holder);
  await lease.writeFile("/home/user/notes", "before");
  await lease.release();
  mock.imageVersion = 2;
  const put = vi.spyOn(bucket, "put").mockRejectedValueOnce(new Error("Bucket unreachable."));
  await expect(service.update!(lease.computerId)).rejects.toMatchObject({ code: "backup_failed", message: expect.stringContaining("could not be backed up") });
  expect(await service.get(lease.computerId)).toMatchObject({ state: "idle", image: "mock-alpine:1", updateAvailable: true });
  expect(mock.boots).toBe(1);
  put.mockRestore();

  const result = await service.update!(lease.computerId);
  expect(result).toMatchObject({ outcome: "updated", computer: { image: "mock-alpine:2" },
    backup: { computerId: lease.computerId, image: "mock-alpine:1", at: f.now() } });
  const types = (await service.events({ computerId: lease.computerId, limit: 10 })).map(e => e.type).reverse();
  expect(types.slice(types.indexOf("backed-up"))).toEqual(["backed-up", "updating", "stopping", "snapshot", "stopped", "booting", "booted", "idle", "updated"]);
  const listed = await service.backups!(lease.computerId);
  expect(listed).toEqual({ configured: true, retentionDays: 7, items: [result.backup] });
  // The image, then the manifest that makes it a backup.
  expect((await bucket.list("update-backups/")).items.map(o => o.key)).toEqual([
    `update-backups/${lease.computerId}/${result.backup!.id}.img`, `update-backups/${lease.computerId}/${result.backup!.id}.json`,
  ]);
  expect((await bucket.head(`update-backups/${lease.computerId}/${result.backup!.id}.img`))?.metadata).toMatchObject({ encoding: "zstd" });
});

it("backs off automatic updates after a failed backup, and updates nothing automatically without a bucket", async () => {
  const f = cluster();
  await f.bot("a");
  await f.bot("b");
  const bucket = new MemoryObjectStore({ now: f.now });
  const one = await f.host("one", false, { store: bucket, retentionMs: week });
  await one.service.setPolicy(CoordinatorPolicy.parse({ idleTimeoutSeconds: 86_400 }));
  await one.service.start("a");
  one.mock.imageVersion = 2;
  const put = vi.spyOn(bucket, "put").mockRejectedValue(new Error("Bucket unreachable."));
  await one.service.tick();
  await vi.waitFor(() => expect(put).toHaveBeenCalledTimes(1));
  await vi.waitFor(async () => expect((await one.service.events({ computerId: "cmp_a", limit: 1 }))[0]?.type).toBe("idle"));
  f.advance(14 * 60_000);
  await one.service.tick();
  expect(put).toHaveBeenCalledTimes(1);
  put.mockRestore();
  f.advance(60_000);
  await one.service.tick();
  await vi.waitFor(async () => expect(await one.service.getForBot("a")).toMatchObject({ image: "mock-alpine:2" }));

  const two = await f.host("two");
  await two.service.setPolicy(CoordinatorPolicy.parse({ idleTimeoutSeconds: 86_400 }));
  const log = vi.spyOn(f.ctxOf(two.service), "log");
  await two.service.start("b");
  two.mock.imageVersion = 2;
  await two.service.tick();
  await two.service.tick();
  expect(await two.service.getForBot("b")).toMatchObject({ image: "mock-alpine:1", updateAvailable: true });
  expect(log.mock.calls.filter(([, message]) => String(message).includes("BOTYARD_COMPUTER_BACKUP_S3_BUCKET"))).toHaveLength(1);
  expect(await two.service.backups!("cmp_b")).toEqual({ configured: false, items: [] });
});

it("deletes backups after the retention period and with their computer", async () => {
  const f = cluster();
  await f.bot("a");
  const bucket = new MemoryObjectStore({ now: f.now });
  const { service, mock } = await f.host("one", false, { store: bucket, retentionMs: week });
  const lease = await service.acquire("a", holder);
  await lease.release();
  mock.imageVersion = 2;
  const first = (await service.update!(lease.computerId)).backup!;
  f.advance(week - 1);
  mock.imageVersion = 3;
  const second = (await service.update!(lease.computerId)).backup!;
  expect((await service.backups!(lease.computerId)).items.map(b => b.id)).toEqual([second.id, first.id]);
  f.advance(2);
  expect((await service.backups!(lease.computerId)).items.map(b => b.id)).toEqual([second.id]);
  // The hourly sweep deletes what has expired from the bucket itself: an image and its manifest each.
  await service.tick();
  await vi.waitFor(async () => expect((await bucket.list("update-backups/")).items).toHaveLength(2));
  await service.stop(lease.computerId);
  await service.remove!(lease.computerId);
  expect((await bucket.list("update-backups/")).items).toEqual([]);
});

it("restores a backup as the stopped computer's saved disk, on any host", async () => {
  const f = cluster();
  await f.bot("a");
  const bucket = new MemoryObjectStore({ now: f.now });
  const one = await f.host("one", false, { store: bucket, retentionMs: week });
  let lease = await one.service.acquire("a", holder);
  await lease.writeFile("/home/user/notes", "before the update");
  await lease.release();
  one.mock.imageVersion = 2;
  const { backup } = await one.service.update!(lease.computerId);
  lease = await one.service.acquire("a", holder);
  await lease.writeFile("/home/user/notes", "after the update");
  await lease.release();
  await expect(one.service.restoreBackup!(lease.computerId, backup!.id)).rejects.toMatchObject({ code: "leased" });
  await one.service.stop(lease.computerId);
  await expect(one.service.restoreBackup!(lease.computerId, "bak_missing")).rejects.toMatchObject({ code: "not_found" });
  await expect(one.service.restoreBackup!(lease.computerId, "../disk")).rejects.toMatchObject({ code: "not_found" });
  const replaced = (await one.service.get(lease.computerId))!.lastSnapshot!.key;
  const restored = await one.service.restoreBackup!(lease.computerId, backup!.id);
  const copy = restored.lastSnapshot!.key;
  expect(copy).toMatch(new RegExp(`^computers/${lease.computerId}/disk-snap_\\w+\\.img$`));
  expect(await f.objects.head(replaced)).toBeNull();
  // Another host, which never had this disk, boots the restored one.
  const two = await f.host("two");
  const there = await two.service.acquire("a", holder);
  expect(Buffer.from(await there.readFile("/home/user/notes")).toString()).toBe("before the update");
  await there.release();
  const stopped = await two.service.stop(lease.computerId);
  expect(stopped.lastSnapshot?.key).not.toBe(copy);
  expect(await f.objects.head(copy)).toBeNull();
  // The first host's own copy was dropped with the restore, so it boots the saved disk too.
  const back = await one.service.acquire("a", holder);
  expect(Buffer.from(await back.readFile("/home/user/notes")).toString()).toBe("before the update");
  await back.release();
});

it("restores a backup kept in the sparse encoding, whatever encoding this server writes", async () => {
  const f = cluster();
  await f.bot("a");
  const bucket = new MemoryObjectStore({ now: f.now });
  const one = await f.host("one", false, { store: bucket, retentionMs: week });
  let lease = await one.service.acquire("a", holder);
  await lease.writeFile("/home/user/notes", "before the update");
  await lease.release();
  one.mock.imageVersion = 2;
  const { backup } = await one.service.update!(lease.computerId);
  lease = await one.service.acquire("a", holder);
  await lease.writeFile("/home/user/notes", "after the update");
  await lease.release();
  await one.service.stop(lease.computerId);
  // Repack the backup as a server with BOTYARD_SNAPSHOT_ENCODING=sparse would have written it.
  const imageKey = `update-backups/${lease.computerId}/${backup!.id}.img`;
  const manifestKey = `update-backups/${lease.computerId}/${backup!.id}.json`;
  const legacy = (await bucket.get(imageKey))!;
  const image = zstdDecompressSync(Buffer.from(await new Response(legacy.body).arrayBuffer()));
  const scratch = await mkdtemp(join(tmpdir(), "botyard-sparse-backup-"));
  dirs.push(scratch);
  await writeFile(join(scratch, "disk.img"), image);
  const packed = packImage(join(scratch, "disk.img"), sparseSnapshotEncoding);
  const body = Buffer.from(await new Response(packed.body).arrayBuffer());
  const { storedSha256 } = await packed.checksum;
  await bucket.put(imageKey, body, { metadata: { ...legacy.metadata, encoding: sparseSnapshotEncoding } });
  const manifest = JSON.parse(Buffer.from(await new Response((await bucket.get(manifestKey))!.body).arrayBuffer()).toString());
  await bucket.put(manifestKey, new TextEncoder().encode(JSON.stringify({ ...manifest, storedBytes: body.byteLength, storedSha256 })), { contentType: "application/json" });
  const restored = await one.service.restoreBackup!(lease.computerId, backup!.id);
  expect((await f.objects.head(restored.lastSnapshot!.key))?.metadata).toMatchObject({ encoding: sparseSnapshotEncoding });
  const two = await f.host("two");
  const there = await two.service.acquire("a", holder);
  expect(Buffer.from(await there.readFile("/home/user/notes")).toString()).toBe("before the update");
  await there.release();
});

it("restores the backup over a host's newer local disk, whatever etag or stamp that disk has", async () => {
  const f = cluster();
  await f.bot("a");
  const bucket = new MemoryObjectStore({ now: f.now });
  const one = await f.host("one", false, { store: bucket, retentionMs: week });
  const two = await f.host("two", false, { store: bucket, retentionMs: week });
  const stamp = join(one.dataDir, "computers", "cmp_a", "mock-disk.json.stamp");
  const read = async () => {
    const lease = await one.service.acquire("a", holder);
    const text = Buffer.from(await lease.readFile("/home/user/notes")).toString();
    await lease.release();
    return text;
  };
  const dirty = async () => {
    const lease = await one.service.acquire("a", holder);
    await lease.writeFile("/home/user/notes", "only on host one");
    await lease.release();
    await one.service.stop("cmp_a", { snapshot: false });
  };
  let lease = await one.service.acquire("a", holder);
  await lease.writeFile("/home/user/notes", "backed up");
  await lease.release();
  one.mock.imageVersion = 2;
  const { backup } = await one.service.update!("cmp_a");
  await one.service.stop("cmp_a");
  await one.service.restoreBackup!("cmp_a", backup!.id);
  expect(await read()).toBe("backed up");
  await dirty();
  // S3's etag is the MD5 of the bytes, so the same backup restored again gets the same one.
  const { etag } = JSON.parse(await readFile(stamp, "utf8")) as { etag: string };
  const restored = (await two.service.restoreBackup!("cmp_a", backup!.id)).lastSnapshot!.key;
  const head = f.objects.head.bind(f.objects);
  vi.spyOn(f.objects, "head").mockImplementation(async key => {
    const info = await head(key);
    return info && key === restored ? { ...info, etag: etag! } : info;
  });
  expect(await read()).toBe("backed up");
  // A disk with no stamp (from before stamps existed) does not outlast a restore either.
  await dirty();
  await rm(stamp);
  await two.service.restoreBackup!("cmp_a", backup!.id);
  expect(await read()).toBe("backed up");
});

it("keeps aside a disk with unsaved changes when a backup is restored over it on its own host", async () => {
  const f = cluster();
  await f.bot("a");
  const bucket = new MemoryObjectStore({ now: f.now });
  const one = await f.host("one", false, { store: bucket, retentionMs: week });
  let lease = await one.service.acquire("a", holder);
  await lease.writeFile("/home/user/notes", "backed up");
  await lease.release();
  one.mock.imageVersion = 2;
  const { backup } = await one.service.update!("cmp_a");
  lease = await one.service.acquire("a", holder);
  await lease.writeFile("/home/user/notes", "only on host one");
  await lease.release();
  await one.service.stop("cmp_a", { snapshot: false });
  await one.service.restoreBackup!("cmp_a", backup!.id);
  // Asked for, the backup is the saved disk now; the disk it replaced is renamed aside, not deleted.
  const folder = join(one.dataDir, "computers", "cmp_a");
  const kept = (await readdir(folder)).filter(name => name.startsWith("unsaved-") && name.endsWith(".json"));
  expect(kept).toHaveLength(1);
  const files = new Map<string, string>(JSON.parse(await readFile(join(folder, kept[0]!), "utf8")));
  expect(Buffer.from(files.get("/home/user/notes")!, "base64").toString()).toBe("only on host one");
  lease = await one.service.acquire("a", holder);
  expect(Buffer.from(await lease.readFile("/home/user/notes")).toString()).toBe("backed up");
});

it("does not let a host's own newer disk pass for a restored backup through an old-style stamp", async () => {
  const f = cluster();
  await f.bot("a");
  const bucket = new MemoryObjectStore({ now: f.now });
  const one = await f.host("one", false, { store: bucket, retentionMs: week });
  const two = await f.host("two", false, { store: bucket, retentionMs: week });
  let lease = await one.service.acquire("a", holder);
  await lease.writeFile("/home/user/notes", "backed up");
  await lease.release();
  one.mock.imageVersion = 2;
  const { backup } = await one.service.update!("cmp_a");
  lease = await one.service.acquire("a", holder);
  await lease.writeFile("/home/user/notes", "CORRUPT");
  await lease.release();
  await one.service.stop("cmp_a", { snapshot: false });
  // A stamp as servers before #17 wrote it, the etag alone: here the one the restored copy gets,
  // as S3 gives the same bytes the same MD5 etag.
  await writeFile(join(one.dataDir, "computers", "cmp_a", "mock-disk.json.etag"), "E1", { mode: 0o600 });
  const restored = (await two.service.restoreBackup!("cmp_a", backup!.id)).lastSnapshot!.key;
  const head = f.objects.head.bind(f.objects);
  vi.spyOn(f.objects, "head").mockImplementation(async key => {
    const info = await head(key);
    return info && key === restored ? { ...info, etag: "E1" } : info;
  });
  lease = await one.service.acquire("a", holder);
  expect(Buffer.from(await lease.readFile("/home/user/notes")).toString()).toBe("backed up");
  await lease.release();
  // Its stop saves the restored disk, not the one it replaced.
  await one.service.stop("cmp_a");
  const three = await f.host("three");
  expect(Buffer.from(await (await three.service.acquire("a", holder)).readFile("/home/user/notes")).toString()).toBe("backed up");
});

it("does not boot a local disk in place of a current snapshot that cannot be found", async () => {
  const f = cluster();
  await f.bot("a");
  const one = await f.host("one");
  const lease = await one.service.acquire("a", holder);
  await lease.writeFile("/home/user/notes", "saved");
  await lease.release();
  const stopped = await one.service.stop(lease.computerId);
  // As a server from before disk writers left it: no writer in the record, no markers beside the disk.
  const record = (await f.docs.get<Record<string, unknown>>(keys.workspace, keys.computer(lease.computerId)))!;
  const { diskWriter: _writer, ...legacy } = record.data;
  await f.docs.put(keys.workspace, record.sk, legacy);
  const folder = join(one.dataDir, "computers", lease.computerId);
  for (const name of await readdir(folder)) if (!["mock-disk.json", "mock-disk.json.etag"].includes(name)) await rm(join(folder, name));
  await f.objects.delete(stopped.lastSnapshot!.key);
  await expect(one.service.acquire("a", holder)).rejects.toMatchObject({ code: "boot_failed", message: expect.stringContaining("The saved disk was not found.") });
});

it("refuses a backup that does not match its manifest and leaves nothing behind", async () => {
  const f = cluster();
  await f.bot("a");
  const bucket = new MemoryObjectStore({ now: f.now });
  const { service, mock } = await f.host("one", false, { store: bucket, retentionMs: week });
  const lease = await service.acquire("a", holder);
  await lease.release();
  mock.imageVersion = 2;
  const { backup } = await service.update!(lease.computerId);
  const stopped = await service.stop(lease.computerId);
  const key = `update-backups/${lease.computerId}/${backup!.id}.img`;
  const saved = (await bucket.get(key))!;
  const bytes = new Uint8Array(await new Response(saved.body).arrayBuffer());
  // Same size, one byte changed.
  const last = bytes.length - 1;
  bytes[last] = bytes[last]! ^ 1;
  await bucket.put(key, bytes, { metadata: saved.metadata });
  await expect(service.restoreBackup!(lease.computerId, backup!.id)).rejects.toMatchObject({ code: "backup_failed", message: expect.stringContaining("checksum") });
  // Shorter than recorded.
  await bucket.put(key, bytes.subarray(1), { metadata: saved.metadata });
  await expect(service.restoreBackup!(lease.computerId, backup!.id)).rejects.toMatchObject({ code: "backup_failed", message: expect.stringContaining("incomplete") });
  // A backup without its manifest is not one.
  await bucket.delete(`update-backups/${lease.computerId}/${backup!.id}.json`);
  await expect(service.restoreBackup!(lease.computerId, backup!.id)).rejects.toMatchObject({ code: "not_found" });
  expect((await service.backups!(lease.computerId)).items).toEqual([]);
  expect(await service.get(lease.computerId)).toEqual(stopped);
  expect((await f.objects.list(`computers/${lease.computerId}/`)).items.map(o => o.key)).toEqual([stopped.lastSnapshot!.key]);
});

it("leaves a computer alone when another host starts it during its update", async () => {
  const f = cluster();
  await f.bot("a");
  const one = await f.host("one");
  const two = await f.host("two");
  const lease = await one.service.acquire("a", holder);
  await lease.release();
  one.mock.imageVersion = 2;
  // Between the poweroff and the boot of the update, the other host takes the computer.
  const coordinator = one.service as unknown as { rebootUpdated: (...args: unknown[]) => Promise<unknown> };
  const reboot = coordinator.rebootUpdated.bind(one.service);
  coordinator.rebootUpdated = async (...args) => {
    await two.service.start("a");
    return reboot(...args);
  };
  await expect(one.service.update!(lease.computerId)).rejects.toMatchObject({ code: "not_running", message: expect.stringContaining("started elsewhere") });
  expect(one.mock.boots).toBe(1);
  expect(await two.service.get(lease.computerId)).toMatchObject({ state: "idle", hostId: "two" });
});

it("checks a start's limits before powering a computer off for an update", async () => {
  const f = cluster();
  await f.bot("a");
  const { service, mock } = await f.host("one");
  await service.start("a");
  mock.imageVersion = 2;
  await f.bot("a", { memoryMiB: 2048 });
  await expect(service.update!("cmp_a")).rejects.toMatchObject({ message: expect.stringContaining("at most 1024 MiB") });
  expect(await service.get("cmp_a")).toMatchObject({ state: "idle", image: "mock-alpine:1" });
  expect(mock.boots).toBe(1);
});

it("runs queued automatic updates one at a time, re-reads the policy for each, and keeps maintaining other computers meanwhile", async () => {
  const f = cluster();
  await f.bot("a");
  await f.bot("b");
  const bucket = new MemoryObjectStore({ now: f.now });
  const { service, mock } = await f.host("one", false, { store: bucket, retentionMs: week });
  await service.setPolicy(CoordinatorPolicy.parse({ idleTimeoutSeconds: 3600 }));
  await service.start("a");
  await service.start("b");
  mock.imageVersion = 2;
  // Hold the first backup upload.
  const put = bucket.put.bind(bucket);
  let started!: () => void;
  const holding = new Promise<void>(resolve => { started = resolve; });
  let finish!: () => void;
  const held = new Promise<void>(resolve => { finish = resolve; });
  vi.spyOn(bucket, "put").mockImplementationOnce(async (...args) => {
    started();
    await held;
    return put(...args);
  });
  await service.tick();
  await holding;
  expect([...(service as unknown as { updates: Set<string> }).updates].sort()).toEqual(["cmp_a", "cmp_b"]);
  // The sweep does not wait for the update that is running.
  await service.tick();
  // Turning automatic updates off stops the one still queued.
  await service.setPolicy(CoordinatorPolicy.parse({ idleTimeoutSeconds: 3600, autoUpdateIdle: false }));
  finish();
  await vi.waitFor(async () => expect((await service.events({ computerId: "cmp_a", limit: 5 })).some(e => e.type === "updated")).toBe(true));
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(await service.get("cmp_a")).toMatchObject({ image: "mock-alpine:2" });
  expect(await service.get("cmp_b")).toMatchObject({ state: "idle", image: "mock-alpine:1", updateAvailable: true });
  expect(mock.boots).toBe(3);
});

it("serves the backup routes", async () => {
  const f = cluster();
  await f.bot("a");
  const bucket = new MemoryObjectStore({ now: f.now });
  const { app, service, mock } = await f.host("one", false, { store: bucket, retentionMs: week });
  const lease = await service.acquire("a", holder);
  await lease.release();
  mock.imageVersion = 2;
  const { backup } = await service.update!(lease.computerId);
  const call = async (path: string, method = "GET") => {
    const res = await app.request("/api/computers/cmp_a" + path, { method });
    return { status: res.status, data: await res.json() };
  };
  expect(await call("/backups")).toEqual({ status: 200, data: { configured: true, retentionDays: 7, items: [backup] } });
  expect(await call(`/backups/${backup!.id}/restore`, "POST")).toMatchObject({ status: 409, data: { error: { code: "leased" } } });
  await service.stop(lease.computerId);
  expect(await call(`/backups/${backup!.id}/restore`, "POST")).toMatchObject({ status: 200, data: { id: "cmp_a", state: "stopped" } });
  vi.spyOn(bucket, "list").mockRejectedValueOnce(new Error("Bucket unreachable."));
  expect(await call("/backups")).toMatchObject({ status: 502, data: { error: { code: "backup_failed", message: "The backup bucket could not be read. Try again later." } } });
});

it("stores a guest file as an object, and leaves nothing behind when it cannot", async () => {
  const f = cluster();
  await f.bot("a");
  const { service, dataDir } = await f.host("one");
  const lease = await service.acquire("a", holder);
  const bytes = new Uint8Array(70_000).map((_, i) => (i * 7) & 0xff);
  await lease.writeFile("/home/user/clip.mp4", bytes);
  const leftovers = async () => (await readdir(join(dataDir, "computers", lease.computerId))).filter(name => name.includes(".export-"));

  const info = await lease.storeFile("/home/user/clip.mp4", "chat/c1/parts/file_one", { maxBytes: 70_000, contentType: "video/mp4", metadata: { name: "clip.mp4" } });
  expect(info).toMatchObject({ key: "chat/c1/parts/file_one", size: 70_000, contentType: "video/mp4", metadata: { name: "clip.mp4" } });
  expect(Buffer.from(await (await f.objects.get("chat/c1/parts/file_one"))!.bytes()).equals(Buffer.from(bytes))).toBe(true);
  expect(await leftovers()).toEqual([]);

  // One byte over the limit, a file that is not there, and a key that is taken.
  await expect(lease.storeFile("/home/user/clip.mp4", "chat/c1/parts/file_two", { maxBytes: 69_999 })).rejects.toThrow("larger than the limit");
  await expect(lease.storeFile("/home/user/none.mp4", "chat/c1/parts/file_two", { maxBytes: 70_000 })).rejects.toThrow("Could not read the file");
  expect(await f.objects.head("chat/c1/parts/file_two")).toBeNull();
  await expect(lease.storeFile("/home/user/clip.mp4", "chat/c1/parts/file_one", { maxBytes: 70_000 })).rejects.toMatchObject({ name: "ConditionFailedError" });
  await expect(lease.storeFile("/home/user/clip.mp4", "chat/c1/parts/file_two", { maxBytes: 0 })).rejects.toThrow("size limit");
  expect(await leftovers()).toEqual([]);

  await lease.release();
  await expect(lease.storeFile("/home/user/clip.mp4", "chat/c1/parts/file_two", { maxBytes: 70_000 })).rejects.toMatchObject({ code: "not_running" });
});

it("loads an object into a new guest file, never over an existing one, and leaves no copy behind", async () => {
  const f = cluster();
  await f.bot("a");
  const { service, dataDir } = await f.host("one");
  const lease = await service.acquire("a", holder);
  const bytes = new Uint8Array(90_000).map((_, i) => (i * 11) & 0xff);
  await f.objects.put("library/ann/lib_one", bytes);
  const leftovers = async () => (await readdir(join(dataDir, "computers", lease.computerId))).filter(name => name.includes(".import-") || name.includes(".export-"));

  expect(await lease.loadFile!("library/ann/lib_one", "/home/user/in.mp4", { maxBytes: 90_000 })).toEqual({ bytes: 90_000 });
  expect(Buffer.from(await lease.readFile("/home/user/in.mp4")).equals(Buffer.from(bytes))).toBe(true);
  await expect(lease.loadFile!("library/ann/lib_one", "/home/user/in.mp4", { maxBytes: 90_000 })).rejects.toThrow("already exists");
  await expect(lease.loadFile!("library/ann/lib_one", "/home/user/other.mp4", { maxBytes: 89_999 })).rejects.toThrow("larger than the limit");
  await expect(lease.loadFile!("library/ann/missing", "/home/user/other.mp4", { maxBytes: 90_000 })).rejects.toThrow("no longer in storage");
  const stopped = new AbortController();
  stopped.abort();
  await expect(lease.loadFile!("library/ann/lib_one", "/home/user/other.mp4", { maxBytes: 90_000, signal: stopped.signal })).rejects.toThrow();
  await expect(lease.readFile("/home/user/other.mp4")).rejects.toThrow();
  expect(await leftovers()).toEqual([]);

  // Back out again: the stored object carries the copy's checksum.
  const info = await lease.storeFile("/home/user/in.mp4", "library/ann/lib_two", { maxBytes: 1_000_000 });
  expect(info.metadata.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
  expect(await leftovers()).toEqual([]);
  await lease.release();
});

it("stops storing a guest file when asked, and removes what was stored of it", async () => {
  const f = cluster();
  await f.bot("a");
  const { service, dataDir } = await f.host("one");
  const lease = await service.acquire("a", holder);
  await lease.writeFile("/home/user/clip.mp4", new Uint8Array(50_000).fill(3));
  const leftovers = async () => (await readdir(join(dataDir, "computers", lease.computerId))).filter(name => name.includes(".export-"));

  const before = new AbortController();
  before.abort(new Error("stopped"));
  await expect(lease.storeFile("/home/user/clip.mp4", "library/ann/lib_a", { maxBytes: 50_000, signal: before.signal })).rejects.toThrow("stopped");

  // A store that has written part of the object when the stop comes.
  const stop = new AbortController();
  const put = f.objects.put.bind(f.objects);
  f.objects.put = (async (key: string, body: ReadableStream<Uint8Array>, options: object) => {
    await body.cancel();
    await put(key, new Uint8Array(100));
    stop.abort(new Error("stopped"));
    throw stop.signal.reason;
  }) as typeof f.objects.put;
  await expect(lease.storeFile("/home/user/clip.mp4", "library/ann/lib_b", { maxBytes: 50_000, signal: stop.signal })).rejects.toThrow("stopped");
  f.objects.put = put;
  expect(await f.objects.head("library/ann/lib_b")).toBeNull();
  expect(await leftovers()).toEqual([]);
  await lease.release();
});

it("writes every byte of a chunk when the file takes part of it at a time", async () => {
  const written: number[] = [];
  const handle = {
    write: async (chunk: Uint8Array, offset: number, length: number) => {
      const take = Math.min(3, length);
      written.push(...chunk.subarray(offset, offset + take));
      return { bytesWritten: take, buffer: chunk };
    },
  } as unknown as Parameters<typeof writeAll>[0];
  await writeAll(handle, Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]));
  expect(written).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
});

it("prewarms the browser in the background once a computer is ready, in the bot's profile, and aborts it when the computer stops", async () => {
  const f = cluster();
  await f.bot("conv");
  await f.bot("keeper", { browser: { profile: "bot" } });
  await f.bot("deb", { distro: "debian" });
  const dataDir = await mkdtemp(join(tmpdir(), "botyard-coordinator-"));
  dirs.push(dataDir);
  const mock = new MockProvider();
  const prewarms: { profile?: string; signal?: AbortSignal; ready: boolean }[] = [];
  let server: BotyardApp | undefined;
  const provider: ComputerProvider = {
    name: "mock",
    async boot(spec, disk, signal, options) {
      const guest = await mock.boot(spec, disk, signal);
      const browser = guest.browser!;
      browser.prewarm = (opts) => {
        const computerId = options?.computerId ?? "";
        const record = { profile: opts?.profile, ...(opts?.signal ? { signal: opts.signal } : {}), ready: false };
        prewarms.push(record);
        // Only once the boot is recorded: the computer is already usable.
        void server!.ctx.services.coordinator!.get(computerId).then((c) => { record.ready = c?.state === "ready" || c?.state === "idle"; });
        // Chromium never finishes starting: boot must not wait on it.
        return new Promise<void>((_resolve, reject) => {
          opts?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      };
      return guest;
    },
  };
  server = await createTestApp({
    modules: [coordinatorModule(provider)],
    docs: f.docs,
    objects: f.objects,
    now: f.now,
    config: { dataDir, hostId: "one", env: { BOTYARD_COMPUTERS: "mock" } },
  });
  apps.push(server);
  const service = server.ctx.services.coordinator!;

  // start() returns although Chromium never finishes starting.
  expect((await service.start("conv")).state).toBe("idle");
  expect((await service.start("keeper")).state).toBe("idle");
  expect((await service.start("deb")).state).toBe("idle");
  await vi.waitFor(() => expect(prewarms.every((p) => p.ready)).toBe(true));
  // Debian has no Chromium: no prewarm.
  expect(prewarms.map((p) => p.profile)).toEqual(["conversation", "bot"]);
  expect(prewarms.every((p) => p.signal && !p.signal.aborted)).toBe(true);

  await service.stop(computerIdForBot("conv"), { force: true });
  expect(prewarms[0]!.signal!.aborted).toBe(true);
  expect(prewarms[1]!.signal!.aborted).toBe(false);
});

it("keeps a computer ready when its browser prewarm fails", async () => {
  const f = cluster();
  await f.bot("a");
  const dataDir = await mkdtemp(join(tmpdir(), "botyard-coordinator-"));
  dirs.push(dataDir);
  const mock = new MockProvider();
  let attempts = 0;
  const provider: ComputerProvider = {
    name: "mock",
    async boot(spec, disk, signal) {
      const guest = await mock.boot(spec, disk, signal);
      guest.browser!.prewarm = async () => {
        attempts++;
        throw new Error("Chromium failed to start.");
      };
      return guest;
    },
  };
  const server = await createTestApp({
    modules: [coordinatorModule(provider)], docs: f.docs, objects: f.objects, now: f.now,
    config: { dataDir, hostId: "one", env: { BOTYARD_COMPUTERS: "mock" } },
  });
  apps.push(server);
  const lease = await server.ctx.services.coordinator!.acquire("a", holder);
  await vi.waitFor(() => expect(attempts).toBe(1));
  expect((await lease.exec("true")).exitCode).toBe(0);
  expect((await server.ctx.services.coordinator!.get(lease.computerId))?.state).toBe("busy");
  await lease.release();
});
