import { fork } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ComputerSpec } from "@botyard/core";
import { createKernel, fetchDistro, type BootProgress } from "unkernel/node";
import { expect, it } from "vitest";
import { prepareDisk } from "./disk.ts";
import { UnkernelProvider } from "./unkernel.ts";

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function fmt(values: number[]): string {
  const med = median(values);
  const all = values.map(v => `${v.toFixed(0)}`).join(", ");
  return `${med.toFixed(1)} ms (runs: [${all}])`;
}

/** Measures bare Node fork -> first IPC message so child module load cost is separable from process startup. */
async function measureBareNodeFork(): Promise<number> {
  const t0 = performance.now();
  const child = fork("/dev/null", [], {
    execArgv: ["--input-type=module", "-e", "process.send?.({ id: 0 });"],
    env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR },
    stdio: ["ignore", "ignore", "pipe", "ipc"],
    serialization: "advanced",
  });
  try {
    await new Promise<void>((resolve, reject) => {
      child.once("message", () => resolve());
      child.once("error", reject);
      child.once("exit", (code, sig) => reject(new Error(`bare node exited early (${code ?? sig})`)));
    });
    return performance.now() - t0;
  } finally {
    const exited = new Promise<void>(resolve => child.once("exit", () => resolve()));
    child.kill("SIGKILL");
    await exited;
  }
}

/** Measures fork -> first IPC message ({ id: 0 }), which fires right after kernel-child.ts loads its imports. */
async function measureChildModuleLoad(workDir: string): Promise<number> {
  const t0 = performance.now();
  const child = fork(new URL("./kernel-child.ts", import.meta.url), {
    execArgv: [],
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      TMPDIR: process.env.TMPDIR,
      ...(process.env.UNKERNEL_CACHE_DIR ? { UNKERNEL_CACHE_DIR: process.env.UNKERNEL_CACHE_DIR } : {}),
      ...(process.env.XDG_CACHE_HOME ? { XDG_CACHE_HOME: process.env.XDG_CACHE_HOME } : {}),
      BOTYARD_WORKER_DIRECTORY: workDir,
    },
    stdio: ["ignore", "ignore", "pipe", "ipc"],
    serialization: "advanced",
  });
  try {
    await new Promise<void>((resolve, reject) => {
      child.once("message", () => resolve());
      child.once("error", reject);
      child.once("exit", (code, sig) => reject(new Error(`kernel-child exited early (${code ?? sig})`)));
    });
    return performance.now() - t0;
  } finally {
    const exited = new Promise<void>(resolve => child.once("exit", () => resolve()));
    child.kill("SIGKILL");
    await exited;
  }
}

async function measureDirectCreateKernel(distroPath: string, diskPath: string, cpus: number) {
  let compileStart = 0;
  let compileMs = 0;
  const t0 = performance.now();
  const vm = await createKernel({
    worker: false,
    distro: distroPath,
    cpus,
    disks: [{ kind: "file", path: diskPath }],
    memoryMiB: 1024,
    zram: true,
    onProgress(p: BootProgress) {
      if (p.stage === "compile") compileStart = performance.now();
      if (p.stage === "compiled") compileMs = p.ms ?? (performance.now() - compileStart);
    },
  });
  const createMs = performance.now() - t0;
  try {
    const tMount = performance.now();
    const mounts = await vm.exec("cat", ["/proc/mounts"]);
    const mountExecMs = performance.now() - tMount;
    expect(mounts.stdout).toMatch(/^\S+ \/data ext4 rw[, ]/m);
    const online = (await vm.exec("cat", ["/sys/devices/system/cpu/online"])).stdout.trim();
    expect(online).toBe(cpus === 1 ? "0" : `0-${cpus - 1}`);
    return { compileMs, createMs, mountExecMs, totalMs: createMs + mountExecMs };
  } finally {
    vm.stop();
    await vm.exited;
  }
}

it.skipIf(process.env.BOTYARD_TEST_VM !== "1")("measures VM boot phase breakdown (new/existing disk, 1 and 4 vCPUs)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "botyard-boot-timing-"));
  const runs = Number(process.env.BOTYARD_BOOT_TIMING_RUNS ?? 3);
  try {
    // Ensure stock Alpine distro is cached before timing starts.
    const distroPath = await fetchDistro("alpine");
    const spec = ComputerSpec.parse({ distro: "alpine", memoryMiB: 1024, diskMiB: 2048, network: false });
    const emptyNet = async () => ({ allowHosts: [], allowRanges: [], selfAddresses: [] });

    // 1. Bare Node fork and child process module load time (fork -> top-level ready).
    const bareForkMs: number[] = [];
    const childLoadMs: number[] = [];
    for (let i = 0; i < runs; i++) {
      bareForkMs.push(await measureBareNodeFork());
      childLoadMs.push(await measureChildModuleLoad(dir));
    }

    // 2. Prepare a reusable 2 GiB disk and measure prepareDisk (new vs existing).
    const newDiskPrepMs: number[] = [];
    const existingDiskPrepMs: number[] = [];
    const sharedDisk = join(dir, "shared.img");
    for (let i = 0; i < runs; i++) {
      const fresh = join(dir, `prep-${i}.img`);
      const t0 = performance.now();
      const created = await prepareDisk(fresh, spec.diskMiB);
      newDiskPrepMs.push(performance.now() - t0);
      expect(created.change).toBe("created");
      const t1 = performance.now();
      const unchanged = await prepareDisk(fresh, spec.diskMiB);
      existingDiskPrepMs.push(performance.now() - t1);
      expect(unchanged.change).toBe("unchanged");
      await rm(fresh, { force: true });
    }
    await prepareDisk(sharedDisk, spec.diskMiB);

    // 3. Direct createKernel phase breakdown (cpus=1 and cpus=4, existing disk).
    const direct: Record<number, { compile: number[]; create: number[]; mount: number[]; total: number[] }> = {
      1: { compile: [], create: [], mount: [], total: [] },
      4: { compile: [], create: [], mount: [], total: [] },
    };
    for (const cpus of [1, 4] as const) {
      for (let i = 0; i < runs; i++) {
        const res = await measureDirectCreateKernel(distroPath, sharedDisk, cpus);
        direct[cpus]!.compile.push(res.compileMs);
        direct[cpus]!.create.push(res.createMs);
        direct[cpus]!.mount.push(res.mountExecMs);
        direct[cpus]!.total.push(res.totalMs);
      }
    }

    // 4. End-to-end UnkernelProvider.boot() for cpus 1 and 4, new and existing disk.
    const e2e: Record<string, number[]> = {
      "cpus=1 new": [],
      "cpus=1 existing": [],
      "cpus=4 new": [],
      "cpus=4 existing": [],
    };
    for (const cpus of [1, 4] as const) {
      const provider = new UnkernelProvider(emptyNet, undefined, cpus);
      const expectedOnline = cpus === 1 ? "0" : `0-${cpus - 1}`;

      for (let i = 0; i < runs; i++) {
        // New disk boot
        const freshDisk = join(dir, `e2e-c${cpus}-${i}.img`);
        const tNew = performance.now();
        const guestNew = await provider.boot(spec, freshDisk, AbortSignal.timeout(60_000));
        const newMs = performance.now() - tNew;
        try {
          expect((await guestNew.exec("cat /sys/devices/system/cpu/online", {})).stdout.trim()).toBe(expectedOnline);
          await guestNew.stop();
        } catch (err) {
          await guestNew.kill();
          throw err;
        }
        e2e[`cpus=${cpus} new`]!.push(newMs);

        // Existing disk boot (reusing the cleanly stopped disk)
        const tExisting = performance.now();
        const guestExisting = await provider.boot(spec, freshDisk, AbortSignal.timeout(60_000));
        const existingMs = performance.now() - tExisting;
        try {
          expect((await guestExisting.exec("cat /sys/devices/system/cpu/online", {})).stdout.trim()).toBe(expectedOnline);
          await guestExisting.stop();
        } catch (err) {
          await guestExisting.kill();
          throw err;
        }
        e2e[`cpus=${cpus} existing`]!.push(existingMs);
        await rm(freshDisk, { force: true });
      }
    }

    console.log([
      "=== VM Boot Timing Breakdown (median of " + runs + " runs) ===",
      `  bare node fork:                 ${fmt(bareForkMs)}`,
      `  child fork + module load:       ${fmt(childLoadMs)} (modules ~${(median(childLoadMs) - median(bareForkMs)).toFixed(1)} ms)`,
      `  prepareDisk (new 2 GiB):        ${fmt(newDiskPrepMs)}`,
      `  prepareDisk (existing):         ${fmt(existingDiskPrepMs)}`,
      `  direct createKernel cpus=1:     compile=${fmt(direct[1]!.compile)} | create=${fmt(direct[1]!.create)} | mountExec=${fmt(direct[1]!.mount)}`,
      `  direct createKernel cpus=4:     compile=${fmt(direct[4]!.compile)} | create=${fmt(direct[4]!.create)} | mountExec=${fmt(direct[4]!.mount)}`,
      `  UnkernelProvider cpus=1 new:      ${fmt(e2e["cpus=1 new"]!)}`,
      `  UnkernelProvider cpus=1 existing: ${fmt(e2e["cpus=1 existing"]!)}`,
      `  UnkernelProvider cpus=4 new:      ${fmt(e2e["cpus=4 new"]!)}`,
      `  UnkernelProvider cpus=4 existing: ${fmt(e2e["cpus=4 existing"]!)}`,
    ].join("\n"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 180_000);
