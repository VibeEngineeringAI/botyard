import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ComputerSpec, CoordinatorPolicy, MemoryDocumentStore, MemoryObjectStore, keys, type Computer, type WorkspaceEvent } from "@botyard/core";
import { createTestApp, type BotyardApp } from "../../app.ts";
import coordinator, { coordinatorModule } from "./index.ts";
import { MockProvider } from "./mock.ts";
import { eventFilter } from "../settings/index.ts";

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
  async function host(hostId: string, useEnv = false) {
    const mock = new MockProvider();
    const dataDir = await mkdtemp(join(tmpdir(), "botyard-coordinator-"));
    dirs.push(dataDir);
    const server = await createTestApp({ modules: [useEnv ? coordinator : coordinatorModule(mock)], docs, objects, now: () => now,
      config: { dataDir, hostId, env: { BOTYARD_COMPUTERS: "mock" } } });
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
  const two = await f.host("two");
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
  await expect(service.stop(lease.computerId, { force: true })).rejects.toThrow("snapshot failed");
  expect(await service.get(lease.computerId)).toMatchObject({ state: "failed", error: "The computer powered off but its snapshot failed." });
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

it("says in the stop answer what that request did: stopped, and which snapshot", async () => {
  const f = cluster();
  await f.bot("a");
  const { app, service } = await f.host("one", true);
  const stop = async (body?: unknown) => {
    const res = await app.request("/api/computers/cmp_a/stop", { method: "POST",
      headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, data: await res.json() as Computer & { outcome: unknown } };
  };
  const start = () => app.request("/api/bots/a/computer/start", { method: "POST" });

  // A fresh stop saves a snapshot of the powered-off disk.
  await service.acquire("a", holder).then(l => l.release());
  const saved = await stop({ snapshot: true });
  expect(saved).toMatchObject({ status: 200, data: { id: "cmp_a", state: "stopped", lastSnapshot: expect.any(Object), outcome: { stopped: true, snapshot: "saved" } } });
  // Stopping again does nothing.
  expect((await stop({ snapshot: true })).data).toMatchObject({ state: "stopped", outcome: { stopped: false, snapshot: "none" } });

  // Booted but never leased: the saved snapshot still holds the disk, so nothing is uploaded.
  await start();
  const put = vi.spyOn(f.objects, "put");
  const current = await stop({ snapshot: true });
  expect(current.data).toMatchObject({ state: "stopped", outcome: { stopped: true, snapshot: "current" } });
  expect(current.data.lastSnapshot).toEqual(saved.data.lastSnapshot);
  expect(put).not.toHaveBeenCalled();

  // Not asked for a snapshot.
  await start();
  expect((await stop({ snapshot: false })).data).toMatchObject({ state: "stopped", outcome: { stopped: true, snapshot: "none" } });
  // No body: the policy decides (snapshotOnShutdown defaults on); leased since, so a new one is saved.
  await service.acquire("a", holder).then(l => l.release());
  expect((await stop()).data).toMatchObject({ state: "stopped", outcome: { stopped: true, snapshot: "saved" } });

  // A snapshot failure leaves it failed; asking again reports nothing done.
  await service.acquire("a", holder).then(l => l.release());
  put.mockRejectedValueOnce(new Error("Upload failed."));
  expect((await stop({ snapshot: true })).status).toBe(500);
  expect((await stop({ snapshot: true })).data).toMatchObject({ state: "failed", outcome: { stopped: false, snapshot: "none" } });

  // The service interface keeps returning a plain computer.
  expect(await service.stop("cmp_a")).not.toHaveProperty("outcome");
  expect(Object.keys((await service.get("cmp_a"))!)).not.toContain("outcome");
});

it("publishes a replaced policy to every signed-in user", async () => {
  const f = cluster();
  const { app, ctx } = await f.host("one", true);
  const events: WorkspaceEvent[] = [];
  ctx.events.subscribe(e => events.push(e));
  const policy = CoordinatorPolicy.parse({ maxConcurrent: 2, snapshotOnShutdown: false });
  const res = await app.request("/api/coordinator/policy", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(policy) });
  expect(res.status).toBe(200);
  expect(events).toEqual([{ type: "coordinator.policy", policy }]);
  // A refused write publishes nothing.
  await app.request("/api/coordinator/policy", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ maxConcurrent: 0 }) });
  expect(events).toHaveLength(1);
  const member = { userId: "u_m", role: "member", name: "M", email: "m@example.com", via: "session" } as const;
  expect(await eventFilter(ctx, member)(events[0]!)).toBe(true);
});

it("refuses a stop whose expected state or policy no longer holds, and changes nothing", async () => {
  const f = cluster();
  await f.bot("a");
  const { app, service } = await f.host("one", true);
  const stop = async (body: unknown) => {
    const res = await app.request("/api/computers/cmp_a/stop", { method: "POST",
      headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, data: await res.json() as Computer & { outcome: unknown; error?: { code: string; message: string } } };
  };
  const record = () => f.docs.get<Computer>(keys.workspace, keys.computer("cmp_a"));
  const put = vi.spyOn(f.objects, "put");
  const idle = { state: ["idle"] };

  // Idle as the user saw it: stops.
  expect((await service.start("a")).state).toBe("idle");
  expect(await stop({ expect: idle })).toMatchObject({ status: 200, data: { state: "stopped", outcome: { stopped: true } } });

  // A lease arrived since: refused, the record and its lease untouched.
  const lease = await service.acquire("a", holder);
  const before = await record();
  expect(await stop({ expect: idle })).toEqual({ status: 409, data: { error: {
    code: "state_changed", message: "The computer is now busy, not idle. Nothing was stopped." } } });
  expect(await record()).toEqual(before);
  // A lease that has run out no longer counts: the computer is idle by the time the precondition is checked.
  f.advance(10 * 60_000);
  expect(await stop({ expect: idle })).toMatchObject({ status: 200, data: { state: "stopped" } });
  await lease.release();

  // Booting (no guest running here yet) answers with the state, not "not running".
  const stopped = (await record())!;
  await f.docs.put(keys.workspace, keys.computer("cmp_a"), { ...stopped.data, state: "booting" });
  expect(await stop({ expect: { state: ["idle", "ready"] } })).toMatchObject({ status: 409, data: { error: {
    code: "state_changed", message: "The computer is now booting, not idle or ready. Nothing was stopped." } } });
  expect((await record())!.data.state).toBe("booting");
  await f.docs.put(keys.workspace, keys.computer("cmp_a"), stopped.data);

  // Already stopped: a state expectation refuses rather than answering "nothing to do"; a policy one is not checked.
  expect(await stop({ expect: idle })).toMatchObject({ status: 409, data: { error: {
    code: "state_changed", message: "The computer is now stopped, not idle. Nothing was stopped." } } });
  expect(await stop({ expect: { snapshotOnShutdown: false } })).toMatchObject({ status: 200, data: { outcome: { stopped: false } } });

  // The policy changed after the user confirmed: refused, nothing uploaded.
  await service.acquire("a", holder).then(l => l.release());
  await service.setPolicy(CoordinatorPolicy.parse({ snapshotOnShutdown: true }));
  put.mockClear();
  const running = await record();
  expect(await stop({ expect: { ...idle, snapshotOnShutdown: false }, snapshot: false })).toEqual({ status: 409, data: { error: {
    code: "policy_changed", message: "Snapshot on shutdown is now on, not off. Nothing was stopped." } } });
  expect(put).not.toHaveBeenCalled();
  expect(await record()).toEqual(running);
  // Matching: proceeds, and the policy decides the snapshot.
  expect(await stop({ expect: { ...idle, snapshotOnShutdown: true } })).toMatchObject({ status: 200,
    data: { state: "stopped", outcome: { stopped: true, snapshot: "saved" } } });
  expect(put).toHaveBeenCalled();

  // No expectation: the old behaviour, a leased computer is refused only for its lease.
  await service.acquire("a", holder);
  expect(await stop({})).toMatchObject({ status: 409, data: { error: { code: "leased" } } });
  expect((await service.stop("cmp_a", { force: true })).state).toBe("stopped");
  expect((await stop({ expect: { state: [] } })).status).toBe(400);
});
