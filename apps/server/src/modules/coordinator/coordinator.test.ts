import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ComputerSpec, CoordinatorPolicy, MemoryDocumentStore, MemoryObjectStore, keys, type Computer, type WorkspaceEvent } from "@botyard/core";
import { createTestApp, type BotyardApp } from "../../app.ts";
import coordinator, { coordinatorModule } from "./index.ts";
import type { UpdateBackups } from "./backups.ts";
import { MockProvider } from "./mock.ts";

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
  await expect(original.exec("true")).rejects.toMatchObject({ code: "not_running" });
  await expect(one.service.tick()).rejects.toMatchObject({ code: "not_running" });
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

it("restores the backup over a host's newer local disk, whatever etag or stamp that disk has", async () => {
  const f = cluster();
  await f.bot("a");
  const bucket = new MemoryObjectStore({ now: f.now });
  const one = await f.host("one", false, { store: bucket, retentionMs: week });
  const two = await f.host("two", false, { store: bucket, retentionMs: week });
  const stamp = join(one.dataDir, "computers", "cmp_a", "mock-disk.json.etag");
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
  const [, etag] = (await readFile(stamp, "utf8")).split("\n");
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
  await vi.waitFor(async () => expect((await service.events({ computerId: "cmp_a", limit: 1 }))[0]?.type).toBe("updated"));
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
