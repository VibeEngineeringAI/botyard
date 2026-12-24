import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ComputerSpec, keys } from "@botyard/core";
import { createTestApp } from "../../app.ts";
import coordinator from "./index.ts";

async function childPid() {
  for (const tid of await readdir("/proc/self/task")) {
    const file = "/proc/self/task/" + tid + "/children";
    const children = (await readFile(file, "utf8")).trim().split(/\s+/).filter(Boolean);
    for (const pid of children) {
      const cmd = await readFile("/proc/" + pid + "/cmdline", "utf8");
      if (cmd.includes("/kernel-child.ts")) return Number(pid);
    }
  }
  throw new Error("Could not find the VM child.");
}

it.skipIf(process.env.BOTYARD_TEST_VM !== "1")("powers off a real Alpine child and restores the uploaded disk", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "botyard-coordinator-vm-"));
  let now = Date.now();
  const server = await createTestApp({ modules: [coordinator], now: () => now, config: { dataDir, env: { BOTYARD_COMPUTERS: "unkernel" } } });
  const service = server.ctx.services.coordinator!;
  try {
    await server.ctx.docs.put(keys.workspace, keys.bot("real"), {
      id: "real", name: "Alpine", computer: ComputerSpec.parse({ idleShutdownSeconds: 10 }),
    });
    const before = performance.now();
    const lease = await service.acquire("real", { holder: "test" });
    const bootMs = Math.round(performance.now() - before);
    const pid = await childPid();
    const rss = (await readFile("/proc/" + pid + "/status", "utf8")).match(/VmRSS:\s+(\d+) kB/)![1];
    console.info({ bootMs, childRssKiB: Number(rss) });
    expect(await lease.exec("echo hello; echo problem >&2; exit 7")).toEqual({ stdout: "hello\n", stderr: "problem\n", exitCode: 7, timedOut: false });
    expect((await lease.exec("ip route")).stdout).toContain("default via");
    expect((await lease.exec("id -u")).stdout.trim()).toBe("1000");
    expect((await lease.exec("id -u", { user: "root" })).stdout.trim()).toBe("0");
    expect((await lease.exec("cat /proc/sys/kernel/randomize_va_space")).stdout.trim()).toBe("2");
    const path = "/home/user/leased file";
    const bytes = Uint8Array.from([0, 42, 255, 10]);
    await lease.writeFile(path, bytes);
    expect([...await lease.readFile(path)]).toEqual([...bytes]);
    expect((await lease.exec("mkfifo /tmp/read-pipe && truncate -s 5242881 /tmp/large-file")).exitCode).toBe(0);
    for (const refused of ["/tmp/read-pipe", "/dev/null", "/tmp/large-file"]) {
      await expect(lease.readFile(refused)).rejects.toThrow("regular guest file");
    }
    expect([...await lease.readFile(path)]).toEqual([...bytes]);
    expect(await lease.exec("sleep 5", { timeoutMs: 200 })).toMatchObject({ timedOut: true, exitCode: null });
    const noisy = await lease.exec("head -c 300000 /dev/zero");
    expect(noisy.stdout.length).toBeLessThan(263000);
    expect(noisy.stdout.endsWith("[output truncated]")).toBe(true);
    const saved = await service.snapshot(lease.computerId);
    console.info({ snapshotBytes: saved.lastSnapshot?.bytes, storedBytes: saved.lastSnapshot?.storedBytes });
    // The whole image at the default disk size, stored as little more than the few megabytes it holds.
    expect(saved.lastSnapshot?.bytes).toBe(2048 * 1024 ** 2);
    expect(saved.lastSnapshot?.storedBytes).toBeLessThan(16 * 1024 ** 2);
    await lease.release();
    await service.stop(lease.computerId, { snapshot: false });
    expect(() => process.kill(pid, 0)).toThrow();
    await rm(join(dataDir, "computers", lease.computerId, "data.img"));
    // The disk it last wrote is gone and was not saved after the live snapshot, so starting from
    // that snapshot is an admin's choice (BOTYARD_COMPUTER_ABANDON_DISK, read at each start).
    const { diskWriter } = (await server.ctx.docs.get<{ diskWriter: { generation: string } }>(keys.workspace, keys.computer(lease.computerId)))!.data;
    server.ctx.config.env.BOTYARD_COMPUTER_ABANDON_DISK = `${lease.computerId}:${diskWriter.generation}`;
    const next = await service.acquire("real", { holder: "restore" });
    const nextPid = await childPid();
    expect([...await next.readFile(path)]).toEqual([...bytes]);
    await next.release();
    now += 10_000;
    await service.tick();
    expect((await service.get(next.computerId))?.state).toBe("stopped");
    expect(() => process.kill(nextPid, 0)).toThrow();
  } finally {
    await server.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}, 120_000);


it.skipIf(process.env.BOTYARD_TEST_VM !== "1")("hard-kills an unresponsive VM and keeps the server usable", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "botyard-coordinator-hung-"));
  const server = await createTestApp({ modules: [coordinator], config: { dataDir, env: { BOTYARD_COMPUTERS: "unkernel" } } });
  const service = server.ctx.services.coordinator!;
  try {
    await server.ctx.docs.put(keys.workspace, keys.bot("base"), {
      id: "base", name: "Base", computer: ComputerSpec.parse({ distro: "none", network: false }),
    });
    const lease = await service.acquire("base", { holder: "test" });
    expect((await lease.exec("ip route")).stdout).not.toContain("default via");
    const pid = await childPid();
    process.kill(pid, "SIGSTOP");
    await expect(lease.exec("true", { timeoutMs: 100 })).rejects.toMatchObject({ code: "not_running" });
    expect(() => process.kill(pid, 0)).toThrow();
    expect(await service.getForBot("base")).toMatchObject({ state: "failed", leases: [] });
    const replacement = await service.acquire("base", { holder: "recovery" });
    expect((await replacement.exec("echo recovered")).stdout).toBe("recovered\n");
  } finally {
    await server.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}, 30_000);

it.skipIf(process.env.BOTYARD_TEST_VM !== "1")("keeps a guest off the host's network and the server, and its host process free of secrets", async () => {
  const { createServer } = await import("node:net");
  const { networkInterfaces } = await import("node:os");
  const { serve } = await import("@hono/node-server");
  const lan = Object.values(networkInterfaces()).flat().find(i => i && i.family === "IPv4" && !i.internal)?.address;
  if (!lan) throw new Error("This test needs a non-loopback IPv4 address on the host.");
  const dataDir = await mkdtemp(join(tmpdir(), "botyard-coordinator-net-"));
  process.env.BOTYARD_TEST_CANARY_SECRET = "canary-value-that-must-not-leak";
  const listener = createServer(socket => socket.end("HTTP/1.0 200 OK\r\n\r\nlan-listener\n"));
  await new Promise<void>(resolve => listener.listen(0, "0.0.0.0", resolve));
  const lanPort = (listener.address() as { port: number }).port;
  const { default: settings } = await import("../settings/index.ts");
  const server = await createTestApp({ modules: [settings, coordinator], config: { dataDir, publicUrl: "http://localhost:8851", env: { BOTYARD_COMPUTERS: "unkernel" } } });
  const http = serve({ fetch: server.app.fetch, port: 8851, hostname: "0.0.0.0" });
  const service = server.ctx.services.coordinator!;
  try {
    await server.ctx.docs.put(keys.workspace, keys.bot("net"), { id: "net", name: "Net", computer: ComputerSpec.parse({}) });
    const lease = await service.acquire("net", { holder: "test" });
    // The host process got only the variables it needs.
    const environ = (await readFile(`/proc/${await childPid()}/environ`, "utf8")).split("\0").filter(Boolean);
    const names = environ.map(entry => entry.slice(0, entry.indexOf("=")));
    console.info({ childEnvironment: names });
    // NODE_CHANNEL_* are the IPC channel Node adds for a forked child; BOTYARD_WATCHDOG_EXPIRES_AT is
    // when the host lease runs out, which caps the child's first watchdog.
    expect(names.filter(name => !["PATH", "HOME", "TMPDIR", "UNKERNEL_CACHE_DIR", "XDG_CACHE_HOME", "NODE_CHANNEL_FD", "NODE_CHANNEL_SERIALIZATION_MODE", "BOTYARD_WATCHDOG_EXPIRES_AT"].includes(name))).toEqual([]);
    expect(environ.join("\n")).not.toContain("canary-value-that-must-not-leak");

    const get = (url: string) => lease.exec(`wget -q -O - -T 8 '${url}'`, { timeoutMs: 20_000 });
    // Sanity: the host can reach its own listeners, so a refusal below is the filter.
    expect(await (await fetch(`http://${lan}:8851/api/health`)).json()).toMatchObject({ ok: true });
    for (const url of [`http://${lan}:${lanPort}/`, `http://${lan}:8851/api/health`, "http://10.0.2.2:8851/api/health", "http://169.254.169.254/latest/meta-data/"]) {
      const result = await get(url);
      console.info({ url, exitCode: result.exitCode, stderr: result.stderr.trim() });
      expect(result.exitCode, url).not.toBe(0);
      expect(result.stdout).not.toContain("lan-listener");
      expect(result.stdout).not.toContain("version");
    }
    const online = await fetch("http://example.com/", { signal: AbortSignal.timeout(5000) }).then(r => r.ok, () => false);
    if (online) {
      const result = await get("http://example.com/");
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stdout).toContain("Example Domain");
      console.info("The guest reached a public address.");
    } else {
      console.info("The host is offline; skipped the public address check.");
    }
    await lease.release();
    await service.stop(lease.computerId, { snapshot: false });

    // Control: with the admin's allow-list, the same guest reaches the same listener.
    const allowed = await createTestApp({ modules: [coordinator], config: { dataDir: dataDir + "-allow", env: { BOTYARD_COMPUTERS: "unkernel", BOTYARD_COMPUTER_NET_ALLOW: lan } } });
    try {
      await allowed.ctx.docs.put(keys.workspace, keys.bot("net"), { id: "net", name: "Net", computer: ComputerSpec.parse({}) });
      const open = await allowed.ctx.services.coordinator!.acquire("net", { holder: "test" });
      const result = await open.exec(`wget -q -O - -T 8 'http://${lan}:${lanPort}/'`, { timeoutMs: 20_000 });
      expect(result.stdout).toContain("lan-listener");
      await open.release();
    } finally {
      await allowed.close();
      await rm(dataDir + "-allow", { recursive: true, force: true });
    }
  } finally {
    delete process.env.BOTYARD_TEST_CANARY_SECRET;
    await server.close();
    http.close();
    listener.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}, 120_000);
