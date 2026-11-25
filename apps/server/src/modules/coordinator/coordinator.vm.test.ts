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
    const path = "/home/user/leased file";
    const bytes = Uint8Array.from([0, 42, 255, 10]);
    await lease.writeFile(path, bytes);
    expect([...await lease.readFile(path)]).toEqual([...bytes]);
    expect(await lease.exec("sleep 5", { timeoutMs: 200 })).toMatchObject({ timedOut: true, exitCode: null });
    const noisy = await lease.exec("head -c 300000 /dev/zero");
    expect(noisy.stdout.length).toBeLessThan(263000);
    expect(noisy.stdout.endsWith("[output truncated]")).toBe(true);
    const saved = await service.snapshot(lease.computerId);
    console.info({ snapshotBytes: saved.lastSnapshot?.bytes });
    expect(saved.lastSnapshot?.bytes).toBe(64 * 1024 ** 2);
    await lease.release();
    await service.stop(lease.computerId, { snapshot: false });
    expect(() => process.kill(pid, 0)).toThrow();
    await rm(join(dataDir, "computers", lease.computerId, "data.img"));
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
