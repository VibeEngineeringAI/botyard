import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Bot, ComputerSpec, MemoryDocumentStore, MemoryObjectStore, keys } from "@botyard/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestApp } from "../../app.ts";
import { Coordinator } from "./coordinator.ts";
import {
  BoundedStderrBuffer,
  childEnvironment,
  computeWatchdogRemainingMs,
  scrubSecrets,
  UnkernelProvider,
  workerLauncher,
} from "./unkernel.ts";

/** A stand-in for a file system tool that hangs, writing its pid to `pidFile` first. */
async function hangingTool(bin: string, name: string, pidFile: string) {
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, name), `#!/bin/sh\necho $$ > "${pidFile}"\nexec sleep 60\n`);
  await chmod(join(bin, name), 0o755);
}

function alive(pid: number) {
  try { process.kill(pid, 0); return true; }
  catch { return false; }
}

const path = process.env.PATH;
let folder: string | undefined;
afterEach(async () => {
  process.env.PATH = path;
  vi.unstubAllEnvs();
  if (folder) {
    await rm(folder, { recursive: true, force: true });
    folder = undefined;
  }
});

it("kills the file system tools of a boot it gives up, not only the VM host process", async () => {
  folder = await mkdtemp(join(tmpdir(), "botyard-unkernel-"));
  const pidFile = join(folder, "mkfs.pid");
  await hangingTool(join(folder, "bin"), "mkfs.ext4", pidFile);
  process.env.PATH = `${join(folder, "bin")}:${path}`;
  const provider = new UnkernelProvider(async () => ({ allowHosts: [], allowRanges: [], selfAddresses: [] }));
  const cancel = new AbortController();
  const boot = provider.boot(ComputerSpec.parse({ distro: "none", diskMiB: 64 }), join(folder, "data.img"), cancel.signal);
  boot.catch(() => {});
  for (let i = 0; i < 200 && !await stat(pidFile).catch(() => null); i++) await delay(50);
  const pid = Number(await readFile(pidFile, "utf8"));
  expect(alive(pid)).toBe(true);
  cancel.abort();
  await expect(boot).rejects.toThrow();
  for (let i = 0; i < 40 && alive(pid); i++) await delay(50);
  expect(alive(pid)).toBe(false);
}, 20_000);

describe("unkernel provider hardening", () => {
  it("advertises usesLocalDisk = true", () => {
    const provider = new UnkernelProvider(async () => ({ allowHosts: [], allowRanges: [], selfAddresses: [] }));
    expect(provider.usesLocalDisk).toBe(true);
  });

  it("resolves Landlock, explicit worker launcher, and Shirudo guard cleanly", () => {
    expect(workerLauncher({})).toBeUndefined();
    expect(workerLauncher({ BOTYARD_LANDLOCK_WORKER: "off" })).toBeUndefined();
    expect(workerLauncher({ BOTYARD_LANDLOCK_WORKER: "required" })).toBe("/usr/local/libexec/botyard-landlock-worker");
    expect(workerLauncher({ BOTYARD_LANDLOCK_WORKER: "/opt/bin/custom-landlock" })).toBe("/opt/bin/custom-landlock");
    expect(workerLauncher({ BOTYARD_WORKER_LAUNCHER: "/opt/bin/launcher", BOTYARD_SHIRUDO_DISK_GUARD: "required" })).toBe("/opt/bin/launcher");
    expect(workerLauncher({ BOTYARD_SHIRUDO_DISK_GUARD: "required" })).toBe("/usr/local/libexec/botyard-shirudo-worker");
    expect(() => workerLauncher({ BOTYARD_LANDLOCK_WORKER: "relative/path" })).toThrow("BOTYARD_LANDLOCK_WORKER");
    expect(() => workerLauncher({ BOTYARD_WORKER_LAUNCHER: "relative/launcher" })).toThrow("BOTYARD_WORKER_LAUNCHER");
  });

  it("turns the Landlock worker on from BOTYARD_LANDLOCK_WORKER or BOTYARD_LANDLOCK_MODE, and rejects unknown values", () => {
    const landlock = "/usr/local/libexec/botyard-landlock-worker";
    expect(workerLauncher({ BOTYARD_LANDLOCK_WORKER: "best-effort" })).toBe(landlock);
    expect(workerLauncher({ BOTYARD_LANDLOCK_WORKER: " required " })).toBe(landlock);
    expect(workerLauncher({ BOTYARD_LANDLOCK_MODE: "required" })).toBe(landlock);
    expect(workerLauncher({ BOTYARD_LANDLOCK_MODE: "best-effort" })).toBe(landlock);
    expect(workerLauncher({ BOTYARD_LANDLOCK_WORKER: "/opt/bin/ll", BOTYARD_LANDLOCK_MODE: "best-effort" })).toBe("/opt/bin/ll");
    // "off" wins over a mode, and only disables Landlock: an explicit Shirudo guard still applies.
    expect(workerLauncher({ BOTYARD_LANDLOCK_WORKER: "off", BOTYARD_LANDLOCK_MODE: "required" })).toBeUndefined();
    expect(workerLauncher({ BOTYARD_LANDLOCK_WORKER: "off", BOTYARD_SHIRUDO_DISK_GUARD: "required" }))
      .toBe("/usr/local/libexec/botyard-shirudo-worker");
    expect(() => workerLauncher({ BOTYARD_LANDLOCK_WORKER: "on" })).toThrow("BOTYARD_LANDLOCK_WORKER");
    expect(() => workerLauncher({ BOTYARD_LANDLOCK_WORKER: "Required" })).toThrow("BOTYARD_LANDLOCK_WORKER");
    expect(() => workerLauncher({ BOTYARD_LANDLOCK_MODE: "strict" })).toThrow("BOTYARD_LANDLOCK_MODE");
    expect(() => workerLauncher({ BOTYARD_LANDLOCK_WORKER: "required", BOTYARD_LANDLOCK_MODE: "yes" })).toThrow("BOTYARD_LANDLOCK_MODE");
    expect(() => workerLauncher({ BOTYARD_WORKER_LAUNCHER: "/opt/bin/launcher", BOTYARD_LANDLOCK_MODE: "yes" })).toThrow("BOTYARD_LANDLOCK_MODE");
  });

  describe("required disk guards against the server image's defaults", () => {
    const landlock = "/usr/local/libexec/botyard-landlock-worker";
    const shirudo = "/usr/local/libexec/botyard-shirudo-worker";
    const landlockConflict = "Conflicting Landlock settings: BOTYARD_LANDLOCK_WORKER=required cannot be combined with BOTYARD_LANDLOCK_MODE=best-effort.";
    const guardConflict = "Conflicting disk guards: BOTYARD_SHIRUDO_DISK_GUARD=required cannot be combined with an explicit Landlock requirement. Set BOTYARD_LANDLOCK_WORKER=off to use Shirudo.";
    // What server.Dockerfile bakes in, and what older images baked in.
    const dockerDefault = { BOTYARD_LANDLOCK_WORKER: "best-effort" };
    const legacyDefault = { BOTYARD_LANDLOCK_WORKER: landlock, BOTYARD_LANDLOCK_MODE: "best-effort" };
    const resolve = (env: Record<string, string>) => ({
      launcher: workerLauncher(env),
      mode: childEnvironment(env).BOTYARD_LANDLOCK_MODE,
    });
    const both = (env: Record<string, string>) => [() => workerLauncher(env), () => childEnvironment(env)];

    it("runs best-effort Landlock by default", () => {
      expect(resolve(dockerDefault)).toEqual({ launcher: landlock, mode: "best-effort" });
      expect(resolve(legacyDefault)).toEqual({ launcher: landlock, mode: "best-effort" });
    });

    it("honours BOTYARD_LANDLOCK_WORKER=required and refuses a best-effort mode beside it", () => {
      expect(resolve({ ...dockerDefault, BOTYARD_LANDLOCK_WORKER: "required" })).toEqual({ launcher: landlock, mode: "required" });
      expect(resolve({ BOTYARD_LANDLOCK_WORKER: "required", BOTYARD_LANDLOCK_MODE: "required" })).toEqual({ launcher: landlock, mode: "required" });
      // Bug A: the image's best-effort mode used to be forwarded, silently downgrading the requirement.
      for (const run of both({ ...legacyDefault, BOTYARD_LANDLOCK_WORKER: "required" })) expect(run).toThrow(landlockConflict);
      for (const run of both({ ...dockerDefault, BOTYARD_LANDLOCK_WORKER: " required ", BOTYARD_LANDLOCK_MODE: " best-effort " })) {
        expect(run).toThrow(landlockConflict);
      }
    });

    it("lets BOTYARD_LANDLOCK_MODE=required strengthen the image's best-effort Landlock", () => {
      expect(resolve({ ...dockerDefault, BOTYARD_LANDLOCK_MODE: "required" })).toEqual({ launcher: landlock, mode: "required" });
      expect(resolve({ ...legacyDefault, BOTYARD_LANDLOCK_MODE: "required" })).toEqual({ launcher: landlock, mode: "required" });
    });

    it("lets BOTYARD_SHIRUDO_DISK_GUARD=required win over best-effort Landlock, without forwarding a Landlock mode", () => {
      // Bug B: the image's best-effort Landlock worker used to be chosen over a required Shirudo guard.
      expect(resolve({ ...dockerDefault, BOTYARD_SHIRUDO_DISK_GUARD: "required" })).toEqual({ launcher: shirudo, mode: undefined });
      expect(resolve({ ...dockerDefault, BOTYARD_LANDLOCK_MODE: "best-effort", BOTYARD_SHIRUDO_DISK_GUARD: "required" }))
        .toEqual({ launcher: shirudo, mode: undefined });
      expect(resolve({ BOTYARD_LANDLOCK_MODE: "best-effort", BOTYARD_SHIRUDO_DISK_GUARD: " required " })).toEqual({ launcher: shirudo, mode: undefined });
      expect(resolve({ ...dockerDefault, BOTYARD_LANDLOCK_WORKER: "off", BOTYARD_SHIRUDO_DISK_GUARD: "required" }))
        .toEqual({ launcher: shirudo, mode: undefined });
      // Landlock off makes its mode moot, so a required mode does not conflict with Shirudo.
      expect(resolve({ BOTYARD_LANDLOCK_WORKER: "off", BOTYARD_LANDLOCK_MODE: "required", BOTYARD_SHIRUDO_DISK_GUARD: "required" }))
        .toEqual({ launcher: shirudo, mode: undefined });
      expect(resolve({ ...dockerDefault, BOTYARD_SHIRUDO_DISK_GUARD: "off" })).toEqual({ launcher: landlock, mode: "best-effort" });
      expect(resolve({ ...dockerDefault, BOTYARD_SHIRUDO_DISK_GUARD: "" })).toEqual({ launcher: landlock, mode: "best-effort" });
    });

    it("refuses a required Shirudo guard beside an explicit Landlock requirement", () => {
      const conflicts: Array<Record<string, string>> = [
        { ...dockerDefault, BOTYARD_LANDLOCK_WORKER: "required", BOTYARD_SHIRUDO_DISK_GUARD: "required" },
        { ...dockerDefault, BOTYARD_LANDLOCK_MODE: "required", BOTYARD_SHIRUDO_DISK_GUARD: "required" },
        { BOTYARD_LANDLOCK_MODE: "required", BOTYARD_SHIRUDO_DISK_GUARD: "required" },
        // An explicit Landlock launcher path is an explicit Landlock requirement, whatever its mode.
        { ...legacyDefault, BOTYARD_SHIRUDO_DISK_GUARD: "required" },
        { ...legacyDefault, BOTYARD_LANDLOCK_MODE: "required", BOTYARD_SHIRUDO_DISK_GUARD: "required" },
        { BOTYARD_LANDLOCK_WORKER: "/opt/bin/ll", BOTYARD_SHIRUDO_DISK_GUARD: "required" },
      ];
      for (const env of conflicts) {
        for (const run of both(env)) expect(run).toThrow(guardConflict);
      }
      for (const run of both({ ...legacyDefault, BOTYARD_LANDLOCK_WORKER: "required", BOTYARD_SHIRUDO_DISK_GUARD: "required" })) {
        expect(run).toThrow(landlockConflict);
      }
    });

    it("validates every guard setting in both resolvers", () => {
      for (const [env, name] of [
        [{ ...dockerDefault, BOTYARD_SHIRUDO_DISK_GUARD: "require" }, "BOTYARD_SHIRUDO_DISK_GUARD"],
        [{ ...dockerDefault, BOTYARD_LANDLOCK_MODE: "strict" }, "BOTYARD_LANDLOCK_MODE"],
        [{ ...legacyDefault, BOTYARD_LANDLOCK_WORKER: "on" }, "BOTYARD_LANDLOCK_WORKER"],
        [{ ...legacyDefault, BOTYARD_LANDLOCK_WORKER: "relative/ll" }, "BOTYARD_LANDLOCK_WORKER"],
        [{ ...dockerDefault, BOTYARD_WORKER_LAUNCHER: "relative/launcher" }, "BOTYARD_WORKER_LAUNCHER"],
      ] as const) {
        for (const run of both(env)) expect(run).toThrow(name);
      }
    });

    it("lets an explicit BOTYARD_WORKER_LAUNCHER run the worker, still refusing conflicts", () => {
      expect(resolve({ ...dockerDefault, BOTYARD_WORKER_LAUNCHER: "/opt/bin/launcher" })).toEqual({ launcher: "/opt/bin/launcher", mode: "best-effort" });
      expect(resolve({ ...dockerDefault, BOTYARD_WORKER_LAUNCHER: "/opt/bin/launcher", BOTYARD_SHIRUDO_DISK_GUARD: "required" }))
        .toEqual({ launcher: "/opt/bin/launcher", mode: undefined });
      for (const run of both({ ...legacyDefault, BOTYARD_LANDLOCK_WORKER: "required", BOTYARD_WORKER_LAUNCHER: "/opt/bin/launcher" })) {
        expect(run).toThrow(landlockConflict);
      }
    });
  });

  it("forwards only validated Landlock settings to the VM host process, never secrets", () => {
    const secrets = {
      AWS_SECRET_ACCESS_KEY: "aws-secret-value",
      BOTYARD_SECRET_KEY: "botyard-secret-value",
      BOTYARD_RUNNER_TOKEN: "runner-token-value",
      OPENROUTER_API_KEY: "sk-or-value",
    };
    const base = { PATH: "/usr/bin", HOME: "/home/botyard", ...secrets };
    expect(childEnvironment(base)).toEqual({ PATH: "/usr/bin", HOME: "/home/botyard" });
    expect(childEnvironment({ ...base, BOTYARD_LANDLOCK_MODE: "required" }))
      .toEqual({ PATH: "/usr/bin", HOME: "/home/botyard", BOTYARD_LANDLOCK_MODE: "required" });
    // A weaker mode never downgrades a required worker; a stronger one upgrades a best-effort worker.
    expect(() => childEnvironment({ ...base, BOTYARD_LANDLOCK_MODE: " best-effort ", BOTYARD_LANDLOCK_WORKER: "required" }))
      .toThrow("Conflicting Landlock settings");
    expect(childEnvironment({ ...base, BOTYARD_LANDLOCK_MODE: "required", BOTYARD_LANDLOCK_WORKER: "best-effort" }))
      .toMatchObject({ BOTYARD_LANDLOCK_MODE: "required" });
    // The worker setting doubles as the mode when no mode is given.
    expect(childEnvironment({ ...base, BOTYARD_LANDLOCK_WORKER: "best-effort" }))
      .toMatchObject({ BOTYARD_LANDLOCK_MODE: "best-effort" });
    expect(childEnvironment({ ...base, BOTYARD_LANDLOCK_WORKER: "required" }))
      .toMatchObject({ BOTYARD_LANDLOCK_MODE: "required" });
    expect(childEnvironment({ ...base, BOTYARD_LANDLOCK_WORKER: "/opt/bin/ll" })).not.toHaveProperty("BOTYARD_LANDLOCK_MODE");
    expect(childEnvironment({ ...base, BOTYARD_LANDLOCK_EXTRA_RO: "/opt/tools:/srv/ro" }))
      .toMatchObject({ BOTYARD_LANDLOCK_EXTRA_RO: "/opt/tools:/srv/ro" });
    expect(() => childEnvironment({ ...base, BOTYARD_LANDLOCK_MODE: "permissive" })).toThrow("BOTYARD_LANDLOCK_MODE");
    expect(() => childEnvironment({ ...base, BOTYARD_LANDLOCK_EXTRA_RO: "/opt\0/etc" })).toThrow("BOTYARD_LANDLOCK_EXTRA_RO");

    const full = childEnvironment({ ...base, BOTYARD_LANDLOCK_WORKER: "required", BOTYARD_LANDLOCK_EXTRA_RO: "/opt/tools" });
    const serialized = JSON.stringify(full);
    for (const [name, value] of Object.entries(secrets)) {
      expect(full).not.toHaveProperty(name);
      expect(serialized).not.toContain(value);
    }
  });

  it("boots the VM host process with the Landlock settings from the provider's env, not process.env", async () => {
    folder = await mkdtemp(join(tmpdir(), "botyard-unkernel-env-"));
    const workerScript = join(folder, "env-worker.mjs");
    const launcherPath = join(folder, "env-launcher.sh");
    await writeFile(workerScript, `
      import { writeFileSync } from "node:fs";
      import { join } from "node:path";
      writeFileSync(join(process.env.BOTYARD_WORKER_DIRECTORY, "env.json"), JSON.stringify(process.env));
      process.send?.({ id: 0 });
      process.on("message", (msg) => {
        if (msg.op === "boot") return process.send?.({ id: msg.id, value: { bytes: 64 * 1024 * 1024, change: "unchanged" } });
        if (msg.op === "stop") { process.send?.({ id: msg.id }); setTimeout(() => process.exit(0), 10); return; }
        if (msg.op !== "watchdog") process.send?.({ id: msg.id, value: {} });
      });
    `);
    await writeFile(launcherPath, `#!/bin/sh\nexec "$BOTYARD_WORKER_NODE" "${workerScript}"\n`);
    await chmod(launcherPath, 0o755);
    vi.stubEnv("BOTYARD_SECRET_KEY", "process-secret-value");
    vi.stubEnv("BOTYARD_LANDLOCK_MODE", "required");

    const provider = new UnkernelProvider(
      async () => ({ allowHosts: [], allowRanges: [], selfAddresses: [] }),
      undefined,
      1,
      false,
      {
        log: () => {},
        env: {
          BOTYARD_WORKER_LAUNCHER: launcherPath,
          BOTYARD_LANDLOCK_MODE: "best-effort",
          BOTYARD_LANDLOCK_EXTRA_RO: "/opt/tools",
          AWS_SECRET_ACCESS_KEY: "aws-secret-value",
        },
      },
    );
    const guest = await provider.boot(ComputerSpec.parse({ distro: "none", diskMiB: 64 }), join(folder, "data.img"), new AbortController().signal);
    try {
      const childEnv = JSON.parse(await readFile(join(folder, "env.json"), "utf8")) as Record<string, string>;
      expect(childEnv.PATH).toBe(process.env.PATH);
      expect(childEnv.BOTYARD_LANDLOCK_MODE).toBe("best-effort");
      expect(childEnv.BOTYARD_LANDLOCK_EXTRA_RO).toBe("/opt/tools");
      expect(childEnv.BOTYARD_WORKER_DIRECTORY).toBe(folder);
      expect(childEnv).not.toHaveProperty("AWS_SECRET_ACCESS_KEY");
      expect(childEnv).not.toHaveProperty("BOTYARD_SECRET_KEY");
      expect(childEnv).not.toHaveProperty("BOTYARD_WORKER_LAUNCHER");
    } finally {
      await guest.stop();
    }
  });

  it("cancels a stalled browser start without killing the computer (audit #1 L5)", async () => {
    folder = await mkdtemp(join(tmpdir(), "botyard-unkernel-cdp-"));
    const workerScript = join(folder, "cdp-worker.mjs");
    const launcherPath = join(folder, "cdp-launcher.sh");
    const logPath = join(folder, "ops.log");
    await writeFile(workerScript, `
      import { appendFileSync } from "node:fs";
      process.send?.({ id: 0 });
      process.on("message", (msg) => {
        if (msg.op !== "watchdog") appendFileSync(${JSON.stringify(logPath)}, msg.op + "\\n");
        if (msg.op === "boot") return process.send?.({ id: msg.id, value: { bytes: 64 * 1024 * 1024, change: "unchanged" } });
        if (msg.op === "cdp.open" || msg.op === "cancel" || msg.op === "watchdog") return; // Chromium never starts
        if (msg.op === "exec") return process.send?.({ id: msg.id, value: { stdout: "alive", stderr: "", exitCode: 0, timedOut: false } });
        if (msg.op === "stop") { process.send?.({ id: msg.id }); setTimeout(() => process.exit(0), 10); return; }
        process.send?.({ id: msg.id, value: {} });
      });
    `);
    await writeFile(launcherPath, `#!/bin/sh\nexec "$BOTYARD_WORKER_NODE" "${workerScript}"\n`);
    await chmod(launcherPath, 0o755);
    const provider = new UnkernelProvider(
      async () => ({ allowHosts: [], allowRanges: [], selfAddresses: [] }),
      undefined,
      1,
      false,
      { log: () => {}, env: { PATH: process.env.PATH, BOTYARD_WORKER_LAUNCHER: launcherPath }, cdpOpenTimeoutMs: 200 },
    );
    const guest = await provider.boot(ComputerSpec.parse({ distro: "none", diskMiB: 64 }), join(folder, "data.img"), new AbortController().signal);
    try {
      const cdp = (guest as unknown as { cdp(): Promise<unknown> }).cdp;
      await expect(cdp()).rejects.toMatchObject({ code: "not_running", message: expect.stringMatching(/browser did not start in time/) });
      // The VM is still up and answering.
      await expect(guest.exec("true", {})).resolves.toMatchObject({ stdout: "alive" });
      const ops = (await readFile(logPath, "utf8")).trim().split("\n");
      expect(ops).toEqual(expect.arrayContaining(["cdp.open", "cancel", "cdp.close", "exec"]));
    } finally {
      await guest.stop();
    }
  });

  it("caps child stderr to 8 KiB and scrubs secrets", () => {
    const buf = new BoundedStderrBuffer(128);
    buf.push("a".repeat(200));
    buf.push(" auth failed: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig token=supersecret123 https://user:pass123@host/db");
    const out = buf.text();
    expect(Buffer.byteLength(out)).toBeLessThanOrEqual(128);
    expect(out).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(out).not.toContain("supersecret123");
    expect(out).not.toContain("pass123");
    expect(out).toContain("Bearer [redacted]");
    expect(out).toContain("token=[redacted]");
    expect(out).toContain("://[redacted]@");
    expect(scrubSecrets("api_key=sk-1234567890abcdef")).toBe("api_key=[redacted]");
    expect(scrubSecrets("Authorization: secretvalue")).toBe("Authorization:[redacted]");
  });

  it("computes monotonic relative watchdog remaining time across IPC queueing delays", () => {
    // Parent perf=1000, child perf=100 -> offset = -900 (no queue delay).
    const first = computeWatchdogRemainingMs(25_000, 1000, 100, Number.POSITIVE_INFINITY);
    expect(first.nextMinOffset).toBe(-900);
    expect(first.effectiveRemainingMs).toBe(25_000);

    // Renewal sent at parent perf=5000, received after 20s blocking disk op at child perf=24100.
    // offset = 24100 - 5000 = 19100; queueDelay = 19100 - (-900) = 20000 -> remaining = 5000.
    const delayed = computeWatchdogRemainingMs(25_000, 5000, 24_100, first.nextMinOffset);
    expect(delayed.effectiveRemainingMs).toBe(5_000);

    // Stale renewal delayed 30s -> negative remaining (must NOT extend lease).
    const stale = computeWatchdogRemainingMs(25_000, 5000, 34_100, first.nextMinOffset);
    expect(stale.effectiveRemainingMs).toBeLessThanOrEqual(0);
  });

  it("surfaces scrubbed stderr diagnostics on launcher exit code 78", async () => {
    folder = await mkdtemp(join(tmpdir(), "botyard-guard78-"));
    const launcher = join(folder, "fake-landlock-worker");
    await writeFile(
      launcher,
      "#!/bin/sh\necho 'landlock enrollment denied: token=topsecret999' >&2\nexit 78\n",
    );
    await chmod(launcher, 0o755);
    const logs: { message: string; extra?: Record<string, unknown> }[] = [];
    const provider = new UnkernelProvider(
      async () => ({ allowHosts: [], allowRanges: [], selfAddresses: [] }),
      launcher,
      1,
      false,
      { log: (message, extra) => logs.push({ message, extra }) },
    );
    let err: Error | undefined;
    try {
      await provider.boot(ComputerSpec.parse({ distro: "none", diskMiB: 64 }), join(folder, "data.img"), new AbortController().signal);
    } catch (caught) {
      err = caught as Error;
    }
    expect(err).toBeDefined();
    expect(err!.message).toContain("Landlock disk guard could not enroll the worker");
    expect(err!.message).toContain("landlock enrollment denied: token=[redacted]");
    expect(err!.message).not.toContain("topsecret999");
    expect(logs.length).toBeGreaterThan(0);
  });

  it("caches network policy lookups for the configured TTL", async () => {
    folder = await mkdtemp(join(tmpdir(), "botyard-netcache-"));
    const launcher = join(folder, "fail-fast");
    await writeFile(launcher, "#!/bin/sh\nexit 78\n");
    await chmod(launcher, 0o755);

    let calls = 0;
    const provider = new UnkernelProvider(
      async () => {
        calls++;
        return { allowHosts: [], allowRanges: [], selfAddresses: ["203.0.114.7"] };
      },
      launcher,
      1,
      false,
      { networkCacheTtlMs: 600, log: () => {} },
    );
    const spec = ComputerSpec.parse({ distro: "none", diskMiB: 64 });
    await Promise.all([
      provider.boot(spec, join(folder, "a.img"), new AbortController().signal).catch(() => {}),
      provider.boot(spec, join(folder, "b.img"), new AbortController().signal).catch(() => {}),
    ]);
    await provider.boot(spec, join(folder, "c.img"), new AbortController().signal).catch(() => {});
    expect(calls).toBe(1);

    await delay(650);
    await provider.boot(spec, join(folder, "d.img"), new AbortController().signal).catch(() => {});
    expect(calls).toBe(2);
  });

  it("isolates renewHostLease so sessionless renewals never refresh children owned by a named ownerSession", async () => {
    folder = await mkdtemp(join(tmpdir(), "botyard-unkernel-lease-"));
    const workerScript = join(folder, "lease-worker.mjs");
    const launcherPath = join(folder, "lease-launcher.sh");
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
          process.send?.({ id: msg.id, value: { bytes: 64 * 1024 * 1024, change: "unchanged" } });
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
    const spec = ComputerSpec.parse({ distro: "none", diskMiB: 64 });
    const dirA = join(folder, "a");
    const dirB = join(folder, "b");
    const dirNone = join(folder, "none");
    await Promise.all([mkdir(dirA), mkdir(dirB), mkdir(dirNone)]);

    const [guestA, guestB, guestNone] = await Promise.all([
      provider.boot(spec, join(dirA, "data.img"), new AbortController().signal, {
        computerId: "cmp_a",
        ownerSession: "sess-A",
      }),
      provider.boot(spec, join(dirB, "data.img"), new AbortController().signal, {
        computerId: "cmp_b",
        ownerSession: "sess-B",
      }),
      provider.boot(spec, join(dirNone, "data.img"), new AbortController().signal, {
        computerId: "cmp_none",
      }),
    ]);

    const readLog = async (dir: string) => {
      try {
        return (await readFile(join(dir, "watchdogs.log"), "utf8")).trim().split("\n").filter(Boolean);
      } catch {
        return [];
      }
    };
    const waitLog = async (dir: string, count: number) => {
      for (let i = 0; i < 60; i++) {
        const lines = await readLog(dir);
        if (lines.length >= count) return lines;
        await delay(20);
      }
      return readLog(dir);
    };

    try {
      // Sessionless renewal MUST only renew children booted without an ownerSession.
      provider.renewHostLease(30_000);
      expect(await waitLog(dirNone, 1)).toEqual(["30000"]);
      await delay(50);
      expect(await readLog(dirA)).toEqual([]);
      expect(await readLog(dirB)).toEqual([]);

      // Named ownerSession renewal MUST only renew that session's children.
      provider.renewHostLease(31_000, "sess-A");
      expect(await waitLog(dirA, 1)).toEqual(["31000"]);
      await delay(50);
      expect(await readLog(dirB)).toEqual([]);
      expect(await readLog(dirNone)).toEqual(["30000"]);
    } finally {
      await Promise.allSettled([guestA.stop(), guestB.stop(), guestNone.stop()]);
    }
  }, 15_000);

  it("keeps a locally booted Coordinator -> UnkernelProvider worker alive past its initial watchdog while heartbeats continue, then exits once heartbeats stop", async () => {
    folder = await mkdtemp(join(tmpdir(), "botyard-local-watchdog-"));
    const workerScript = join(folder, "watchdog-worker.mjs");
    const launcherPath = join(folder, "watchdog-launcher.sh");
    const dataDir = join(folder, "data");
    await mkdir(dataDir, { recursive: true });

    // Stub child that mirrors kernel-child.ts watchdog semantics with a fast 6.5 s deadline
    // (slightly longer than Coordinator's 5 s heartbeat interval) so we prove real Coordinator
    // heartbeats reach local UnkernelProvider children and keep them alive, then expire with exit 72.
    await writeFile(workerScript, `
      import { appendFileSync } from "node:fs";
      import { join } from "node:path";
      const logFile = join(process.env.BOTYARD_WORKER_DIRECTORY, "watchdogs.log");
      const TEST_WATCHDOG_MS = 6500;
      let timer;
      const arm = () => {
        clearTimeout(timer);
        timer = setTimeout(() => process.exit(72), TEST_WATCHDOG_MS);
      };
      arm();
      process.send?.({ id: 0 });
      process.on("message", (msg) => {
        if (msg.op === "watchdog") {
          appendFileSync(logFile, String(msg.remainingMs) + "\\n");
          if (msg.remainingMs > 0) arm();
          return;
        }
        if (msg.op === "boot") {
          process.send?.({ id: msg.id, value: { bytes: 64 * 1024 * 1024, change: "unchanged" } });
          return;
        }
        if (msg.op === "exec") {
          process.send?.({ id: msg.id, value: { stdout: "alive\\n", stderr: "", exitCode: 0, timedOut: false } });
          return;
        }
        if (msg.op === "stop") {
          clearTimeout(timer);
          process.send?.({ id: msg.id });
          setTimeout(() => process.exit(0), 10);
          return;
        }
        process.send?.({ id: msg.id, value: {} });
      });
    `);
    await writeFile(launcherPath, `#!/bin/sh\nexec "$BOTYARD_WORKER_NODE" "${workerScript}"\n`);
    await chmod(launcherPath, 0o755);

    const docs = new MemoryDocumentStore();
    const objects = new MemoryObjectStore();
    const bot = Bot.parse({
      id: "bot_local_wd",
      name: "LocalWatchdog",
      color: "#4f46e5",
      glyph: "circle",
      instructions: "Test",
      computer: { enabled: true, memoryMiB: 256, diskMiB: 64, distro: "none", network: false, autoStart: false, idleShutdownSeconds: 600 },
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    await docs.put("ws#default", keys.bot(bot.id), bot);

    // Allow toggling simulated DB heartbeat failures without fencing immediately.
    let blockHeartbeats = false;
    const origPut = docs.put.bind(docs);
    docs.put = (async (pk, sk, data, opts) => {
      if (blockHeartbeats && sk.startsWith("host#")) {
        throw new Error("Simulated heartbeat store outage");
      }
      return origPut(pk, sk, data, opts);
    }) as typeof docs.put;

    const provider = new UnkernelProvider(
      async () => ({ allowHosts: [], allowRanges: [], selfAddresses: [] }),
      launcherPath,
      1,
      false,
      { log: () => {} },
    );
    const app = await createTestApp({ docs, objects, modules: [], config: { hostId: "local-host-1", dataDir } });
    const coord = new Coordinator(app.ctx, provider);

    try {
      await coord.initialize();
      const handle = await coord.acquire(bot.id, { holder: "chat:watchdog-test" });

      // Wait past the initial 6.5 s child watchdog deadline while Coordinator's 5 s heartbeat is active.
      await delay(7_500);

      // Worker MUST still be alive and have received at least one watchdog renewal from Coordinator.
      const res = await handle.exec("echo alive", { timeoutMs: 2_000 });
      expect(res).toMatchObject({ stdout: "alive\n", exitCode: 0 });
      const logPath = join(dataDir, "computers", handle.computerId, "watchdogs.log");
      const renewals = (await readFile(logPath, "utf8")).trim().split("\n").filter(Boolean);
      expect(renewals.length).toBeGreaterThanOrEqual(1);

      // Now stop Coordinator heartbeats from succeeding; the child watchdog MUST expire on its own (exit 72).
      blockHeartbeats = true;
      await handle.release();

      let finalState: string | undefined;
      let finalError: string | undefined;
      for (let i = 0; i < 120; i++) {
        const computer = await coord.get(handle.computerId);
        if (computer?.state === "failed") {
          finalState = computer.state;
          finalError = computer.error;
          break;
        }
        await delay(100);
      }
      expect(finalState).toBe("failed");
      expect(finalError).toContain("host lease watchdog expired");
    } finally {
      blockHeartbeats = false;
      await coord.shutdown();
      await app.close();
    }
  }, 25_000);
});
