import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { ComputerSpec, CoordinatorPolicy, MemoryObjectStore, keys, type Computer, type ComputerEvent } from "@botyard/core";
import { createTestApp, type BotyardApp } from "../../app.ts";
import { TEST_VIEWER_HEADER } from "../../lib/auth.ts";
import { coordinatorModule } from "./index.ts";
import { MockProvider } from "./mock.ts";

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

it("records a checksum with each snapshot and refuses a tampered or oversized image", async () => {
  const objects = new MemoryObjectStore();
  const t = await setup({}, objects);
  await t.bot("a");
  const lease = await t.service.acquire("a", { holder: "test" });
  await lease.writeFile("note", "original");
  await lease.release();
  const stopped = await t.service.stop(lease.computerId, { snapshot: true });
  const key = stopped.lastSnapshot!.key;
  const saved = (await objects.head(key))!;
  expect(saved.metadata.sha256).toMatch(/^[0-9a-f]{64}$/);

  // Same size, different bytes: the checksum catches it.
  const original = Buffer.from(await (await objects.get(key))!.bytes());
  const tampered = Buffer.from(original);
  tampered[tampered.length - 2] = tampered[tampered.length - 2]! ^ 1;
  await objects.put(key, tampered, { metadata: saved.metadata });
  await rm(join(t.server.ctx.config.dataDir, "computers", lease.computerId), { recursive: true });
  await expect(t.service.acquire("a", { holder: "test" })).rejects.toMatchObject({
    code: "boot_failed", message: expect.stringContaining("does not match its checksum"),
  });
  expect(await t.service.get(lease.computerId)).toMatchObject({ state: "failed", error: expect.stringContaining("checksum") });

  // An image larger than recorded is refused before it is written out.
  await objects.put(key, Buffer.concat([original, Buffer.from("x")]), { metadata: saved.metadata });
  await expect(t.service.acquire("a", { holder: "test" })).rejects.toMatchObject({ message: expect.stringContaining("larger than recorded") });

  // The genuine image restores.
  await objects.put(key, original, { metadata: saved.metadata });
  const again = await t.service.acquire("a", { holder: "test" });
  expect(Buffer.from(await again.readFile("note")).toString()).toBe("original");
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
