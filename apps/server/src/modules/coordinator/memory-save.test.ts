// Unit tests and seeded simulation for VM memory save/resume (local, cross-host, remote runners, browser).
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ComputerSpec, CoordinatorPolicy, MemoryDocumentStore, MemoryObjectStore,
  computerIdForBot, keys, type Bot, type ObjectStore,
} from "@botyard/core";
import { createTestApp, type BotyardApp } from "../../app.ts";
import { forEachSeed, pickInt, pickOne, simulationParams } from "../../lib/seeded.ts";
import { BrowserDriver } from "./browser.ts";
import { writeDiskStamp } from "./disk-stamp.ts";
import { coordinatorModule } from "./index.ts";
import { clearKwsnapSidecar, memorySaveEncoding, parseMemorySavesEnabled, readKwsnapSidecar, writeKwsnapSidecar } from "./memory-save.ts";
import { MockProvider } from "./mock.ts";
import type { CdpPipe } from "./provider.ts";
import { activePrefix } from "./records.ts";
import { RemoteComputerProvider } from "./remote-provider.ts";
import { createRunnerApp, type RunnerApp } from "./runner-server.ts";

const apps: BotyardApp[] = [];
const runners: RunnerApp[] = [];
const dirs: string[] = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const app of apps.splice(0)) await app.close();
  for (const runner of runners.splice(0)) await runner.shutdown();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function tempDir(prefix: string) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

async function listKeys(store: ObjectStore, prefix: string): Promise<string[]> {
  const out: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await store.list(prefix, { limit: 1000, ...(cursor ? { cursor } : {}) });
    for (const item of page.items) out.push(item.key);
    cursor = page.cursor;
  } while (cursor);
  return out.sort();
}

async function putBot(docs: MemoryDocumentStore, id: string, spec: Partial<Bot["computer"]> = {}) {
  const bot: Bot = {
    id,
    name: id,
    computer: ComputerSpec.parse({ enabled: true, distro: "alpine", memoryMiB: 512, diskMiB: 1024, network: true, ...spec }),
    createdBy: "usr_owner",
  } as Bot;
  await docs.put(keys.workspace, keys.bot(id), bot);
  return bot;
}

async function createHost(options: {
  docs: MemoryDocumentStore;
  objects: ObjectStore;
  now: () => number;
  hostId: string;
  dataDir?: string;
  provider?: MockProvider | RemoteComputerProvider;
  env?: Record<string, string | undefined>;
}) {
  const dataDir = options.dataDir ?? await tempDir(`botyard-memsave-${options.hostId}-`);
  const provider = options.provider ?? new MockProvider({ memorySaves: true });
  const app = await createTestApp({
    modules: [coordinatorModule(provider)],
    docs: options.docs,
    objects: options.objects,
    now: options.now,
    config: {
      dataDir,
      hostId: options.hostId,
      env: { BOTYARD_COMPUTERS: "mock", ...options.env },
    },
  });
  apps.push(app);
  return { app, service: app.ctx.services.coordinator!, provider, dataDir };
}

describe("parseMemorySavesEnabled", () => {
  it("defaults to on and accepts on/off values", () => {
    expect(parseMemorySavesEnabled({})).toBe(true);
    expect(parseMemorySavesEnabled({ BOTYARD_MEMORY_SAVES: "on" })).toBe(true);
    expect(parseMemorySavesEnabled({ BOTYARD_MEMORY_SAVES: "1" })).toBe(true);
    expect(parseMemorySavesEnabled({ BOTYARD_MEMORY_SAVES: "off" })).toBe(false);
    expect(parseMemorySavesEnabled({ BOTYARD_MEMORY_SAVES: "0" })).toBe(false);
    expect(parseMemorySavesEnabled({ BOTYARD_MEMORY_SAVES: "false" })).toBe(false);
    expect(() => parseMemorySavesEnabled({ BOTYARD_MEMORY_SAVES: "maybe" })).toThrow(/BOTYARD_MEMORY_SAVES/);
  });
});

describe("Coordinator local memory saves", () => {
  it("saves memory on idle timeout and resumes with surviving RAM and disk state", async () => {
    let now = 1_800_000_000_000;
    const docs = new MemoryDocumentStore({ now: () => now });
    const objects = new MemoryObjectStore({ now: () => now });
    const provider = new MockProvider({ memorySaves: true });
    const host = await createHost({ docs, objects, now: () => now, hostId: "h1", provider });
    await putBot(docs, "bot-a", { idleShutdownSeconds: 60 });

    const lease1 = await host.service.acquire("bot-a", { holder: "chat:1" });
    const cid = lease1.computerId;
    await lease1.writeFile("data.txt", "disk-v1");
    expect((await lease1.exec("mem-set token=alive-42")).exitCode).toBe(0);
    await lease1.release();

    // Advance past idle timeout and trigger maintenance tick.
    now += 65_000;
    await host.service.tick!();

    const stopped = await host.service.get(cid);
    expect(stopped?.state).toBe("stopped");
    expect(provider.memorySaveCalls).toBe(1);

    // Object store holds one disk snapshot and one paired memory save.
    const storedKeys = await listKeys(objects, `computers/${cid}/`);
    expect(storedKeys.filter(k => k.includes("/disk-"))).toHaveLength(1);
    expect(storedKeys.filter(k => k.includes("/mem-"))).toHaveLength(1);

    // Next acquire resumes from saved memory.
    const lease2 = await host.service.acquire("bot-a", { holder: "chat:2" });
    const resumedView = await host.service.get(cid);
    expect(resumedView?.bootKind).toBe("resumed");
    expect(provider.resumes).toBe(1);
    expect((await lease2.exec("mem-get token")).stdout.trim()).toBe("alive-42");
    expect(new TextDecoder().decode(await lease2.readFile("data.txt"))).toBe("disk-v1");

    const events = await host.service.events({ computerId: cid });
    const bootedEvent = events.find(e => e.type === "booted");
    expect(bootedEvent?.detail).toContain("Resumed from saved memory.");
    await lease2.release();
  });

  it("saves memory on eviction and resumes the evicted computer", async () => {
    let now = 1_800_000_000_000;
    const docs = new MemoryDocumentStore({ now: () => now });
    const objects = new MemoryObjectStore({ now: () => now });
    const provider = new MockProvider({ memorySaves: true });
    const host = await createHost({ docs, objects, now: () => now, hostId: "h1", provider });
    await host.service.setPolicy(CoordinatorPolicy.parse({ maxConcurrent: 1, evictLruWhenFull: true, snapshotOnShutdown: true }));
    await putBot(docs, "bot-a");
    await putBot(docs, "bot-b");

    const leaseA = await host.service.acquire("bot-a", { holder: "chat:a" });
    await leaseA.exec("mem-set state=evicted-ok");
    await leaseA.release();

    // Starting bot-b evicts idle bot-a (saving its memory + disk).
    const leaseB = await host.service.acquire("bot-b", { holder: "chat:b" });
    await leaseB.release();
    expect(provider.memorySaveCalls).toBe(1);

    // Starting bot-a evicts bot-b and resumes bot-a with surviving RAM.
    const leaseA2 = await host.service.acquire("bot-a", { holder: "chat:a2" });
    expect((await host.service.get(leaseA2.computerId))?.bootKind).toBe("resumed");
    expect((await leaseA2.exec("mem-get state")).stdout.trim()).toBe("evicted-ok");
    await leaseA2.release();
  });

  it("does not save memory on explicit stop and deletes any prior memory save when superseded", async () => {
    let now = 1_800_000_000_000;
    const docs = new MemoryDocumentStore({ now: () => now });
    const objects = new MemoryObjectStore({ now: () => now });
    const provider = new MockProvider({ memorySaves: true });
    const host = await createHost({ docs, objects, now: () => now, hostId: "h1", provider });
    await putBot(docs, "bot-a", { idleShutdownSeconds: 60 });

    const lease1 = await host.service.acquire("bot-a", { holder: "chat:1" });
    const cid = lease1.computerId;
    await lease1.exec("mem-set k=v1");
    await lease1.release();

    now += 65_000;
    await host.service.tick!();
    expect((await listKeys(objects, `computers/${cid}/`)).filter(k => k.includes("/mem-"))).toHaveLength(1);

    // Resume, write, then explicitly stop (NOT idle/evicted).
    const lease2 = await host.service.acquire("bot-a", { holder: "chat:2" });
    await lease2.writeFile("after.txt", "yes");
    await lease2.release();
    await host.service.stop(cid);

    const keysAfter = await listKeys(objects, `computers/${cid}/`);
    expect(keysAfter.filter(k => k.includes("/disk-"))).toHaveLength(1);
    expect(keysAfter.filter(k => k.includes("/mem-"))).toHaveLength(0);

    // Next start is warm (disk boot), not resumed.
    const started = await host.service.start("bot-a");
    expect(started.bootKind).toBe("warm");
  });

  it("honours BOTYARD_MEMORY_SAVES=off on both save and resume", async () => {
    let now = 1_800_000_000_000;
    const docs = new MemoryDocumentStore({ now: () => now });
    const objects = new MemoryObjectStore({ now: () => now });
    const dataDir = await tempDir("botyard-memsave-off-");
    const providerOn = new MockProvider({ memorySaves: true });
    const hostOn = await createHost({ docs, objects, now: () => now, hostId: "h1", dataDir, provider: providerOn });
    await putBot(docs, "bot-a", { idleShutdownSeconds: 30 });

    const lease1 = await hostOn.service.acquire("bot-a", { holder: "chat:1" });
    const cid = lease1.computerId;
    await lease1.exec("mem-set x=saved");
    await lease1.release();
    now += 35_000;
    await hostOn.service.tick!();
    expect((await listKeys(objects, `computers/${cid}/`)).filter(k => k.includes("/mem-"))).toHaveLength(1);
    await hostOn.app.close();
    apps.pop();

    // Restart with BOTYARD_MEMORY_SAVES=off: must NOT resume and must NOT save memory on next idle.
    const providerOff = new MockProvider({ memorySaves: true });
    const hostOff = await createHost({
      docs, objects, now: () => now, hostId: "h1", dataDir, provider: providerOff,
      env: { BOTYARD_MEMORY_SAVES: "off" },
    });
    const lease2 = await hostOff.service.acquire("bot-a", { holder: "chat:2" });
    expect((await hostOff.service.get(cid))?.bootKind).toBe("warm");
    expect((await lease2.exec("mem-get x")).stdout).toBe("");
    await lease2.release();

    now += 35_000;
    await hostOff.service.tick!();
    expect(providerOff.memorySaveCalls).toBe(0);
    expect((await listKeys(objects, `computers/${cid}/`)).filter(k => k.includes("/mem-"))).toHaveLength(0);
  });

  it("falls back to normal disk boot when spec changes (memoryMiB, cpus, network) or memory object is corrupted", async () => {
    let now = 1_800_000_000_000;
    const docs = new MemoryDocumentStore({ now: () => now });
    const objects = new MemoryObjectStore({ now: () => now });
    const provider = new MockProvider({ memorySaves: true, cpus: 2 });
    const host = await createHost({ docs, objects, now: () => now, hostId: "h1", provider });
    await putBot(docs, "bot-a", { idleShutdownSeconds: 30, memoryMiB: 512, network: true });

    const lease1 = await host.service.acquire("bot-a", { holder: "chat:1" });
    const cid = lease1.computerId;
    await lease1.writeFile("keep", "persisted");
    await lease1.exec("mem-set ram=before");
    await lease1.release();
    now += 35_000;
    await host.service.tick!();

    // 1. Change memoryMiB -> must skip memory save and boot warm with persisted disk.
    await putBot(docs, "bot-a", { idleShutdownSeconds: 30, memoryMiB: 768, network: true });
    const lease2 = await host.service.acquire("bot-a", { holder: "chat:2" });
    expect((await host.service.get(cid))?.bootKind).toBe("warm");
    expect((await lease2.exec("mem-get ram")).stdout).toBe("");
    expect(new TextDecoder().decode(await lease2.readFile("keep"))).toBe("persisted");
    await lease2.exec("mem-set ram=v2");
    await lease2.release();
    now += 35_000;
    await host.service.tick!();

    // 2. Corrupt the stored memory object -> must fall back cleanly to normal disk boot.
    const memKey = (await listKeys(objects, `computers/${cid}/`)).find(k => k.includes("/mem-"))!;
    await objects.put(memKey, new TextEncoder().encode("corrupted-bytes"));
    const lease3 = await host.service.acquire("bot-a", { holder: "chat:3" });
    expect((await host.service.get(cid))?.bootKind).toBe("warm");
    expect((await lease3.exec("mem-get ram")).stdout).toBe("");
    expect(new TextDecoder().decode(await lease3.readFile("keep"))).toBe("persisted");
    await lease3.release();
  });

  it("resumes on a different host with an empty local dataDir from object storage", async () => {
    let now = 1_800_000_000_000;
    const docs = new MemoryDocumentStore({ now: () => now });
    const objects = new MemoryObjectStore({ now: () => now });
    const providerA = new MockProvider({ memorySaves: true });
    const hostA = await createHost({ docs, objects, now: () => now, hostId: "host-a", provider: providerA });
    await putBot(docs, "bot-a", { idleShutdownSeconds: 30 });

    const lease1 = await hostA.service.acquire("bot-a", { holder: "chat:1" });
    const cid = lease1.computerId;
    await lease1.writeFile("file.txt", "from-a");
    await lease1.exec("mem-set origin=host-a");
    await lease1.release();
    now += 35_000;
    await hostA.service.tick!();

    // Host B has a completely fresh dataDir and its own MockProvider.
    const providerB = new MockProvider({ memorySaves: true });
    const hostB = await createHost({ docs, objects, now: () => now, hostId: "host-b", provider: providerB });
    const lease2 = await hostB.service.acquire("bot-a", { holder: "chat:2" });
    expect((await hostB.service.get(cid))?.bootKind).toBe("resumed");
    expect(providerB.resumes).toBe(1);
    expect((await lease2.exec("mem-get origin")).stdout.trim()).toBe("host-a");
    expect(new TextDecoder().decode(await lease2.readFile("file.txt"))).toBe("from-a");
    await lease2.release();
  });

  it("falls back to normal boot when the local disk was modified after the memory save", async () => {
    let now = 1_800_000_000_000;
    const docs = new MemoryDocumentStore({ now: () => now });
    const objects = new MemoryObjectStore({ now: () => now });
    const provider = new MockProvider({ memorySaves: true });
    const host = await createHost({ docs, objects, now: () => now, hostId: "h1", provider });
    await putBot(docs, "bot-a", { idleShutdownSeconds: 30 });

    const lease1 = await host.service.acquire("bot-a", { holder: "chat:1" });
    const cid = lease1.computerId;
    await lease1.exec("mem-set secret=before-tamper");
    await lease1.release();
    now += 35_000;
    await host.service.tick!();

    // Bump the disk's .kwsnap generation to simulate a disk write after the snapshot.
    const diskPath = join(host.dataDir, "computers", cid, "mock-disk.json");
    const seal = await readKwsnapSidecar(diskPath);
    expect(seal).toBeDefined();
    await writeKwsnapSidecar(diskPath, seal!.uid, seal!.gen + 1);

    const lease2 = await host.service.acquire("bot-a", { holder: "chat:2" });
    expect((await host.service.get(cid))?.bootKind).toBe("warm");
    expect(provider.resumes).toBe(0);
    expect((await lease2.exec("mem-get secret")).stdout).toBe("");
    await lease2.release();
  });

  it("cleans up orphaned memory/disk objects left by a crash mid-save during reconcile", async () => {
    let now = 1_800_000_000_000;
    const docs = new MemoryDocumentStore({ now: () => now });
    const objects = new MemoryObjectStore({ now: () => now });
    const providerA = new MockProvider({ memorySaves: true });
    const hostA = await createHost({ docs, objects, now: () => now, hostId: "host-a", provider: providerA });
    await putBot(docs, "bot-a", { idleShutdownSeconds: 30 });

    const lease1 = await hostA.service.acquire("bot-a", { holder: "chat:1" });
    const cid = lease1.computerId;
    await lease1.writeFile("f", "v1");
    await lease1.release();
    now += 35_000;
    await hostA.service.tick!();

    // Start again, then simulate a SIGKILL crash mid-save: leave an unrecorded mem/disk pair in objects
    // and leave the computer record in "stopping" owned by dead host-a.
    const lease2 = await hostA.service.acquire("bot-a", { holder: "chat:2" });
    await lease2.writeFile("f", "v2");
    await lease2.release();
    const docBeforeCrash = await docs.get<Record<string, unknown>>(keys.workspace, keys.computer(cid));
    const hostDocBeforeCrash = await docs.get<Record<string, unknown>>(keys.workspace, "host#host-a");
    // Zero-budget shutdown kills the local guest without uploading or deleting any object in object storage.
    await hostA.service.shutdown(0);
    await hostA.app.close();
    apps.pop();

    // Restore the crashed state (as if host-a was SIGKILL'd mid-upload before committing the new snapshot).
    await docs.put(keys.workspace, keys.computer(cid), { ...docBeforeCrash!.data, state: "stopping", hostId: "host-a" });
    await docs.put(keys.workspace, "host#host-a", hostDocBeforeCrash!.data);
    await docs.put(keys.workspace, `${activePrefix}${cid}`, { hostId: "host-a" });
    await objects.put(`computers/${cid}/mem-snap_orphan.snap`, new Uint8Array([1, 2, 3]));
    await objects.put(`computers/${cid}/disk-snap_orphan.img`, new Uint8Array([4, 5, 6]));

    // Advance past hostTimeout and boot host-b to reconcile.
    now += 40_000;
    const hostB = await createHost({ docs, objects, now: () => now, hostId: "host-b" });
    await hostB.service.tick!();

    const remaining = await listKeys(objects, `computers/${cid}/`);
    expect(remaining.some(k => k.includes("orphan"))).toBe(false);
    // Original committed snapshot + memory pair stays intact.
    expect(remaining.filter(k => k.includes("/disk-"))).toHaveLength(1);
    expect(remaining.filter(k => k.includes("/mem-"))).toHaveLength(1);
  });

  it("aborts and cleans up local memPath and .tmp only after guest exit when saveMemory times out", async () => {
    let now = 1_800_000_000_000;
    const docs = new MemoryDocumentStore({ now: () => now });
    const objects = new MemoryObjectStore({ now: () => now });
    const mock = new MockProvider({ memorySaves: true });
    let capturedSignal: AbortSignal | undefined;
    let capturedTarget: string | undefined;
    // Simulate a child that stalls past the saveMemory timeout and finishes writing/renaming its
    // .tmp file during guest.stop() before exiting.
    mock.onSaveMemory = (target, opts) => {
      capturedTarget = target;
      capturedSignal = opts?.signal;
      return new Promise<void>(() => {
        // Deliberately never resolves so deadline(poweroffMs) fires.
      });
    };
    const provider: typeof mock = Object.create(mock);
    provider.boot = async (spec, disk, signal, opts) => {
      const guest = await mock.boot(spec, disk, signal, opts);
      const origStop = guest.stop.bind(guest);
      guest.stop = async () => {
        if (capturedTarget) {
          // Late write + rename happening AFTER saveMemory timed out, right before child exits.
          const tmp1 = `${capturedTarget}.abcdef012345.tmp`;
          const tmp2 = `${capturedTarget}.fedcba543210.tmp`;
          await writeFile(tmp1, "late-renamed", { mode: 0o600 });
          await rename(tmp1, capturedTarget);
          await writeFile(tmp2, "dangling-tmp", { mode: 0o600 });
        }
        return origStop();
      };
      return guest;
    };

    const host = await createHost({ docs, objects, now: () => now, hostId: "h1", provider });
    await putBot(docs, "bot-to", { idleShutdownSeconds: 30 });
    const lease = await host.service.acquire("bot-to", { holder: "chat:1" });
    const cid = lease.computerId;
    await lease.writeFile("f.txt", "kept");
    await lease.exec("mem-set x=1");
    await lease.release();

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    now += 35_000;
    const tickWork = host.service.tick!();
    await vi.advanceTimersByTimeAsync(20_000);
    await tickWork;
    vi.useRealTimers();

    expect(capturedSignal?.aborted).toBe(true);
    expect((await host.service.get(cid))?.state).toBe("stopped");
    // No orphaned .memsave or .tmp files left beside the disk.
    const files = await readdir(join(host.dataDir, "computers", cid));
    expect(files.filter(f => f.includes(".memsave"))).toEqual([]);
    // Disk snapshot saved cleanly without a memory save.
    const storedKeys = await listKeys(objects, `computers/${cid}/`);
    expect(storedKeys.filter(k => k.includes("/disk-"))).toHaveLength(1);
    expect(storedKeys.filter(k => k.includes("/mem-"))).toHaveLength(0);
  });

  it("prefers max-lifetime over idle when both deadlines are due at once and never saves memory", async () => {
    let now = 1_800_000_000_000;
    const docs = new MemoryDocumentStore({ now: () => now });
    const objects = new MemoryObjectStore({ now: () => now });
    const provider = new MockProvider({ memorySaves: true });
    const host = await createHost({ docs, objects, now: () => now, hostId: "h1", provider });
    await host.service.setPolicy(CoordinatorPolicy.parse({
      snapshotOnShutdown: true,
      idleTimeoutSeconds: 30,
      maxLifetimeSeconds: 60,
    }));
    await putBot(docs, "bot-ml", { idleShutdownSeconds: 30 });

    const lease1 = await host.service.acquire("bot-ml", { holder: "chat:1" });
    const cid = lease1.computerId;
    await lease1.writeFile("data.txt", "v1");
    await lease1.exec("mem-set ram=should-not-save");
    await lease1.release();

    // Advance past BOTH idle (30s) and maxLifetimeSeconds (60s) before the maintenance tick runs.
    now += 65_000;
    await host.service.tick!();

    expect((await host.service.get(cid))?.state).toBe("stopped");
    expect(provider.memorySaveCalls).toBe(0);
    const storedKeys = await listKeys(objects, `computers/${cid}/`);
    expect(storedKeys.filter(k => k.includes("/disk-"))).toHaveLength(1);
    expect(storedKeys.filter(k => k.includes("/mem-"))).toHaveLength(0);
    const events = await host.service.events({ computerId: cid });
    expect(events.find(e => e.type === "stopping")?.detail).toBe("max-lifetime");

    const lease2 = await host.service.acquire("bot-ml", { holder: "chat:2" });
    expect((await host.service.get(cid))?.bootKind).toBe("warm");
    expect((await lease2.exec("mem-get ram")).stdout).toBe("");
    await lease2.release();
  });
});

describe("Remote runner memory suspend and cross-runner resume", () => {
  it("suspends on runner 1 and resumes on runner 2 with surviving RAM, falling back on CPU mismatch", async () => {
    let now = 1_800_000_000_000;
    const docs = new MemoryDocumentStore({ now: () => now });
    const objects = new MemoryObjectStore({ now: () => now });
    const token = "test-runner-token";

    const r1Dir = await tempDir("botyard-r1-");
    const r2Dir = await tempDir("botyard-r2-");
    const p1 = new MockProvider({ memorySaves: true, cpus: 2 });
    const p2 = new MockProvider({ memorySaves: true, cpus: 2 });
    const runner1 = createRunnerApp({ hostId: "runner-1", token, dataDir: r1Dir, provider: p1 });
    const runner2 = createRunnerApp({ hostId: "runner-2", token, dataDir: r2Dir, provider: p2 });
    runners.push(runner1, runner2);

    let r1Online = true;
    const customFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith("http://runner-1.local")) {
        if (!r1Online) throw new Error("runner-1 offline");
        const path = url.slice("http://runner-1.local".length);
        return runner1.app.request(path, init as RequestInit);
      }
      if (url.startsWith("http://runner-2.local")) {
        const path = url.slice("http://runner-2.local".length);
        return runner2.app.request(path, init as RequestInit);
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const remote = new RemoteComputerProvider({
      urls: ["http://runner-1.local", "http://runner-2.local"],
      token,
      allowInsecureHttp: true,
      fetch: customFetch,
      exitPollMs: 60_000,
    });
    const host = await createHost({ docs, objects, now: () => now, hostId: "api-1", provider: remote });
    await putBot(docs, "bot-r", { idleShutdownSeconds: 30 });

    const lease1 = await host.service.acquire("bot-r", { holder: "chat:1" });
    const cid = lease1.computerId;
    await lease1.writeFile("hello.txt", "from-runner-1");
    await lease1.exec("mem-set pod=runner-1");
    await lease1.release();

    // Idle shutdown suspends on runner-1 and stores memory + disk in object storage.
    now += 35_000;
    await host.service.tick!();
    expect(p1.memorySaveCalls).toBe(1);
    const stored = await listKeys(objects, `computers/${cid}/`);
    expect(stored.filter(k => k.includes("/disk-"))).toHaveLength(1);
    expect(stored.filter(k => k.includes("/mem-"))).toHaveLength(1);

    // Take runner-1 offline so the next start MUST land on runner-2 (cross-runner resume).
    r1Online = false;
    const lease2 = await host.service.acquire("bot-r", { holder: "chat:2" });
    expect((await host.service.get(cid))?.bootKind).toBe("resumed");
    expect(p2.resumes).toBe(1);
    expect((await lease2.exec("mem-get pod")).stdout.trim()).toBe("runner-1");
    expect(new TextDecoder().decode(await lease2.readFile("hello.txt"))).toBe("from-runner-1");
    await lease2.release();

    // Suspend on runner-2, then bring up runner-3 with 4 vCPUs (mismatch) -> must fall back cleanly to warm boot.
    now += 35_000;
    await host.service.tick!();
    expect(p2.memorySaveCalls).toBe(1);

    const r3Dir = await tempDir("botyard-r3-");
    const p3 = new MockProvider({ memorySaves: true, cpus: 4 });
    const runner3 = createRunnerApp({ hostId: "runner-3", token, dataDir: r3Dir, provider: p3 });
    runners.push(runner3);
    const remote3 = new RemoteComputerProvider({
      urls: ["http://runner-3.local"],
      token,
      allowInsecureHttp: true,
      fetch: async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        return runner3.app.request(url.slice("http://runner-3.local".length), init as RequestInit);
      },
      exitPollMs: 60_000,
    });
    await host.app.close();
    apps.pop();
    const host3 = await createHost({ docs, objects, now: () => now, hostId: "api-2", provider: remote3 });
    const lease3 = await host3.service.acquire("bot-r", { holder: "chat:3" });
    expect((await host3.service.get(cid))?.bootKind).toBe("warm");
    expect(p3.resumes).toBe(0);
    expect((await lease3.exec("mem-get pod")).stdout).toBe("");
    expect(new TextDecoder().decode(await lease3.readFile("hello.txt"))).toBe("from-runner-1");
    await lease3.release();
  });

  it("moves the computer out of stopping into failed when runner /memory/suspend answers 404 not_running", async () => {
    let now = 1_800_000_000_000;
    const docs = new MemoryDocumentStore({ now: () => now });
    const objects = new MemoryObjectStore({ now: () => now });
    const token = "test-runner-token";

    const r1Dir = await tempDir("botyard-r-notrunning-");
    const p1 = new MockProvider({ memorySaves: true });
    const runner1 = createRunnerApp({ hostId: "runner-1", token, dataDir: r1Dir, provider: p1 });
    runners.push(runner1);

    const remote = new RemoteComputerProvider({
      urls: ["http://runner-1.local"],
      token,
      allowInsecureHttp: true,
      fetch: async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        return runner1.app.request(url.slice("http://runner-1.local".length), init as RequestInit);
      },
      exitPollMs: 60_000,
    });
    const host = await createHost({ docs, objects, now: () => now, hostId: "api-1", provider: remote });
    await putBot(docs, "bot-nr", { idleShutdownSeconds: 30 });

    const lease = await host.service.acquire("bot-nr", { holder: "chat:1" });
    const cid = lease.computerId;
    await lease.writeFile("data.txt", "before-crash");
    await lease.release();

    // Simulate the guest dying on the runner (or runner restarting) before idle halt runs.
    const entry = runner1.guests.get(cid)!;
    expect(entry).toBeDefined();
    await entry.guest.kill();
    runner1.guests.delete(cid);

    // Halt via idle stop: /memory/suspend answers 404 not_running.
    await expect(host.service.stop(cid, { reason: "idle" })).rejects.toMatchObject({
      name: "CoordinatorError",
      code: "not_running",
    });

    // Record must NOT remain stuck in "stopping": it must be offline/failed and removed from active-computer#.
    const rec = await docs.get<{ state: string; hostId?: string; unsavedSince?: number }>(keys.workspace, keys.computer(cid));
    expect(rec?.data.state).toBe("failed");
    expect(rec?.data.hostId).toBeUndefined();
    expect(rec?.data.unsavedSince).toBeDefined();
    expect(await docs.get(keys.workspace, `${activePrefix}${cid}`)).toBeNull();
  });
});

describe("BrowserDriver suspend and reattach", () => {
  function fakeCdpPipe(options: { reused?: boolean; failVersion?: boolean } = {}) {
    let dataHandler: ((chunk: Uint8Array) => void) | undefined;
    let closeHandler: ((reason: string) => void) | undefined;
    const sent: Array<{ id: number; method: string; params?: Record<string, unknown> }> = [];
    let closed = false;
    let closeCalls = 0;

    const emit = (msg: unknown) => {
      if (closed || !dataHandler) return;
      dataHandler(new TextEncoder().encode(JSON.stringify(msg) + "\0"));
    };

    const pipe: CdpPipe = {
      ...(options.reused ? { reused: true } : {}),
      get closed() { return closed; },
      async write(data: Uint8Array) {
        const raw = new TextDecoder().decode(data).split("\0").filter(Boolean);
        for (const piece of raw) {
          const req = JSON.parse(piece) as { id: number; method: string; params?: Record<string, unknown> };
          sent.push(req);
          if (req.method === "Browser.getVersion") {
            if (options.failVersion) {
              emit({ id: req.id, error: { code: -32000, message: "pipe dead" } });
            } else {
              emit({ id: req.id, result: { product: "Chrome/130.0", protocolVersion: "1.3" } });
            }
          } else if (req.method === "Target.createBrowserContext") {
            emit({ id: req.id, result: { browserContextId: "ctx-1" } });
          } else if (req.method === "Target.createTarget") {
            emit({ id: req.id, result: { targetId: "tgt-1" } });
          } else if (req.method === "Target.attachToTarget") {
            emit({ id: req.id, result: { sessionId: "sess-1" } });
          } else {
            emit({ id: req.id, result: {} });
          }
        }
      },
      onData(cb) { dataHandler = cb; return () => { if (dataHandler === cb) dataHandler = undefined; }; },
      onClose(cb) { closeHandler = cb; return () => { if (closeHandler === cb) closeHandler = undefined; }; },
      async close() {
        closeCalls++;
        if (!closed) {
          closed = true;
          closeHandler?.("closed");
        }
      },
    };
    return { pipe, sent, getCloseCalls: () => closeCalls };
  }

  it("suspends without closing the guest Chromium pipe and reuses a healthy resumed pipe", async () => {
    const initial = fakeCdpPipe();
    const resumed = fakeCdpPipe({ reused: true });
    let opens = 0;
    const driver = new BrowserDriver({
      computerId: "cmp-1",
      memoryMiB: 1024,
      openPipe: async () => {
        opens++;
        return opens === 1 ? initial.pipe : resumed.pipe;
      },
    });

    await driver.prewarm({ profile: "conversation" });
    expect(opens).toBe(1);

    // Suspending detaches the driver WITHOUT calling pipe.close(), leaving Chromium alive in guest RAM.
    await driver.fenceLifecycle("suspend");
    expect(initial.getCloseCalls()).toBe(0);

    // After resume, a fresh driver opens the reused pipe and probes Browser.getVersion.
    const driverAfter = new BrowserDriver({
      computerId: "cmp-1",
      memoryMiB: 1024,
      openPipe: async () => resumed.pipe,
    });
    await driverAfter.prewarm({ profile: "conversation" });
    expect(resumed.sent.some(m => m.method === "Browser.getVersion")).toBe(true);
    expect(resumed.getCloseCalls()).toBe(0);
    await driverAfter.close();
  });

  it("closes a dead reused pipe and cleanly relaunches Chromium fresh", async () => {
    const dead = fakeCdpPipe({ reused: true, failVersion: true });
    const fresh = fakeCdpPipe({ reused: false });
    let opens = 0;
    const driver = new BrowserDriver({
      computerId: "cmp-1",
      memoryMiB: 1024,
      openPipe: async () => {
        opens++;
        return opens === 1 ? dead.pipe : fresh.pipe;
      },
    });

    await driver.prewarm({ profile: "conversation" });
    expect(opens).toBe(2);
    expect(dead.getCloseCalls()).toBe(1);
    expect(fresh.getCloseCalls()).toBe(0);
    await driver.close();
  });
});

describe("Seeded simulation (BOTYARD_RESUME)", () => {
  const params = simulationParams("BOTYARD_RESUME", { runs: 15, steps: 25 });

  it(`preserves resume safety, fallback and zero orphan invariants across ${params.runs} seeded runs`, async () => {
    await forEachSeed("BOTYARD_RESUME", params, async (seed, random) => {
      let now = 1_800_000_000_000 + seed * 1_000_000;
      const docs = new MemoryDocumentStore({ now: () => now });
      const objects = new MemoryObjectStore({ now: () => now });
      const dirA = await tempDir(`botyard-simA-${seed}-`);
      const dirB = await tempDir(`botyard-simB-${seed}-`);

      let cpusA = 2;
      let cpusB = 2;
      let memoryMiB = 512;
      let network = true;
      await putBot(docs, "sim-bot", { idleShutdownSeconds: 30, memoryMiB, network });
      const cid = computerIdForBot("sim-bot");

      const makeProvider = (cpus: number) => new MockProvider({ memorySaves: true, cpus });
      let providerA = makeProvider(cpusA);
      let providerB = makeProvider(cpusB);
      let hostA = await createHost({ docs, objects, now: () => now, hostId: "host-a", dataDir: dirA, provider: providerA });
      let hostB = await createHost({ docs, objects, now: () => now, hostId: "host-b", dataDir: dirB, provider: providerB });

      // Model state: what RAM tag and disk version belong to the currently committed memory save.
      let flushedDiskVal = "";
      let liveDiskVal = "";
      let committedMemTag: string | null = null;
      let committedMemDiskVal: string | null = null;
      let committedMemSpec: { memoryMiB: number; cpus: number; network: boolean } | null = null;
      let memCorrupted = false;
      let memDeletedExternally = false;
      let localDiskTamperedOn: Set<string> = new Set();
      let activeHost: "a" | "b" | null = null;
      let writeSeq = 0;

      const getHost = (which: "a" | "b") => which === "a" ? hostA : hostB;
      const getProvider = (which: "a" | "b") => which === "a" ? providerA : providerB;
      const getCpus = (which: "a" | "b") => which === "a" ? cpusA : cpusB;
      const advanceLive = async (ms: number, liveHosts: Array<"a" | "b">) => {
        let left = ms;
        while (left > 0) {
          const stepMs = Math.min(left, 15_000);
          now += stepMs;
          left -= stepMs;
          for (const w of liveHosts) await getHost(w).service.tick!();
        }
      };

      const assertNoOrphansWhenStopped = async () => {
        const rec = await docs.get<{ state: string; lastSnapshot?: { key: string; memory?: { key: string } } }>(keys.workspace, keys.computer(cid));
        if (!rec || rec.data.state !== "stopped") return;
        const stored = await listKeys(objects, `computers/${cid}/`);
        const expected = new Set<string>();
        if (rec.data.lastSnapshot?.key) expected.add(rec.data.lastSnapshot.key);
        if (rec.data.lastSnapshot?.memory?.key && !memDeletedExternally) expected.add(rec.data.lastSnapshot.memory.key);
        // ZERO orphaned objects: every stored object belongs to the committed snapshot.
        expect(new Set(stored)).toEqual(expected);
        // No memory save may exist without its paired disk snapshot sharing the same snap id.
        if (rec.data.lastSnapshot?.memory) {
          const diskSnap = /disk-(snap_[^.]+)\.img$/.exec(rec.data.lastSnapshot.key)?.[1];
          const memSnap = /mem-(snap_[^.]+)\.snap$/.exec(rec.data.lastSnapshot.memory.key)?.[1];
          expect(diskSnap).toBeTruthy();
          expect(memSnap).toBe(diskSnap);
        }
      };

      for (let step = 0; step < params.steps; step++) {
        const op = pickOne(random, [
          "boot_and_write",
          "concurrent_boot",
          "idle_stop",
          "manual_stop",
          "stop_no_snapshot",
          "spec_change",
          "corrupt_memory",
          "tamper_local_disk",
          "crash_mid_save",
          "switch_host_cpus",
        ] as const);

        if (op === "concurrent_boot" && activeHost === null) {
          const rec = await docs.get<{ dirtyLocal?: boolean }>(keys.workspace, keys.computer(cid));
          if (!rec?.data.dirtyLocal) {
            // Two servers race to boot/resume the same stopped computer concurrently; exactly one wins.
            const [resA, resB] = await Promise.allSettled([
              hostA.service.acquire("sim-bot", { holder: `race-a:${step}` }),
              hostB.service.acquire("sim-bot", { holder: `race-b:${step}` }),
            ]);
            const winners = [
              ...(resA.status === "fulfilled" ? [{ which: "a" as const, lease: resA.value }] : []),
              ...(resB.status === "fulfilled" ? [{ which: "b" as const, lease: resB.value }] : []),
            ];
            expect(winners).toHaveLength(1);
            const winner = winners[0]!;
            activeHost = winner.which;
            const h = getHost(winner.which);
            const view = await h.service.get(cid);
            const ramTag = (await winner.lease.exec("mem-get tag")).stdout.trim();
            const diskFile = await winner.lease.readFile("state").then(b => new TextDecoder().decode(b)).catch(() => "");
            const specMatches = committedMemSpec !== null
              && committedMemSpec.memoryMiB === memoryMiB
              && committedMemSpec.cpus === getCpus(winner.which)
              && committedMemSpec.network === network;
            const tamperedHere = localDiskTamperedOn.has(winner.which);
            const canResume = committedMemTag !== null && specMatches && !memCorrupted && !tamperedHere;
            if (view?.bootKind === "resumed") {
              expect(canResume).toBe(true);
              expect(ramTag).toBe(committedMemTag);
              expect(diskFile).toBe(committedMemDiskVal);
            } else {
              expect(ramTag).toBe("");
              expect(diskFile).toBe(flushedDiskVal);
            }
            localDiskTamperedOn.delete(winner.which);
            writeSeq++;
            const newVal = `v${writeSeq}`;
            const newTag = `tag-${writeSeq}`;
            await winner.lease.writeFile("state", newVal);
            await winner.lease.exec(`mem-set tag=${newTag}`);
            liveDiskVal = newVal;
            await winner.lease.release();
            (h as { _liveTag?: string })._liveTag = newTag;
          }
        } else if (op === "boot_and_write" || activeHost === null && op !== "spec_change" && op !== "corrupt_memory" && op !== "tamper_local_disk" && op !== "switch_host_cpus" && op !== "concurrent_boot") {
          const rec = await docs.get<{ state: string; dirtyLocal?: boolean; dirtyHostId?: string; diskWriter?: { hostId: string } }>(keys.workspace, keys.computer(cid));
          let target: "a" | "b";
          if (activeHost) {
            target = activeHost;
          } else if (rec?.data.dirtyLocal) {
            target = rec.data.dirtyHostId === "host-b" || rec.data.diskWriter?.hostId === "host-b" ? "b" : "a";
          } else {
            target = pickInt(random, 2) === 0 ? "a" : "b";
          }
          const h = getHost(target);
          const wasRunning = activeHost !== null;
          const lease = await h.service.acquire("sim-bot", { holder: `sim:${step}` });
          activeHost = target;

          if (!wasRunning) {
            const view = await h.service.get(cid);
            const ramTag = (await lease.exec("mem-get tag")).stdout.trim();
            const diskFile = await lease.readFile("state").then(b => new TextDecoder().decode(b)).catch(() => "");
            const specMatches = committedMemSpec !== null
              && committedMemSpec.memoryMiB === memoryMiB
              && committedMemSpec.cpus === getCpus(target)
              && committedMemSpec.network === network;
            const tamperedHere = localDiskTamperedOn.has(target);
            const canResume = committedMemTag !== null && specMatches && !memCorrupted && !tamperedHere;

            if (view?.bootKind === "resumed") {
              // INVARIANT 1: Never resume a stale, mismatched, corrupted, or tampered memory save.
              expect(canResume).toBe(true);
              expect(ramTag).toBe(committedMemTag);
              expect(diskFile).toBe(committedMemDiskVal);
            } else {
              // Fallback must always leave RAM clean and disk intact (at last flushed state).
              expect(ramTag).toBe("");
              expect(diskFile).toBe(flushedDiskVal);
            }
            // Once booted, the previous memory save is consumed/invalidated for future boots until re-saved.
            localDiskTamperedOn.delete(target);
          }

          writeSeq++;
          const newVal = `v${writeSeq}`;
          const newTag = `tag-${writeSeq}`;
          await lease.writeFile("state", newVal);
          await lease.exec(`mem-set tag=${newTag}`);
          liveDiskVal = newVal;
          await lease.release();
          // Remember latest RAM tag while running in case idle_stop saves it next.
          (h as { _liveTag?: string })._liveTag = newTag;
        } else if (op === "idle_stop" && activeHost !== null) {
          const h = getHost(activeHost);
          const p = getProvider(activeHost);
          // Randomly inject saveMemory failure to verify clean fallback to normal stop + disk save.
          const injectFail = pickInt(random, 6) === 0;
          p.failSaveMemory = injectFail ? 1 : 0;
          await advanceLive(35_000, ["a", "b"]);
          p.failSaveMemory = 0;

          const liveTag = (h as { _liveTag?: string })._liveTag ?? "";
          flushedDiskVal = liveDiskVal;
          if (injectFail) {
            committedMemTag = null;
            committedMemDiskVal = null;
            committedMemSpec = null;
            memCorrupted = false;
            memDeletedExternally = false;
          } else {
            committedMemTag = liveTag;
            committedMemDiskVal = flushedDiskVal;
            committedMemSpec = { memoryMiB, cpus: getCpus(activeHost), network };
            memCorrupted = false;
            memDeletedExternally = false;
            localDiskTamperedOn.clear();
          }
          activeHost = null;
          await assertNoOrphansWhenStopped();
        } else if (op === "manual_stop" && activeHost !== null) {
          const h = getHost(activeHost);
          await h.service.stop(cid);
          flushedDiskVal = liveDiskVal;
          committedMemTag = null;
          committedMemDiskVal = null;
          committedMemSpec = null;
          memCorrupted = false;
          memDeletedExternally = false;
          localDiskTamperedOn.clear();
          activeHost = null;
          await assertNoOrphansWhenStopped();
        } else if (op === "stop_no_snapshot" && activeHost !== null) {
          const h = getHost(activeHost);
          await h.service.stop(cid, { snapshot: false });
          flushedDiskVal = liveDiskVal;
          // Dirty local disk supersedes any prior memory save; next boot must NOT resume old memory.
          committedMemTag = null;
          committedMemDiskVal = null;
          committedMemSpec = null;
          activeHost = null;
          await assertNoOrphansWhenStopped();
        } else if (op === "spec_change" && activeHost === null) {
          if (pickInt(random, 2) === 0) memoryMiB = memoryMiB === 512 ? 768 : 512;
          else network = !network;
          await putBot(docs, "sim-bot", { idleShutdownSeconds: 30, memoryMiB, network });
        } else if (op === "switch_host_cpus" && activeHost === null) {
          // Restart host B with a toggled CPU count to simulate pod spec change.
          await hostB.app.close();
          apps.splice(apps.indexOf(hostB.app), 1);
          cpusB = cpusB === 2 ? 4 : 2;
          providerB = makeProvider(cpusB);
          hostB = await createHost({ docs, objects, now: () => now, hostId: "host-b", dataDir: dirB, provider: providerB });
        } else if (op === "corrupt_memory" && activeHost === null) {
          const memKey = (await listKeys(objects, `computers/${cid}/`)).find(k => k.includes("/mem-"));
          if (memKey) {
            if (pickInt(random, 2) === 0) {
              await objects.put(memKey, new TextEncoder().encode("bad-zstd"));
            } else {
              await objects.delete(memKey);
              memDeletedExternally = true;
            }
            memCorrupted = true;
          }
        } else if (op === "tamper_local_disk" && activeHost === null) {
          const which = pickInt(random, 2) === 0 ? "a" : "b";
          const diskPath = join(which === "a" ? dirA : dirB, "computers", cid, "mock-disk.json");
          const seal = await readKwsnapSidecar(diskPath);
          if (seal) {
            await writeKwsnapSidecar(diskPath, seal.uid, seal.gen + 1);
            // Tampering a local disk only affects a resume on this host if this host is the current diskWriter
            // (so it boots from local disk instead of replacing it from the verified snapshot in object storage).
            const rec = await docs.get<{ diskWriter?: { hostId: string } }>(keys.workspace, keys.computer(cid));
            if (rec?.data.diskWriter?.hostId === (which === "a" ? "host-a" : "host-b")) {
              localDiskTamperedOn.add(which);
            }
          }
        } else if (op === "crash_mid_save" && activeHost !== null) {
          // Simulate host SIGKILL mid-save after writing orphan objects into object storage.
          const crashing = activeHost;
          const survivor = crashing === "a" ? "b" : "a";
          const crashingHostId = crashing === "a" ? "host-a" : "host-b";
          const rawRec = await docs.get<Record<string, unknown>>(keys.workspace, keys.computer(cid));
          const rawHost = await docs.get<Record<string, unknown>>(keys.workspace, `host#${crashingHostId}`);
          const dying = getHost(crashing);
          await dying.service.shutdown(0);
          await dying.app.close();
          apps.splice(apps.indexOf(dying.app), 1);

          // Restore the pre-shutdown state as "stopping" (SIGKILL mid-upload before commit) plus orphan objects.
          await docs.put(keys.workspace, keys.computer(cid), { ...rawRec!.data, state: "stopping", hostId: crashingHostId });
          await docs.put(keys.workspace, `host#${crashingHostId}`, rawHost!.data);
          await docs.put(keys.workspace, `${activePrefix}${cid}`, { hostId: crashingHostId });
          await objects.put(`computers/${cid}/mem-snap_crash${step}.snap`, new Uint8Array([9, 8, 7]));
          await objects.put(`computers/${cid}/disk-snap_crash${step}.img`, new Uint8Array([6, 5, 4]));

          // Advance past host timeout while keeping survivor alive so survivor reconciles and sweeps orphans.
          await advanceLive(40_000, [survivor]);
          activeHost = null;
          // The computer crashed with unsaved local disk on `crashing`; committed memory save is now stale.
          committedMemTag = null;
          committedMemDiskVal = null;
          committedMemSpec = null;
          await assertNoOrphansWhenStopped();

          // Bring the crashed host back up on its same dataDir (its local disk still has the newest writes).
          if (crashing === "a") {
            providerA = makeProvider(cpusA);
            hostA = await createHost({ docs, objects, now: () => now, hostId: "host-a", dataDir: dirA, provider: providerA });
          } else {
            providerB = makeProvider(cpusB);
            hostB = await createHost({ docs, objects, now: () => now, hostId: "host-b", dataDir: dirB, provider: providerB });
          }
        }
      }

      // Clean shutdown & final orphan check.
      if (activeHost) {
        await getHost(activeHost).service.stop(cid);
        await assertNoOrphansWhenStopped();
      }
      await hostA.app.close();
      await hostB.app.close();
      apps.splice(apps.indexOf(hostA.app), 1);
      apps.splice(apps.indexOf(hostB.app), 1);
    });
  }, 60_000);
});

describe("Seeded runner simulation (BOTYARD_RUNNER_RESUME)", () => {
  const params = simulationParams("BOTYARD_RUNNER_RESUME", { runs: 15, steps: 25 });

  it(`preserves runner fast-path safety, not_running recovery, timeout cleanup, staged caps, and max-lifetime invariants across ${params.runs} seeded runs`, async () => {
    await forEachSeed("BOTYARD_RUNNER_RESUME", params, async (seed, random) => {
      let now = 1_800_000_000_000 + seed * 1_000_000;
      const docs = new MemoryDocumentStore({ now: () => now });
      const objects = new MemoryObjectStore({ now: () => now });
      const token = "sim-runner-token";
      const r1Dir = await tempDir(`botyard-rsim1-${seed}-`);
      const r2Dir = await tempDir(`botyard-rsim2-${seed}-`);
      const localDir = await tempDir(`botyard-rsim-local-${seed}-`);

      const p1 = new MockProvider({ memorySaves: true, cpus: 2 });
      const p2 = new MockProvider({ memorySaves: true, cpus: 2 });
      const runner1 = createRunnerApp({ hostId: "runner-1", token, dataDir: r1Dir, provider: p1, maxStagedMemories: 2, log: () => {} });
      const runner2 = createRunnerApp({ hostId: "runner-2", token, dataDir: r2Dir, provider: p2, maxStagedMemories: 2, log: () => {} });
      runners.push(runner1, runner2);

      let preferredOnline: "both" | "r1" | "r2" = "both";
      const customFetch: typeof globalThis.fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.startsWith("http://runner-1.local")) {
          if (preferredOnline === "r2") throw new Error("runner-1 offline");
          return runner1.app.request(url.slice("http://runner-1.local".length), init as RequestInit);
        }
        if (url.startsWith("http://runner-2.local")) {
          if (preferredOnline === "r1") throw new Error("runner-2 offline");
          return runner2.app.request(url.slice("http://runner-2.local".length), init as RequestInit);
        }
        throw new Error(`Unexpected URL: ${url}`);
      };

      const remote = new RemoteComputerProvider({
        urls: ["http://runner-1.local", "http://runner-2.local"],
        token,
        allowInsecureHttp: true,
        fetch: customFetch,
        exitPollMs: 60_000,
      });
      const host = await createHost({ docs, objects, now: () => now, hostId: "api-sim", provider: remote });
      await putBot(docs, "rsim-bot", { idleShutdownSeconds: 30, memoryMiB: 512, network: true });
      const cid = computerIdForBot("rsim-bot");

      // Also keep a local host on a separate bot for local saveMemory timeout coverage in the simulation.
      const localMock = new MockProvider({ memorySaves: true, cpus: 2 });
      let localLateTarget: string | undefined;
      const localProvider: typeof localMock = Object.create(localMock);
      localProvider.boot = async (spec, disk, signal, opts) => {
        const guest = await localMock.boot(spec, disk, signal, opts);
        const origStop = guest.stop.bind(guest);
        guest.stop = async () => {
          if (localLateTarget) {
            const tmp = `${localLateTarget}.abc123.tmp`;
            await writeFile(tmp, "late-write", { mode: 0o600 });
            await rename(tmp, localLateTarget);
            await writeFile(`${localLateTarget}.def456.tmp`, "dangling", { mode: 0o600 });
            localLateTarget = undefined;
          }
          return origStop();
        };
        return guest;
      };
      const localDocs = new MemoryDocumentStore({ now: () => now });
      const localObjects = new MemoryObjectStore({ now: () => now });
      const localHost = await createHost({ docs: localDocs, objects: localObjects, now: () => now, hostId: "local-sim", dataDir: localDir, provider: localProvider });
      await putBot(localDocs, "lsim-bot", { idleShutdownSeconds: 30, memoryMiB: 512, network: true });
      const lcid = computerIdForBot("lsim-bot");

      let running = false;
      let flushedDiskVal = "";
      let liveDiskVal = "";
      let liveTag = "";
      let committedMemTag: string | null = null;
      let committedMemDiskVal: string | null = null;
      let memCorrupted = false;
      let tamperedRunners = new Set<string>();
      let writeSeq = 0;

      const runnerFiles = async (dir: string, id: string) =>
        (await readdir(join(dir, "computers", id)).catch(() => []));

      const assertInvariants = async () => {
        const rec = await docs.get<{
          state: string;
          hostId?: string;
          lastSnapshot?: { key: string; bytes: number; storedSha256?: string; memory?: { key: string; diskUid: string; diskGen: number } };
        }>(keys.workspace, keys.computer(cid));
        if (rec) {
          // INVARIANT: Never stuck in "stopping".
          expect(rec.data.state).not.toBe("stopping");
          if (rec.data.state === "stopped") {
            const stored = await listKeys(objects, `computers/${cid}/`);
            const expected = new Set<string>();
            if (rec.data.lastSnapshot?.key) expected.add(rec.data.lastSnapshot.key);
            if (rec.data.lastSnapshot?.memory?.key) expected.add(rec.data.lastSnapshot.memory.key);
            // INVARIANT: No orphaned objects in object storage.
            expect(new Set(stored)).toEqual(expected);
            // INVARIANT: No orphaned mem-export or .tmp files on runners.
            for (const dir of [r1Dir, r2Dir]) {
              const files = await runnerFiles(dir, cid);
              expect(files.filter(f => f.includes(".mem-export-") || f.endsWith(".tmp"))).toEqual([]);
            }
          }
        }
        const localFiles = await runnerFiles(localDir, lcid);
        expect(localFiles.filter(f => f.includes(".memsave"))).toEqual([]);
      };

      const stepAdvance = async (ms: number) => {
        let left = ms;
        while (left > 0) {
          const chunk = Math.min(left, 15_000);
          now += chunk;
          left -= chunk;
          await host.service.tick!();
        }
      };

      for (let step = 0; step < params.steps; step++) {
        const op = pickOne(random, [
          "boot_and_write",
          "idle_suspend",
          "max_lifetime_stop",
          "suspend_not_running",
          "tamper_fastpath",
          "staged_memory_replacement",
          "save_memory_timeout",
          "switch_runner",
          "corrupt_memory",
        ] as const);

        if (op === "boot_and_write" || (!running && (op === "idle_suspend" || op === "max_lifetime_stop" || op === "suspend_not_running"))) {
          const rec = await docs.get<{ state: string; dirtyLocal?: boolean; dirtyRunnerId?: string; runnerId?: string }>(keys.workspace, keys.computer(cid));
          // Make sure the required dirty runner (if any) is reachable.
          if (rec?.data.dirtyLocal && rec.data.dirtyRunnerId === "runner-1" && preferredOnline === "r2") preferredOnline = "both";
          if (rec?.data.dirtyLocal && rec.data.dirtyRunnerId === "runner-2" && preferredOnline === "r1") preferredOnline = "both";

          const wasRunning = running;
          const lease = await host.service.acquire("rsim-bot", { holder: `rsim:${step}` });
          running = true;

          if (!wasRunning) {
            const view = await host.service.get(cid);
            const afterRec = await docs.get<{ runnerId?: string }>(keys.workspace, keys.computer(cid));
            const landedRunner = afterRec?.data.runnerId ?? "";
            const ramTag = (await lease.exec("mem-get tag")).stdout.trim();
            const diskFile = await lease.readFile("state").then(b => new TextDecoder().decode(b)).catch(() => "");
            const canResume = committedMemTag !== null && !memCorrupted && !tamperedRunners.has(landedRunner);
            if (view?.bootKind === "resumed") {
              // INVARIANT: Never resume a stale, corrupted, or tampered save.
              expect(canResume).toBe(true);
              expect(ramTag).toBe(committedMemTag);
              expect(diskFile).toBe(committedMemDiskVal);
            } else {
              expect(ramTag).toBe("");
            }
            tamperedRunners.delete(landedRunner);
          }

          writeSeq++;
          const newVal = `val-${String(writeSeq).padStart(4, "0")}`;
          const newTag = `tag-${writeSeq}`;
          await lease.writeFile("state", newVal);
          await lease.exec(`mem-set tag=${newTag}`);
          liveDiskVal = newVal;
          liveTag = newTag;
          await lease.release();
        } else if (op === "idle_suspend" && running) {
          await stepAdvance(35_000);
          running = false;
          flushedDiskVal = liveDiskVal;
          committedMemTag = liveTag;
          committedMemDiskVal = flushedDiskVal;
          memCorrupted = false;
          tamperedRunners.clear();
        } else if (op === "max_lifetime_stop" && running) {
          const savesBefore = p1.memorySaveCalls + p2.memorySaveCalls;
          await host.service.setPolicy(CoordinatorPolicy.parse({
            snapshotOnShutdown: true,
            idleTimeoutSeconds: 30,
            maxLifetimeSeconds: 60,
          }));
          // Advance past both idle (30s) and max-lifetime (60s) in a single tick.
          now += 65_000;
          await host.service.tick!();
          await host.service.setPolicy(CoordinatorPolicy.parse({ snapshotOnShutdown: true, idleTimeoutSeconds: 30 }));
          // INVARIANT: max-lifetime NEVER saves memory.
          expect(p1.memorySaveCalls + p2.memorySaveCalls).toBe(savesBefore);
          const stored = await listKeys(objects, `computers/${cid}/`);
          expect(stored.filter(k => k.includes("/mem-"))).toHaveLength(0);
          running = false;
          flushedDiskVal = liveDiskVal;
          committedMemTag = null;
          committedMemDiskVal = null;
          memCorrupted = false;
          tamperedRunners.clear();
        } else if (op === "suspend_not_running" && running) {
          const rec = await docs.get<{ runnerId?: string }>(keys.workspace, keys.computer(cid));
          const activeRunner = rec?.data.runnerId === "runner-2" ? runner2 : runner1;
          const entry = activeRunner.guests.get(cid);
          if (entry) {
            await entry.guest.kill();
            activeRunner.guests.delete(cid);
          }
          await expect(host.service.stop(cid, { reason: "idle" })).rejects.toMatchObject({
            name: "CoordinatorError",
            code: "not_running",
          });
          // INVARIANT: Never stuck in "stopping"; moved immediately to "failed" & active index cleared.
          const after = await docs.get<{ state: string; hostId?: string }>(keys.workspace, keys.computer(cid));
          expect(after?.data.state).toBe("failed");
          expect(after?.data.hostId).toBeUndefined();
          expect(await docs.get(keys.workspace, `${activePrefix}${cid}`)).toBeNull();
          running = false;
          committedMemTag = null;
          committedMemDiskVal = null;
          // Restore clean state if we have a snapshot, or boot will reuse the runner's disk.
          if (flushedDiskVal) {
            await host.service.start("rsim-bot", { discardDirty: true });
            await host.service.stop(cid);
            liveDiskVal = flushedDiskVal;
          }
        } else if (op === "tamper_fastpath" && !running) {
          const rec = await docs.get<{
            lastSnapshot?: { key: string; bytes: number; storedSha256?: string; memory?: { diskUid: string; diskGen: number } };
          }>(keys.workspace, keys.computer(cid));
          const snap = rec?.data.lastSnapshot;
          if (snap?.storedSha256 && snap.memory) {
            const targetIdx = pickInt(random, 2);
            const targetRunner = targetIdx === 0 ? runner1 : runner2;
            const targetDir = targetIdx === 0 ? r1Dir : r2Dir;
            const targetId = targetIdx === 0 ? "runner-1" : "runner-2";
            const diskPath = join(targetDir, "computers", cid, "data.img");
            const existingText = await readFile(diskPath, "utf8").catch(() => undefined);
            if (existingText && Buffer.byteLength(existingText) === snap.bytes && existingText.includes(Buffer.from(flushedDiskVal).toString("base64"))) {
              // Tamper disk at CONSTANT SIZE + remove or mismatch .kwsnap while keeping matching .stamp.
              const fakeVal = `bad-${flushedDiskVal.slice(4)}`;
              const tampered = existingText.replace(Buffer.from(flushedDiskVal).toString("base64"), Buffer.from(fakeVal).toString("base64"));
              expect(Buffer.byteLength(tampered)).toBe(snap.bytes);
              await writeFile(diskPath, tampered, { mode: 0o600 });
              await writeDiskStamp(diskPath, { key: snap.key, sha256: snap.storedSha256 });
              const missingKwsnap = pickInt(random, 2) === 0;
              if (missingKwsnap) {
                await clearKwsnapSidecar(diskPath);
              } else {
                await writeKwsnapSidecar(diskPath, snap.memory.diskUid, snap.memory.diskGen + 1);
              }
              // Direct fast-path probe with invalid body MUST fail with 422 and never synthesize .kwsnap.
              const probe = await targetRunner.app.request(`/v1/guests/${cid}/snapshot/import`, {
                method: "POST",
                headers: {
                  Authorization: `Bearer ${token}`,
                  "x-botyard-bytes": String(snap.bytes),
                  "x-botyard-encoding": "zstd",
                  "x-botyard-sha256": snap.storedSha256,
                  "x-botyard-key": snap.key,
                  "x-botyard-disk-uid": snap.memory.diskUid,
                  "x-botyard-disk-gen": String(snap.memory.diskGen),
                },
                body: new TextEncoder().encode("bogus"),
              });
              expect(probe.status).toBe(422);
              if (missingKwsnap) {
                expect(await readKwsnapSidecar(diskPath)).toBeUndefined();
              }
              tamperedRunners.add(targetId);
            }
          }
        } else if (op === "staged_memory_replacement" && !running) {
          const targetIdx = pickInt(random, 2);
          const targetRunner = targetIdx === 0 ? runner1 : runner2;
          const targetDir = targetIdx === 0 ? r1Dir : r2Dir;
          const raw = new TextEncoder().encode(`sim-staged-${seed}-${step}`);
          const compressed = zstdCompressSync(raw);
          const sha256 = createHash("sha256").update(compressed).digest("hex");
          const headers = {
            Authorization: `Bearer ${token}`,
            "x-botyard-bytes": String(raw.byteLength),
            "x-botyard-encoding": memorySaveEncoding,
            "x-botyard-sha256": sha256,
          };
          // Replace twice for the same computer + push past maxStagedMemories (2) across other ids.
          const rA = await targetRunner.app.request(`/v1/guests/${cid}/memory/import`, { method: "POST", headers, body: new Uint8Array(compressed) });
          expect(rA.status).toBe(200);
          const rB = await targetRunner.app.request(`/v1/guests/${cid}/memory/import`, { method: "POST", headers, body: new Uint8Array(compressed) });
          expect(rB.status).toBe(200);
          const stagedForCid = (await runnerFiles(targetDir, cid)).filter(f => f.includes(".mem-import-"));
          expect(stagedForCid).toHaveLength(1);
          const rC = await targetRunner.app.request("/v1/guests/cmp_other_a/memory/import", { method: "POST", headers, body: new Uint8Array(compressed) });
          expect(rC.status).toBe(200);
          const rD = await targetRunner.app.request("/v1/guests/cmp_other_b/memory/import", { method: "POST", headers, body: new Uint8Array(compressed) });
          expect(rD.status).toBe(200);
          // Overall cap (2) evicted cid's staged memory and deleted its file on disk.
          expect((await runnerFiles(targetDir, cid)).filter(f => f.includes(".mem-import-"))).toEqual([]);
        } else if (op === "save_memory_timeout") {
          // Exercise local saveMemory timeout + late .tmp/rename cleanup.
          localMock.onSaveMemory = (target) => {
            localLateTarget = target;
            return new Promise<void>(() => {});
          };
          const lLease = await localHost.service.acquire("lsim-bot", { holder: `to:${step}` });
          await lLease.writeFile("f", `v${step}`);
          await lLease.release();
          vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
          now += 35_000;
          const tickWork = localHost.service.tick!();
          await vi.advanceTimersByTimeAsync(20_000);
          await tickWork;
          vi.useRealTimers();
          localMock.onSaveMemory = undefined;
          expect((await localHost.service.get(lcid))?.state).toBe("stopped");
          expect((await runnerFiles(localDir, lcid)).filter(f => f.includes(".memsave"))).toEqual([]);
        } else if (op === "switch_runner" && !running) {
          preferredOnline = pickOne(random, ["both", "r1", "r2"] as const);
        } else if (op === "corrupt_memory" && !running) {
          const memKey = (await listKeys(objects, `computers/${cid}/`)).find(k => k.includes("/mem-"));
          if (memKey) {
            await objects.put(memKey, new TextEncoder().encode("corrupt"));
            memCorrupted = true;
          }
        }

        await assertInvariants();
      }

      preferredOnline = "both";
      if (running) {
        await host.service.stop(cid);
        running = false;
      }
      await assertInvariants();
      await host.app.close();
      await localHost.app.close();
      await runner1.shutdown();
      await runner2.shutdown();
      apps.splice(apps.indexOf(host.app), 1);
      apps.splice(apps.indexOf(localHost.app), 1);
      runners.splice(runners.indexOf(runner1), 1);
      runners.splice(runners.indexOf(runner2), 1);
    });
  }, 60_000);
});
