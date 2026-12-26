import { fork, type ChildProcess } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { setPriority } from "node:os";
import { dirname, isAbsolute, resolve } from "node:path";
import { CoordinatorError, type ComputerSpec, type ExecResult, type GuestProcess, type SpawnProcessOptions } from "@botyard/core";
import { MAX_CPUS } from "unkernel/node";
import { chromiumImageId, preparedChromiumImage, requireChromiumImage, stockImageId } from "./alpine-image.ts";
import type { ChildEvent, ControlMessage, Reply, Request } from "./kernel-child.ts";
import { parseMemorySavesEnabled } from "./memory-save.ts";
import type { NetPolicySpec } from "./netfilter.ts";
import { MiB, type PreparedDisk } from "./disk.ts";
import { deadline, monotonicMs, ExportError, ImportError, SpawnError, type CdpPipe, type ComputerProvider, type Guest, type GuestStats, type MemorySaveResult, type RestoreMemoryOptions } from "./provider.ts";
import { createGuestProcessController, type GuestProcessController } from "./stdio-pipe.ts";

/**
 * The only variables the VM host process gets: enough to find the e2fsprogs
 * tools that make and grow data disks, and the unkernel distro cache. Never the server's secrets or cloud credentials,
 * so a guest escape into that process finds nothing to steal in its environment.
 */
const CHILD_ENV = ["PATH", "HOME", "TMPDIR", "UNKERNEL_CACHE_DIR", "XDG_CACHE_HOME"];
const landlockModes = ["required", "best-effort"] as const;
type LandlockMode = (typeof landlockModes)[number];

function isLandlockMode(value: string | undefined): value is LandlockMode {
  return (landlockModes as readonly (string | undefined)[]).includes(value);
}

/** The validated BOTYARD_LANDLOCK_MODE, or undefined when it is unset. */
function landlockMode(env: NodeJS.ProcessEnv): LandlockMode | undefined {
  const mode = env.BOTYARD_LANDLOCK_MODE?.trim();
  if (!mode) return undefined;
  if (!isLandlockMode(mode)) throw new Error("BOTYARD_LANDLOCK_MODE must be required or best-effort.");
  return mode;
}

/** The validated BOTYARD_LANDLOCK_WORKER: off, a mode, or an absolute launcher path; undefined when unset. */
function landlockWorker(env: NodeJS.ProcessEnv): string | undefined {
  const worker = env.BOTYARD_LANDLOCK_WORKER?.trim();
  if (!worker) return undefined;
  if (worker === "off" || isLandlockMode(worker) || isAbsolute(worker)) return worker;
  throw new Error("BOTYARD_LANDLOCK_WORKER must be off, required, best-effort, or an absolute binary path.");
}

interface DiskGuard {
  launcher?: string;
  /** The mode the Landlock launcher enforces; only set when Landlock (or a custom launcher) runs the worker. */
  landlockMode?: LandlockMode;
}

/**
 * The one place the worker sandbox settings are resolved, so the launcher and the mode it is told to
 * enforce always agree. A required guard is never silently downgraded or swapped for another:
 * - BOTYARD_LANDLOCK_WORKER=required with BOTYARD_LANDLOCK_MODE=best-effort is a startup error.
 * - BOTYARD_SHIRUDO_DISK_GUARD=required beats best-effort Landlock (the server image's default), and is a
 *   startup error next to an explicit Landlock requirement (required, or a custom Landlock launcher path).
 * - BOTYARD_WORKER_LAUNCHER, when set, runs the worker in place of either guard.
 */
function diskGuard(env: NodeJS.ProcessEnv): DiskGuard {
  const mode = landlockMode(env);
  const worker = landlockWorker(env);
  const shirudo = shirudoLauncher(env.BOTYARD_SHIRUDO_DISK_GUARD?.trim() || undefined);
  const custom = env.BOTYARD_WORKER_LAUNCHER?.trim();
  if (custom && !isAbsolute(custom)) throw new Error("BOTYARD_WORKER_LAUNCHER must be an absolute path.");

  if (worker === "required" && mode === "best-effort") {
    throw new Error("Conflicting Landlock settings: BOTYARD_LANDLOCK_WORKER=required cannot be combined with BOTYARD_LANDLOCK_MODE=best-effort.");
  }
  // "off" disables Landlock outright, whatever the mode says. Setting only the mode is enough to turn it on.
  const landlockOn = worker !== "off" && (worker !== undefined || mode !== undefined);
  const customLandlockPath = worker !== undefined && worker !== "off" && !isLandlockMode(worker);
  const landlockRequired = landlockOn && (worker === "required" || mode === "required" || customLandlockPath);
  if (shirudo && landlockRequired) {
    throw new Error("Conflicting disk guards: BOTYARD_SHIRUDO_DISK_GUARD=required cannot be combined with an explicit Landlock requirement. Set BOTYARD_LANDLOCK_WORKER=off to use Shirudo.");
  }

  let guard: DiskGuard = {};
  if (shirudo) {
    guard = { launcher: shirudo };
  } else if (landlockOn) {
    const forwarded = mode ?? (isLandlockMode(worker) ? worker : undefined);
    guard = { launcher: customLandlockPath ? worker : defaultLandlockBinary, ...(forwarded ? { landlockMode: forwarded } : {}) };
  }
  return custom ? { ...guard, launcher: custom } : guard;
}

/**
 * Also passes the Landlock launcher its own settings: the mode (taken from BOTYARD_LANDLOCK_WORKER when
 * that names one) and extra read-only paths. Both are configuration, not secrets. The mode is left out
 * when the Shirudo guard runs the worker.
 */
export function childEnvironment(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const result: Record<string, string> = Object.fromEntries(CHILD_ENV.flatMap(name => env[name] ? [[name, env[name]]] : []));
  const { landlockMode: mode } = diskGuard(env);
  if (mode) result.BOTYARD_LANDLOCK_MODE = mode;
  const extraReadOnly = env.BOTYARD_LANDLOCK_EXTRA_RO?.trim();
  if (extraReadOnly) {
    if (extraReadOnly.includes("\0")) throw new Error("BOTYARD_LANDLOCK_EXTRA_RO must not contain null bytes.");
    result.BOTYARD_LANDLOCK_EXTRA_RO = extraReadOnly;
  }
  return result;
}

/** Covers growing a disk first: a copy of its data where the host has no copy-on-write, a check and a resize. */
const bootTimeout = 180_000;
// Only grant this budget after the guest requests a staged APK transaction.
const chromiumUpgradeTimeout = 15 * 60_000;
const defaultNetworkCacheTtlMs = 60_000;
const stderrMaxBytes = 8 * 1024;
const guardFailure = "The Shirudo disk guard could not enroll the worker. Check the node shield, data mount and launcher.";
const landlockFailure = "The Landlock disk guard could not enroll the worker. Check kernel Landlock support, data mount and launcher.";
const defaultShirudoBinary = "/usr/local/libexec/botyard-shirudo-worker";
const defaultLandlockBinary = "/usr/local/libexec/botyard-landlock-worker";

/** Scrubs common credential, token, and URL auth patterns before logging or surfacing child diagnostics. */
export function scrubSecrets(text: string): string {
  return text
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [redacted]")
    .replace(/:\/\/[^/\s:@]+:[^/\s@]+@/g, "://[redacted]@")
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|AIza[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]+)\b/g, "[redacted]")
    .replace(/\b(password|passwd|secret|token|api[_-]?key|authorization)\s*([:=])\s*([^\s,'"&;]+)/gi, "$1$2[redacted]");
}

/** Bounded tail ring buffer for child stderr so noisy children never exhaust parent memory. */
export class BoundedStderrBuffer {
  private readonly maxBytes: number;
  private chunks: Buffer[] = [];
  private totalBytes = 0;

  constructor(maxBytes = stderrMaxBytes) {
    this.maxBytes = maxBytes;
  }

  push(chunk: Buffer | string) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    if (buf.length === 0) return;
    if (buf.length >= this.maxBytes) {
      this.chunks = [Buffer.from(buf.subarray(buf.length - this.maxBytes))];
      this.totalBytes = this.maxBytes;
      return;
    }
    this.chunks.push(Buffer.from(buf));
    this.totalBytes += buf.length;
    while (this.totalBytes > this.maxBytes && this.chunks.length > 0) {
      const overflow = this.totalBytes - this.maxBytes;
      const head = this.chunks[0]!;
      if (head.length <= overflow) {
        this.chunks.shift();
        this.totalBytes -= head.length;
      } else {
        this.chunks[0] = head.subarray(overflow);
        this.totalBytes -= overflow;
      }
    }
  }

  text(): string {
    if (this.totalBytes === 0) return "";
    return scrubSecrets(Buffer.concat(this.chunks, this.totalBytes).toString("utf8")).trim();
  }
}

/** The launcher enrolls a single-threaded process before exec starts Node or its thread pool. */
export function shirudoLauncher(mode: string | undefined) {
  if (mode === undefined || mode === "off") return undefined;
  if (mode === "required") return defaultShirudoBinary;
  throw new Error("BOTYARD_SHIRUDO_DISK_GUARD must be off or required.");
}

/** Resolves an optional worker sandbox launcher (explicit launcher, Landlock worker, or Shirudo guard). */
export function workerLauncher(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return diskGuard(env).launcher;
}

/** Pure helper computing effective remaining watchdog ms on monotonic clocks across IPC queueing delays. */
export function computeWatchdogRemainingMs(
  remainingMs: number,
  sentAt: number,
  receivedAt: number,
  minClockOffset: number,
): { effectiveRemainingMs: number; nextMinOffset: number } {
  const offset = receivedAt - sentAt;
  const nextMinOffset = offset < minClockOffset ? offset : minClockOffset;
  const queueDelay = Math.max(0, offset - nextMinOffset);
  return { effectiveRemainingMs: remainingMs - queueDelay, nextMinOffset };
}

async function readProcRssMiB(pid: number): Promise<number | undefined> {
  if (process.platform !== "linux") return undefined;
  try {
    const statm = await readFile(`/proc/${pid}/statm`, "utf8");
    const fields = statm.trim().split(/\s+/);
    const residentPages = Number(fields[1]);
    if (!Number.isFinite(residentPages) || residentPages < 0) return undefined;
    return Math.round(((residentPages * 4096) / MiB) * 10) / 10;
  } catch {
    return undefined;
  }
}

function toAbortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  const error = new Error("The operation was aborted.");
  error.name = "AbortError";
  return error;
}

export type UnkernelLogger = (message: string, extra?: Record<string, unknown>) => void;

export const DEFAULT_ALPINE_VCPUS = 4;
export const MAX_ALPINE_VCPUS = MAX_CPUS;

/** Parses BOTYARD_ALPINE_VCPUS (1..16, default 4). */
export function parseAlpineVcpus(raw: string | undefined, fallback = DEFAULT_ALPINE_VCPUS): number {
  const trimmed = raw?.trim();
  if (!trimmed) return fallback;
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`BOTYARD_ALPINE_VCPUS must be a whole number from 1 to ${MAX_ALPINE_VCPUS}.`);
  }
  const value = Number(trimmed);
  if (value < 1 || value > MAX_ALPINE_VCPUS) {
    throw new Error(`BOTYARD_ALPINE_VCPUS must be a whole number from 1 to ${MAX_ALPINE_VCPUS}.`);
  }
  return value;
}

export class UnkernelProvider implements ComputerProvider {
  readonly name = "unkernel";
  readonly usesLocalDisk = true;
  private readonly children = new Map<ChildProcess, { computerId?: string; ownerSession?: string }>();
  /** When each owner session's host lease last renewed through `renewHostLease` runs out, on `monotonicMs`. */
  private readonly hostLeaseExpiresAt = new Map<string | undefined, number>();
  private readonly network: () => Promise<NetPolicySpec>;
  private readonly launcher?: string;
  private readonly alpineCpus: number;
  private readonly requireChromium: boolean;
  private readonly networkCacheTtlMs: number;
  private readonly log?: UnkernelLogger;
  private readonly env: NodeJS.ProcessEnv;
  private readonly cdpOpenTimeoutMs: number;
  private netCache?: { value: NetPolicySpec; expiresAt: number };
  private netInflight?: Promise<NetPolicySpec>;

  /** `network` is cached for 60s to avoid fresh DNS lookups on every boot while keeping server addresses current. */
  constructor(
    network: () => Promise<NetPolicySpec>,
    launcher?: string,
    alpineCpus: number = DEFAULT_ALPINE_VCPUS,
    requireChromium = false,
    /** `env` is where the launcher and the child's forwarded settings are read from. Default `process.env`. */
    /** `cdpOpenTimeoutMs`: how long Chromium may take to start before the open is cancelled. Default 30 s. */
    options: { networkCacheTtlMs?: number; log?: UnkernelLogger; env?: NodeJS.ProcessEnv; cdpOpenTimeoutMs?: number } = {},
  ) {
    this.network = network;
    this.launcher = launcher;
    this.alpineCpus = alpineCpus;
    this.requireChromium = requireChromium;
    this.networkCacheTtlMs = options.networkCacheTtlMs ?? defaultNetworkCacheTtlMs;
    this.log = options.log;
    this.env = options.env ?? process.env;
    this.cdpOpenTimeoutMs = options.cdpOpenTimeoutMs ?? 30_000;
  }
  private async resolveNetwork(): Promise<NetPolicySpec> {
    const now = performance.now();
    if (this.netCache && this.netCache.expiresAt > now) return this.netCache.value;
    if (!this.netInflight) {
      const work = this.network().then(value => {
        if (this.networkCacheTtlMs > 0) {
          this.netCache = { value, expiresAt: performance.now() + this.networkCacheTtlMs };
        }
        return value;
      }).finally(() => {
        if (this.netInflight === work) this.netInflight = undefined;
      });
      this.netInflight = work;
    }
    return this.netInflight;
  }

  private reportDiagnostic(message: string, extra?: Record<string, unknown>) {
    if (this.log) this.log(message, extra);
    else console.error(`[unkernel] ${message}`, extra ?? "");
  }

  /** Updates the owning API session for a running child (e.g. when an API restarts and reattaches). */
  setOwnerSession(computerId: string, ownerSession: string | undefined): void {
    const normalized = ownerSession?.trim() || undefined;
    for (const meta of this.children.values()) {
      if (meta.computerId === computerId) {
        meta.ownerSession = normalized;
      }
    }
  }

  renewHostLease(remainingMs: number, ownerSession?: string) {
    const targetSession = ownerSession?.trim() || undefined;
    const expiresAt = monotonicMs() + remainingMs;
    this.hostLeaseExpiresAt.set(targetSession, expiresAt);
    const message: ControlMessage = { op: "watchdog", expiresAt, remainingMs, sentAt: performance.now() };
    for (const [child, meta] of this.children) {
      // Never allow a sessionless renewal to refresh children owned by a named session.
      if (meta.ownerSession !== targetSession) continue;
      if (child.connected) child.send(message);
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

  cpusFor(distro: string) { return distro === "alpine" ? this.alpineCpus : 1; }

  async boot(
    spec: ComputerSpec,
    disk: string,
    signal: AbortSignal,
    options: { keepFreeBytes?: number; computerId?: string; cold?: boolean; hostId?: string; ownerSession?: string; incarnation?: string; restore?: RestoreMemoryOptions } = {},
  ): Promise<Guest> {
    signal.throwIfAborted();
    const net = await this.resolveNetwork();
    signal.throwIfAborted();
    const { alpineImage, id: image } = await this.image(spec.distro);
    signal.throwIfAborted();
    const effectiveLauncher = this.launcher ?? workerLauncher(this.env);
    const memorySaves = parseMemorySavesEnabled(this.env);
    const guardMessage = effectiveLauncher?.includes("landlock") ? landlockFailure : guardFailure;
    // Fall back to non-secret host lookup paths (CHILD_ENV) when provider env omits them
    // (e.g. tests with minimal config.env), so Debian workers still find /usr/sbin/mkfs.ext4 and UNKERNEL_CACHE_DIR.
    const hostPaths = Object.fromEntries(CHILD_ENV.flatMap(name => process.env[name] ? [[name, process.env[name]]] : []));
    const env = childEnvironment({ ...hostPaths, ...this.env });
    const cdpOpenTimeoutMs = this.cdpOpenTimeoutMs;
    // The child's first watchdog follows its owner session's host lease as last renewed, on the shared monotonic clock.
    const leaseExpiresAt = this.hostLeaseExpiresAt.get(options.ownerSession?.trim() || undefined);
    if (leaseExpiresAt !== undefined) env.BOTYARD_WATCHDOG_EXPIRES_AT = String(leaseExpiresAt);
    if (effectiveLauncher) {
      env.BOTYARD_WORKER_DIRECTORY = dirname(resolve(disk));
      env.BOTYARD_WORKER_NODE = process.execPath;
    }
    // Its own process group, so killing it also kills the file system tools it runs (see `kill`).
    const child = fork(new URL("./kernel-child.ts", import.meta.url), {
      execPath: effectiveLauncher ?? process.execPath,
      execArgv: [],
      env,
      stdio: ["ignore", "ignore", "pipe", "ipc"],
      serialization: "advanced",
      detached: true,
    });
    if (child.pid) {
      // Lower guest VM host priority so busy Chromium workloads cannot starve parent heartbeats.
      try { setPriority(child.pid, 10); } catch { /* best-effort */ }
    }
    const normalizedOwnerSession = options.ownerSession?.trim() || undefined;
    this.children.set(child, {
      ...(options.computerId !== undefined ? { computerId: options.computerId } : {}),
      ...(normalizedOwnerSession !== undefined ? { ownerSession: normalizedOwnerSession } : {}),
    });
    const stderrBuf = new BoundedStderrBuffer();
    child.stderr?.on("data", (chunk: Buffer | string) => stderrBuf.push(chunk));
    const pending = new Map<number, { op: string; resolve(value: unknown): void; reject(error: Error): void; upgrading?: () => void }>();
    const cdpDataListeners = new Set<(chunk: Uint8Array) => void>();
    const cdpCloseListeners = new Set<(reason: string) => void>();
    let cdpOpenState = false;
    const emitCdpClosed = (reason: string) => {
      if (!cdpOpenState) return;
      cdpOpenState = false;
      for (const listener of [...cdpCloseListeners]) listener(reason);
    };
    let stdioSeq = 0;
    const stdioSessions = new Map<number, GuestProcessController>();
    const closeAllStdio = (reason: string) => {
      for (const [id, session] of [...stdioSessions]) {
        stdioSessions.delete(id);
        session.emitClose(reason);
      }
    };
    // RPC ids start at one. Zero is the protected worker's startup acknowledgement.
    const ready = effectiveLauncher ? new Promise<void>((resolve, reject) => {
      pending.set(0, { op: "enroll", resolve: () => resolve(), reject });
    }) : undefined;
    let sequence = 0;
    let intentionallyKilled = false;
    const exited = new Promise<string>(resolve => {
      child.once("close", (code, exitSignal) => {
        this.children.delete(child);
        const stderrTail = stderrBuf.text();
        const reason = exitSignal ? `signal ${exitSignal}` : `exit code ${code}`;
        let message = `The computer process stopped with ${reason}.`;
        if (pending.has(0) && code === 78) {
          message = stderrTail ? `${guardMessage} (${stderrTail})` : guardMessage;
        }
        if (code === 72) message = "The computer stopped because its host lease watchdog expired.";
        if (code === 73) message = "The computer stopped because its coordinator disconnected.";
        if (stderrTail && !intentionallyKilled && code !== 0) {
          this.reportDiagnostic("VM child exited with stderr diagnostics.", { code, signal: exitSignal, stderr: stderrTail });
        }
        const error = new CoordinatorError("not_running", message);
        for (const waiter of pending.values()) waiter.reject(error);
        pending.clear();
        emitCdpClosed(message);
        closeAllStdio(message);
        resolve(message);
      });
    });
    child.on("error", err => {
      const stderrTail = stderrBuf.text();
      if (!intentionallyKilled) {
        this.reportDiagnostic("VM child process error.", { error: scrubSecrets(String(err)), ...(stderrTail ? { stderr: stderrTail } : {}) });
      }
      const error = new CoordinatorError("not_running", pending.has(0) ? guardMessage : "The computer process is unavailable.");
      for (const waiter of pending.values()) waiter.reject(error);
    });
    child.on("message", (msg: Reply | ChildEvent) => {
      if ("event" in msg) {
        if (msg.event === "cdp") {
          const bytes = msg.data instanceof Uint8Array ? msg.data : new Uint8Array(msg.data);
          for (const listener of [...cdpDataListeners]) listener(bytes);
        } else if (msg.event === "cdp.closed") {
          emitCdpClosed(msg.reason);
        } else if (msg.event === "stdio.data") {
          const bytes = msg.data instanceof Uint8Array ? msg.data : new Uint8Array(msg.data);
          stdioSessions.get(msg.streamId)?.pushData(bytes);
        } else if (msg.event === "stdio.stderr") {
          const bytes = msg.data instanceof Uint8Array ? msg.data : new Uint8Array(msg.data);
          stdioSessions.get(msg.streamId)?.pushStderr(bytes);
        } else if (msg.event === "stdio.closed") {
          const session = stdioSessions.get(msg.streamId);
          stdioSessions.delete(msg.streamId);
          session?.emitClose(msg.reason);
        }
        return;
      }
      const reply = msg;
      const waiter = pending.get(reply.id);
      if (reply.phase === "upgrading") { waiter?.upgrading?.(); return; }
      if (reply.error) {
        if (reply.debugError) {
          this.reportDiagnostic(`VM child RPC failed (${waiter?.op ?? "unknown"}).`, {
            debugError: scrubSecrets(reply.debugError),
          });
        }
        waiter?.reject(reply.spawnReason ? new SpawnError(reply.spawnReason)
          : reply.importReason ? new ImportError(reply.importReason)
          : reply.exportReason ? new ExportError(reply.exportReason)
          : new Error(reply.error));
      } else {
        waiter?.resolve(reply.value);
      }
      pending.delete(reply.id);
    });
    // A tool the child started (mkfs, e2fsck, resize2fs) would outlive a kill of the child alone.
    const killGroup = () => {
      intentionallyKilled = true;
      try { if (child.pid) process.kill(-child.pid, "SIGKILL"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
      child.kill("SIGKILL");
    };
    async function kill() {
      killGroup();
      await exited;
    }
    /**
     * `onTimeout: "cancel"` is for requests whose stall says nothing about the VM's health (Chromium being slow
     * to start): the request is cancelled in the child instead of the whole computer being killed.
     */
    async function rpc<T = void>(request: Request, timeout = 30_000, callSignal?: AbortSignal, onTimeout: "kill" | "cancel" = "kill"): Promise<T> {
      if (callSignal?.aborted) throw toAbortError(callSignal);
      if (!child.connected) throw new CoordinatorError("not_running", "The computer has stopped.");
      const id = ++sequence;
      const upgrading = Symbol("upgrading");
      let extend: (() => void) | undefined;
      const phase = request.op === "boot" && request.alpineImage
        ? new Promise<typeof upgrading>(resolve => { extend = () => resolve(upgrading); })
        : undefined;
      let rejectReply!: (error: Error) => void;
      const reply = new Promise<unknown>((resolve, reject) => {
        rejectReply = reject;
        pending.set(id, { op: request.op, resolve, reject, upgrading: extend });
      });
      const onAbort = () => {
        if (!pending.delete(id)) return;
        if (child.connected) child.send({ op: "cancel", id } satisfies ControlMessage);
        rejectReply(toAbortError(callSignal!));
      };
      callSignal?.addEventListener("abort", onAbort, { once: true });
      try {
        child.send({ ...request, id }, error => {
          if (error) pending.get(id)?.reject(new CoordinatorError("not_running", "The computer has disconnected."));
        });
        const alarm = "The computer process stopped responding.";
        try {
          const first = await deadline(phase ? Promise.race([reply, phase]) : reply, timeout, alarm);
          return (first === upgrading ? await deadline(reply, chromiumUpgradeTimeout, alarm) : first) as T;
        } catch (error) {
          if (error instanceof Error && error.message === alarm) {
            if (onTimeout === "cancel") {
              if (child.connected) child.send({ op: "cancel", id } satisfies ControlMessage);
              throw new CoordinatorError("not_running", "The computer did not finish the request in time.");
            }
            await kill();
            throw new CoordinatorError("not_running", alarm);
          }
          throw error;
        }
      } finally {
        callSignal?.removeEventListener("abort", onAbort);
        pending.delete(id);
      }
    }
    const cancelBoot = killGroup;
    signal.addEventListener("abort", cancelBoot, { once: true });
    let prepared: PreparedDisk & { resumed?: boolean; resumeFallbackReason?: string };
    try {
      if (ready) await deadline(ready, bootTimeout, guardMessage);
      prepared = await rpc<PreparedDisk & { resumed?: boolean; resumeFallbackReason?: string }>({
        op: "boot",
        spec,
        disk,
        net,
        alpineImage,
        cpus: spec.distro === "alpine" ? this.alpineCpus : 1,
        memorySaves,
        sentAt: performance.now(),
        ...(options.keepFreeBytes ? { keepFreeBytes: options.keepFreeBytes } : {}),
        ...(options.restore ? { restore: options.restore } : {}),
      }, bootTimeout);
    } catch (error) {
      const stderrTail = stderrBuf.text();
      if (stderrTail && !intentionallyKilled) {
        this.reportDiagnostic("VM boot failed.", { stderr: stderrTail });
      }
      await kill();
      throw error;
    } finally {
      signal.removeEventListener("abort", cancelBoot);
    }
    const { resumed, resumeFallbackReason, ...preparedDisk } = prepared;
    return {
      disk: preparedDisk,
      image,
      ...(resumed ? { resumed: true } : {}),
      ...(resumeFallbackReason ? { resumeFallbackReason } : {}),
      exited,
      kill,
      exec: (command, execOptions) => {
        const { signal: cmdSignal, ...wireOptions } = execOptions;
        return rpc<ExecResult>({ op: "exec", command, options: wireOptions }, (execOptions.timeoutMs ?? 60_000) + 3000, cmdSignal);
      },
      readFile: (path, readOptions) => rpc<Uint8Array>({ op: "read", path }, 30_000, readOptions?.signal),
      writeFile: (path, content, writeOptions) => rpc({ op: "write", path, content }, 30_000, writeOptions?.signal),
      exportFile: (path, target, { maxBytes, timeoutMs, signal: exportSignal }) =>
        rpc<{ bytes: number }>({ op: "export", path, target, maxBytes, timeoutMs }, timeoutMs + 3000, exportSignal),
      importFile: (source, path, { timeoutMs, signal: importSignal }) =>
        rpc<{ bytes: number }>({ op: "import", source, path, timeoutMs }, timeoutMs + 3000, importSignal),
      // Disk writes wait while the child copies the image. Without copy-on-write this takes as long as its data.
      sync: path => rpc({ op: "sync", path }, 120_000),
      async stats(): Promise<GuestStats> {
        const [diskAllocatedBytes, procRss] = await Promise.all([
          stat(disk).then(info => info.blocks * 512, () => undefined),
          child.pid ? readProcRssMiB(child.pid) : Promise.resolve(undefined),
        ]);
        let rssMiB = procRss;
        if (rssMiB === undefined && child.connected) {
          try {
            const mem = await rpc<{ rssBytes: number }>({ op: "stats" }, 5_000);
            rssMiB = Math.round((mem.rssBytes / MiB) * 10) / 10;
          } catch {
            // Best-effort telemetry; guest may be stopping or busy.
          }
        }
        return {
          ...(rssMiB !== undefined ? { rssMiB } : {}),
          ...(diskAllocatedBytes !== undefined ? { diskAllocatedBytes } : {}),
        };
      },
      async cdp(cdpOptions?: { userDataDir?: string; signal?: AbortSignal }): Promise<CdpPipe> {
        let opened: { ok: true; reused?: boolean };
        try {
          opened = await rpc<{ ok: true; reused?: boolean }>({ op: "cdp.open", ...(cdpOptions?.userDataDir ? { userDataDir: cdpOptions.userDataDir } : {}) }, cdpOpenTimeoutMs, cdpOptions?.signal, "cancel");
        } catch (error) {
          // A browser that opened just after the deadline must not linger unowned; the VM itself stays up.
          if (child.connected) await rpc({ op: "cdp.close" }, 10_000).catch(() => {});
          if (error instanceof CoordinatorError && error.code === "not_running" && child.connected) {
            throw new CoordinatorError("not_running", "The browser did not start in time. Try again.", { cause: error });
          }
          throw error;
        }
        cdpOpenState = true;
        return {
          get closed() { return !cdpOpenState || !child.connected; },
          ...(opened.reused ? { reused: true } : {}),
          async write(data: Uint8Array) {
            if (!cdpOpenState || !child.connected) throw new CoordinatorError("not_running", "The browser CDP pipe is closed.");
            await rpc({ op: "cdp.write", data }, 15_000);
          },
          async close() {
            if (!cdpOpenState) return;
            cdpOpenState = false;
            if (child.connected) await rpc({ op: "cdp.close" }, 10_000).catch(() => {});
            for (const listener of [...cdpCloseListeners]) listener("closed");
          },
          onData(listener) {
            cdpDataListeners.add(listener);
            return () => { cdpDataListeners.delete(listener); };
          },
          onClose(listener) {
            cdpCloseListeners.add(listener);
            return () => { cdpCloseListeners.delete(listener); };
          },
        };
      },
      async spawn(command: string, args: string[], spawnOptions: SpawnProcessOptions = {}): Promise<GuestProcess> {
        const { signal: spawnSignal, ...wireOptions } = spawnOptions;
        const streamId = ++stdioSeq;
        const controller = createGuestProcessController({
          write: async (data, writeSignal) => {
            if (!child.connected) throw new CoordinatorError("not_running", "The guest stdio pipe is closed.");
            await rpc({ op: "stdio.write", streamId, data }, 15_000, writeSignal, "cancel");
          },
          close: async () => {
            stdioSessions.delete(streamId);
            if (child.connected) await rpc({ op: "stdio.close", streamId }, 10_000, undefined, "cancel").catch(() => {});
          },
        });
        // Register before sending stdio.open so immediate output/exit events are captured in early buffers.
        stdioSessions.set(streamId, controller);
        try {
          await rpc<{ ok: true }>(
            { op: "stdio.open", streamId, command, args, options: wireOptions },
            30_000,
            spawnSignal,
            "cancel",
          );
        } catch (error) {
          stdioSessions.delete(streamId);
          controller.emitClose("open_failed");
          if (child.connected) await rpc({ op: "stdio.close", streamId }, 10_000, undefined, "cancel").catch(() => {});
          throw error;
        }
        return controller.process;
      },
      async saveMemory(target: string, saveOptions?: { signal?: AbortSignal }): Promise<MemorySaveResult> {
        const result = await rpc<MemorySaveResult>({ op: "saveMemory", target }, 60_000, saveOptions?.signal, "cancel");
        await exited;
        if (child.exitCode !== 0) throw new Error("Guest memory save did not complete cleanly.");
        return result;
      },
      async stop() {
        if (child.connected) await rpc({ op: "stop" });
        await exited;
        if (child.exitCode !== 0) throw new Error("Guest poweroff failed.");
      },
    };
  }
}
