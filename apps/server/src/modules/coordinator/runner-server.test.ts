import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { zstdCompressSync } from "node:zlib";
import { Bot, ComputerSpec, MemoryDocumentStore, MemoryObjectStore, keys, type ExecResult } from "@botyard/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestApp } from "../../app.ts";
import { Coordinator } from "./coordinator.ts";
import { MockProvider } from "./mock.ts";
import {
  DEFAULT_DETACH_GRACE_MS, MAX_DETACH_GRACE_MS, guestFileLimit, parseDetachGraceMsValue, resolveDetachGraceMs,
  type ComputerProvider, type GuestStats, type RunningGuestInfo,
} from "./provider.ts";
import { createRunnerApp, startRunner, validateComputerId, type RunnerApp } from "./runner-server.ts";
import { clearKwsnapSidecar, memorySaveEncoding, readKwsnapSidecar, writeKwsnapSidecar } from "./memory-save.ts";
import { writeDiskStamp } from "./disk-stamp.ts";
import { RemoteComputerProvider } from "./remote-provider.ts";
import { packImage, sparseSnapshotEncoding } from "./snapshot.ts";
import { UnkernelProvider } from "./unkernel.ts";

const TEST_TOKEN = "runner-secret-token-0123456789abcdef";
const TEST_SPEC = ComputerSpec.parse({ distro: "alpine", memoryMiB: 256, diskMiB: 128 });

let tempDirs: string[] = [];
let runners: RunnerApp[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "botyard-runner-test-"));
  tempDirs.push(dir);
  return dir;
}

function makeRunner(options: {
  dataDir: string;
  provider?: ComputerProvider;
  hostId?: string;
  token?: string;
  maxConcurrent?: number;
  shutdownPoweroffMs?: number;
  detachGraceMs?: number;
  statfs?: (path: string) => Promise<{ bavail: number; bsize: number }>;
  maxStagedMemories?: number;
}) {
  const runner = createRunnerApp({
    hostId: options.hostId ?? "runner-test-1",
    token: options.token ?? TEST_TOKEN,
    dataDir: options.dataDir,
    provider: options.provider ?? new MockProvider(),
    ...(options.maxConcurrent !== undefined ? { maxConcurrent: options.maxConcurrent } : {}),
    ...(options.shutdownPoweroffMs !== undefined ? { shutdownPoweroffMs: options.shutdownPoweroffMs } : {}),
    ...(options.detachGraceMs !== undefined ? { detachGraceMs: options.detachGraceMs } : {}),
    ...(options.statfs ? { statfs: options.statfs } : {}),
    ...(options.maxStagedMemories !== undefined ? { maxStagedMemories: options.maxStagedMemories } : {}),
    log: () => {},
  });
  runners.push(runner);
  return runner;
}

function authHeaders(token = TEST_TOKEN, json = true): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    ...(json ? { "Content-Type": "application/json" } : {}),
  };
}

afterEach(async () => {
  for (const runner of runners) {
    await runner.shutdown();
  }
  runners = [];
  for (const dir of tempDirs) {
    await rm(dir, { recursive: true, force: true });
  }
  tempDirs = [];
});

describe("runner-server HTTP RPC", () => {
  it("exposes public /healthz without auth and enforces Bearer token on /v1/*", async () => {
    const dataDir = await makeTempDir();
    const runner = makeRunner({ dataDir, maxConcurrent: 4 });

    // /healthz is public.
    const health = await runner.app.request("/healthz");
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({
      ok: true,
      hostId: "runner-test-1",
      runningCount: 0,
      maxConcurrent: 4,
    });

    // Missing Authorization header -> 401.
    const missing = await runner.app.request("/v1/guests");
    expect(missing.status).toBe(401);
    expect(await missing.json()).toMatchObject({ error: { code: "unauthorized" } });

    // Wrong scheme -> 401.
    const badScheme = await runner.app.request("/v1/guests", {
      headers: { Authorization: `Basic ${TEST_TOKEN}` },
    });
    expect(badScheme.status).toBe(401);
    expect(await badScheme.json()).toMatchObject({ error: { code: "unauthorized" } });

    // Wrong token (same and different lengths) -> 401.
    const wrongShort = await runner.app.request("/v1/guests", {
      headers: { Authorization: "Bearer nope" },
    });
    expect(wrongShort.status).toBe(401);

    const wrongSameLen = await runner.app.request("/v1/guests", {
      headers: { Authorization: `Bearer ${"x".repeat(TEST_TOKEN.length)}` },
    });
    expect(wrongSameLen.status).toBe(401);

    // Valid token -> 200.
    const ok = await runner.app.request("/v1/guests", { headers: authHeaders(TEST_TOKEN, false) });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({
      hostId: "runner-test-1",
      maxConcurrent: 4,
      detachGraceMs: 300_000,
      items: [],
    });
  });

  it("supports full guest lifecycle: boot -> list -> exec -> write/read -> sync -> stats -> lease renew -> stop -> kill", async () => {
    const dataDir = await makeTempDir();
    const provider = new MockProvider();
    provider.stats = { rssMiB: 123.5, diskAllocatedBytes: 4096 };
    const renewSpy = vi.fn();
    (provider as ComputerProvider).renewHostLease = renewSpy;

    // A short detach grace so the API's own renewal (45 s) is what reaches the provider.
    const runner = makeRunner({ dataDir, provider, maxConcurrent: 3, detachGraceMs: 1_000 });

    // 1. Boot with remote/relative disk path -> resolves safely under dataDir/computers/<id>/data.img.
    const bootRes = await runner.app.request("/v1/guests/cmp_alpha-1/boot", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({
        spec: TEST_SPEC,
        disk: "/some-api-pod/computers/cmp_alpha-1/data.img",
        ownerSession: "sess-alpha",
      }),
    });
    expect(bootRes.status).toBe(200);
    const bootBody = (await bootRes.json()) as { hostId: string; incarnation: string };
    expect(bootBody).toEqual({ hostId: "runner-test-1", incarnation: expect.any(String), detachGraceMs: 1_000 });
    expect(bootBody.incarnation.length).toBeGreaterThan(0);
    expect(runner.guests.size).toBe(1);
    expect(runner.guests.get("cmp_alpha-1")?.disk).toBe(join(dataDir, "computers", "cmp_alpha-1", "data.img"));

    // Health reflects runningCount = 1.
    const health = await runner.app.request("/healthz");
    expect(await health.json()).toEqual({
      ok: true,
      hostId: "runner-test-1",
      runningCount: 1,
      maxConcurrent: 3,
    });

    // 2. List running guests.
    const listRes = await runner.app.request("/v1/guests", { headers: authHeaders(TEST_TOKEN, false) });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { hostId: string; maxConcurrent: number; items: RunningGuestInfo[] };
    expect(listBody.hostId).toBe("runner-test-1");
    expect(listBody.items).toEqual([
      {
        computerId: "cmp_alpha-1",
        hostId: "runner-test-1",
        incarnation: bootBody.incarnation,
        ownerSession: "sess-alpha",
        memoryMiB: 256,
        rssMiB: 123.5,
        diskAllocatedBytes: 4096,
      },
    ]);

    const alphaFenceHeaders = (json = true) => ({
      ...authHeaders(TEST_TOKEN, json),
      "x-botyard-incarnation": bootBody.incarnation,
      "x-botyard-owner-session": "sess-alpha",
    });

    // 3. Exec command.
    const execRes = await runner.app.request("/v1/guests/cmp_alpha-1/exec", {
      method: "POST",
      headers: alphaFenceHeaders(),
      body: JSON.stringify({ command: "echo hello-runner", options: { timeoutMs: 5000 } }),
    });
    expect(execRes.status).toBe(200);
    const execBody = (await execRes.json()) as ExecResult;
    expect(execBody).toEqual({ stdout: "hello-runner\n", stderr: "", exitCode: 0, timedOut: false });

    // 4. Write binary bytes & read them back raw.
    const payload = new Uint8Array([0, 1, 2, 127, 128, 255, 65, 66, 67]);
    const writeRes = await runner.app.request("/v1/guests/cmp_alpha-1/write", {
      method: "POST",
      headers: alphaFenceHeaders(),
      body: JSON.stringify({
        path: "/workspace/bin.dat",
        contentBase64: Buffer.from(payload).toString("base64"),
      }),
    });
    expect(writeRes.status).toBe(200);
    expect(await writeRes.json()).toEqual({ ok: true });

    const readRes = await runner.app.request("/v1/guests/cmp_alpha-1/read", {
      method: "POST",
      headers: alphaFenceHeaders(),
      body: JSON.stringify({ path: "/workspace/bin.dat" }),
    });
    expect(readRes.status).toBe(200);
    expect(readRes.headers.get("content-type")).toBe("application/octet-stream");
    expect(new Uint8Array(await readRes.arrayBuffer())).toEqual(payload);

    // 5. Reject write > 5 MiB (guestFileLimit) with 413.
    const oversized = Buffer.alloc(guestFileLimit + 1, 0x41);
    const tooLargeRes = await runner.app.request("/v1/guests/cmp_alpha-1/write", {
      method: "POST",
      headers: alphaFenceHeaders(),
      body: JSON.stringify({
        path: "/workspace/huge.bin",
        contentBase64: oversized.toString("base64"),
      }),
    });
    expect(tooLargeRes.status).toBe(413);
    expect(await tooLargeRes.json()).toMatchObject({ error: { code: "file_too_large" } });

    // 6. Sync inside computer's own directory.
    const syncRes = await runner.app.request("/v1/guests/cmp_alpha-1/sync", {
      method: "POST",
      headers: alphaFenceHeaders(),
      body: JSON.stringify({ copy: "snapshot-1.img" }),
    });
    expect(syncRes.status).toBe(200);
    expect(await syncRes.json()).toEqual({ ok: true });
    const syncedPath = join(dataDir, "computers", "cmp_alpha-1", "snapshot-1.img");
    expect((await stat(syncedPath)).isFile()).toBe(true);
    expect(await readFile(syncedPath, "utf8")).toContain("/workspace/bin.dat");

    // 7. Stats.
    const statsRes = await runner.app.request("/v1/guests/cmp_alpha-1/stats", {
      headers: alphaFenceHeaders(false),
    });
    expect(statsRes.status).toBe(200);
    expect((await statsRes.json()) as GuestStats).toEqual({ rssMiB: 123.5, diskAllocatedBytes: 4096 });

    // 8. Lease renew requires ownerSession; valid ownerSession forwards renewal.
    const sessionlessRenew = await runner.app.request("/v1/lease/renew", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ remainingMs: 45_000 }),
    });
    expect(sessionlessRenew.status).toBe(400);
    expect(await sessionlessRenew.json()).toEqual({
      error: { code: "invalid_request", message: "ownerSession is required" },
    });
    // Only the boot's own detach-grace renewal so far.
    expect(renewSpy.mock.calls).toEqual([[1_000, "sess-alpha"]]);

    const renewRes = await runner.app.request("/v1/lease/renew", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ remainingMs: 45_000, ownerSession: "sess-alpha" }),
    });
    expect(renewRes.status).toBe(200);
    expect(await renewRes.json()).toEqual({ ok: true });
    expect(renewSpy).toHaveBeenCalledWith(45_000, "sess-alpha");

    // 9. Stop removes guest; subsequent calls return 404.
    const stopRes = await runner.app.request("/v1/guests/cmp_alpha-1/stop", {
      method: "POST",
      headers: alphaFenceHeaders(false),
    });
    expect(stopRes.status).toBe(200);
    expect(await stopRes.json()).toEqual({ ok: true });
    expect(runner.guests.size).toBe(0);

    const afterStopStats = await runner.app.request("/v1/guests/cmp_alpha-1/stats", {
      headers: authHeaders(TEST_TOKEN, false),
    });
    expect(afterStopStats.status).toBe(404);
    expect(await afterStopStats.json()).toMatchObject({ error: { code: "not_running" } });

    // 10. Boot again and kill.
    const rebootRes = await runner.app.request("/v1/guests/cmp_alpha-1/boot", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ spec: TEST_SPEC, disk: "" }),
    });
    expect(rebootRes.status).toBe(200);
    expect(runner.guests.size).toBe(1);

    const killRes = await runner.app.request("/v1/guests/cmp_alpha-1/kill", {
      method: "POST",
      headers: authHeaders(TEST_TOKEN, false),
    });
    expect(killRes.status).toBe(200);
    expect(await killRes.json()).toEqual({ ok: true });
    expect(runner.guests.size).toBe(0);
  });

  it("removes guests automatically when guest.exited resolves (e.g. guest poweroff)", async () => {
    const dataDir = await makeTempDir();
    const runner = makeRunner({ dataDir });

    const bootRes = await runner.app.request("/v1/guests/cmp_self_stop/boot", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ spec: TEST_SPEC, disk: "" }),
    });
    expect(bootRes.status).toBe(200);
    expect(runner.guests.has("cmp_self_stop")).toBe(true);

    // MockProvider's `poweroff` stops the guest from inside exec.
    const execRes = await runner.app.request("/v1/guests/cmp_self_stop/exec", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ command: "poweroff", options: {} }),
    });
    expect(execRes.status).toBe(404);

    // Wait a microtask for guest.exited.finally() cleanup.
    await Promise.resolve();
    expect(runner.guests.has("cmp_self_stop")).toBe(false);
  });

  it("enforces capacity limits and rejects duplicate boots with 409", async () => {
    const dataDir = await makeTempDir();
    const provider = new MockProvider();
    provider.bootDelayMs = 40;
    const runner = makeRunner({ dataDir, provider, maxConcurrent: 1 });

    // Start two concurrent boots for the same id -> second gets 409 already_booting.
    const firstBoot = runner.app.request("/v1/guests/cmp_one/boot", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ spec: TEST_SPEC, disk: "" }),
    });
    const dupBoot = await runner.app.request("/v1/guests/cmp_one/boot", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ spec: TEST_SPEC, disk: "" }),
    });
    expect(dupBoot.status).toBe(409);
    expect(await dupBoot.json()).toMatchObject({ error: { code: "already_booting" } });

    expect((await firstBoot).status).toBe(200);

    // Booting same id while running -> 409 already_running.
    const again = await runner.app.request("/v1/guests/cmp_one/boot", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ spec: TEST_SPEC, disk: "" }),
    });
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ error: { code: "already_running" } });

    // Booting a second guest when maxConcurrent=1 -> 409 capacity.
    const overCap = await runner.app.request("/v1/guests/cmp_two/boot", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ spec: TEST_SPEC, disk: "" }),
    });
    expect(overCap.status).toBe(409);
    expect(await overCap.json()).toMatchObject({ error: { code: "capacity" } });
  });

  it("rejects path traversal on computerId and sync targets (including symlinks)", async () => {
    const dataDir = await makeTempDir();
    const runner = makeRunner({ dataDir });

    // Direct validator rejects dot segments and unsafe characters.
    expect(() => validateComputerId(".")).toThrow();
    expect(() => validateComputerId("..")).toThrow();
    expect(() => validateComputerId("../escape")).toThrow();
    expect(() => validateComputerId("")).toThrow();
    expect(() => validateComputerId("a".repeat(129))).toThrow();

    // Invalid computerIds that reach the route handler must fail with 400 invalid_computer_id.
    for (const badId of [
      encodeURIComponent("../escape"),
      encodeURIComponent("a/b"),
      encodeURIComponent("bad id"),
      encodeURIComponent("cmp$evil"),
      "a".repeat(129),
    ]) {
      const res = await runner.app.request(`/v1/guests/${badId}/boot`, {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ spec: TEST_SPEC, disk: "" }),
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: { code: "invalid_computer_id" } });
    }

    // Raw dot segments normalize away from the route and are refused (404).
    const dotRes = await runner.app.request("/v1/guests/../boot", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ spec: TEST_SPEC, disk: "" }),
    });
    expect(dotRes.status).toBe(404);

    // Boot a valid guest to test sync path validation.
    const bootRes = await runner.app.request("/v1/guests/cmp_safe/boot", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ spec: TEST_SPEC, disk: "" }),
    });
    expect(bootRes.status).toBe(200);

    // Traversal and outside targets must fail with 400.
    for (const badCopy of [
      "../other/stolen.img",
      "../../etc/passwd",
      "/tmp/outside.img",
      ".",
      "..",
      "data.img", // live disk image itself
      join(dataDir, "computers", "cmp_safe_sibling", "copy.img"),
    ]) {
      const res = await runner.app.request("/v1/guests/cmp_safe/sync", {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ copy: badCopy }),
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: { code: "invalid_path" } });
    }

    // Symlink pointing outside the computer's directory must be rejected.
    const linkPath = join(dataDir, "computers", "cmp_safe", "escape-link");
    await symlink(dataDir, linkPath);
    const symlinkRes = await runner.app.request("/v1/guests/cmp_safe/sync", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ copy: "escape-link/pwned.img" }),
    });
    expect(symlinkRes.status).toBe(400);
    expect(await symlinkRes.json()).toMatchObject({ error: { code: "invalid_path" } });
  });

  it("aborts in-flight exec commands when the client signal aborts", async () => {
    const dataDir = await makeTempDir();
    const runner = makeRunner({ dataDir });

    await runner.app.request("/v1/guests/cmp_abort/boot", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ spec: TEST_SPEC, disk: "" }),
    });

    const controller = new AbortController();
    const execPromise = runner.app.request("/v1/guests/cmp_abort/exec", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ command: "sleep 10", options: { timeoutMs: 15_000 } }),
      signal: controller.signal,
    });

    setTimeout(() => controller.abort(new DOMException("Client gone", "AbortError")), 30);
    const res = await execPromise;
    expect(res.status).toBe(408);
    expect(await res.json()).toMatchObject({ error: { code: "aborted" } });
  });

  it("stops all running guests cleanly on shutdown() and rejects new boots", async () => {
    const dataDir = await makeTempDir();
    const runner = makeRunner({ dataDir });

    await runner.app.request("/v1/guests/cmp_s1/boot", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ spec: TEST_SPEC, disk: "" }),
    });
    await runner.app.request("/v1/guests/cmp_s2/boot", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ spec: TEST_SPEC, disk: "" }),
    });
    expect(runner.guests.size).toBe(2);

    await runner.shutdown();
    expect(runner.guests.size).toBe(0);

    // Health reports ok: false after shutdown begins, and boots are refused.
    const health = await runner.app.request("/healthz");
    expect(await health.json()).toMatchObject({ ok: false, runningCount: 0 });

    const bootAfter = await runner.app.request("/v1/guests/cmp_s3/boot", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ spec: TEST_SPEC, disk: "" }),
    });
    expect(bootAfter.status).toBe(503);
    expect(await bootAfter.json()).toMatchObject({ error: { code: "shutting_down" } });
  });

  it("startRunner requires BOTYARD_RUNNER_TOKEN and boots without any API secrets", async () => {
    const dataDir = await makeTempDir();

    await expect(startRunner({ BOTYARD_COMPUTERS: "mock", BOTYARD_DATA_DIR: dataDir }, { registerSignals: false, log: () => {} }))
      .rejects.toThrow("BOTYARD_RUNNER_TOKEN");

    // Starts cleanly with zero BOTYARD_SECRET_KEY / DB / OIDC env vars.
    const started = await startRunner(
      {
        BOTYARD_PORT: "0",
        BOTYARD_HOST_ID: "runner-live-1",
        BOTYARD_DATA_DIR: dataDir,
        BOTYARD_RUNNER_TOKEN: TEST_TOKEN,
        BOTYARD_COMPUTERS: "mock",
        BOTYARD_COMPUTER_MAX_CONCURRENT: "2",
      },
      { registerSignals: false, log: () => {} },
    );

    try {
      const res = await fetch(`http://127.0.0.1:${started.port}/healthz`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        ok: true,
        hostId: "runner-live-1",
        runningCount: 0,
        maxConcurrent: 2,
      });

      const unauth = await fetch(`http://127.0.0.1:${started.port}/v1/guests`);
      expect(unauth.status).toBe(401);
    } finally {
      await started.close();
    }
  });

  it("interoperates end-to-end with RemoteComputerProvider over HTTP RPC", async () => {
    const dataDir = await makeTempDir();
    const provider = new MockProvider();
    provider.stats = { rssMiB: 96, diskAllocatedBytes: 8192 };
    const renewSpy = vi.fn();
    (provider as ComputerProvider).renewHostLease = renewSpy;

    const runner = makeRunner({ dataDir, hostId: "runner-e2e-1", provider, maxConcurrent: 2 });
    const remote = new RemoteComputerProvider({ allowInsecureHttp: true,
      urls: ["http://runner.local"],
      token: TEST_TOKEN,
      name: "mock",
      fetch: (input, init) => Promise.resolve(runner.app.fetch(new Request(input, init))),
      exitPollMs: 60_000,
    });

    const guest = await remote.boot(TEST_SPEC, "/api-pod/ignored/data.img", new AbortController().signal, {
      computerId: "cmp_e2e",
    });
    expect(guest.hostId).toBe("runner-e2e-1");

    const running = await remote.listRunning();
    expect(running).toEqual([
      {
        computerId: "cmp_e2e",
        hostId: "runner-e2e-1",
        incarnation: guest.incarnation,
        memoryMiB: 256,
        rssMiB: 96,
        diskAllocatedBytes: 8192,
      },
    ]);

    await guest.writeFile("/hello.txt", "from-remote");
    expect(Buffer.from(await guest.readFile("/hello.txt")).toString("utf8")).toBe("from-remote");
    expect(await guest.exec("cat /hello.txt", {})).toMatchObject({ stdout: "from-remote", exitCode: 0 });
    expect(await guest.stats?.()).toEqual({ rssMiB: 96, diskAllocatedBytes: 8192 });

    // Reattach after simulated API restart.
    const reattached = await remote.attach("cmp_e2e", "runner-e2e-1");
    expect(reattached).not.toBeNull();
    expect(Buffer.from(await reattached!.readFile("/hello.txt")).toString("utf8")).toBe("from-remote");

    await reattached!.sync("e2e-snap.img");
    expect((await stat(join(dataDir, "computers", "cmp_e2e", "e2e-snap.img"))).isFile()).toBe(true);

    await reattached!.stop();
    expect(runner.guests.size).toBe(0);
    expect(await remote.listRunning()).toEqual([]);
  });

  it("keeps a running guest alive across an API Coordinator restart and reattaches seamlessly", async () => {
    const dataDir = await makeTempDir();
    const provider = new MockProvider();
    const runner = makeRunner({ dataDir, hostId: "runner-survive-1", provider, maxConcurrent: 2 });
    const docs = new MemoryDocumentStore();
    const objects = new MemoryObjectStore();
    const now = () => Date.now();

    const bot = Bot.parse({
      id: "bot_survive",
      name: "Survive",
      color: "#4f46e5",
      glyph: "circle",
      instructions: "Test",
      computer: { enabled: true, memoryMiB: 256, diskMiB: 512, distro: "alpine", network: false, autoStart: false, idleShutdownSeconds: 600 },
      createdAt: now(),
      updatedAt: now(),
    });
    await docs.put("ws#default", keys.bot(bot.id), bot);

    const makeRemote = () => new RemoteComputerProvider({ allowInsecureHttp: true,
      urls: ["http://runner.local"],
      token: TEST_TOKEN,
      name: "mock",
      fetch: (input, init) => Promise.resolve(runner.app.fetch(new Request(input, init))),
      exitPollMs: 60_000,
    });

    // API server #1 boots a computer on the remote runner and writes state to it.
    const api1 = await createTestApp({ docs, objects, modules: [], config: { hostId: "botyard-api", dataDir } });
    const coord1 = new Coordinator(api1.ctx, makeRemote());
    await coord1.initialize();
    const handle1 = await coord1.acquire(bot.id, { holder: "chat:c1" });
    await handle1.writeFile("/persisted.txt", "survived-api-rollout");
    await handle1.release();
    expect(runner.guests.size).toBe(1);

    // Simulated API rollout: Coordinator #1 shuts down cleanly. Remote guest MUST stay running!
    await coord1.shutdown();
    await api1.close();
    expect(runner.guests.size).toBe(1);

    // API server #2 starts against the same docs + running runner and reattaches.
    const api2 = await createTestApp({ docs, objects, modules: [], config: { hostId: "botyard-api", dataDir } });
    const coord2 = new Coordinator(api2.ctx, makeRemote());
    await coord2.initialize();
    const handle2 = await coord2.acquire(bot.id, { holder: "chat:c2" });
    expect(Buffer.from(await handle2.readFile("/persisted.txt")).toString("utf8")).toBe("survived-api-rollout");
    expect(runner.guests.size).toBe(1);
    await handle2.release();
    await coord2.stop(handle2.computerId, { force: true, snapshot: false });
    expect(runner.guests.size).toBe(0);
    await coord2.shutdown();
    await api2.close();
  });

  it("exposes /healthz/live (200) and /healthz/ready (200 healthy, 503 shutting down) matching Helm runner probe paths", async () => {
    const dataDir = await makeTempDir();
    const runner = makeRunner({ dataDir, hostId: "runner-probe-1", maxConcurrent: 4 });

    // Contract check against deploy/helm/botyard/values.yaml so chart probes never drift from runner routes.
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../..");
    const valuesYaml = await readFile(join(repoRoot, "deploy/helm/botyard/values.yaml"), "utf8");
    const runnerBlock = valuesYaml.match(/^runner:\r?\n([\s\S]*?)^[a-zA-Z]/m)?.[1] ?? "";
    const livePath = runnerBlock.match(/livePath:\s*(\S+)/)?.[1];
    const readyPath = runnerBlock.match(/readyPath:\s*(\S+)/)?.[1];
    expect(livePath).toBe("/healthz/live");
    expect(readyPath).toBe("/healthz/ready");

    // Both probes are public (no bearer token required) and healthy before shutdown.
    const liveBefore = await runner.app.request(livePath!);
    expect(liveBefore.status).toBe(200);
    expect(await liveBefore.json()).toEqual({ ok: true, hostId: "runner-probe-1" });

    const readyBefore = await runner.app.request(readyPath!);
    expect(readyBefore.status).toBe(200);
    expect(await readyBefore.json()).toEqual({
      ok: true,
      hostId: "runner-probe-1",
      runningCount: 0,
      maxConcurrent: 4,
    });

    // Boot one guest so ready reflects runningCount = 1.
    const bootRes = await runner.app.request("/v1/guests/cmp_probe/boot", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ spec: TEST_SPEC, disk: "" }),
    });
    expect(bootRes.status).toBe(200);

    const readyBusy = await runner.app.request(readyPath!);
    expect(readyBusy.status).toBe(200);
    expect(await readyBusy.json()).toMatchObject({ ok: true, hostId: "runner-probe-1", runningCount: 1, maxConcurrent: 4 });

    // During/after shutdown: liveness stays 200 (do not SIGKILL while draining), readiness returns 503.
    await runner.shutdown();

    const liveAfter = await runner.app.request(livePath!);
    expect(liveAfter.status).toBe(200);
    expect(await liveAfter.json()).toEqual({ ok: true, hostId: "runner-probe-1" });

    const readyAfter = await runner.app.request(readyPath!);
    expect(readyAfter.status).toBe(503);
    expect(await readyAfter.json()).toEqual({
      ok: false,
      hostId: "runner-probe-1",
      reason: "shutting_down",
    });
  });

  it("scopes POST /v1/lease/renew by ownerSession across runner-server and UnkernelProvider children, and updates owner on /attach", async () => {
    const dataDir = await makeTempDir();
    const binDir = await makeTempDir();

    // Lightweight stub worker script speaking kernel-child IPC so we test real UnkernelProvider child tracking.
    const workerScript = join(binDir, "stub-worker.mjs");
    const launcherPath = join(binDir, "stub-launcher.sh");
    await writeFile(workerScript, `
      import { appendFileSync } from "node:fs";
      import { join } from "node:path";
      const logFile = join(process.env.BOTYARD_WORKER_DIRECTORY, "watchdogs.log");
      process.send?.({ id: 0 });
      process.on("message", (msg) => {
        if (msg.op === "watchdog") {
          appendFileSync(logFile, String(msg.remainingMs) + "\\n");
          return;
        }
        if (msg.op === "boot") {
          process.send?.({ id: msg.id, value: { bytes: 128 * 1024 * 1024, change: "unchanged" } });
          return;
        }
        if (msg.op === "stop") {
          process.send?.({ id: msg.id });
          setTimeout(() => process.exit(0), 10);
          return;
        }
        process.send?.({ id: msg.id, value: {} });
      });
    `);
    await writeFile(launcherPath, `#!/bin/sh\nexec "$BOTYARD_WORKER_NODE" "${workerScript}"\n`);
    await chmod(launcherPath, 0o755);

    const provider = new UnkernelProvider(
      async () => ({ allowHosts: [], allowRanges: [], selfAddresses: [] }),
      launcherPath,
      1,
      false,
      { log: () => {} },
    );
    // No detach grace, so each child sees exactly the renewals this test sends.
    const runner = makeRunner({ dataDir, hostId: "runner-owner-1", provider, maxConcurrent: 4, detachGraceMs: 0 });
    const noneSpec = ComputerSpec.parse({ distro: "none", memoryMiB: 256, diskMiB: 128 });

    // Owner session-A boots cmp_a; owner session-B boots cmp_b on the same runner.
    const bootA = await runner.app.request("/v1/guests/cmp_a/boot", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ spec: noneSpec, disk: "", ownerSession: "session-A" }),
    });
    expect(bootA.status).toBe(200);

    const bootB = await runner.app.request("/v1/guests/cmp_b/boot", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ spec: noneSpec, disk: "", ownerSession: "session-B" }),
    });
    expect(bootB.status).toBe(200);

    // GET /v1/guests exposes each guest's ownerSession.
    const listRes = await runner.app.request("/v1/guests", { headers: authHeaders(TEST_TOKEN, false) });
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as { items: RunningGuestInfo[] };
    expect(listed.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ computerId: "cmp_a", hostId: "runner-owner-1", ownerSession: "session-A" }),
      expect.objectContaining({ computerId: "cmp_b", hostId: "runner-owner-1", ownerSession: "session-B" }),
    ]));

    const logA = join(dataDir, "computers", "cmp_a", "watchdogs.log");
    const logB = join(dataDir, "computers", "cmp_b", "watchdogs.log");
    const readWatchdogs = async (p: string) => {
      try {
        return (await readFile(p, "utf8")).trim().split("\n").filter(Boolean);
      } catch {
        return [];
      }
    };
    const waitForLines = async (p: string, expectedCount: number) => {
      for (let i = 0; i < 60; i++) {
        const lines = await readWatchdogs(p);
        if (lines.length >= expectedCount) return lines;
        await new Promise((r) => setTimeout(r, 20));
      }
      return readWatchdogs(p);
    };

    // Renew with session-A -> ONLY cmp_a's child receives watchdog renewal; cmp_b MUST NOT be renewed!
    const renewA = await runner.app.request("/v1/lease/renew", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ remainingMs: 31_000, ownerSession: "session-A" }),
    });
    expect(renewA.status).toBe(200);
    expect(await renewA.json()).toEqual({ ok: true });
    expect(await waitForLines(logA, 1)).toEqual(["31000"]);
    await new Promise((r) => setTimeout(r, 50));
    expect(await readWatchdogs(logB)).toEqual([]);

    // Renew with an unrelated ownerSession -> neither child is renewed.
    const renewOther = await runner.app.request("/v1/lease/renew", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ remainingMs: 32_000, ownerSession: "session-UNKNOWN" }),
    });
    expect(renewOther.status).toBe(200);
    await new Promise((r) => setTimeout(r, 50));
    expect(await readWatchdogs(logA)).toEqual(["31000"]);
    expect(await readWatchdogs(logB)).toEqual([]);

    // API restart reattaches cmp_a under new ownerSession "session-A2" (conditional on previous ownerSession).
    const attachRes = await runner.app.request("/v1/guests/cmp_a/attach", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ ownerSession: "session-A2", expectedOwnerSession: "session-A" }),
    });
    expect(attachRes.status).toBe(200);
    expect(await attachRes.json()).toMatchObject({
      ok: true,
      hostId: "runner-owner-1",
      computerId: "cmp_a",
      ownerSession: "session-A2",
    });

    // Old session-A can no longer renew cmp_a; new session-A2 renews cmp_a (and still not cmp_b).
    await runner.app.request("/v1/lease/renew", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ remainingMs: 33_000, ownerSession: "session-A" }),
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(await readWatchdogs(logA)).toEqual(["31000"]);

    await runner.app.request("/v1/lease/renew", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ remainingMs: 34_000, ownerSession: "session-A2" }),
    });
    expect(await waitForLines(logA, 2)).toEqual(["31000", "34000"]);
    expect(await readWatchdogs(logB)).toEqual([]);

    // Omitting or sending empty ownerSession MUST be rejected with 400 and NEVER renew any owner's children.
    const missingOwnerRenew = await runner.app.request("/v1/lease/renew", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ remainingMs: 35_000 }),
    });
    expect(missingOwnerRenew.status).toBe(400);
    expect(await missingOwnerRenew.json()).toEqual({
      error: { code: "invalid_request", message: "ownerSession is required" },
    });

    const emptyOwnerRenew = await runner.app.request("/v1/lease/renew", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ remainingMs: 35_000, ownerSession: "   " }),
    });
    expect(emptyOwnerRenew.status).toBe(400);
    expect(await emptyOwnerRenew.json()).toEqual({
      error: { code: "invalid_request", message: "ownerSession is required" },
    });

    await new Promise((r) => setTimeout(r, 50));
    expect(await readWatchdogs(logA)).toEqual(["31000", "34000"]);
    expect(await readWatchdogs(logB)).toEqual([]);
  });

  it("exports live and stopped snapshots (zstd) and imports onto a separate runner dataDir with SHA-256 verification", async () => {
    const dataDir1 = await makeTempDir();
    const dataDir2 = await makeTempDir();
    const dataDir3 = await makeTempDir();
    const runner1 = makeRunner({ dataDir: dataDir1, hostId: "runner-src-1" });
    const runner2 = makeRunner({ dataDir: dataDir2, hostId: "runner-dst-2" });
    const runner3 = makeRunner({ dataDir: dataDir3, hostId: "runner-dst-3" });

    // 1. Boot on runner1 and write binary + text state.
    const boot1 = await runner1.app.request("/v1/guests/cmp_snap/boot", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ spec: TEST_SPEC, disk: "" }),
    });
    expect(boot1.status).toBe(200);

    const payload = Buffer.from("live-snapshot-state-\x00\x01\xff-botyard");
    const write1 = await runner1.app.request("/v1/guests/cmp_snap/write", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ path: "/workspace/state.bin", contentBase64: payload.toString("base64") }),
    });
    expect(write1.status).toBe(200);

    // Stopped export while guest is running must be rejected with 409.
    const wrongStoppedExport = await runner1.app.request("/v1/guests/cmp_snap/snapshot/export", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ live: false }),
    });
    expect(wrongStoppedExport.status).toBe(409);

    // 2. Live snapshot export from runner1.
    const liveExportRes = await runner1.app.request("/v1/guests/cmp_snap/snapshot/export", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ live: true }),
    });
    expect(liveExportRes.status).toBe(200);
    expect(liveExportRes.headers.get("content-type")).toBe("application/octet-stream");
    expect(liveExportRes.headers.get("x-botyard-encoding")).toBe("zstd");
    const liveBytes = Number(liveExportRes.headers.get("x-botyard-bytes"));
    expect(liveBytes).toBeGreaterThan(0);

    const liveCompressed = Buffer.from(await liveExportRes.arrayBuffer());
    const liveSha256 = createHash("sha256").update(liveCompressed).digest("hex");

    // Temp copy file created for live export must be unlinked after stream finishes.
    const filesInSrcDir = await readdir(join(dataDir1, "computers", "cmp_snap"));
    expect(filesInSrcDir.filter((name) => name.includes(".export-"))).toEqual([]);

    // 3. Reject SHA-256 mismatch on import onto runner2 with 422 and leave no disk/temp files.
    const badShaRes = await runner2.app.request("/v1/guests/cmp_snap/snapshot/import", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        "Content-Type": "application/octet-stream",
        "x-botyard-bytes": String(liveBytes),
        "x-botyard-sha256": "0".repeat(64),
        "x-botyard-key": "computers/cmp_snap/snap-1",
        "x-botyard-etag": "etag-1",
        "x-botyard-encoding": "zstd",
      },
      body: liveCompressed,
    });
    expect(badShaRes.status).toBe(422);
    expect(await badShaRes.json()).toMatchObject({ error: { code: "checksum_mismatch" } });
    await expect(stat(join(dataDir2, "computers", "cmp_snap", "data.img"))).rejects.toThrow();
    const filesAfterBadImport = await readdir(join(dataDir2, "computers", "cmp_snap"));
    expect(filesAfterBadImport).toEqual([]);

    // 4. Reject corrupted zstd payload with 422.
    const corruptRes = await runner2.app.request("/v1/guests/cmp_snap/snapshot/import", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        "Content-Type": "application/octet-stream",
        "x-botyard-bytes": String(liveBytes),
        "x-botyard-encoding": "zstd",
      },
      body: Buffer.from("not-valid-zstd-bytes"),
    });
    expect(corruptRes.status).toBe(422);

    // 5. Valid live snapshot import onto runner2.
    const import2Res = await runner2.app.request("/v1/guests/cmp_snap/snapshot/import", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        "Content-Type": "application/octet-stream",
        "x-botyard-bytes": String(liveBytes),
        "x-botyard-sha256": liveSha256,
        "x-botyard-key": "computers/cmp_snap/snap-1",
        "x-botyard-etag": "etag-1",
        "x-botyard-encoding": "zstd",
      },
      body: liveCompressed,
    });
    expect(import2Res.status).toBe(200);
    expect(await import2Res.json()).toEqual({ ok: true, hostId: "runner-dst-2" });

    // Verify exact disk bytes & stamp on runner2.
    const srcDiskBytes = await readFile(join(dataDir1, "computers", "cmp_snap", "data.img"));
    const dst2DiskBytes = await readFile(join(dataDir2, "computers", "cmp_snap", "data.img"));
    expect(dst2DiskBytes.equals(srcDiskBytes)).toBe(true);
    expect(dst2DiskBytes.byteLength).toBe(liveBytes);
    const stamp2 = JSON.parse(await readFile(join(dataDir2, "computers", "cmp_snap", "data.img.stamp"), "utf8"));
    expect(stamp2).toEqual({ key: "computers/cmp_snap/snap-1", sha256: liveSha256, etag: "etag-1" });

    // Fast-path re-import with identical clean stamp succeeds without failing.
    const fastPathRes = await runner2.app.request("/v1/guests/cmp_snap/snapshot/import", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        "Content-Type": "application/octet-stream",
        "x-botyard-bytes": String(liveBytes),
        "x-botyard-sha256": liveSha256,
        "x-botyard-key": "computers/cmp_snap/snap-1",
        "x-botyard-etag": "etag-1",
        "x-botyard-encoding": "zstd",
      },
      body: liveCompressed,
    });
    expect(fastPathRes.status).toBe(200);

    // Boot on runner2 and confirm state transferred intact across separate runner dataDirs!
    const boot2 = await runner2.app.request("/v1/guests/cmp_snap/boot", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ spec: TEST_SPEC, disk: "" }),
    });
    expect(boot2.status).toBe(200);
    const boot2Body = (await boot2.json()) as { hostId: string; incarnation: string };
    // Boot replaces the clean snapshot stamp with a dirty generation stamp matching the boot incarnation.
    const dirtyStamp2 = JSON.parse(await readFile(join(dataDir2, "computers", "cmp_snap", "data.img.stamp"), "utf8"));
    expect(dirtyStamp2).toEqual({ dirty: true, generation: boot2Body.incarnation });

    const read2 = await runner2.app.request("/v1/guests/cmp_snap/read", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ path: "/workspace/state.bin" }),
    });
    expect(read2.status).toBe(200);
    expect(Buffer.from(await read2.arrayBuffer()).equals(payload)).toBe(true);

    // Importing onto runner2 while guest is running must be refused with 409.
    const importWhileRunning = await runner2.app.request("/v1/guests/cmp_snap/snapshot/import", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        "Content-Type": "application/octet-stream",
        "x-botyard-bytes": String(liveBytes),
        "x-botyard-encoding": "zstd",
      },
      body: liveCompressed,
    });
    expect(importWhileRunning.status).toBe(409);

    // 6. Write more state on runner1, stop guest, then test stopped snapshot export -> import onto runner3.
    await runner1.app.request("/v1/guests/cmp_snap/write", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ path: "/workspace/after.txt", contentBase64: Buffer.from("stopped-export-ok").toString("base64") }),
    });
    const stop1 = await runner1.app.request("/v1/guests/cmp_snap/stop", {
      method: "POST",
      headers: authHeaders(TEST_TOKEN, false),
    });
    expect(stop1.status).toBe(200);

    // Live export while stopped must return 404.
    const liveWhileStopped = await runner1.app.request("/v1/guests/cmp_snap/snapshot/export", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ live: true }),
    });
    expect(liveWhileStopped.status).toBe(404);

    // Stopped export from runner1.
    const stoppedExportRes = await runner1.app.request("/v1/guests/cmp_snap/snapshot/export", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ live: false }),
    });
    expect(stoppedExportRes.status).toBe(200);
    expect(stoppedExportRes.headers.get("x-botyard-encoding")).toBe("zstd");
    const stoppedBytes = Number(stoppedExportRes.headers.get("x-botyard-bytes"));
    const stoppedCompressed = Buffer.from(await stoppedExportRes.arrayBuffer());
    const stoppedSha256 = createHash("sha256").update(stoppedCompressed).digest("hex");

    // Import onto runner3.
    const import3Res = await runner3.app.request("/v1/guests/cmp_snap/snapshot/import", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        "Content-Type": "application/octet-stream",
        "x-botyard-bytes": String(stoppedBytes),
        "x-botyard-sha256": stoppedSha256,
        "x-botyard-key": "computers/cmp_snap/snap-2",
        "x-botyard-etag": "etag-2",
        "x-botyard-encoding": "zstd",
      },
      body: stoppedCompressed,
    });
    expect(import3Res.status).toBe(200);
    expect(await import3Res.json()).toEqual({ ok: true, hostId: "runner-dst-3" });

    const stoppedSrcBytes = await readFile(join(dataDir1, "computers", "cmp_snap", "data.img"));
    const dst3DiskBytes = await readFile(join(dataDir3, "computers", "cmp_snap", "data.img"));
    expect(dst3DiskBytes.equals(stoppedSrcBytes)).toBe(true);

    const boot3 = await runner3.app.request("/v1/guests/cmp_snap/boot", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ spec: TEST_SPEC, disk: "" }),
    });
    expect(boot3.status).toBe(200);
    const read3 = await runner3.app.request("/v1/guests/cmp_snap/read", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ path: "/workspace/after.txt" }),
    });
    expect(read3.status).toBe(200);
    expect(Buffer.from(await read3.arrayBuffer()).toString("utf8")).toBe("stopped-export-ok");

    // 7. Raw (uncompressed) snapshot import onto runner3 for another computerId.
    const rawImage = Buffer.from(JSON.stringify([["/raw.txt", Buffer.from("raw-ok").toString("base64")]]));
    const rawSha256 = createHash("sha256").update(rawImage).digest("hex");
    const rawImportRes = await runner3.app.request("/v1/guests/cmp_raw/snapshot/import", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        "Content-Type": "application/octet-stream",
        "x-botyard-bytes": String(rawImage.byteLength),
        "x-botyard-sha256": rawSha256,
        "x-botyard-key": "computers/cmp_raw/snap-raw",
        "x-botyard-etag": "etag-raw",
        "x-botyard-encoding": "raw",
      },
      body: rawImage,
    });
    expect(rawImportRes.status).toBe(200);
    const rawDisk = await readFile(join(dataDir3, "computers", "cmp_raw", "data.img"));
    expect(rawDisk.equals(rawImage)).toBe(true);

    // 8. A snapshot packed in the sparse encoding (BOTYARD_SNAPSHOT_ENCODING=sparse on the sender) imports too.
    const sparseSource = join(dataDir3, "sparse-source.img");
    await writeFile(sparseSource, stoppedSrcBytes);
    const sparsePacked = packImage(sparseSource, sparseSnapshotEncoding);
    const sparseBody = Buffer.from(await new Response(sparsePacked.body).arrayBuffer());
    const sparseImportRes = await runner3.app.request("/v1/guests/cmp_sparse/snapshot/import", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        "Content-Type": "application/octet-stream",
        "x-botyard-bytes": String(stoppedSrcBytes.byteLength),
        "x-botyard-sha256": (await sparsePacked.checksum).storedSha256,
        "x-botyard-key": "computers/cmp_sparse/snap-sparse",
        "x-botyard-etag": "etag-sparse",
        "x-botyard-encoding": sparseSnapshotEncoding,
      },
      body: sparseBody,
    });
    expect(sparseImportRes.status).toBe(200);
    expect((await readFile(join(dataDir3, "computers", "cmp_sparse", "data.img"))).equals(stoppedSrcBytes)).toBe(true);
    const unknown = await runner3.app.request("/v1/guests/cmp_unknown/snapshot/import", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`, "Content-Type": "application/octet-stream",
        "x-botyard-bytes": "3", "x-botyard-key": "computers/cmp_unknown/x", "x-botyard-etag": "e", "x-botyard-encoding": "lz4",
      },
      body: new Uint8Array([1, 2, 3]),
    });
    expect(unknown.status).toBe(400);
  });

  it("interoperates end-to-end with RemoteComputerProvider exportSnapshot, importSnapshot, discoverRunning, and ownerSession attach", async () => {
    const dataDirA = await makeTempDir();
    const dataDirB = await makeTempDir();
    const runnerA = makeRunner({ dataDir: dataDirA, hostId: "runner-a", maxConcurrent: 2 });
    const runnerB = makeRunner({ dataDir: dataDirB, hostId: "runner-b", maxConcurrent: 2 });

    const fetchMulti: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const req = new Request(input, init);
      if (url.startsWith("http://runner-a.local")) return runnerA.app.fetch(req);
      if (url.startsWith("http://runner-b.local")) return runnerB.app.fetch(req);
      throw new Error(`Simulated unreachable runner: ${url}`);
    };

    const remote = new RemoteComputerProvider({ allowInsecureHttp: true,
      urls: ["http://runner-a.local", "http://runner-b.local", "http://runner-down.local"],
      token: TEST_TOKEN,
      name: "mock",
      fetch: fetchMulti,
      exitPollMs: 60_000,
    });

    // Boot on runner-a with ownerSession.
    const guestA = await remote.boot(TEST_SPEC, "/ignored/data.img", new AbortController().signal, {
      computerId: "cmp_move",
      hostId: "runner-a",
      ownerSession: "sess-1",
    });
    expect(guestA.hostId).toBe("runner-a");
    await guestA.writeFile("/migrated.txt", "moved-via-remote-provider");

    // discoverRunning lists runner-a's guest (with ownerSession) and reports runner-down.local as unreachable.
    const discovered = await remote.discoverRunning();
    expect(discovered.items).toEqual([
      expect.objectContaining({ computerId: "cmp_move", hostId: "runner-a", ownerSession: "sess-1" }),
    ]);
    expect(discovered.unreachable).toContain("http://runner-down.local");

    // Reattach with a new ownerSession (conditional on previous ownerSession) and verify runner-a updated its stored ownerSession.
    const reattached = await remote.attach("cmp_move", "runner-a", "sess-2", "sess-1");
    expect(reattached).not.toBeNull();
    expect(runnerA.guests.get("cmp_move")?.ownerSession).toBe("sess-2");

    // Export live snapshot from runner-a via RemoteComputerProvider, compute sha256, and import onto runner-b.
    const exported = await (remote as ComputerProvider).exportSnapshot!("cmp_move", "runner-a", {
      live: true,
      ...(reattached?.incarnation ? { incarnation: reattached.incarnation } : {}),
      ownerSession: "sess-2",
    });
    const chunks: Buffer[] = [];
    for await (const chunk of exported.stream) chunks.push(Buffer.from(chunk));
    const compressed = Buffer.concat(chunks);
    const sha256 = createHash("sha256").update(compressed).digest("hex");
    await exported.close?.();

    const imported = await remote.importSnapshot("cmp_move", "runner-b", {
      stream: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(compressed);
          controller.close();
        },
      }),
      bytes: exported.bytes,
      sha256,
      key: "computers/cmp_move/snap-remote",
      etag: "etag-remote",
      encoding: "zstd",
    });
    expect(imported).toEqual({ hostId: "runner-b" });

    // Stop on runner-a, boot on runner-b, and confirm exact file content survived cross-runner migration.
    await reattached!.stop();
    const guestB = await remote.boot(TEST_SPEC, "/ignored/data.img", new AbortController().signal, {
      computerId: "cmp_move",
      hostId: "runner-b",
      ownerSession: "sess-2",
    });
    expect(guestB.hostId).toBe("runner-b");
    expect(Buffer.from(await guestB.readFile("/migrated.txt")).toString("utf8")).toBe("moved-via-remote-provider");
    await guestB.stop();
  });

  it("exposes GET /v1/guests/:id/disk reporting { exists: false } on fresh/replaced PVC and { exists: true, bytes, stamp } after import", async () => {
    const dataDir = await makeTempDir();
    const runner = makeRunner({ dataDir, hostId: "runner-disk-1" });
    const remote = new RemoteComputerProvider({ allowInsecureHttp: true,
      urls: ["http://runner.local"],
      token: TEST_TOKEN,
      name: "mock",
      fetch: (input, init) => Promise.resolve(runner.app.fetch(new Request(input, init))),
      exitPollMs: 60_000,
    });

    // Fresh / replaced PVC: disk does not exist yet.
    const beforeRes = await runner.app.request("/v1/guests/cmp_disk/disk", {
      headers: authHeaders(TEST_TOKEN, false),
    });
    expect(beforeRes.status).toBe(200);
    expect(await beforeRes.json()).toEqual({ exists: false });
    expect(await remote.inspectDisk("cmp_disk", "runner-disk-1")).toEqual({ exists: false });

    // Import a snapshot -> GET /disk reports exists: true, exact bytes, and full stamp.
    const rawImage = Buffer.from(JSON.stringify([["/hello.txt", Buffer.from("disk-ok").toString("base64")]]));
    const compressed = zstdCompressSync(rawImage);
    const storedSha = createHash("sha256").update(compressed).digest("hex");

    const importRes = await runner.app.request("/v1/guests/cmp_disk/snapshot/import", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        "Content-Type": "application/octet-stream",
        "x-botyard-bytes": String(rawImage.byteLength),
        "x-botyard-sha256": storedSha,
        "x-botyard-key": "computers/cmp_disk/snap-1",
        "x-botyard-etag": "etag-disk-1",
        "x-botyard-encoding": "zstd",
      },
      body: compressed,
    });
    expect(importRes.status).toBe(200);

    const afterImportRes = await runner.app.request("/v1/guests/cmp_disk/disk", {
      headers: authHeaders(TEST_TOKEN, false),
    });
    expect(afterImportRes.status).toBe(200);
    expect(await afterImportRes.json()).toEqual({
      exists: true,
      bytes: rawImage.byteLength,
      stamp: {
        key: "computers/cmp_disk/snap-1",
        sha256: storedSha,
        etag: "etag-disk-1",
      },
    });
    expect(await remote.inspectDisk("cmp_disk", "runner-disk-1")).toEqual({
      exists: true,
      bytes: rawImage.byteLength,
      stamp: {
        key: "computers/cmp_disk/snap-1",
        sha256: storedSha,
        etag: "etag-disk-1",
      },
    });

    // Booting replaces the clean snapshot stamp with a dirty generation stamp matching the boot incarnation.
    const bootRes = await runner.app.request("/v1/guests/cmp_disk/boot", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ spec: TEST_SPEC, disk: "", ownerSession: "sess-disk", incarnation: "gen-disk-1" }),
    });
    expect(bootRes.status).toBe(200);
    const bootBody = (await bootRes.json()) as { hostId: string; incarnation: string };
    expect(bootBody.incarnation).toBe("gen-disk-1");
    expect(JSON.parse(await readFile(join(dataDir, "computers", "cmp_disk", "data.img.stamp"), "utf8"))).toEqual({
      dirty: true,
      generation: "gen-disk-1",
    });
    const afterBootRes = await runner.app.request("/v1/guests/cmp_disk/disk", {
      headers: authHeaders(TEST_TOKEN, false),
    });
    expect(afterBootRes.status).toBe(200);
    expect(await afterBootRes.json()).toEqual({
      exists: true,
      bytes: rawImage.byteLength,
      stamp: {
        dirty: true,
        generation: "gen-disk-1",
      },
    });

    // Simulated PVC replacement (data.img removed after stop) -> returns { exists: false } again.
    const stopDiskRes = await runner.app.request("/v1/guests/cmp_disk/stop", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ ownerSession: "sess-disk", incarnation: "gen-disk-1" }),
    });
    expect(stopDiskRes.status).toBe(200);
    await rm(join(dataDir, "computers", "cmp_disk"), { recursive: true, force: true });
    const replacedRes = await runner.app.request("/v1/guests/cmp_disk/disk", {
      headers: authHeaders(TEST_TOKEN, false),
    });
    expect(replacedRes.status).toBe(200);
    expect(await replacedRes.json()).toEqual({ exists: false });
  });

  it("fences conditional /attach, delayed /kill /stop and guest ops by incarnation and ownerSession, and rejects sessionless /lease/renew", async () => {
    const dataDir = await makeTempDir();
    const provider = new MockProvider();
    const runner = makeRunner({ dataDir, hostId: "runner-fence-1", provider, maxConcurrent: 4 });

    // 1. Boot incarnation #1 under ownerSession "sess-1".
    const boot1Res = await runner.app.request("/v1/guests/cmp_fence/boot", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ spec: TEST_SPEC, disk: "", ownerSession: "sess-1" }),
    });
    expect(boot1Res.status).toBe(200);
    const boot1 = (await boot1Res.json()) as { hostId: string; incarnation: string };
    expect(boot1.incarnation).toBeTruthy();

    // 2. Sessionless /v1/lease/renew is rejected with 400.
    const badRenew = await runner.app.request("/v1/lease/renew", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ remainingMs: 25_000 }),
    });
    expect(badRenew.status).toBe(400);
    expect(await badRenew.json()).toEqual({
      error: { code: "invalid_request", message: "ownerSession is required" },
    });

    // 3. /attach requires ownerSession (400 if missing) and rejects omitted OR wrong expectedOwnerSession with 409 owner_mismatch.
    const attachNoOwner = await runner.app.request("/v1/guests/cmp_fence/attach", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({}),
    });
    expect(attachNoOwner.status).toBe(400);
    expect(await attachNoOwner.json()).toMatchObject({ error: { code: "invalid_request" } });

    const attachMissingExpected = await runner.app.request("/v1/guests/cmp_fence/attach", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ ownerSession: "sess-2" }),
    });
    expect(attachMissingExpected.status).toBe(409);
    expect(await attachMissingExpected.json()).toMatchObject({ error: { code: "owner_mismatch" } });
    expect(runner.guests.get("cmp_fence")?.ownerSession).toBe("sess-1");

    const attachWrongExpected = await runner.app.request("/v1/guests/cmp_fence/attach", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ ownerSession: "sess-2", expectedOwnerSession: "sess-wrong" }),
    });
    expect(attachWrongExpected.status).toBe(409);
    expect(await attachWrongExpected.json()).toMatchObject({ error: { code: "owner_mismatch" } });
    expect(runner.guests.get("cmp_fence")?.ownerSession).toBe("sess-1");

    // Mandatory fencing: omitting incarnation OR ownerSession on /exec, /stop, /kill, or live /snapshot/export
    // for a session-owned guest MUST return 409 stale_incarnation.
    for (const [label, resPromise] of [
      ["exec missing both", runner.app.request("/v1/guests/cmp_fence/exec", {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ command: "echo hi", options: {} }),
      })],
      ["exec missing incarnation", runner.app.request("/v1/guests/cmp_fence/exec", {
        method: "POST",
        headers: { ...authHeaders(), "x-botyard-owner-session": "sess-1" },
        body: JSON.stringify({ command: "echo hi", options: {} }),
      })],
      ["exec missing ownerSession", runner.app.request("/v1/guests/cmp_fence/exec", {
        method: "POST",
        headers: { ...authHeaders(), "x-botyard-incarnation": boot1.incarnation },
        body: JSON.stringify({ command: "echo hi", options: {} }),
      })],
      ["stop missing both", runner.app.request("/v1/guests/cmp_fence/stop", {
        method: "POST",
        headers: authHeaders(TEST_TOKEN, false),
      })],
      ["stop missing incarnation", runner.app.request("/v1/guests/cmp_fence/stop", {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ ownerSession: "sess-1" }),
      })],
      ["kill missing both", runner.app.request("/v1/guests/cmp_fence/kill", {
        method: "POST",
        headers: authHeaders(TEST_TOKEN, false),
      })],
      ["kill missing ownerSession", runner.app.request("/v1/guests/cmp_fence/kill", {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ incarnation: boot1.incarnation }),
      })],
      ["live snapshot/export missing both", runner.app.request("/v1/guests/cmp_fence/snapshot/export", {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ live: true }),
      })],
      ["live snapshot/export missing incarnation", runner.app.request("/v1/guests/cmp_fence/snapshot/export", {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ live: true, ownerSession: "sess-1" }),
      })],
    ] as const) {
      const res = await resPromise;
      expect(res.status, label).toBe(409);
      expect(await res.json(), label).toMatchObject({ error: { code: "stale_incarnation" } });
    }
    expect(runner.guests.has("cmp_fence")).toBe(true);

    // Conditional attach succeeds when expectedOwnerSession matches, keeping same incarnation.
    const attachOk = await runner.app.request("/v1/guests/cmp_fence/attach", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ ownerSession: "sess-2", expectedOwnerSession: "sess-1" }),
    });
    expect(attachOk.status).toBe(200);
    expect(await attachOk.json()).toMatchObject({
      hostId: "runner-fence-1",
      incarnation: boot1.incarnation,
      ownerSession: "sess-2",
    });

    // Old ownerSession ("sess-1") is now fenced out of /exec, /write, /read, /sync, /stop, and /kill.
    const staleExecOwner = await runner.app.request("/v1/guests/cmp_fence/exec", {
      method: "POST",
      headers: { ...authHeaders(), "x-botyard-owner-session": "sess-1" },
      body: JSON.stringify({ command: "echo hi", options: {} }),
    });
    expect(staleExecOwner.status).toBe(409);
    expect(await staleExecOwner.json()).toMatchObject({ error: { code: "stale_incarnation" } });

    const staleStopOwner = await runner.app.request("/v1/guests/cmp_fence/stop", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ ownerSession: "sess-1", incarnation: boot1.incarnation }),
    });
    expect(staleStopOwner.status).toBe(409);
    expect(await staleStopOwner.json()).toMatchObject({ error: { code: "stale_incarnation" } });
    expect(runner.guests.has("cmp_fence")).toBe(true);

    // 4. Stop incarnation #1 cleanly with matching fence, then boot replacement incarnation #2 under "sess-3".
    const stop1 = await runner.app.request("/v1/guests/cmp_fence/stop", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ ownerSession: "sess-2", incarnation: boot1.incarnation }),
    });
    expect(stop1.status).toBe(200);

    const boot2Res = await runner.app.request("/v1/guests/cmp_fence/boot", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ spec: TEST_SPEC, disk: "", ownerSession: "sess-3" }),
    });
    expect(boot2Res.status).toBe(200);
    const boot2 = (await boot2Res.json()) as { hostId: string; incarnation: string };
    expect(boot2.incarnation).not.toBe(boot1.incarnation);

    // Delayed /kill and /stop carrying old incarnation #1 get 409 stale_incarnation and leave replacement running!
    const delayedKill = await runner.app.request("/v1/guests/cmp_fence/kill", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ incarnation: boot1.incarnation }),
    });
    expect(delayedKill.status).toBe(409);
    expect(await delayedKill.json()).toMatchObject({ error: { code: "stale_incarnation" } });
    expect(runner.guests.get("cmp_fence")?.incarnation).toBe(boot2.incarnation);

    const delayedStop = await runner.app.request("/v1/guests/cmp_fence/stop", {
      method: "POST",
      headers: { ...authHeaders(TEST_TOKEN, false), "x-botyard-incarnation": boot1.incarnation },
    });
    expect(delayedStop.status).toBe(409);
    expect(await delayedStop.json()).toMatchObject({ error: { code: "stale_incarnation" } });
    expect(runner.guests.get("cmp_fence")?.incarnation).toBe(boot2.incarnation);

    // Delayed /write, /read, /sync with old incarnation also get 409 and never mutate replacement guest.
    const delayedWrite = await runner.app.request("/v1/guests/cmp_fence/write", {
      method: "POST",
      headers: { ...authHeaders(), "x-botyard-incarnation": boot1.incarnation },
      body: JSON.stringify({ path: "/pwn.txt", contentBase64: Buffer.from("bad").toString("base64") }),
    });
    expect(delayedWrite.status).toBe(409);
    expect(await delayedWrite.json()).toMatchObject({ error: { code: "stale_incarnation" } });

    const delayedRead = await runner.app.request("/v1/guests/cmp_fence/read", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ path: "/pwn.txt", incarnation: boot1.incarnation }),
    });
    expect(delayedRead.status).toBe(409);

    const delayedSync = await runner.app.request("/v1/guests/cmp_fence/sync", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ copy: "stale.img", incarnation: boot1.incarnation }),
    });
    expect(delayedSync.status).toBe(409);

    // Replacement guest is completely unaffected and serves requests with its own incarnation/ownerSession.
    const okWrite = await runner.app.request("/v1/guests/cmp_fence/write", {
      method: "POST",
      headers: {
        ...authHeaders(),
        "x-botyard-incarnation": boot2.incarnation,
        "x-botyard-owner-session": "sess-3",
      },
      body: JSON.stringify({ path: "/alive.txt", contentBase64: Buffer.from("replacement-ok").toString("base64") }),
    });
    expect(okWrite.status).toBe(200);

    // 5. Delayed /kill with old ownerSession during an in-flight replacement boot also gets 409 and does NOT abort the replacement boot.
    await runner.app.request("/v1/guests/cmp_fence/stop", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ incarnation: boot2.incarnation, ownerSession: "sess-3" }),
    });
    provider.bootDelayMs = 150;
    const inflightBoot = runner.app.request("/v1/guests/cmp_fence/boot", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ spec: TEST_SPEC, disk: "", ownerSession: "sess-4" }),
    });
    // Wait until the boot handler has entered provider.boot() and registered in booting.
    await new Promise((r) => setTimeout(r, 25));
    const staleKillDuringBoot = await runner.app.request("/v1/guests/cmp_fence/kill", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ ownerSession: "sess-3" }),
    });
    expect(staleKillDuringBoot.status).toBe(409);
    expect(await staleKillDuringBoot.json()).toMatchObject({ error: { code: "stale_incarnation" } });
    const boot3Res = await inflightBoot;
    expect(boot3Res.status).toBe(200);
    const boot3 = (await boot3Res.json()) as { hostId: string; incarnation: string };
    expect(runner.guests.get("cmp_fence")?.ownerSession).toBe("sess-4");

    // 6. Client-generated incarnation: abandoned boot cleanup /kill for attempt1 MUST NOT kill retry attempt2
    //    from the SAME ownerSession (both while attempt2 is in-flight booting AND once attempt2 is running).
    const stop3 = await runner.app.request("/v1/guests/cmp_fence/stop", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ ownerSession: "sess-4", incarnation: boot3.incarnation }),
    });
    expect(stop3.status).toBe(200);

    provider.bootDelayMs = 150;
    const retryBootPromise = runner.app.request("/v1/guests/cmp_fence/boot", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ spec: TEST_SPEC, disk: "", ownerSession: "sess-retry", incarnation: "attempt-2" }),
    });
    await new Promise((r) => setTimeout(r, 25));

    // Abandoned attempt-1 cleanup from the SAME ownerSession while attempt-2 is booting -> 409 stale_incarnation!
    const abandonedKillBooting = await runner.app.request("/v1/guests/cmp_fence/kill", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ ownerSession: "sess-retry", incarnation: "attempt-1" }),
    });
    expect(abandonedKillBooting.status).toBe(409);
    expect(await abandonedKillBooting.json()).toMatchObject({ error: { code: "stale_incarnation" } });

    const retryBootRes = await retryBootPromise;
    expect(retryBootRes.status).toBe(200);
    expect(await retryBootRes.json()).toEqual({ hostId: "runner-fence-1", incarnation: "attempt-2", detachGraceMs: 300_000 });
    expect(runner.guests.get("cmp_fence")?.incarnation).toBe("attempt-2");

    // Abandoned attempt-1 cleanup arriving AFTER attempt-2 finished booting -> still 409 and attempt-2 stays alive!
    const abandonedKillRunning = await runner.app.request("/v1/guests/cmp_fence/kill", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ ownerSession: "sess-retry", incarnation: "attempt-1" }),
    });
    expect(abandonedKillRunning.status).toBe(409);
    expect(await abandonedKillRunning.json()).toMatchObject({ error: { code: "stale_incarnation" } });
    expect(runner.guests.get("cmp_fence")?.incarnation).toBe("attempt-2");

    // Matching fence for attempt-2 works (including live snapshot export and kill).
    const okLiveExport = await runner.app.request("/v1/guests/cmp_fence/snapshot/export", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ live: true, ownerSession: "sess-retry", incarnation: "attempt-2" }),
    });
    expect(okLiveExport.status).toBe(200);
    await okLiveExport.arrayBuffer();

    const okKillRetry = await runner.app.request("/v1/guests/cmp_fence/kill", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ ownerSession: "sess-retry", incarnation: "attempt-2" }),
    });
    expect(okKillRetry.status).toBe(200);
    expect(runner.guests.has("cmp_fence")).toBe(false);
  });

  it("rejects same-length corrupt legacy checksum-of: image snapshots with 422 and unlinks stale .stamp before replacing data.img", async () => {
    const dataDir = await makeTempDir();
    const runner = makeRunner({ dataDir, hostId: "runner-snap-legacy-1" });

    // 1. Valid raw image and same-length corrupted image (1 byte flipped).
    const validImage = Buffer.from(JSON.stringify([["/a.txt", Buffer.from("good-payload").toString("base64")]]));
    const corruptImage = Buffer.from(validImage);
    corruptImage[0] = corruptImage[0]! ^ 0xff;
    expect(corruptImage.byteLength).toBe(validImage.byteLength);
    const validImageSha = createHash("sha256").update(validImage).digest("hex");

    // Same-length corrupt raw legacy snapshot with x-botyard-checksum-of: image -> 422 checksum_mismatch.
    const corruptRawRes = await runner.app.request("/v1/guests/cmp_legacy/snapshot/import", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        "Content-Type": "application/octet-stream",
        "x-botyard-bytes": String(validImage.byteLength),
        "x-botyard-sha256": validImageSha,
        "x-botyard-checksum-of": "image",
        "x-botyard-key": "computers/cmp_legacy/snap-1",
        "x-botyard-etag": "etag-1",
        "x-botyard-encoding": "raw",
      },
      body: corruptImage,
    });
    expect(corruptRawRes.status).toBe(422);
    expect(await corruptRawRes.json()).toMatchObject({ error: { code: "checksum_mismatch" } });
    await expect(stat(join(dataDir, "computers", "cmp_legacy", "data.img"))).rejects.toThrow();

    // Same-length corrupt zstd snapshot with x-botyard-checksum-of: image -> 422 checksum_mismatch.
    const corruptZstd = zstdCompressSync(corruptImage);
    const corruptZstdRes = await runner.app.request("/v1/guests/cmp_legacy/snapshot/import", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        "Content-Type": "application/octet-stream",
        "x-botyard-bytes": String(validImage.byteLength),
        "x-botyard-sha256": validImageSha,
        "x-botyard-checksum-of": "image",
        "x-botyard-key": "computers/cmp_legacy/snap-1",
        "x-botyard-etag": "etag-1",
        "x-botyard-encoding": "zstd",
      },
      body: corruptZstd,
    });
    expect(corruptZstdRes.status).toBe(422);
    expect(await corruptZstdRes.json()).toMatchObject({ error: { code: "checksum_mismatch" } });

    // Valid zstd snapshot verified against uncompressed image SHA-256 succeeds and writes stamp.
    const validZstd = zstdCompressSync(validImage);
    const validRes = await runner.app.request("/v1/guests/cmp_legacy/snapshot/import", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        "Content-Type": "application/octet-stream",
        "x-botyard-bytes": String(validImage.byteLength),
        "x-botyard-sha256": validImageSha,
        "x-botyard-checksum-of": "image",
        "x-botyard-key": "computers/cmp_legacy/snap-1",
        "x-botyard-etag": "etag-1",
        "x-botyard-encoding": "zstd",
      },
      body: validZstd,
    });
    expect(validRes.status).toBe(200);
    const computerDir = join(dataDir, "computers", "cmp_legacy");
    expect((await readFile(join(computerDir, "data.img"))).equals(validImage)).toBe(true);
    expect(JSON.parse(await readFile(join(computerDir, "data.img.stamp"), "utf8"))).toEqual({
      key: "computers/cmp_legacy/snap-1",
      sha256: validImageSha,
      etag: "etag-1",
    });

    // 2. Verify old .stamp and legacy .etag are unlinked BEFORE rename(tmpPath, data.img):
    // Replace data.img with a non-empty directory so rename(tmpPath, diskPath) fails deterministically
    // right at the rename boundary. Because clearDiskStamp runs BEFORE rename, both .stamp and .etag
    // must already be gone even though rename failed!
    await writeFile(join(computerDir, "data.img.etag"), "legacy-etag-1");
    await rm(join(computerDir, "data.img"), { force: true });
    await mkdir(join(computerDir, "data.img"), { recursive: true });
    await writeFile(join(computerDir, "data.img", "blocker"), "force-eisdir");

    const image2 = Buffer.from(JSON.stringify([["/b.txt", Buffer.from("second-image").toString("base64")]]));
    const image2Sha = createHash("sha256").update(image2).digest("hex");
    const renameFailRes = await runner.app.request("/v1/guests/cmp_legacy/snapshot/import", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        "Content-Type": "application/octet-stream",
        "x-botyard-bytes": String(image2.byteLength),
        "x-botyard-sha256": image2Sha,
        "x-botyard-checksum-of": "image",
        "x-botyard-key": "computers/cmp_legacy/snap-2",
        "x-botyard-etag": "etag-2",
        "x-botyard-encoding": "raw",
      },
      body: image2,
    });
    expect(renameFailRes.status).toBe(500);
    await expect(stat(join(computerDir, "data.img.stamp"))).rejects.toThrow();
    await expect(stat(join(computerDir, "data.img.etag"))).rejects.toThrow();
    // Temp file must also be cleaned up in finally.
    const leftover = await readdir(computerDir);
    expect(leftover.filter((name) => name.includes(".import-"))).toEqual([]);
  });

  it("preserves dirty generation on stopped export EOF stamp and promotes clean on matching import fast-path", async () => {
    const dataDir = await makeTempDir();
    const runner = makeRunner({ dataDir, hostId: "runner-stamp-preserve-1" });

    // Boot with explicit incarnation so data.img.stamp starts as { dirty: true, generation: "gen-export-1" }.
    const bootRes = await runner.app.request("/v1/guests/cmp_preserve/boot", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ spec: TEST_SPEC, disk: "", ownerSession: "sess-1", incarnation: "gen-export-1" }),
    });
    expect(bootRes.status).toBe(200);

    await runner.app.request("/v1/guests/cmp_preserve/write", {
      method: "POST",
      headers: { ...authHeaders(), "x-botyard-owner-session": "sess-1", "x-botyard-incarnation": "gen-export-1" },
      body: JSON.stringify({ path: "/hello.txt", contentBase64: Buffer.from("persist").toString("base64") }),
    });

    const stopRes = await runner.app.request("/v1/guests/cmp_preserve/stop", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ ownerSession: "sess-1", incarnation: "gen-export-1" }),
    });
    expect(stopRes.status).toBe(200);

    // Stopped export reads to EOF: stamp MUST keep dirty: true & generation alongside sha256!
    const exportRes = await runner.app.request("/v1/guests/cmp_preserve/snapshot/export", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ live: false }),
    });
    expect(exportRes.status).toBe(200);
    const bytesHeader = exportRes.headers.get("x-botyard-bytes")!;
    const exportedBuf = Buffer.from(await exportRes.arrayBuffer());
    const exportedSha = createHash("sha256").update(exportedBuf).digest("hex");

    const diskAfterExport = await runner.app.request("/v1/guests/cmp_preserve/disk", {
      headers: authHeaders(TEST_TOKEN, false),
    });
    expect(diskAfterExport.status).toBe(200);
    expect(await diskAfterExport.json()).toEqual({
      exists: true,
      bytes: Number(bytesHeader),
      stamp: {
        dirty: true,
        generation: "gen-export-1",
        sha256: exportedSha,
      },
    });

    // If the coordinator later imports that exact sha256, fast-path succeeds without unpacking and promotes stamp clean.
    const importRes = await runner.app.request("/v1/guests/cmp_preserve/snapshot/import", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        "Content-Type": "application/octet-stream",
        "x-botyard-bytes": bytesHeader,
        "x-botyard-sha256": exportedSha,
        "x-botyard-key": "computers/cmp_preserve/snap-1",
        "x-botyard-etag": "etag-1",
        "x-botyard-encoding": "zstd",
      },
      body: new Uint8Array([0, 1, 2]), // Would fail zstd unpack if fast-path were not taken!
    });
    expect(importRes.status).toBe(200);

    const diskAfterFastImport = await runner.app.request("/v1/guests/cmp_preserve/disk", {
      headers: authHeaders(TEST_TOKEN, false),
    });
    expect(await diskAfterFastImport.json()).toEqual({
      exists: true,
      bytes: Number(bytesHeader),
      stamp: {
        key: "computers/cmp_preserve/snap-1",
        sha256: exportedSha,
        etag: "etag-1",
      },
    });
  });

  it("reads /attach request body before looking up the running guest so a concurrent replacement cannot have its owner stolen", async () => {
    const dataDir = await makeTempDir();
    const provider = new MockProvider();
    const setOwnerCalls: Array<{ computerId: string; ownerSession: string | undefined }> = [];
    (provider as unknown as { setOwnerSession: (id: string, owner: string | undefined) => void }).setOwnerSession = (computerId, ownerSession) => {
      setOwnerCalls.push({ computerId, ownerSession });
    };
    const runner = makeRunner({ dataDir, hostId: "runner-attach-race-1", provider });

    // 1. Boot guest #1 owned by "sess-old".
    const boot1 = await runner.app.request("/v1/guests/cmp_race/boot", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ spec: TEST_SPEC, disk: "", ownerSession: "sess-old", incarnation: "inc-old" }),
    });
    expect(boot1.status).toBe(200);

    // 2. Start an /attach request whose body arrives AFTER guest #1 is replaced by guest #2 ("sess-new").
    let releaseBody!: () => void;
    const bodyGate = new Promise<void>((resolve) => { releaseBody = resolve; });
    const delayedStream = new ReadableStream<Uint8Array>({
      async start(controller) {
        await bodyGate;
        controller.enqueue(new TextEncoder().encode(JSON.stringify({
          ownerSession: "sess-hijack",
          expectedOwnerSession: "sess-old",
        })));
        controller.close();
      },
    });
    const attachReq = new Request("http://runner.local/v1/guests/cmp_race/attach", {
      method: "POST",
      headers: authHeaders(),
      body: delayedStream,
      duplex: "half",
    } as RequestInit);
    const attachPromise = Promise.resolve(runner.app.fetch(attachReq));

    // Give /attach a tick to begin awaiting the request body.
    await new Promise((r) => setTimeout(r, 20));

    // 3. Replace guest #1 with guest #2 owned by "sess-new" while /attach is awaiting its body.
    const stop1 = await runner.app.request("/v1/guests/cmp_race/stop", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ ownerSession: "sess-old", incarnation: "inc-old" }),
    });
    expect(stop1.status).toBe(200);

    const boot2 = await runner.app.request("/v1/guests/cmp_race/boot", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ spec: TEST_SPEC, disk: "", ownerSession: "sess-new", incarnation: "inc-new" }),
    });
    expect(boot2.status).toBe(200);

    // 4. Now let the stalled /attach body finish: it MUST check the replacement guest, return 409, and NEVER call setOwnerSession!
    releaseBody();
    const attachRes = await attachPromise;
    expect(attachRes.status).toBe(409);
    expect(await attachRes.json()).toMatchObject({ error: { code: "owner_mismatch" } });
    expect(runner.guests.get("cmp_race")?.ownerSession).toBe("sess-new");
    expect(runner.guests.get("cmp_race")?.incarnation).toBe("inc-new");
    expect(setOwnerCalls).toEqual([]);
  });

  it("skips EOF stamp update when reading the existing stamp fails and serializes EOF stamp writes with concurrent boot", async () => {
    const dataDir = await makeTempDir();
    const runner = makeRunner({ dataDir, hostId: "runner-stamp-serialize-1" });

    // 1. Boot and stop cmp_unreadable so it has a valid dirty generation stamp.
    const boot1 = await runner.app.request("/v1/guests/cmp_unreadable/boot", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ spec: TEST_SPEC, disk: "", ownerSession: "sess-1", incarnation: "gen-unreadable" }),
    });
    expect(boot1.status).toBe(200);
    const stop1 = await runner.app.request("/v1/guests/cmp_unreadable/stop", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ ownerSession: "sess-1", incarnation: "gen-unreadable" }),
    });
    expect(stop1.status).toBe(200);

    // Make data.img.stamp unreadable (EACCES) during stopped export EOF: stamp MUST remain untouched!
    const stampPath = join(dataDir, "computers", "cmp_unreadable", "data.img.stamp");
    await chmod(stampPath, 0o000);
    try {
      const exportRes = await runner.app.request("/v1/guests/cmp_unreadable/snapshot/export", {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ live: false }),
      });
      expect(exportRes.status).toBe(200);
      await exportRes.arrayBuffer();
    } finally {
      await chmod(stampPath, 0o600);
    }
    expect(JSON.parse(await readFile(stampPath, "utf8"))).toEqual({
      dirty: true,
      generation: "gen-unreadable",
    });

    // 2. Concurrent boot racing with stopped export EOF: boot's dirty generation stamp MUST win and never be clobbered.
    const boot2 = await runner.app.request("/v1/guests/cmp_boot_race/boot", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ spec: TEST_SPEC, disk: "", ownerSession: "sess-1", incarnation: "gen-before-race" }),
    });
    expect(boot2.status).toBe(200);
    const stop2 = await runner.app.request("/v1/guests/cmp_boot_race/stop", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ ownerSession: "sess-1", incarnation: "gen-before-race" }),
    });
    expect(stop2.status).toBe(200);

    const exportRaceRes = await runner.app.request("/v1/guests/cmp_boot_race/snapshot/export", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ live: false }),
    });
    expect(exportRaceRes.status).toBe(200);
    const reader = exportRaceRes.body!.getReader();
    // Read the first chunk so export is actively streaming, then race draining to EOF against a fresh /boot.
    await reader.read();
    const drainPromise = (async () => {
      while (!(await reader.read()).done) { /* drain to EOF */ }
    })();
    const bootRacePromise = runner.app.request("/v1/guests/cmp_boot_race/boot", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ spec: TEST_SPEC, disk: "", ownerSession: "sess-2", incarnation: "gen-race-winner" }),
    });

    const [, bootRaceRes] = await Promise.all([drainPromise, bootRacePromise]);
    expect(bootRaceRes.status).toBe(200);

    const raceDiskRes = await runner.app.request("/v1/guests/cmp_boot_race/disk", {
      headers: authHeaders(TEST_TOKEN, false),
    });
    expect(raceDiskRes.status).toBe(200);
    expect(await raceDiskRes.json()).toMatchObject({
      exists: true,
      stamp: {
        dirty: true,
        generation: "gen-race-winner",
      },
    });
    // Must not carry a stale sha256 from the racing stopped export.
    const raceStamp = JSON.parse(await readFile(join(dataDir, "computers", "cmp_boot_race", "data.img.stamp"), "utf8"));
    expect(raceStamp).toEqual({ dirty: true, generation: "gen-race-winner" });
  });
});

describe("runner-server guest lifetime across API restarts and failed stops", () => {
  it("grants the detach grace on boot, /attach and every lease renewal, caps renewals at 30 min, and validates the setting", async () => {
    const dataDir = await makeTempDir();
    const provider = new MockProvider();
    const renewSpy = vi.fn();
    (provider as ComputerProvider).renewHostLease = renewSpy;
    // No detachGraceMs: createRunnerApp itself defaults to the 5 min grace.
    const runner = makeRunner({ dataDir, provider });

    const boot = await runner.app.request("/v1/guests/cmp_grace/boot", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ spec: TEST_SPEC, disk: "", ownerSession: "api-1" }),
    });
    expect(boot.status).toBe(200);
    expect(renewSpy.mock.calls).toEqual([[300_000, "api-1"]]);

    // A sessionless boot has no owner to renew for.
    await runner.app.request("/v1/guests/cmp_sessionless/boot", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ spec: TEST_SPEC, disk: "" }),
    });
    expect(renewSpy).toHaveBeenCalledTimes(1);

    const renew = (remainingMs: number) => runner.app.request("/v1/lease/renew", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ remainingMs, ownerSession: "api-1" }),
    });
    expect((await renew(25_000)).status).toBe(200);
    expect(renewSpy).toHaveBeenLastCalledWith(300_000, "api-1");
    expect((await renew(900_000)).status).toBe(200);
    expect(renewSpy).toHaveBeenLastCalledWith(900_000, "api-1");
    expect((await renew(1_800_000)).status).toBe(200);
    expect(renewSpy).toHaveBeenLastCalledWith(1_800_000, "api-1");
    const tooLong = await renew(1_800_001);
    expect(tooLong.status).toBe(400);
    expect(renewSpy).toHaveBeenCalledTimes(4);

    const attach = await runner.app.request("/v1/guests/cmp_grace/attach", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ ownerSession: "api-2", expectedOwnerSession: "api-1" }),
    });
    expect(attach.status).toBe(200);
    expect(renewSpy).toHaveBeenLastCalledWith(300_000, "api-2");

    for (const detachGraceMs of [-1, 1.5, 1_800_001, Number.NaN]) {
      expect(() => createRunnerApp({ hostId: "h", token: TEST_TOKEN, dataDir, provider, detachGraceMs }))
        .toThrow("detachGraceMs");
    }
    const env = { BOTYARD_PORT: "0", BOTYARD_DATA_DIR: dataDir, BOTYARD_RUNNER_TOKEN: TEST_TOKEN, BOTYARD_COMPUTERS: "mock" };
    for (const raw of ["-1", "abc", "1.5", "1e3", "1800001"]) {
      await expect(startRunner({ ...env, BOTYARD_RUNNER_DETACH_GRACE_MS: raw }, { registerSignals: false, log: () => {} }))
        .rejects.toThrow("BOTYARD_RUNNER_DETACH_GRACE_MS");
    }
  });

  it("detachGrace parsing is shared: parseDetachGraceMsValue and resolveDetachGraceMs", () => {
    expect(DEFAULT_DETACH_GRACE_MS).toBe(300_000);
    expect(MAX_DETACH_GRACE_MS).toBe(1_800_000);
    for (const raw of [undefined, "", "   "]) expect(parseDetachGraceMsValue(raw, "X_GRACE")).toBeUndefined();
    expect(parseDetachGraceMsValue("0", "X_GRACE")).toBe(0);
    expect(parseDetachGraceMsValue(" 42 ", "X_GRACE")).toBe(42);
    expect(parseDetachGraceMsValue("1800000", "X_GRACE")).toBe(1_800_000);
    for (const raw of ["-1", "1.5", "1e3", "abc", "0x10", "1800001", "99999999999999999999"]) {
      expect(() => parseDetachGraceMsValue(raw, "X_GRACE")).toThrow(`X_GRACE must be a whole number of milliseconds from 0 to 1800000`);
    }

    expect(resolveDetachGraceMs({})).toBe(300_000);
    expect(resolveDetachGraceMs({ BOTYARD_RUNNER_DETACH_GRACE_MS: "60000" })).toBe(60_000);
    expect(resolveDetachGraceMs({ BOTYARD_API_DETACH_GRACE_MS: "0", BOTYARD_RUNNER_DETACH_GRACE_MS: "60000" })).toBe(0);
    // A blank API setting falls through to the runner setting, then to the default.
    expect(resolveDetachGraceMs({ BOTYARD_API_DETACH_GRACE_MS: " ", BOTYARD_RUNNER_DETACH_GRACE_MS: "60000" })).toBe(60_000);
    expect(resolveDetachGraceMs({ BOTYARD_API_DETACH_GRACE_MS: "", BOTYARD_RUNNER_DETACH_GRACE_MS: "" })).toBe(300_000);
    expect(() => resolveDetachGraceMs({ BOTYARD_API_DETACH_GRACE_MS: "1e3" })).toThrow("BOTYARD_API_DETACH_GRACE_MS");
    expect(() => resolveDetachGraceMs({ BOTYARD_RUNNER_DETACH_GRACE_MS: "-5" })).toThrow("BOTYARD_RUNNER_DETACH_GRACE_MS");
    // A valid API setting wins without the runner setting being consulted.
    expect(resolveDetachGraceMs({ BOTYARD_API_DETACH_GRACE_MS: "1000", BOTYARD_RUNNER_DETACH_GRACE_MS: "junk" })).toBe(1_000);
  });

  it("startRunner reads only BOTYARD_RUNNER_DETACH_GRACE_MS, not the API server's setting", async () => {
    const dataDir = await makeTempDir();
    const env = { BOTYARD_PORT: "0", BOTYARD_DATA_DIR: dataDir, BOTYARD_RUNNER_TOKEN: TEST_TOKEN, BOTYARD_COMPUTERS: "mock" };
    const started = await startRunner({ ...env, BOTYARD_API_DETACH_GRACE_MS: "0", BOTYARD_RUNNER_DETACH_GRACE_MS: "60000" }, { registerSignals: false, log: () => {} });
    try {
      const list = await fetch(`http://127.0.0.1:${started.port}/v1/guests`, { headers: authHeaders(TEST_TOKEN, false) });
      expect(await list.json()).toMatchObject({ detachGraceMs: 60_000 });
    } finally {
      await started.close();
    }
  });

  it("startRunner accepts a detach grace of 0 (Helm's detachGraceSeconds: 0) up to 30 min, and a mock runner with Landlock off", async () => {
    const dataDir = await makeTempDir();
    const env = { BOTYARD_PORT: "0", BOTYARD_DATA_DIR: dataDir, BOTYARD_RUNNER_TOKEN: TEST_TOKEN, BOTYARD_COMPUTERS: "mock" };
    const cases: Array<[Record<string, string>, number]> = [
      [{ BOTYARD_RUNNER_DETACH_GRACE_MS: "0" }, 0],
      [{ BOTYARD_RUNNER_DETACH_GRACE_MS: "1800000" }, 1_800_000],
      [{ BOTYARD_RUNNER_DETACH_GRACE_MS: " 0 " }, 0],
      [{ BOTYARD_RUNNER_DETACH_GRACE_MS: "" }, 300_000],
      [{ BOTYARD_LANDLOCK_WORKER: "off" }, 300_000],
      [{ BOTYARD_LANDLOCK_WORKER: "off", BOTYARD_RUNNER_DETACH_GRACE_MS: "0" }, 0],
    ];
    for (const [extra, grace] of cases) {
      const started = await startRunner({ ...env, ...extra }, { registerSignals: false, log: () => {} });
      try {
        const list = await fetch(`http://127.0.0.1:${started.port}/v1/guests`, { headers: authHeaders(TEST_TOKEN, false) });
        expect(list.status).toBe(200);
        expect(await list.json()).toMatchObject({ detachGraceMs: grace, items: [] });
      } finally {
        await started.close();
      }
    }

    // An explicit launcher still has nothing to sandbox on a mock runner, so it is refused, not ignored.
    for (const extra of [{ BOTYARD_LANDLOCK_WORKER: "required" }, { BOTYARD_LANDLOCK_WORKER: "/opt/landlock-worker" }]) {
      await expect(startRunner({ ...env, ...extra }, { registerSignals: false, log: () => {} }))
        .rejects.toThrow("requires BOTYARD_COMPUTERS=unkernel");
    }
  });

  it("RemoteComputerProvider keeps a guest through a runner outage while the runner's detach grace may still hold it", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    try {
      let partitioned = false;
      let advertisedGrace: number | undefined;
      let incarnation = "inc-1";
      const fetchStub: typeof globalThis.fetch = async (input, init) => {
        if (partitioned) throw new TypeError("fetch failed");
        const path = new URL(String(input)).pathname;
        const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
        if (path === "/healthz/live") return json({ ok: true, hostId: "runner-p" });
        if (path === "/v1/guests") {
          return json({
            hostId: "runner-p",
            ...(advertisedGrace !== undefined ? { detachGraceMs: advertisedGrace } : {}),
            items: [{ computerId: "cmp_part", hostId: "runner-p", incarnation }],
          });
        }
        if (path === "/v1/lease/renew") return json({ ok: true });
        throw new Error(`unexpected ${init?.method ?? "GET"} ${path}`);
      };
      const settle = async (ms: number) => {
        await vi.advanceTimersByTimeAsync(ms);
        // Let the last poll's stubbed requests settle.
        for (let i = 0; i < 10; i++) await Promise.resolve();
      };
      const attachTracked = async (remote: RemoteComputerProvider) => {
        const guest = await remote.attach("cmp_part", "runner-p");
        expect(guest).not.toBeNull();
        const state: { exited: boolean; reason?: string | void } = { exited: false };
        void guest!.exited.then((reason) => { state.exited = true; state.reason = reason; });
        return state;
      };

      // Default provider (5 min detach grace): 2 min of silence is not enough to give up on the guest.
      const remote = new RemoteComputerProvider({ allowInsecureHttp: true, urls: ["http://runner.local"], token: TEST_TOKEN, fetch: fetchStub, exitPollMs: 5000 });
      const state = await attachTracked(remote);
      partitioned = true;
      await settle(125_000);
      expect(state.exited).toBe(false);
      await settle(75_000);
      expect(state.exited).toBe(false);
      // The partition heals 200 s in with the same incarnation still running: the handle carries on.
      partitioned = false;
      await settle(5000);
      expect(state.exited).toBe(false);
      // Silence is counted from that answer again: 300 s later the runner may still hold the guest...
      partitioned = true;
      await settle(300_000);
      expect(state.exited).toBe(false);
      // ...and only past the grace plus 30 s is it treated as gone.
      await settle(40_000);
      expect(state).toEqual({ exited: true, reason: "The computer's runner stopped answering." });

      // A runner that answers with another incarnation of the computer ends the stale handle at once.
      partitioned = false;
      const replaced = await attachTracked(remote);
      incarnation = "inc-2";
      await settle(5000);
      expect(replaced).toEqual({ exited: true, reason: "Guest incarnation was replaced on runner." });

      // With no detach grace on either side the old 2 min window applies...
      incarnation = "inc-1";
      const quick = new RemoteComputerProvider({ allowInsecureHttp: true, urls: ["http://runner.local"], token: TEST_TOKEN, fetch: fetchStub, exitPollMs: 5000, detachGraceMs: 0 });
      const quickState = await attachTracked(quick);
      partitioned = true;
      await settle(125_000);
      expect(quickState.exited).toBe(true);

      // ...but a runner that says it grants 10 min, or a 15 min lease it acknowledged, is waited out.
      partitioned = false;
      advertisedGrace = 600_000;
      const held = new RemoteComputerProvider({ allowInsecureHttp: true, urls: ["http://runner.local"], token: TEST_TOKEN, fetch: fetchStub, exitPollMs: 5000, detachGraceMs: 0 });
      const heldState = await attachTracked(held);
      held.renewHostLease(900_000, "api-1");
      await settle(0);
      partitioned = true;
      await settle(900_000);
      expect(heldState.exited).toBe(false);
      await settle(40_000);
      expect(heldState.exited).toBe(true);
      // Renewals sent into the outage, never answered, do not hold the guest.
      partitioned = false;
      advertisedGrace = undefined;
      const unanswered = new RemoteComputerProvider({ allowInsecureHttp: true, urls: ["http://runner.local"], token: TEST_TOKEN, fetch: fetchStub, exitPollMs: 5000, detachGraceMs: 0 });
      const unansweredState = await attachTracked(unanswered);
      partitioned = true;
      for (let i = 0; i < 25; i++) {
        unanswered.renewHostLease(900_000, "api-1");
        await settle(5000);
      }
      expect(unansweredState.exited).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("RemoteComputerProvider asks runners for at least its detach grace and never more than 30 min", async () => {
    const bodies: unknown[] = [];
    const fetchStub: typeof globalThis.fetch = async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
    };
    const remote = new RemoteComputerProvider({ allowInsecureHttp: true, urls: ["http://runner.local"], token: TEST_TOKEN, fetch: fetchStub, detachGraceMs: 600_000 });
    remote.renewHostLease(25_000, "api-1");
    remote.renewHostLease(5_000_000, "api-1");
    // By default it asks for the runners' own default grace, 5 min; 0 asks for no more than each renewal.
    const plain = new RemoteComputerProvider({ allowInsecureHttp: true, urls: ["http://runner.local"], token: TEST_TOKEN, fetch: fetchStub });
    plain.renewHostLease(25_000, "api-1");
    const off = new RemoteComputerProvider({ allowInsecureHttp: true, urls: ["http://runner.local"], token: TEST_TOKEN, fetch: fetchStub, detachGraceMs: 0 });
    off.renewHostLease(25_000, "api-1");
    await new Promise((r) => setTimeout(r, 20));
    expect(bodies).toEqual([
      { remainingMs: 600_000, ownerSession: "api-1" },
      { remainingMs: 1_800_000, ownerSession: "api-1" },
      { remainingMs: 300_000, ownerSession: "api-1" },
      { remainingMs: 25_000, ownerSession: "api-1" },
    ]);
    expect(() => new RemoteComputerProvider({ allowInsecureHttp: true, urls: ["http://runner.local"], token: TEST_TOKEN, detachGraceMs: 1_800_001 }))
      .toThrow("detach grace");
  });

  it("keeps a guest whose stop failed registered (refusing boot, import and stopped export) until the coordinator's fallback kill ends it", async () => {
    const dataDir = await makeTempDir();
    const inner = new MockProvider();
    // Poweroff fails and leaves the guest running; only kill() ends it.
    const provider: ComputerProvider = {
      name: "mock",
      async boot(spec, disk, signal) {
        const guest = await inner.boot(spec, disk, signal);
        return { ...guest, stop: async () => { throw new Error("Guest poweroff failed."); } };
      },
    };
    const runner = makeRunner({ dataDir, hostId: "runner-stuck-1", provider });
    const remote = new RemoteComputerProvider({ allowInsecureHttp: true,
      urls: ["http://runner.local"],
      token: TEST_TOKEN,
      name: "mock",
      fetch: (input, init) => Promise.resolve(runner.app.fetch(new Request(input, init))),
      exitPollMs: 60_000,
    });
    const guest = await remote.boot(TEST_SPEC, "", new AbortController().signal, { computerId: "cmp_stuck", ownerSession: "api-1" });
    const fence = { incarnation: guest.incarnation!, ownerSession: "api-1" };

    const stop = await runner.app.request("/v1/guests/cmp_stuck/stop", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify(fence),
    });
    expect(stop.status).toBe(500);
    expect(await stop.json()).toEqual({ error: { code: "runner_error", message: "Guest poweroff failed." } });
    // The same failure through the API's handle.
    await expect(guest.stop()).rejects.toThrow("Guest poweroff failed.");

    expect(runner.guests.has("cmp_stuck")).toBe(true);
    const list = await runner.app.request("/v1/guests", { headers: authHeaders(TEST_TOKEN, false) });
    expect(((await list.json()) as { items: RunningGuestInfo[] }).items.map((item) => item.computerId)).toEqual(["cmp_stuck"]);

    const exportStopped = await runner.app.request("/v1/guests/cmp_stuck/snapshot/export", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ live: false }),
    });
    expect(exportStopped.status).toBe(409);
    expect(await exportStopped.json()).toMatchObject({ error: { code: "already_running" } });

    const importOver = await runner.app.request("/v1/guests/cmp_stuck/snapshot/import", {
      method: "POST",
      headers: { ...authHeaders(TEST_TOKEN, false), "x-botyard-bytes": "0" },
    });
    expect(importOver.status).toBe(409);
    expect(await importOver.json()).toMatchObject({ error: { code: "already_running" } });

    const bootOver = await runner.app.request("/v1/guests/cmp_stuck/boot", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ spec: TEST_SPEC, disk: "", ownerSession: "api-2" }),
    });
    expect(bootOver.status).toBe(409);
    expect(await bootOver.json()).toMatchObject({ error: { code: "already_running" } });

    // The coordinator falls back to kill (coordinator.ts stop path): it must reach the guest, not get a 404.
    const killed = vi.spyOn(remote, "request");
    await guest.kill();
    const killCall = killed.mock.results.find((_, i) => String(killed.mock.calls[i]?.[2]).endsWith("/kill"));
    expect(killCall).toBeDefined();
    expect((await killCall!.value as Response).status).toBe(200);
    expect(runner.guests.has("cmp_stuck")).toBe(false);
    const after = await runner.app.request("/v1/guests", { headers: authHeaders(TEST_TOKEN, false) });
    expect(((await after.json()) as { items: RunningGuestInfo[] }).items).toEqual([]);
  });

  it("keeps a real kernel-child guest alive past its 25 s watchdog with no API heartbeats, reattaches it, and lets an unclaimed one expire after the grace", async () => {
    const dataDir = await makeTempDir();
    const binDir = await makeTempDir();
    const kernelChild = fileURLToPath(new URL("./kernel-child.ts", import.meta.url));
    // Runs the real kernel-child.ts, watchdog included (25 s default, exit 72). Only its VM ops are
    // answered by a stub, since this host may have no VM support: boot, exec and stop never reach unkernel.
    const wrapper = join(binDir, "kernel-child-wrapper.mjs");
    await writeFile(wrapper, `
      import { appendFileSync } from "node:fs";
      import { join } from "node:path";
      import { pathToFileURL } from "node:url";
      const logFile = join(process.env.BOTYARD_WORKER_DIRECTORY, "watchdogs.log");
      const on = process.on.bind(process);
      process.on = (event, listener) => {
        if (event !== "message") return on(event, listener);
        return on("message", (msg) => {
          if (msg.op === "watchdog") { appendFileSync(logFile, String(msg.remainingMs) + "\\n"); return listener(msg); }
          if (msg.op === "cancel") return listener(msg);
          if (msg.op === "boot") return process.send({ id: msg.id, value: { bytes: 128 * 1024 * 1024, change: "unchanged" } });
          if (msg.op === "exec") return process.send({ id: msg.id, value: { stdout: "alive\\n", stderr: "", exitCode: 0, timedOut: false } });
          if (msg.op === "stop") { process.send({ id: msg.id }); setTimeout(() => process.exit(0), 10); return; }
          process.send({ id: msg.id, value: {} });
        });
      };
      await import(pathToFileURL(process.argv[2]).href);
    `);
    const launcher = join(binDir, "launcher.sh");
    await writeFile(launcher, `#!/bin/sh\nexec "$BOTYARD_WORKER_NODE" "${wrapper}" "$@"\n`);
    await chmod(launcher, 0o755);
    expect(kernelChild).toMatch(/kernel-child\.ts$/);

    const provider = new UnkernelProvider(
      async () => ({ allowHosts: [], allowRanges: [], selfAddresses: [] }),
      launcher,
      1,
      false,
      { log: () => {} },
    );
    const graceMs = 28_000;
    const runner = makeRunner({ dataDir, hostId: "runner-detach-1", provider, detachGraceMs: graceMs });
    const noneSpec = ComputerSpec.parse({ distro: "none", memoryMiB: 256, diskMiB: 128 });

    const boot = async (computerId: string) => {
      const res = await runner.app.request(`/v1/guests/${computerId}/boot`, {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ spec: noneSpec, disk: "", ownerSession: "api-1" }),
      });
      expect(res.status).toBe(200);
      return ((await res.json()) as { incarnation: string }).incarnation;
    };
    const [abandonedIncarnation, reattachedIncarnation] = await Promise.all([boot("cmp_abandoned"), boot("cmp_reattached")]);
    const bootedAt = performance.now();
    const abandonedExit = runner.guests.get("cmp_abandoned")!.guest.exited;
    const exec = (computerId: string, incarnation: string, ownerSession: string) => runner.app.request(`/v1/guests/${computerId}/exec`, {
      method: "POST",
      headers: { ...authHeaders(), "x-botyard-incarnation": incarnation, "x-botyard-owner-session": ownerSession },
      body: JSON.stringify({ command: "true" }),
    });
    const watchdogs = async (computerId: string) =>
      (await readFile(join(dataDir, "computers", computerId, "watchdogs.log"), "utf8")).trim().split("\n");

    // The API server "dies" right after booting: no heartbeat, renewal or attach for 26.5 s,
    // past kernel-child.ts's own 25 s watchdog.
    await new Promise((r) => setTimeout(r, 26_500 - (performance.now() - bootedAt)));
    expect(runner.guests.has("cmp_abandoned")).toBe(true);
    expect(runner.guests.has("cmp_reattached")).toBe(true);
    expect((await exec("cmp_abandoned", abandonedIncarnation, "api-1")).status).toBe(200);
    expect((await exec("cmp_reattached", reattachedIncarnation, "api-1")).status).toBe(200);
    // Each child heard only the boot-time grace grants, never an API heartbeat.
    for (const id of ["cmp_abandoned", "cmp_reattached"]) {
      const lines = await watchdogs(id);
      expect(lines.length).toBeGreaterThanOrEqual(1);
      expect(new Set(lines)).toEqual(new Set([String(graceMs)]));
    }

    // The replacement API server reattaches one guest only; that renews its grace.
    const attach = await runner.app.request("/v1/guests/cmp_reattached/attach", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ ownerSession: "api-2", expectedOwnerSession: "api-1" }),
    });
    expect(attach.status).toBe(200);

    // The unclaimed guest exits once its grace runs out, by its own watchdog.
    const reason = await Promise.race([
      abandonedExit,
      new Promise((_, reject) => setTimeout(() => reject(new Error("The abandoned guest outlived its grace.")), 6_000)),
    ]);
    expect(reason).toContain("host lease watchdog expired");
    expect(performance.now() - bootedAt).toBeGreaterThanOrEqual(graceMs - 1_000);
    await Promise.resolve();
    expect(runner.guests.has("cmp_abandoned")).toBe(false);

    // The reattached guest outlives the original grace and keeps working for its new owner.
    await new Promise((r) => setTimeout(r, Math.max(0, graceMs + 1_500 - (performance.now() - bootedAt))));
    expect((await exec("cmp_reattached", reattachedIncarnation, "api-2")).status).toBe(200);
    expect((await exec("cmp_reattached", reattachedIncarnation, "api-1")).status).toBe(409);
    const stop = await runner.app.request("/v1/guests/cmp_reattached/stop", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ incarnation: reattachedIncarnation, ownerSession: "api-2" }),
    });
    expect(stop.status).toBe(200);
    expect(runner.guests.size).toBe(0);
  }, 60_000);

  it("learns runner detachGraceMs from /boot before any guest listing and does not refresh reachability on HTTP 503", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-11-28T00:00:00Z"));
      let failMode: "none" | "network" | "503" = "none";
      const fetchStub = (async (input: string | URL | Request) => {
        const url = new URL(String(input));
        if (url.pathname === "/healthz/ready") {
          return new Response(JSON.stringify({ ok: true, hostId: "runner-boot-grace", runningCount: 0 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.pathname.endsWith("/boot")) {
          return new Response(JSON.stringify({
            hostId: "runner-boot-grace",
            incarnation: "inc-boot-grace-1",
            detachGraceMs: 600_000,
          }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (failMode === "network") {
          throw new TypeError("fetch failed");
        }
        if (failMode === "503") {
          return new Response(JSON.stringify({ error: { code: "shutting_down", message: "Runner busy" } }), {
            status: 503,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ hostId: "runner-boot-grace", detachGraceMs: 600_000, items: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as typeof globalThis.fetch;

      // 1. Runner grants 600s at boot while API has default 300s grace; outage starts before any /v1/guests poll.
      const remote1 = new RemoteComputerProvider({ allowInsecureHttp: true,
        urls: ["http://runner-boot-grace.local"],
        token: TEST_TOKEN,
        fetch: fetchStub,
        exitPollMs: 30_000,
        log: () => {},
      });
      const guest1 = await remote1.boot(TEST_SPEC, "", new AbortController().signal, {
        computerId: "cmp_boot_grace",
        ownerSession: "api-1",
        incarnation: "inc-boot-grace-1",
      });
      let exited1 = false;
      void guest1.exited.then(() => { exited1 = true; });

      failMode = "network";
      // At 335s (past default 330s API window, but inside runner's 600s + 30s = 630s window) guest MUST stay alive!
      await vi.advanceTimersByTimeAsync(335_000);
      expect(exited1).toBe(false);

      // Past 630s, synthetic exit triggers cleanly.
      await vi.advanceTimersByTimeAsync(330_000);
      expect(exited1).toBe(true);

      // 2. Repeated HTTP 503 error responses MUST NOT refresh lastReached and keep a stale handle alive forever.
      failMode = "none";
      const remote2 = new RemoteComputerProvider({ allowInsecureHttp: true,
        urls: ["http://runner-boot-grace.local"],
        token: TEST_TOKEN,
        fetch: fetchStub,
        exitPollMs: 30_000,
        log: () => {},
      });
      const guest2 = await remote2.boot(TEST_SPEC, "", new AbortController().signal, {
        computerId: "cmp_503",
        ownerSession: "api-2",
        incarnation: "inc-boot-grace-1",
      });
      let exited2 = false;
      void guest2.exited.then(() => { exited2 = true; });

      failMode = "503";
      await vi.advanceTimersByTimeAsync(335_000);
      expect(exited2).toBe(false);
      // After 20 minutes (1_200_000 ms >> 630s), HTTP 503 polls MUST NOT have kept the stale handle alive!
      await vi.advanceTimersByTimeAsync(900_000);
      expect(exited2).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

it("copies a host file into a remote guest through its runner, never over an existing file", async () => {
  const dataDir = await makeTempDir();
  const runner = makeRunner({ dataDir, hostId: "runner-a", maxConcurrent: 1 });
  const remote = new RemoteComputerProvider({ allowInsecureHttp: true,
    urls: ["http://runner-a.local"], token: TEST_TOKEN, name: "mock", exitPollMs: 60_000,
    fetch: async (input, init) => runner.app.fetch(new Request(input, init)),
  });
  const guest = await remote.boot(TEST_SPEC, "/ignored/data.img", new AbortController().signal, { computerId: "cmp_load", hostId: "runner-a", ownerSession: "sess-1" });
  const source = join(await makeTempDir(), "source.bin");
  const bytes = new Uint8Array(200_000).map((_, i) => (i * 5) & 0xff);
  await writeFile(source, bytes);

  expect(await guest.importFile!(source, "/home/user/in ü.bin", { timeoutMs: 30_000 })).toEqual({ bytes: bytes.length });
  expect(Buffer.from(await guest.readFile("/home/user/in ü.bin")).equals(Buffer.from(bytes))).toBe(true);
  await expect(guest.importFile!(source, "/home/user/in ü.bin", { timeoutMs: 30_000 })).rejects.toMatchObject({ name: "ImportError", reason: "exists" });
  // The runner keeps no copy, and the guest is still there.
  expect((await readdir(join(dataDir, "computers", "cmp_load"))).filter((name) => name.includes("file-import"))).toEqual([]);
  expect((await guest.exec("echo ok", { timeoutMs: 5_000 })).stdout).toBe("ok\n");
  await guest.kill();
});

describe("file imports through a runner", () => {
  /**
   * A remote guest whose file/import requests pass through `tamper` on their way to the runner, which
   * may change their headers or body.
   */
  async function setup(tamper: (headers: Headers) => ReadableStream<Uint8Array> | undefined = () => undefined, statfsFree?: number) {
    const dataDir = await makeTempDir();
    const runner = makeRunner({
      dataDir, hostId: "runner-a", maxConcurrent: 1,
      ...(statfsFree !== undefined ? { statfs: async () => ({ bavail: statfsFree, bsize: 1 }) } : {}),
    });
    const remote = new RemoteComputerProvider({ allowInsecureHttp: true,
      urls: ["http://runner-a.local"], token: TEST_TOKEN, name: "mock", exitPollMs: 60_000,
      fetch: async (input, init) => {
        const request = new Request(input, init);
        if (!request.url.endsWith("/file/import")) return runner.app.fetch(request);
        const headers = new Headers(request.headers);
        const body = tamper(headers);
        if (!body) return runner.app.fetch(new Request(request, { headers }));
        await request.body?.cancel();
        return runner.app.fetch(new Request(request.url, { method: "POST", headers, body, signal: request.signal, duplex: "half" } as RequestInit));
      },
    });
    const guest = await remote.boot(TEST_SPEC, "/ignored/data.img", new AbortController().signal, { computerId: "cmp_load", hostId: "runner-a", ownerSession: "sess-1" });
    const source = join(await makeTempDir(), "source.bin");
    await writeFile(source, new Uint8Array(1000).fill(7));
    const staged = async () => (await readdir(join(dataDir, "computers", "cmp_load"))).filter((name) => name.includes("file-import"));
    const alive = async () => (await guest.exec("echo ok", { timeoutMs: 5_000 })).stdout === "ok\n";
    return { guest, source, staged, alive };
  }
  const hanging = (first: Uint8Array) => new ReadableStream<Uint8Array>({ start: (c) => c.enqueue(first) });

  it("refuses a body that is not the size announced, and keeps nothing", async () => {
    let body = new Uint8Array(999);
    const { guest, source, staged, alive } = await setup(() => new Blob([body]).stream());
    await expect(guest.importFile!(source, "/home/user/a.bin", { timeoutMs: 30_000 })).rejects.toThrow("The file is smaller than x-botyard-bytes.");
    body = new Uint8Array(1001);
    await expect(guest.importFile!(source, "/home/user/a.bin", { timeoutMs: 30_000 })).rejects.toThrow("The file is larger than x-botyard-bytes.");
    await expect(guest.readFile("/home/user/a.bin")).rejects.toThrow();
    expect(await staged()).toEqual([]);
    expect(await alive()).toBe(true);
  });

  it("answers import_timeout when the file does not arrive in time", async () => {
    const { guest, source, staged, alive } = await setup((headers) => {
      headers.set("x-botyard-timeout-ms", "100");
      return hanging(new Uint8Array(10));
    });
    await expect(guest.importFile!(source, "/home/user/a.bin", { timeoutMs: 30_000 })).rejects.toMatchObject({
      name: "ImportError", reason: "timeout", message: "Copying the file into the computer took too long.",
    });
    expect(await staged()).toEqual([]);
    expect(await alive()).toBe(true);
  });

  it("stops and keeps nothing when the server gives up on the copy", async () => {
    const { guest, source, staged, alive } = await setup(() => hanging(new Uint8Array(10)));
    const stop = new AbortController();
    setTimeout(() => stop.abort(new Error("stopped")), 100);
    await expect(guest.importFile!(source, "/home/user/a.bin", { timeoutMs: 30_000, signal: stop.signal })).rejects.toThrow();
    await vi.waitFor(async () => expect(await staged()).toEqual([]));
    await expect(guest.readFile("/home/user/a.bin")).rejects.toThrow();
    expect(await alive()).toBe(true);
  });

  it("refuses a file that would leave the runner's volume below the server's floor", async () => {
    const { guest, source, staged } = await setup(undefined, 1_000_000);
    await expect(guest.importFile!(source, "/home/user/a.bin", { timeoutMs: 30_000, keepFreeBytes: 999_500 })).rejects.toMatchObject({
      name: "CoordinatorError", code: "capacity", message: expect.stringContaining("disk space left"),
    });
    expect(await staged()).toEqual([]);
    expect(await guest.importFile!(source, "/home/user/a.bin", { timeoutMs: 30_000, keepFreeBytes: 900_000 })).toEqual({ bytes: 1000 });
  });

  it("removes staging files an earlier runner left, and nothing else", async () => {
    const dataDir = await makeTempDir();
    const dir = join(dataDir, "computers", "cmp_old");
    await mkdir(dir, { recursive: true });
    for (const name of ["data.img", "data.img.stamp", "data.img.file-import-0123456789abcdef", "data.img.file-export-fedcba9876543210", "data.img.import-0123456789abcdef"]) {
      await writeFile(join(dir, name), "x");
    }
    const runner = makeRunner({ dataDir });
    expect(await runner.stagingSwept).toBe(2);
    expect((await readdir(dir)).sort()).toEqual(["data.img", "data.img.import-0123456789abcdef", "data.img.stamp"]);
  });
});

describe("runner-server browser prewarm", () => {
  it("prewarms the guest's browser through the runner, and an older runner without the route never ends the guest", async () => {
    const dataDir = await makeTempDir();
    const mock = new MockProvider();
    const calls: { profile?: string }[] = [];
    const provider: ComputerProvider = {
      name: "mock",
      async boot(spec, disk, signal) {
        const guest = await mock.boot(spec, disk, signal);
        guest.browser!.prewarm = async (opts) => { calls.push({ ...(opts?.profile ? { profile: opts.profile } : {}) }); };
        return guest;
      },
    };
    const runner = makeRunner({ dataDir, provider });
    let routeMissing = false;
    const fetchStub = async (input: string | URL | Request, init?: RequestInit) => {
      const req = new Request(input, init);
      if (routeMissing && new URL(req.url).pathname.endsWith("/browser/prewarm")) {
        return Response.json({ error: { code: "not_found", message: "No route" } }, { status: 404 });
      }
      return runner.app.fetch(req);
    };
    const remote = new RemoteComputerProvider({ allowInsecureHttp: true, urls: ["http://runner.local"], token: TEST_TOKEN, name: "mock", fetch: fetchStub, exitPollMs: 60_000 });
    const guest = await remote.boot(TEST_SPEC, "/ignored/data.img", new AbortController().signal, { computerId: "cmp_warm", ownerSession: "sess-1" });

    await guest.browser!.prewarm!({ profile: "bot" });
    await guest.browser!.prewarm!();
    expect(calls).toEqual([{ profile: "bot" }, { profile: "conversation" }]);

    routeMissing = true;
    await expect(guest.browser!.prewarm!()).rejects.toBeDefined();
    // The guest is still this coordinator's and still answers.
    await guest.writeFile("/still-here.txt", "yes");
    expect(new TextDecoder().decode(await guest.readFile("/still-here.txt"))).toBe("yes");
    await guest.kill();
  });
});

describe("runner-server memory saves, disk seal fast path, and fencing", () => {
  function zstdMemoryPayload(raw: Uint8Array) {
    const compressed = zstdCompressSync(raw);
    const sha256 = createHash("sha256").update(compressed).digest("hex");
    return { compressed, sha256, bytes: raw.byteLength };
  }

  it("validates x-botyard-disk-uid up front with 400 before writing or renaming files", async () => {
    const dataDir = await makeTempDir();
    const runner = makeRunner({ dataDir });
    const rawDisk = Buffer.from("[]");
    const compressed = zstdCompressSync(rawDisk);
    const sha256 = createHash("sha256").update(compressed).digest("hex");

    for (const badUid of ["../evil", "bad uid", "uid:colon", "a".repeat(129)]) {
      const res = await runner.app.request("/v1/guests/cmp_baduid/snapshot/import", {
        method: "POST",
        headers: {
          ...authHeaders(TEST_TOKEN, false),
          "x-botyard-bytes": String(rawDisk.byteLength),
          "x-botyard-encoding": "zstd",
          "x-botyard-sha256": sha256,
          "x-botyard-disk-uid": badUid,
          "x-botyard-disk-gen": "0",
        },
        body: new Uint8Array(compressed),
      });
      expect(res.status).toBe(400);
    }

    // No disk folder or file should have been created or written.
    const entries = await readdir(join(dataDir, "computers", "cmp_baduid")).catch(() => []);
    expect(entries).toEqual([]);
  });

  it("never synthesizes .kwsnap or restoredDiskStamps on snapshot/import fast path when .kwsnap is missing or mismatched", async () => {
    const dataDir = await makeTempDir();
    const provider = new MockProvider({ memorySaves: true });
    const runner = makeRunner({ dataDir, provider });
    const computerId = "cmp_fastpath";

    // Boot, write data + RAM, and suspend to get a sealed disk and real memory save.
    const boot1 = await runner.app.request(`/v1/guests/${computerId}/boot`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ spec: TEST_SPEC }),
    });
    expect(boot1.status).toBe(200);
    const { incarnation } = await boot1.json() as { incarnation: string };

    await runner.app.request(`/v1/guests/${computerId}/write`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ path: "state.txt", contentBase64: Buffer.from("AAAA").toString("base64"), incarnation }),
    });
    await runner.app.request(`/v1/guests/${computerId}/exec`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ command: "mem-set tag=live-1", incarnation }),
    });

    const suspendRes = await runner.app.request(`/v1/guests/${computerId}/memory/suspend`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ incarnation }),
    });
    expect(suspendRes.status).toBe(200);
    const diskUid = suspendRes.headers.get("x-botyard-disk-uid")!;
    const diskGen = Number(suspendRes.headers.get("x-botyard-disk-gen")!);
    const memBytes = Number(suspendRes.headers.get("x-botyard-bytes")!);
    const memCompressed = new Uint8Array(await suspendRes.arrayBuffer());
    const memSha256 = createHash("sha256").update(memCompressed).digest("hex");

    // Export the sealed disk snapshot so we have its verified compressed bytes & sha256.
    const diskExportRes = await runner.app.request(`/v1/guests/${computerId}/snapshot/export`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ live: false }),
    });
    expect(diskExportRes.status).toBe(200);
    const diskBytes = Number(diskExportRes.headers.get("x-botyard-bytes")!);
    const diskEncoding = diskExportRes.headers.get("x-botyard-encoding")!;
    const diskCompressed = new Uint8Array(await diskExportRes.arrayBuffer());
    const diskSha256 = createHash("sha256").update(diskCompressed).digest("hex");

    const diskPath = join(dataDir, "computers", computerId, "data.img");
    const originalDiskText = await readFile(diskPath, "utf8");

    // Case 1: Tamper the disk at CONSTANT SIZE and remove .kwsnap while keeping the matching .stamp.
    const tamperedDiskText = originalDiskText.replace(Buffer.from("AAAA").toString("base64"), Buffer.from("BBBB").toString("base64"));
    expect(Buffer.byteLength(tamperedDiskText)).toBe(diskBytes);
    await writeFile(diskPath, tamperedDiskText, { mode: 0o600 });
    await writeDiskStamp(diskPath, { key: "snap-1", sha256: diskSha256 });
    await clearKwsnapSidecar(diskPath);

    // Sending bogus body must NOT fast-hit and must NOT synthesize .kwsnap.
    const bogusFast = await runner.app.request(`/v1/guests/${computerId}/snapshot/import`, {
      method: "POST",
      headers: {
        ...authHeaders(TEST_TOKEN, false),
        "x-botyard-bytes": String(diskBytes),
        "x-botyard-encoding": diskEncoding,
        "x-botyard-sha256": diskSha256,
        "x-botyard-key": "snap-1",
        "x-botyard-disk-uid": diskUid,
        "x-botyard-disk-gen": String(diskGen),
      },
      body: new TextEncoder().encode("not-a-valid-snapshot"),
    });
    expect(bogusFast.status).toBe(422);
    expect(await readKwsnapSidecar(diskPath)).toBeUndefined();

    // Case 2: Mismatched .kwsnap with matching .stamp must also fall through (refuse bogus body).
    await writeKwsnapSidecar(diskPath, diskUid, diskGen + 1);
    const mismatchFast = await runner.app.request(`/v1/guests/${computerId}/snapshot/import`, {
      method: "POST",
      headers: {
        ...authHeaders(TEST_TOKEN, false),
        "x-botyard-bytes": String(diskBytes),
        "x-botyard-encoding": diskEncoding,
        "x-botyard-sha256": diskSha256,
        "x-botyard-key": "snap-1",
        "x-botyard-disk-uid": diskUid,
        "x-botyard-disk-gen": String(diskGen),
      },
      body: new TextEncoder().encode("not-a-valid-snapshot"),
    });
    expect(mismatchFast.status).toBe(422);

    // Case 3: Sending the REAL SHA-256-verified snapshot unpacks and replaces the tampered disk.
    const realImport = await runner.app.request(`/v1/guests/${computerId}/snapshot/import`, {
      method: "POST",
      headers: {
        ...authHeaders(TEST_TOKEN, false),
        "x-botyard-bytes": String(diskBytes),
        "x-botyard-encoding": diskEncoding,
        "x-botyard-sha256": diskSha256,
        "x-botyard-key": "snap-1",
        "x-botyard-disk-uid": diskUid,
        "x-botyard-disk-gen": String(diskGen),
      },
      body: diskCompressed,
    });
    expect(realImport.status).toBe(200);
    expect(await readFile(diskPath, "utf8")).toBe(originalDiskText);
    expect(await readKwsnapSidecar(diskPath)).toEqual({ uid: diskUid, gen: diskGen });

    // Import memory and boot: resumes cleanly against the restored verified disk (not tampered BBBB).
    const memImport = await runner.app.request(`/v1/guests/${computerId}/memory/import`, {
      method: "POST",
      headers: {
        ...authHeaders(TEST_TOKEN, false),
        "x-botyard-bytes": String(memBytes),
        "x-botyard-encoding": memorySaveEncoding,
        "x-botyard-sha256": memSha256,
      },
      body: memCompressed,
    });
    expect(memImport.status).toBe(200);
    const { token: memToken } = await memImport.json() as { token: string };

    const boot2 = await runner.app.request(`/v1/guests/${computerId}/boot`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ spec: TEST_SPEC, restoreMemory: { token: memToken, diskUid, diskGen } }),
    });
    expect(boot2.status).toBe(200);
    const boot2Body = await boot2.json() as { resumed?: boolean; incarnation: string };
    expect(boot2Body.resumed).toBe(true);
    const readRes = await runner.app.request(`/v1/guests/${computerId}/read`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ path: "state.txt", incarnation: boot2Body.incarnation }),
    });
    expect(await readRes.text()).toBe("AAAA");
  });

  it("reserves staging space for /memory/suspend and /memory/import, tracks importing, and caps stagedMemories", async () => {
    const dataDir = await makeTempDir();
    let freeBytes = 100 * 1024 * 1024; // 100 MiB (smaller than 256 MiB guest RAM)
    const provider = new MockProvider({ memorySaves: true });
    const runner = makeRunner({
      dataDir,
      provider,
      maxStagedMemories: 2,
      statfs: async () => ({ bavail: Math.floor(freeBytes / 4096), bsize: 4096 }),
    });

    // 1. /memory/suspend must refuse with 507 when volume lacks memoryMiB * MiB.
    const bootRes = await runner.app.request("/v1/guests/cmp_space/boot", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ spec: TEST_SPEC }),
    });
    expect(bootRes.status).toBe(200);
    const { incarnation } = await bootRes.json() as { incarnation: string };

    const suspendNoSpace = await runner.app.request("/v1/guests/cmp_space/memory/suspend", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ incarnation }),
    });
    expect(suspendNoSpace.status).toBe(507);
    expect(provider.memorySaveCalls).toBe(0);
    // Guest stays running and usable after 507.
    const execAfter = await runner.app.request("/v1/guests/cmp_space/exec", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ command: "echo ok", incarnation }),
    });
    expect(execAfter.status).toBe(200);

    // Raise free space so suspend succeeds, then drain response to release held space.
    freeBytes = 300 * 1024 * 1024;
    const suspendOk = await runner.app.request("/v1/guests/cmp_space/memory/suspend", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ incarnation }),
    });
    expect(suspendOk.status).toBe(200);
    await suspendOk.arrayBuffer();

    // 2. /memory/import must refuse with 507 when free space is smaller than x-botyard-bytes.
    const payload = zstdMemoryPayload(new Uint8Array(2 * 1024 * 1024));
    freeBytes = 1 * 1024 * 1024;
    const importNoSpace = await runner.app.request("/v1/guests/cmp_cap1/memory/import", {
      method: "POST",
      headers: {
        ...authHeaders(TEST_TOKEN, false),
        "x-botyard-bytes": String(payload.bytes),
        "x-botyard-encoding": memorySaveEncoding,
        "x-botyard-sha256": payload.sha256,
      },
      body: new Uint8Array(payload.compressed),
    });
    expect(importNoSpace.status).toBe(507);

    // 3. /memory/import tracks `importing`, refusing concurrent /memory/import and /boot with 409 already_importing.
    freeBytes = 10 * 1024 * 1024;
    let releaseBody!: () => void;
    const bodyGate = new Promise<void>((resolve) => { releaseBody = resolve; });
    const gatedStream = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(new Uint8Array(payload.compressed.subarray(0, 8)));
        await bodyGate;
        controller.enqueue(new Uint8Array(payload.compressed.subarray(8)));
        controller.close();
      },
    });
    const inFlightImport = runner.app.request("/v1/guests/cmp_cap1/memory/import", {
      method: "POST",
      headers: {
        ...authHeaders(TEST_TOKEN, false),
        "x-botyard-bytes": String(payload.bytes),
        "x-botyard-encoding": memorySaveEncoding,
        "x-botyard-sha256": payload.sha256,
      },
      body: gatedStream,
      duplex: "half",
    } as RequestInit);
    // Wait a tick for the handler to enter unpackMemoryStream.
    await new Promise((r) => setTimeout(r, 20));
    const dupImport = await runner.app.request("/v1/guests/cmp_cap1/memory/import", {
      method: "POST",
      headers: {
        ...authHeaders(TEST_TOKEN, false),
        "x-botyard-bytes": String(payload.bytes),
        "x-botyard-encoding": memorySaveEncoding,
        "x-botyard-sha256": payload.sha256,
      },
      body: new Uint8Array(payload.compressed),
    });
    expect(dupImport.status).toBe(409);
    expect((await dupImport.json() as { error: { code: string } }).error.code).toBe("already_importing");

    const bootWhileImporting = await runner.app.request("/v1/guests/cmp_cap1/boot", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ spec: TEST_SPEC }),
    });
    expect(bootWhileImporting.status).toBe(409);
    expect((await bootWhileImporting.json() as { error: { code: string } }).error.code).toBe("already_importing");

    releaseBody();
    const imp1 = await inFlightImport;
    expect(imp1.status).toBe(200);
    const { token: tok1 } = await imp1.json() as { token: string };

    const stagedFiles = async (cid: string) =>
      (await readdir(join(dataDir, "computers", cid)).catch(() => [])).filter((f) => f.includes(".mem-import-"));

    expect(await stagedFiles("cmp_cap1")).toHaveLength(1);
    const firstFile = (await stagedFiles("cmp_cap1"))[0];

    // 4. Per-computer replacement: importing again for cmp_cap1 deletes the old file and replaces the token.
    // Free space is just enough for ONE 2 MiB import if the old one's held space is freed first.
    freeBytes = 3 * 1024 * 1024;
    const imp1Replace = await runner.app.request("/v1/guests/cmp_cap1/memory/import", {
      method: "POST",
      headers: {
        ...authHeaders(TEST_TOKEN, false),
        "x-botyard-bytes": String(payload.bytes),
        "x-botyard-encoding": memorySaveEncoding,
        "x-botyard-sha256": payload.sha256,
      },
      body: new Uint8Array(payload.compressed),
    });
    expect(imp1Replace.status).toBe(200);
    const filesAfterReplace = await stagedFiles("cmp_cap1");
    expect(filesAfterReplace).toHaveLength(1);
    expect(filesAfterReplace[0]).not.toBe(firstFile);

    // 5. Overall cap (maxStagedMemories = 2): importing for cmp_cap2 and cmp_cap3 evicts cmp_cap1's staged file.
    freeBytes = 10 * 1024 * 1024;
    const imp2 = await runner.app.request("/v1/guests/cmp_cap2/memory/import", {
      method: "POST",
      headers: {
        ...authHeaders(TEST_TOKEN, false),
        "x-botyard-bytes": String(payload.bytes),
        "x-botyard-encoding": memorySaveEncoding,
        "x-botyard-sha256": payload.sha256,
      },
      body: new Uint8Array(payload.compressed),
    });
    expect(imp2.status).toBe(200);
    const imp3 = await runner.app.request("/v1/guests/cmp_cap3/memory/import", {
      method: "POST",
      headers: {
        ...authHeaders(TEST_TOKEN, false),
        "x-botyard-bytes": String(payload.bytes),
        "x-botyard-encoding": memorySaveEncoding,
        "x-botyard-sha256": payload.sha256,
      },
      body: new Uint8Array(payload.compressed),
    });
    expect(imp3.status).toBe(200);

    // cmp_cap1 was evicted and its file deleted; cmp_cap2 and cmp_cap3 remain.
    expect(await stagedFiles("cmp_cap1")).toEqual([]);
    expect(await stagedFiles("cmp_cap2")).toHaveLength(1);
    expect(await stagedFiles("cmp_cap3")).toHaveLength(1);

    // Booting cmp_cap1 with the replaced/evicted tok1 falls back cleanly instead of resuming.
    const bootEvicted = await runner.app.request("/v1/guests/cmp_cap1/boot", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ spec: TEST_SPEC, restoreMemory: { token: tok1, diskUid: "uid1", diskGen: 0 } }),
    });
    expect(bootEvicted.status).toBe(200);
    expect((await bootEvicted.json() as { resumeFallbackReason?: string }).resumeFallbackReason).toMatch(/expired/i);
  });

  it("fences running guest during /memory/suspend so concurrent RPCs are refused cleanly and shutdown waits", async () => {
    const dataDir = await makeTempDir();
    const mock = new MockProvider({ memorySaves: true });
    let stopCalls = 0;
    let enteredSave!: () => void;
    const saveStarted = new Promise<void>((resolve) => { enteredSave = resolve; });
    let releaseSave!: () => void;
    const saveGate = new Promise<void>((resolve) => { releaseSave = resolve; });
    mock.onSaveMemory = async () => {
      enteredSave();
      await saveGate;
    };
    const provider: ComputerProvider = {
      name: "mock",
      async boot(spec, disk, signal, opts) {
        const guest = await mock.boot(spec, disk, signal, opts);
        const origStop = guest.stop.bind(guest);
        guest.stop = async () => { stopCalls++; return origStop(); };
        return guest;
      },
    };
    const runner = makeRunner({ dataDir, provider });
    const bootRes = await runner.app.request("/v1/guests/cmp_fence/boot", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ spec: TEST_SPEC }),
    });
    expect(bootRes.status).toBe(200);
    const { incarnation } = await bootRes.json() as { incarnation: string };

    // Start /memory/suspend and wait until saveMemory is actively running.
    const suspendPromise = runner.app.request("/v1/guests/cmp_fence/memory/suspend", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ incarnation }),
    });
    await saveStarted;

    let shutdownPromise: Promise<void> | undefined;
    try {
      // Concurrent /exec, /stop, and second /memory/suspend must be refused cleanly with 409 suspending.
      const execRes = await runner.app.request("/v1/guests/cmp_fence/exec", {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ command: "echo hi", incarnation }),
      });
      expect(execRes.status).toBe(409);
      expect((await execRes.json() as { error: { code: string } }).error.code).toBe("suspending");

      const stopRes = await runner.app.request("/v1/guests/cmp_fence/stop", {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ incarnation }),
      });
      expect(stopRes.status).toBe(409);
      expect((await stopRes.json() as { error: { code: string } }).error.code).toBe("suspending");

      const dupSuspend = await runner.app.request("/v1/guests/cmp_fence/memory/suspend", {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ incarnation }),
      });
      expect(dupSuspend.status).toBe(409);
      expect((await dupSuspend.json() as { error: { code: string } }).error.code).toBe("suspending");

      // Start runner.shutdown() while suspend is in progress: must WAIT rather than racing guest.stop().
      let shutdownDone = false;
      shutdownPromise = runner.shutdown().then(() => { shutdownDone = true; });
      await new Promise((r) => setTimeout(r, 30));
      expect(stopCalls).toBe(0);
      expect(shutdownDone).toBe(false);
    } finally {
      releaseSave();
    }

    // Finish saveMemory: suspend succeeds, guest exits cleanly, shutdown completes without ever calling guest.stop().
    const suspendRes = await suspendPromise;
    expect(suspendRes.status).toBe(200);
    await suspendRes.arrayBuffer();
    await shutdownPromise;
    expect(stopCalls).toBe(0);
  });
});
