import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { afterEach, expect, it, vi } from "vitest";
import { ComputerSpec, CoordinatorPolicy, MemoryDocumentStore, MemoryObjectStore, keys, type Computer, type ComputerEvent } from "@botyard/core";
import { createTestApp, type BotyardApp } from "../../app.ts";
import { TEST_VIEWER_HEADER } from "../../lib/auth.ts";
import { Coordinator, coordinatorLimits, maxLeases } from "./coordinator.ts";
import { coordinatorModule } from "./index.ts";
import { MockProvider } from "./mock.ts";

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const apps: BotyardApp[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function setup(env: Record<string, string> = {}, objects = new MemoryObjectStore()) {
  let now = 1_800_000_000_000;
  const dataDir = await mkdtemp(join(tmpdir(), "botyard-hardening-"));
  dirs.push(dataDir);
  const server = await createTestApp({ modules: [coordinatorModule(new MockProvider())], objects, now: () => now,
    config: { dataDir, hostId: "one", env: { BOTYARD_COMPUTERS: "mock", ...env } } });
  apps.push(server);
  const service = server.ctx.services.coordinator!;
  const bot = (id: string, spec: Partial<ComputerSpec> = {}, createdBy?: string) =>
    server.ctx.docs.put(keys.workspace, keys.bot(id), { id, name: id, computer: ComputerSpec.parse(spec), ...(createdBy ? { createdBy } : {}) });
  const as = (userId: string, role: "admin" | "member" = "member") => ({ [TEST_VIEWER_HEADER]: JSON.stringify({ userId, role }) });
  const call = (path: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) =>
    server.app.request("/api/" + path, {
      method: init.method ?? "GET",
      headers: { ...(init.body ? { "content-type": "application/json" } : {}), ...init.headers },
      ...(init.body ? { body: JSON.stringify(init.body) } : {}),
    });
  return { server, service, bot, as, call, objects, advance: (ms: number) => { now += ms; }, now: () => now };
}

it("never grants a lease longer than the policy, and caps how long a command may run", async () => {
  const t = await setup();
  await t.bot("a");
  await t.service.setPolicy(CoordinatorPolicy.parse({ leaseTtlSeconds: 120 }));
  const lease = await t.service.acquire("a", { holder: "test", ttlSeconds: 2_150_000 });
  const computer = (await t.service.get(lease.computerId))!;
  expect(computer.leases[0]!.expiresAt - t.now()).toBe(120_000);
  // Heartbeats renew by the same capped length.
  t.advance(60_000);
  await lease.heartbeat();
  expect((await t.service.get(lease.computerId))!.leases[0]!.expiresAt - t.now()).toBe(120_000);
  await lease.release();

  const tooLong = await t.call(`computers/${lease.computerId}/exec`, { method: "POST", body: { command: "true", timeoutMs: 2_147_000_000 } });
  expect(tooLong.status).toBe(400);
  expect((await tooLong.json()).error.message).toContain("10 minutes");
  const ok = await t.call(`computers/${lease.computerId}/exec`, { method: "POST", body: { command: "echo hi", timeoutMs: 600_000 } });
  expect(await ok.json()).toMatchObject({ stdout: "hi\n", exitCode: 0 });
  // The route's lease was the policy's and is gone with the request.
  expect((await t.service.get(lease.computerId))!.leases).toEqual([]);
  const events = await t.service.events({ computerId: lease.computerId });
  expect(events.filter(e => e.type === "lease-expired")).toEqual([]);
});

it("refuses to boot a computer with more memory than the server allows", async () => {
  const t = await setup({ BOTYARD_COMPUTER_MAX_MEMORY_MIB: "512" });
  await t.bot("big", { memoryMiB: 4096 });
  await t.bot("small", { memoryMiB: 512 });
  await expect(t.service.acquire("big", { holder: "test" })).rejects.toMatchObject({
    code: "boot_failed", message: expect.stringContaining("at most 512 MiB"),
  });
  const res = await t.call("bots/big/computer/start", { method: "POST" });
  expect(res.status).toBe(409);
  expect((await res.json()).error.message).toContain("4096 MiB");
  await (await t.service.acquire("small", { holder: "test" })).release();
});

it("caps the number of computer records, also when they are created at the same time", async () => {
  const t = await setup({ BOTYARD_COMPUTER_MAX_RECORDS: "3" });
  for (const id of ["a", "b", "c", "d", "e"]) await t.bot(id);
  const results = await Promise.allSettled(["a", "b", "c", "d", "e"].map(id => t.service.start(id)));
  expect(results.filter(r => r.status === "fulfilled")).toHaveLength(3);
  const refused = results.filter(r => r.status === "rejected").map(r => (r as PromiseRejectedResult).reason);
  expect(refused).toHaveLength(2);
  expect(refused[0]).toMatchObject({ code: "capacity", message: expect.stringContaining("already has 3 computers") });
  expect(await t.service.list()).toHaveLength(3);
  // A computer that already exists keeps working.
  const started = results.findIndex(r => r.status === "fulfilled");
  await expect(t.service.start(["a", "b", "c", "d", "e"][started]!)).resolves.toBeTruthy();
});

it("stores snapshots compressed with a checksum and refuses a tampered, oversized or unknown image", async () => {
  const objects = new MemoryObjectStore();
  const t = await setup({}, objects);
  await t.bot("a");
  const lease = await t.service.acquire("a", { holder: "test" });
  await lease.writeFile("note", "original");
  await lease.release();
  const stopped = await t.service.stop(lease.computerId, { snapshot: true });
  const key = stopped.lastSnapshot!.key;
  const saved = (await objects.head(key))!;
  const original = Buffer.from(await (await objects.get(key))!.bytes());
  const image = zstdDecompressSync(original);
  // The checksum is of the stored bytes, and is kept on the record that names the object.
  expect(saved.metadata).toEqual({ encoding: "zstd" });
  const record = await t.server.ctx.docs.get<{ lastSnapshot: { storedSha256?: string } }>(keys.workspace, keys.computer(lease.computerId));
  expect(record!.data.lastSnapshot.storedSha256).toBe(sha256(original));
  expect(stopped.lastSnapshot).toMatchObject({ bytes: image.length, storedBytes: original.length });
  const folder = join(t.server.ctx.config.dataDir, "computers", lease.computerId);
  const refused = async (message: string | RegExp) => {
    await rm(folder, { recursive: true, force: true });
    await expect(t.service.acquire("a", { holder: "test" })).rejects.toMatchObject({ code: "boot_failed",
      message: typeof message === "string" ? expect.stringContaining(message) : expect.stringMatching(message) });
    // Nothing of a refused image is left on the host, and no claim on the disk: it was refused before one.
    expect(await readdir(folder)).toEqual([]);
  };
  const put = (body: Buffer, metadata: Record<string, string> = saved.metadata) => objects.put(key, body, { metadata });

  // A different image of the same size: the checksum catches it.
  const tampered = Buffer.from(image);
  tampered[tampered.length - 2] = tampered[tampered.length - 2]! ^ 1;
  await put(zstdCompressSync(tampered));
  await refused("does not match its checksum");
  expect(await t.service.get(lease.computerId)).toMatchObject({ state: "failed", error: expect.stringContaining("checksum") });

  // A stored object that unpacks to more than the recorded image is stopped at the recorded size.
  await put(zstdCompressSync(Buffer.concat([image, Buffer.alloc(8 * 1024 ** 2)])));
  await refused("larger than recorded");
  await put(zstdCompressSync(image.subarray(0, image.length - 1)));
  await refused("incomplete");
  await put(Buffer.from("not zstd at all"));
  await refused("could not be unpacked");
  await put(original.subarray(0, original.length - 3));
  // Node 26's zstd stream rejects a cut-off frame; Node 24's ends early, and the size check refuses it.
  await refused(/could not be unpacked|incomplete/);
  await put(original, { encoding: "lz9", sha256: sha256(image) });
  await refused("in a way this server does not know");

  // The genuine object restores, and so does a plain image from before snapshots were compressed.
  await put(original);
  const again = await t.service.acquire("a", { holder: "test" });
  expect(Buffer.from(await again.readFile("note")).toString()).toBe("original");
  await again.release();
  // Saved powered off, so the computer may start elsewhere (or here without its local disk) from the snapshot.
  await t.service.stop(lease.computerId, { snapshot: true });
  // A snapshot from before: the image's checksum in the object's metadata, none on the record.
  const { storedSha256: _recorded, sha256: _published, ...legacySnapshot } = record!.data.lastSnapshot as { storedSha256?: string; sha256?: string };
  const current = (await t.server.ctx.docs.get<Record<string, unknown>>(keys.workspace, keys.computer(lease.computerId)))!;
  await t.server.ctx.docs.put(keys.workspace, current.sk, { ...current.data, lastSnapshot: legacySnapshot });
  await put(image, { sha256: sha256(image) });
  await rm(folder, { recursive: true });
  const legacy = await t.service.acquire("a", { holder: "test" });
  expect(Buffer.from(await legacy.readFile("note")).toString()).toBe("original");
});

it("refuses to boot a computer with a larger disk than the server allows, or to restore a larger image", async () => {
  const objects = new MemoryObjectStore();
  const t = await setup({ BOTYARD_COMPUTER_MAX_DISK_MIB: "1024" }, objects);
  await t.bot("big", { diskMiB: 2048 });
  await t.bot("fits", { diskMiB: 1024 });
  await expect(t.service.acquire("big", { holder: "test" })).rejects.toMatchObject({
    code: "boot_failed", message: "This bot's computer asks for a 2048 MiB disk, but this server allows at most 1024 MiB. Lower the bot's disk size, or ask an admin to raise the limit.",
  });
  // A bot saved before disks had a size asks for the default, which is above this server's limit too.
  await t.server.ctx.docs.put(keys.workspace, keys.bot("old"), { id: "old", name: "old", computer: { enabled: true, memoryMiB: 256, distro: "alpine", network: true } });
  await expect(t.service.acquire("old", { holder: "test" })).rejects.toMatchObject({ message: expect.stringContaining("asks for a 2048 MiB disk") });

  const lease = await t.service.acquire("fits", { holder: "test" });
  expect(await t.service.get(lease.computerId)).toMatchObject({ diskMiB: 1024 });
  await lease.release();
  const stopped = await t.service.stop(lease.computerId, { snapshot: true });
  // The record claims an image above the limit: refused before anything is read.
  const doc = (await t.server.ctx.docs.get<Computer>(keys.workspace, keys.computer(lease.computerId)))!;
  await t.server.ctx.docs.put(keys.workspace, doc.sk, { ...doc.data, lastSnapshot: { ...stopped.lastSnapshot!, bytes: 1025 * 1024 ** 2 } });
  await rm(join(t.server.ctx.config.dataDir, "computers", lease.computerId), { recursive: true });
  await expect(t.service.acquire("fits", { holder: "test" })).rejects.toMatchObject({ message: expect.stringContaining("larger than the 1024 MiB this server allows") });
});

it("starts no real computer while the data volume is nearly full", async () => {
  // The mock stands in for a provider with real disks; only those are held to the floor.
  const real = Object.assign(new MockProvider(), { name: "unkernel" as const });
  const boot = async (env: Record<string, string>, provider = real) => {
    const dataDir = await mkdtemp(join(tmpdir(), "botyard-hardening-"));
    dirs.push(dataDir);
    const server = await createTestApp({ modules: [coordinatorModule(provider)], config: { dataDir, hostId: "one", env: { BOTYARD_COMPUTERS: "mock", ...env } } });
    apps.push(server);
    await server.ctx.docs.put(keys.workspace, keys.bot("a"), { id: "a", name: "a", computer: ComputerSpec.parse({}) });
    return server.ctx.services.coordinator!.acquire("a", { holder: "test" });
  };
  // More than any volume has free.
  await expect(boot({ BOTYARD_COMPUTER_MIN_FREE_MIB: String(2 ** 40) })).rejects.toMatchObject({
    code: "capacity", message: expect.stringMatching(/^The server has \d+ MiB of disk space left and starts no computer below 1099511627776 MiB\. An admin needs to free space or enlarge the data volume\.$/),
  });
  await (await boot({ BOTYARD_COMPUTER_MIN_FREE_MIB: "0" })).release();
  await (await boot({ BOTYARD_COMPUTER_MIN_FREE_MIB: String(2 ** 40) }, new MockProvider() as never)).release();
  await expect(boot({ BOTYARD_COMPUTER_MIN_FREE_MIB: "-1" })).rejects.toThrow("BOTYARD_COMPUTER_MIN_FREE_MIB must be a whole number, 0 or more.");
});

it("clears the working files a killed process left in a computer's folder before it boots", async () => {
  const t = await setup();
  await t.bot("a");
  const lease = await t.service.acquire("a", { holder: "test" });
  await lease.writeFile("note", "kept");
  await lease.release();
  await t.service.stop(lease.computerId, { snapshot: true });
  const folder = join(t.server.ctx.config.dataDir, "computers", lease.computerId);
  for (const name of ["mock-disk.json.snap_123", "mock-disk.json.snap_123.zst", "mock-disk.json.host_9", "mock-disk.json.new-77"]) await writeFile(join(folder, name), "left over");
  const again = await t.service.acquire("a", { holder: "test" });
  expect((await readdir(folder)).sort()).toEqual(["mock-disk.json", "mock-disk.json.generation", "mock-disk.json.stamp"]);
  expect(Buffer.from(await again.readFile("note")).toString()).toBe("kept");
});

it("takes a forced stop's snapshot after the guest powered off", async () => {
  const t = await setup();
  await t.bot("a");
  const lease = await t.service.acquire("a", { holder: "test" });
  await lease.writeFile("note", "written during a lease");
  await t.service.stop(lease.computerId, { force: true, snapshot: true });
  const types = (await t.service.events({ computerId: lease.computerId })).map(e => e.type).reverse();
  expect(types.slice(-3)).toEqual(["stopping", "snapshot", "stopped"]);
});

it("hides lease holders, hosts and other people's ids from members, and lets only the owner or an admin force a stop", async () => {
  const t = await setup();
  await t.bot("owned", {}, "usr_owner");
  const lease = await t.service.acquire("owned", { holder: "chat:conv_secret123" });
  const planted = {
    id: "evt_zzzz", computerId: lease.computerId, botId: "owned", type: "lease-expired", at: t.now(), detail: "chat:conv_secret123",
  } satisfies ComputerEvent;
  const evicted = { id: "evt_zzzy", computerId: lease.computerId, botId: "owned", type: "stopping", at: t.now(), detail: "evicted" } satisfies ComputerEvent;
  for (const event of [planted, evicted]) {
    for (const pk of [keys.computerEvents, keys.computerEventsOf(lease.computerId)]) await t.server.ctx.docs.put(pk, keys.computerEvent(event.id), event);
  }

  const member = t.as("usr_other");
  const list = await (await t.call("computers", { headers: member })).json() as { items: Computer[] };
  const raw = JSON.stringify(list);
  expect(raw).not.toContain("conv_secret123");
  expect(list.items[0]).not.toHaveProperty("hostId");
  expect(list.items[0]!.leases[0]!.holder).toBe("in-use");
  expect(JSON.stringify(await (await t.call(`computers/${lease.computerId}`, { headers: member })).json())).not.toContain("conv_secret123");
  const events = JSON.stringify(await (await t.call(`computers/events?computerId=${lease.computerId}`, { headers: member })).json());
  expect(events).toContain("evt_zzzz");
  expect(events).not.toContain("conv_secret123");
  expect(events).not.toContain("lease_");
  // A raw stop reason reaches a member as a plain sentence.
  expect(events).not.toContain('"evicted"');
  expect(events).toContain("Stopped to make room for another computer.");
  // Admins still see everything.
  expect(JSON.stringify(await (await t.call("computers", { headers: t.as("usr_admin", "admin") })).json())).toContain("conv_secret123");

  const forced = await t.call(`computers/${lease.computerId}/stop`, { method: "POST", headers: member, body: { force: true } });
  expect(forced.status).toBe(403);
  expect((await forced.json()).error.code).toBe("not_owner");
  // A plain stop of a leased computer is refused for everyone, as before.
  expect((await t.call(`computers/${lease.computerId}/stop`, { method: "POST", headers: member })).status).toBe(409);
  const byOwner = await t.call(`computers/${lease.computerId}/stop`, { method: "POST", headers: t.as("usr_owner"), body: { force: true, snapshot: false } });
  expect(byOwner.status).toBe(200);
  expect(await byOwner.json()).not.toHaveProperty("hostId");

  // With no lease, anyone may stop it.
  await t.bot("shared");
  const started = await (await t.call("bots/shared/computer/start", { method: "POST", headers: member })).json() as Computer;
  expect(started).not.toHaveProperty("hostId");
  expect((await t.call(`computers/${started.id}/stop`, { method: "POST", headers: member, body: { snapshot: false } })).status).toBe(200);
  // An admin may force-stop a bot with no creator.
  const unowned = await t.service.acquire("shared", { holder: "test" });
  expect((await t.call(`computers/${unowned.computerId}/stop`, { method: "POST", headers: member, body: { force: true } })).status).toBe(403);
  expect((await t.call(`computers/${unowned.computerId}/stop`, { method: "POST", headers: t.as("usr_admin", "admin"), body: { force: true, snapshot: false } })).status).toBe(200);
});

it("lets only the bot's creator or an admin save a running computer's disk", async () => {
  const t = await setup();
  await t.bot("owned", {}, "usr_owner");
  const computer = await t.service.start("owned");
  const snapshot = (userId: string, role: "admin" | "member" = "member") =>
    t.call(`computers/${computer.id}/snapshot`, { method: "POST", headers: t.as(userId, role) });
  const denied = await snapshot("usr_other");
  expect(denied.status).toBe(403);
  expect(await denied.json()).toEqual({ error: { code: "not_owner", message: "Only the bot's creator or an admin can save a running computer's disk." } });
  expect((await t.service.get(computer.id))?.lastSnapshot).toBeUndefined();
  expect((await snapshot("usr_owner")).status).toBe(200);
  expect((await snapshot("usr_admin", "admin")).status).toBe(200);
});

it("copies a running computer's disk only when the copy leaves the free-space floor", async () => {
  // The mock stands in for a provider with real disks; only those are held to the floor.
  const real = Object.assign(new MockProvider(), { name: "unkernel" as const });
  const dataDir = await mkdtemp(join(tmpdir(), "botyard-hardening-"));
  dirs.push(dataDir);
  const server = await createTestApp({ modules: [], config: { dataDir, hostId: "one", env: {} } });
  apps.push(server);
  const limits = { ...coordinatorLimits({}), minFreeMiB: 0 };
  const service = new Coordinator(server.ctx, real, limits);
  await service.initialize();
  try {
    await server.ctx.docs.put(keys.workspace, keys.bot("a"), { id: "a", name: "a", computer: ComputerSpec.parse({}) });
    const lease = await service.acquire("a", { holder: "test" });
    await lease.writeFile("note", "x".repeat(4096));
    // More than any volume has free.
    limits.minFreeMiB = 2 ** 40;
    await expect(service.snapshot(lease.computerId)).rejects.toMatchObject({
      code: "capacity", message: expect.stringMatching(/^Saving the disk of a running computer needs \d+ MiB of disk space, and the server has \d+ MiB left and keeps 1099511627776 MiB free\. An admin needs/),
    });
    expect((await readdir(join(dataDir, "computers", lease.computerId))).sort()).toEqual(["data.img", "data.img.generation"]);
    limits.minFreeMiB = 0;
    expect((await service.snapshot(lease.computerId)).lastSnapshot).toBeDefined();
    await lease.release();
  } finally { await service.shutdown(); }
});

it("keeps the newer local disk when the record of its snapshot could not be saved", async () => {
  const objects = new MemoryObjectStore();
  const t = await setup({}, objects);
  await t.bot("a");
  const docs = t.server.ctx.docs;
  let lease = await t.service.acquire("a", { holder: "test" });
  await lease.writeFile("note", "[1]");
  await lease.release();
  await t.service.stop(lease.computerId);
  lease = await t.service.acquire("a", { holder: "test" });
  await lease.writeFile("note", "[2]");
  await lease.release();
  // The store refuses the write that would name the new snapshot.
  const first = (await t.service.get(lease.computerId))!.lastSnapshot!.key;
  const transact = docs.transact.bind(docs);
  const spy = vi.spyOn(docs, "transact").mockImplementation(async (pk, ops) => {
    const naming = ops.some(op => op.type === "put" && ((op.data as Partial<Computer>).lastSnapshot?.key ?? first) !== first);
    if (naming) throw new Error("The store is unavailable.");
    return transact(pk, ops);
  });
  await expect(t.service.stop(lease.computerId)).rejects.toThrow("saving its disk failed");
  spy.mockRestore();
  const again = await t.service.acquire("a", { holder: "test" });
  expect(Buffer.from(await again.readFile("note")).toString()).toBe("[2]");
  await again.release();
});

it("reserves room for a restored disk before restoring it", async () => {
  // The mock stands in for a provider with real disks; only those are held to the floor.
  const real = Object.assign(new MockProvider(), { name: "unkernel" as const });
  const dataDir = await mkdtemp(join(tmpdir(), "botyard-hardening-"));
  dirs.push(dataDir);
  const server = await createTestApp({ modules: [], config: { dataDir, hostId: "one", env: {} } });
  apps.push(server);
  const limits = { ...coordinatorLimits({}), minFreeMiB: 0, maxDiskMiB: 2 ** 40 };
  const service = new Coordinator(server.ctx, real, limits);
  await service.initialize();
  try {
    const docs = server.ctx.docs;
    await docs.put(keys.workspace, keys.bot("a"), { id: "a", name: "a", computer: ComputerSpec.parse({}) });
    const lease = await service.acquire("a", { holder: "test" });
    await lease.writeFile("note", "kept");
    await lease.release();
    await service.stop(lease.computerId);
    await rm(join(dataDir, "computers", lease.computerId), { recursive: true });
    // The record says the image, and what it is stored as, are larger than any volume has free.
    const record = (await docs.get<Computer>(keys.workspace, keys.computer(lease.computerId)))!;
    await docs.put(keys.workspace, record.sk, { ...record.data, lastSnapshot: { ...record.data.lastSnapshot!, bytes: 2 ** 60, storedBytes: 2 ** 60 } });
    await expect(service.acquire("a", { holder: "test" })).rejects.toMatchObject({
      code: "boot_failed", message: expect.stringContaining("Restoring this computer's disk needs"),
    });
    const failed = (await docs.get<Computer>(keys.workspace, keys.computer(lease.computerId)))!;
    await docs.put(keys.workspace, failed.sk, { ...failed.data, lastSnapshot: record.data.lastSnapshot });
    const again = await service.acquire("a", { holder: "test" });
    expect(Buffer.from(await again.readFile("note")).toString()).toBe("kept");
    await again.release();
  } finally { await service.shutdown(); }
});

it("caps the commands one person, and one computer, runs at once through the exec route", async () => {
  const t = await setup({ BOTYARD_COMPUTER_EXEC_PER_PERSON: "2", BOTYARD_COMPUTER_EXEC_PER_COMPUTER: "3" });
  await t.bot("a");
  await t.bot("b");
  const computer = (await t.service.start("a")).id;
  const exec = (userId: string, command = "sleep 0.3", id = computer) =>
    t.call(`computers/${id}/exec`, { method: "POST", headers: t.as(userId), body: { command } });
  const running = [exec("usr_x"), exec("usr_x")];
  await new Promise(resolve => setTimeout(resolve, 50));
  const third = await exec("usr_x", "true", (await t.service.start("b")).id);
  expect(third.status).toBe(429);
  expect((await third.json()).error.message).toBe("You already have 2 commands running. Wait for one to finish.");
  // The lease names the person, for admins.
  expect((await t.service.get(computer))!.leases.map(lease => lease.holder)).toEqual(["api:exec:usr_x", "api:exec:usr_x"]);
  running.push(exec("usr_y"));
  await new Promise(resolve => setTimeout(resolve, 50));
  const full = await exec("usr_z", "true");
  expect(full.status).toBe(429);
  expect((await full.json()).error.message).toBe("This computer is already running 3 commands. Wait for one to finish.");
  for (const response of await Promise.all(running)) expect(response.status).toBe(200);
  // Finished commands free their places.
  expect((await exec("usr_x", "true")).status).toBe(200);
  expect((await exec("usr_z", "true")).status).toBe(200);
});

it("holds at most a fixed number of leases on one computer", async () => {
  const t = await setup();
  await t.bot("a");
  const leases = [];
  for (let i = 0; i < maxLeases; i++) leases.push(await t.service.acquire("a", { holder: "test" }));
  await expect(t.service.acquire("a", { holder: "test" })).rejects.toMatchObject({ code: "capacity", message: expect.stringContaining(`${maxLeases} times over`) });
  await leases[0]!.release();
  await (await t.service.acquire("a", { holder: "test" })).release();
  for (const lease of leases.slice(1)) await lease.release();
});

it("clears the working copies a killed process left behind when the server starts, but not those of another host's computer", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "botyard-hardening-"));
  dirs.push(dataDir);
  const docs = new MemoryDocumentStore();
  const older = new Date(Date.now() - 10_000);
  for (const id of ["cmp_here", "cmp_there", "cmp_gone"]) {
    await mkdir(join(dataDir, "computers", id), { recursive: true });
    for (const name of ["mock-disk.json", "mock-disk.json.etag", "mock-disk.json.generation", "mock-disk.json.snap_123", "mock-disk.json.new-77", "mock-disk.json.host_9"]) {
      const file = join(dataDir, "computers", id, name);
      await writeFile(file, "x");
      await utimes(file, older, older);
    }
  }
  const at = Date.now();
  await docs.put(keys.workspace, "host#two", { session: "host_two", at });
  await docs.put(keys.workspace, keys.computer("cmp_there"), {
    id: "cmp_there", botId: "there", name: "there-01", state: "ready", provider: "mock", memoryMiB: 256, distro: "alpine",
    leases: [], hostId: "two", createdAt: at, updatedAt: at,
  } satisfies Computer);
  const server = await createTestApp({ modules: [coordinatorModule(new MockProvider())], docs,
    config: { dataDir, hostId: "one", env: { BOTYARD_COMPUTERS: "mock" } } });
  apps.push(server);
  for (const id of ["cmp_here", "cmp_gone"]) expect((await readdir(join(dataDir, "computers", id))).sort()).toEqual(["mock-disk.json", "mock-disk.json.etag", "mock-disk.json.generation"]);
  expect(await readdir(join(dataDir, "computers", "cmp_there"))).toHaveLength(6);
});


it("admits computers within the total memory cap, evicting the idle one that makes room, and names the limit when it refuses", async () => {
  const t = await setup({ BOTYARD_COMPUTER_MAX_TOTAL_MEMORY_MIB: "768" });
  await t.bot("a", { memoryMiB: 512 });
  await t.bot("b", { memoryMiB: 512 });
  await t.bot("small", { memoryMiB: 256 });
  await t.bot("big", { memoryMiB: 1024 });
  await t.service.start("small");
  t.advance(1);
  const lease = await t.service.acquire("a", { holder: "test" });
  await expect(t.service.start("b")).rejects.toMatchObject({ code: "capacity",
    message: "This computer needs 512 MiB of memory, and running computers already use 768 of the 768 MiB this server allows in total (BOTYARD_COMPUTER_MAX_TOTAL_MEMORY_MIB). All available slots are in use." });
  await expect(t.service.start("big")).rejects.toMatchObject({ code: "capacity", message: expect.stringContaining("more than the 768 MiB all computers on this server may use together") });
  await lease.release();
  // Stopping the smaller, older computer would not make room; stopping the other one does.
  await t.service.start("b");
  expect((await t.service.list()).map(c => [c.id, c.state])).toEqual([["cmp_a", "stopped"], ["cmp_b", "idle"], ["cmp_big", "stopped"], ["cmp_small", "idle"]]);
});

it("matches the local disk to its snapshot by checksum, keeps a newer unsaved local disk, and starts fresh when asked", async () => {
  const objects = new MemoryObjectStore();
  const t = await setup({}, objects);
  await t.bot("a");
  let lease = await t.service.acquire("a", { holder: "test" });
  const id = lease.computerId;
  const folder = join(t.server.ctx.config.dataDir, "computers", id);
  await lease.writeFile("note", "[1]");
  await lease.release();
  const first = (await t.service.stop(id)).lastSnapshot!;
  expect(first.sha256).toMatch(/^[0-9a-f]{64}$/);
  expect(JSON.parse(await readFile(join(folder, "mock-disk.json.stamp"), "utf8"))).toEqual({ key: first.key, sha256: first.sha256, etag: expect.any(String) });
  // The store moved to another backend: the same bytes under a new etag. The checksum still matches, so nothing is downloaded.
  await objects.put(first.key, Buffer.from(await (await objects.get(first.key))!.bytes()), { metadata: { encoding: "zstd" } });
  const gets = vi.spyOn(objects, "get");
  lease = await t.service.acquire("a", { holder: "test" });
  await lease.writeFile("note", "[2]");
  await lease.release();
  // Stopped without a snapshot, the local disk holds what the saved one lacks.
  expect(await t.service.stop(id, { snapshot: false })).toMatchObject({ dirtyLocal: true });
  // Even with a stamp from before checksums that names an etag the store no longer has, the older snapshot does not replace it.
  await rm(join(folder, "mock-disk.json.stamp"));
  await writeFile(join(folder, "mock-disk.json.etag"), "an etag from the old store");
  lease = await t.service.acquire("a", { holder: "test" });
  expect(Buffer.from(await lease.readFile("note")).toString()).toBe("[2]");
  await lease.release();
  expect(gets).not.toHaveBeenCalled();
  // A cold start throws the local disk away and restores nothing.
  await t.service.stop(id, { snapshot: false });
  expect(await t.service.start("a", { cold: true })).toMatchObject({ state: "idle", bootKind: "cold" });
  lease = await t.service.acquire("a", { holder: "test" });
  await expect(lease.readFile("note")).rejects.toThrow("does not exist");
  await lease.release();
  expect(gets).not.toHaveBeenCalled();
  // The fresh disk is what the next stop saves.
  expect((await t.service.stop(id)).lastSnapshot!.key).not.toBe(first.key);
});

it("runs at most the configured number of disk transfers at once", async () => {
  const objects = new MemoryObjectStore();
  const t = await setup({ BOTYARD_MAX_DISK_TRANSFERS: "1" }, objects);
  const put = objects.put.bind(objects);
  let active = 0;
  let most = 0;
  vi.spyOn(objects, "put").mockImplementation(async (...args: Parameters<typeof put>) => {
    most = Math.max(most, ++active);
    try {
      await new Promise(resolve => setTimeout(resolve, 20));
      return await put(...args);
    } finally { active--; }
  });
  const ids = [];
  for (const id of ["a", "b", "c"]) {
    await t.bot(id);
    ids.push((await t.service.start(id)).id);
  }
  await Promise.all(ids.map(id => t.service.snapshot(id)));
  expect(most).toBe(1);
  expect(objects.put).toHaveBeenCalledTimes(3);
});

it("fences itself when another server claims its host, reports it, and calls the fence hook", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "botyard-hardening-"));
  dirs.push(dataDir);
  const server = await createTestApp({ modules: [], config: { dataDir, hostId: "one", env: {} } });
  apps.push(server);
  const reasons: string[] = [];
  const service = new Coordinator(server.ctx, new MockProvider(), coordinatorLimits({}), { onFence: reason => reasons.push(reason) });
  await service.initialize();
  try {
    await server.ctx.docs.put(keys.workspace, keys.bot("a"), { id: "a", name: "a", computer: ComputerSpec.parse({}) });
    const lease = await service.acquire("a", { holder: "test" });
    expect(service.health()).toEqual({ ok: true, fenced: false, closing: false });
    await server.ctx.docs.put(keys.workspace, "host#one", { session: "host_other", at: Date.now() });
    await expect(service.tick()).rejects.toMatchObject({ code: "not_running" });
    expect(service.health()).toEqual({ ok: false, fenced: true, closing: true, reason: "Another server took over this host id." });
    expect(reasons).toEqual(["Another server took over this host id."]);
    await expect(lease.exec("true")).rejects.toMatchObject({ code: "not_running" });
  } finally { await service.shutdown(); }
});

it("restarts a computer through the route; only its creator or an admin may restart it cold", async () => {
  const t = await setup();
  await t.bot("a", {}, "usr_owner");
  const lease = await t.service.acquire("a", { holder: "test" });
  await lease.writeFile("note", "kept");
  await lease.release();
  const id = lease.computerId;
  const restart = (userId: string, body: Record<string, unknown>) =>
    t.call(`computers/${id}/restart`, { method: "POST", headers: t.as(userId), body });
  const denied = await restart("usr_other", { cold: true });
  expect(denied.status).toBe(403);
  expect((await denied.json()).error.code).toBe("not_owner");
  expect(await (await restart("usr_other", { snapshot: true })).json()).toMatchObject({ state: "idle", bootKind: "warm" });
  expect((await t.service.events({ computerId: id })).find(e => e.type === "stopping")?.detail).toBe("restart");
  let again = await t.service.acquire("a", { holder: "test" });
  expect(Buffer.from(await again.readFile("note")).toString()).toBe("kept");
  await again.release();
  expect(await (await restart("usr_owner", { cold: true, snapshot: false })).json()).toMatchObject({ state: "idle", bootKind: "cold" });
  again = await t.service.acquire("a", { holder: "test" });
  await expect(again.readFile("note")).rejects.toThrow("does not exist");
  await again.release();
  expect((await t.call("bots/a/computer/start", { method: "POST", headers: t.as("usr_other"), body: { cold: true } })).status).toBe(403);
});

it("ends a command and releases its lease when the client goes away", async () => {
  const t = await setup();
  await t.bot("a");
  const id = (await t.service.start("a")).id;
  const client = new AbortController();
  const began = Date.now();
  const pending = t.server.app.request(`/api/computers/${id}/exec`, {
    method: "POST", body: JSON.stringify({ command: "sleep 30" }), signal: client.signal,
    headers: { "content-type": "application/json", ...t.as("usr_x") },
  });
  await vi.waitFor(async () => expect((await t.service.get(id))!.leases).toHaveLength(1), { timeout: 1000, interval: 5 });
  client.abort();
  await Promise.resolve(pending).catch(() => undefined);
  await vi.waitFor(async () => expect((await t.service.get(id))!.leases).toEqual([]), { timeout: 2000, interval: 5 });
  expect(Date.now() - began).toBeLessThan(5000);
});
