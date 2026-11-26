import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { afterEach, expect, it } from "vitest";
import { ComputerSpec, CoordinatorPolicy, MemoryObjectStore, keys, type Computer, type ComputerEvent } from "@botyard/core";
import { createTestApp, type BotyardApp } from "../../app.ts";
import { TEST_VIEWER_HEADER } from "../../lib/auth.ts";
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
  // The checksum is the image's, whatever way it is stored.
  expect(saved.metadata).toEqual({ encoding: "zstd", sha256: sha256(image) });
  expect(stopped.lastSnapshot).toMatchObject({ bytes: image.length, storedBytes: original.length });
  const folder = join(t.server.ctx.config.dataDir, "computers", lease.computerId);
  const refused = async (message: string) => {
    await rm(folder, { recursive: true, force: true });
    await expect(t.service.acquire("a", { holder: "test" })).rejects.toMatchObject({ code: "boot_failed", message: expect.stringContaining(message) });
    // Nothing of a refused image is left on the host.
    expect((await readdir(folder)).filter(name => name !== "mock-disk.json.etag")).toEqual([]);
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
  await refused("could not be unpacked");
  await put(original, { encoding: "lz9", sha256: sha256(image) });
  await refused("in a way this server does not know");

  // The genuine object restores, and so does a plain image from before snapshots were compressed.
  await put(original);
  const again = await t.service.acquire("a", { holder: "test" });
  expect(Buffer.from(await again.readFile("note")).toString()).toBe("original");
  await again.release();
  await t.service.stop(lease.computerId, { snapshot: false });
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
  expect((await readdir(folder)).sort()).toEqual(["mock-disk.json", "mock-disk.json.etag"]);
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
  await t.server.ctx.docs.put(keys.computerEvents, keys.computerEvent("evt_zzzz"), {
    id: "evt_zzzz", computerId: lease.computerId, botId: "owned", type: "lease-expired", at: t.now(), detail: "chat:conv_secret123",
  } satisfies ComputerEvent);

  const member = t.as("usr_other");
  const list = await (await t.call("computers", { headers: member })).json() as { items: Computer[] };
  const raw = JSON.stringify(list);
  expect(raw).not.toContain("conv_secret123");
  expect(list.items[0]).not.toHaveProperty("hostId");
  expect(list.items[0]!.leases[0]!.holder).toBe("in-use");
  expect(JSON.stringify(await (await t.call(`computers/${lease.computerId}`, { headers: member })).json())).not.toContain("conv_secret123");
  const events = JSON.stringify(await (await t.call(`computers/events?computerId=${lease.computerId}`, { headers: member })).json());
  expect(events).not.toContain("conv_secret123");
  expect(events).not.toContain("lease_");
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
