import { fork, type ChildProcess } from "node:child_process";
import { dirname, resolve } from "node:path";
import { CoordinatorError, type ComputerSpec, type ExecResult } from "@botyard/core";
import { chromiumImageId, preparedChromiumImage, requireChromiumImage, stockImageId } from "./alpine-image.ts";
import type { Request } from "./kernel-child.ts";
import type { NetPolicySpec } from "./netfilter.ts";
import type { PreparedDisk } from "./disk.ts";
import { deadline, monotonicMs, type ComputerProvider, type Guest } from "./provider.ts";

/**
 * The only variables the VM host process gets: enough to find the e2fsprogs
 * tools that make and grow data disks, and the unkernel distro cache. Never the server's secrets or cloud credentials,
 * so a guest escape into that process finds nothing to steal in its environment.
 */
const CHILD_ENV = ["PATH", "HOME", "TMPDIR", "UNKERNEL_CACHE_DIR", "XDG_CACHE_HOME"];
export function childEnvironment(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  return Object.fromEntries(CHILD_ENV.flatMap(name => env[name] ? [[name, env[name]]] : []));
}

/** Covers growing a disk first: a copy of its data where the host has no copy-on-write, a check and a resize. */
const bootTimeout = 180_000;
// Only grant this budget after the guest requests a staged APK transaction.
const chromiumUpgradeTimeout = 15 * 60_000;
const guardFailure = "The Shirudo disk guard could not enroll the worker. Check the node shield, data mount and launcher.";

/** The launcher enrolls a single-threaded process before exec starts Node or its thread pool. */
export function shirudoLauncher(mode: string | undefined) {
  if (mode === undefined || mode === "off") return undefined;
  if (mode === "required") return "/usr/local/libexec/botyard-shirudo-worker";
  throw new Error("BOTYARD_SHIRUDO_DISK_GUARD must be off or required.");
}

export class UnkernelProvider implements ComputerProvider {
  readonly name = "unkernel";
  private readonly children = new Set<ChildProcess>();
  /** When the host lease last renewed through `renewHostLease` runs out, on `monotonicMs`. */
  private hostLeaseExpiresAt?: number;
  private readonly network: () => Promise<NetPolicySpec>;
  private readonly launcher?: string;
  private readonly alpineCpus: 1 | 2;
  private readonly requireChromium: boolean;
  /** `network` is asked at each boot, so the server's current addresses are refused. */
  constructor(network: () => Promise<NetPolicySpec>, launcher?: string, alpineCpus: 1 | 2 = 1, requireChromium = false) {
    this.network = network;
    this.launcher = launcher;
    this.alpineCpus = alpineCpus;
    this.requireChromium = requireChromium;
  }
  renewHostLease(remainingMs: number) {
    this.hostLeaseExpiresAt = monotonicMs() + remainingMs;
    for (const child of this.children) {
      if (child.connected) child.send({ op: "watchdog", expiresAt: this.hostLeaseExpiresAt });
    }
  }
  /** The read-only root a boot of `distro` gets: the prepared Chromium image for Alpine when there is one, else unkernel's stock image. */
  private async image(distro: string) {
    if (distro === "none") return {};
    const alpineImage = distro === "alpine"
      ? this.requireChromium ? await requireChromiumImage() : await preparedChromiumImage()
      : undefined;
    return { alpineImage, id: alpineImage ? chromiumImageId(alpineImage) : stockImageId(distro) };
  }
  async currentImage(distro: string) { return (await this.image(distro)).id; }
  async boot(spec: ComputerSpec, disk: string, signal: AbortSignal, options: { keepFreeBytes?: number } = {}): Promise<Guest> {
    signal.throwIfAborted();
    const net = await this.network();
    signal.throwIfAborted();
    const { alpineImage, id: image } = await this.image(spec.distro);
    signal.throwIfAborted();
    const env = childEnvironment();
    // The child's first watchdog follows the host lease as last renewed, which a slow start
    // (network policy, image checks) may already have used part of.
    if (this.hostLeaseExpiresAt !== undefined) env.BOTYARD_WATCHDOG_EXPIRES_AT = String(this.hostLeaseExpiresAt);
    if (this.launcher) {
      env.BOTYARD_WORKER_DIRECTORY = dirname(resolve(disk));
      env.BOTYARD_WORKER_NODE = process.execPath;
    }
    // Its own process group, so killing it also kills the file system tools it runs (see `kill`).
    const child = fork(new URL("./kernel-child.ts", import.meta.url), {
      execPath: this.launcher ?? process.execPath, execArgv: [], env, stdio: ["ignore", "ignore", "ignore", "ipc"], serialization: "advanced",
      detached: true,
    });
    this.children.add(child);
    const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void; upgrading?: () => void }>();
    // RPC ids start at one. Zero is the protected worker's startup acknowledgement.
    const ready = this.launcher ? new Promise<void>((resolve, reject) => {
      pending.set(0, { resolve: () => resolve(), reject });
    }) : undefined;
    let sequence = 0;
    const exited = new Promise<string>(resolve => {
      child.once("close", (code, signal) => {
        this.children.delete(child);
        const reason = signal ? `signal ${signal}` : `exit code ${code}`;
        let message = `The computer process stopped with ${reason}.`;
        if (pending.has(0) && code === 78) message = guardFailure;
        if (code === 72) message = "The computer stopped because its host lease watchdog expired.";
        if (code === 73) message = "The computer stopped because its coordinator disconnected.";
        const error = new CoordinatorError("not_running", message);
        for (const waiter of pending.values()) waiter.reject(error);
        pending.clear();
        resolve(message);
      });
    });
    child.on("error", () => {
      const error = new CoordinatorError("not_running", pending.has(0) ? guardFailure : "The computer process is unavailable.");
      for (const waiter of pending.values()) waiter.reject(error);
    });
    child.on("message", (reply: { id: number; value?: unknown; error?: string; phase?: "upgrading" }) => {
      const waiter = pending.get(reply.id);
      if (reply.phase === "upgrading") { waiter?.upgrading?.(); return; }
      if (reply.error) waiter?.reject(new Error(reply.error));
      else waiter?.resolve(reply.value);
      pending.delete(reply.id);
    });
    // A tool the child started (mkfs, e2fsck, resize2fs) would outlive a kill of the child alone.
    const killGroup = () => {
      try { if (child.pid) process.kill(-child.pid, "SIGKILL"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
      child.kill("SIGKILL");
    };
    async function kill() {
      killGroup();
      await exited;
    }
    async function rpc<T = void>(request: Request, timeout = 30_000): Promise<T> {
      if (!child.connected) throw new CoordinatorError("not_running", "The computer has stopped.");
      const id = ++sequence;
      const upgrading = Symbol("upgrading");
      let extend: (() => void) | undefined;
      const phase = request.op === "boot" && request.alpineImage
        ? new Promise<typeof upgrading>(resolve => { extend = () => resolve(upgrading); })
        : undefined;
      const reply = new Promise<unknown>((resolve, reject) => pending.set(id, { resolve, reject, upgrading: extend }));
      try {
        child.send({ ...request, id }, error => {
          if (error) pending.get(id)?.reject(new CoordinatorError("not_running", "The computer has disconnected."));
        });
        const alarm = "The computer process stopped responding.";
        try {
          const first = await deadline(phase ? Promise.race([reply, phase]) : reply, timeout, alarm);
          return (first === upgrading ? await deadline(reply, chromiumUpgradeTimeout, alarm) : first) as T;
        }
        catch (error) {
          if (error instanceof Error && error.message === alarm) {
            await kill();
            throw new CoordinatorError("not_running", alarm);
          }
          throw error;
        }
      } finally { pending.delete(id); }
    }
    const cancelBoot = killGroup;
    signal.addEventListener("abort", cancelBoot, { once: true });
    let prepared: PreparedDisk;
    try {
      if (ready) await deadline(ready, bootTimeout, guardFailure);
      prepared = await rpc<PreparedDisk>({ op: "boot", spec, disk, net, alpineImage, cpus: spec.distro === "alpine" ? this.alpineCpus : 1,
        ...(options.keepFreeBytes ? { keepFreeBytes: options.keepFreeBytes } : {}) }, bootTimeout);
    } catch (error) { await kill(); throw error; }
    finally { signal.removeEventListener("abort", cancelBoot); }
    return {
      disk: prepared, image, exited, kill,
      exec: (command, options) => rpc<ExecResult>({ op: "exec", command, options }, (options.timeoutMs ?? 60_000) + 3000),
      readFile: path => rpc<Uint8Array>({ op: "read", path }),
      writeFile: (path, content) => rpc({ op: "write", path, content }),
      exportFile: (path, target, { maxBytes, timeoutMs }) =>
        rpc<{ bytes: number }>({ op: "export", path, target, maxBytes, timeoutMs }, timeoutMs + 3000),
      // Disk writes wait while the child copies the image. Without copy-on-write this takes as long as its data.
      sync: path => rpc({ op: "sync", path }, 120_000),
      async stop() {
        if (child.connected) await rpc({ op: "stop" });
        await exited;
        if (child.exitCode !== 0) throw new Error("Guest poweroff failed.");
      },
    };
  }
}
