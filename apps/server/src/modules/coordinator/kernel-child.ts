// One inline kernel per child. Its main thread services host block I/O for every guest CPU.
import { createKernel, fetchDistro, type KernelHandle, type Subprocess } from "unkernel/node";
import type { ComputerSpec, ExecOptions, ExecResult } from "@botyard/core";
import { upgradeAlpineDisk } from "./chromium-upgrade.ts";
import { copyImageSync, DiskError, killTools, prepareDisk } from "./disk.ts";
import { createNetPolicy, filteredBackend, type NetPolicySpec } from "./netfilter.ts";
import { guestFileLimit, outputLimit, truncated } from "./provider.ts";

export type ExecWireOptions = Omit<ExecOptions, "signal">;

export type Request =
  | { op: "boot"; alpineImage?: string; spec: ComputerSpec; disk: string; net: NetPolicySpec; cpus: 1 | 2; keepFreeBytes?: number; sentAt?: number }
  | { op: "exec"; command: string; options: ExecWireOptions }
  | { op: "read"; path: string }
  | { op: "write"; path: string; content: Uint8Array | string }
  | { op: "sync"; path: string }
  | { op: "stats" }
  | { op: "stop" };

export type ControlMessage =
  | { op: "watchdog"; remainingMs: number; sentAt?: number }
  | { op: "cancel"; id: number };

export interface Reply {
  id: number;
  value?: unknown;
  error?: string;
  debugError?: string;
  phase?: "upgrading";
}

const writeTimeoutMs = 15_000;
const readTimeoutMs = 10_000;

let vm: KernelHandle;
let disk: string;
const inflight = new Map<number, AbortController>();

function abortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  const error = new Error("The operation was aborted.");
  error.name = "AbortError";
  return error;
}

async function capture(stream: ReadableStream<Uint8Array>) {
  const chunks: Buffer[] = [];
  let size = 0;
  let overflow = false;
  await stream.pipeTo(new WritableStream({
    write(bytes) {
      const count = Math.min(outputLimit - size, bytes.length);
      if (count) chunks.push(Buffer.from(bytes.subarray(0, count)));
      size += count;
      if (count < bytes.length) overflow = true;
    },
  }));
  return Buffer.concat(chunks).toString() + (overflow ? truncated : "");
}

async function run(command: string, options: ExecWireOptions, cancelSignal?: AbortSignal): Promise<ExecResult> {
  if (cancelSignal?.aborted) throw abortError(cancelSignal);
  const timeoutSignal = AbortSignal.timeout(options.timeoutMs ?? 60_000);
  const signal = cancelSignal ? AbortSignal.any([timeoutSignal, cancelSignal]) : timeoutSignal;
  let child: Subprocess | undefined;
  const kill = () => child?.kill("SIGKILL");
  try {
    child = await vm.spawn("sh", ["-lc", command], {
      pty: false, cwd: options.cwd, env: options.env, user: options.user, signal,
    });
    signal.addEventListener("abort", kill, { once: true });
    if (signal.aborted) kill();
    const writer = child.stdin.getWriter();
    const input = async () => {
      try {
        if (options.input) await writer.write(options.input);
        await writer.close();
      } catch (error) {
        if ((error as { code?: string }).code !== "EPIPE" && !signal.aborted) throw error;
      }
    };
    const [stdout, stderr, end] = await Promise.all([capture(child.stdout), capture(child.stderr), child.ended, input()]);
    if (cancelSignal?.aborted) throw abortError(cancelSignal);
    if ((end.type === "lost" || end.type === "closed") && !timeoutSignal.aborted) throw new Error("Guest process disconnected.");
    return { stdout, stderr, exitCode: end.type === "exit" && !timeoutSignal.aborted ? end.code : null, timedOut: timeoutSignal.aborted };
  } catch (error) {
    if (cancelSignal?.aborted) throw abortError(cancelSignal);
    if (!timeoutSignal.aborted) throw error;
    return { stdout: "", stderr: "", timedOut: true, exitCode: null };
  } finally {
    signal.removeEventListener("abort", kill);
    await child?.close();
  }
}

async function readGuestFile(path: string, cancelSignal?: AbortSignal): Promise<Buffer> {
  if (cancelSignal?.aborted) throw abortError(cancelSignal);
  const timeoutSignal = AbortSignal.timeout(readTimeoutMs);
  const signal = cancelSignal ? AbortSignal.any([timeoutSignal, cancelSignal]) : timeoutSignal;
  // An initial check avoids opening a FIFO. Check the opened descriptor again in
  // case the path changed, and read that descriptor rather than reopening the path.
  const script = '[ -f "$1" ] && exec 3<"$1" && [ -f /proc/self/fd/3 ] && exec cat <&3';
  const child = await vm.spawn("sh", ["-c", script, "sh", path], { pty: false, signal });
  const stop = () => child.kill("SIGKILL");
  signal.addEventListener("abort", stop, { once: true });
  try {
    signal.throwIfAborted();
    await child.stderr.cancel();
    // Enforce the byte and time limits on this side of the VM boundary, allocating only what is read.
    const chunks: Buffer[] = [];
    let size = 0;
    await child.stdout.pipeTo(new WritableStream({
      write(chunk) {
        if (chunk.byteLength > guestFileLimit - size) throw new Error("The guest file exceeds 5 MiB.");
        chunks.push(Buffer.from(chunk));
        size += chunk.byteLength;
      },
    }), { signal });
    const end = await child.ended;
    if (cancelSignal?.aborted) throw abortError(cancelSignal);
    if (end.type !== "exit" || end.code !== 0) throw new Error("Could not read a regular guest file.");
    return Buffer.concat(chunks, size);
  } finally {
    signal.removeEventListener("abort", stop);
    await child.close();
  }
}

async function writeGuestFile(path: string, content: Uint8Array | string, cancelSignal?: AbortSignal): Promise<void> {
  if (cancelSignal?.aborted) throw abortError(cancelSignal);
  const timeoutSignal = AbortSignal.timeout(writeTimeoutMs);
  const signal = cancelSignal ? AbortSignal.any([timeoutSignal, cancelSignal]) : timeoutSignal;
  // Reject non-regular targets (FIFOs, devices, directories, dangling symlinks) before opening for write,
  // and verify the opened descriptor is a regular file so a FIFO or special file cannot hang the VM.
  const script = 'if [ -e "$1" ] || [ -L "$1" ]; then [ -f "$1" ] || exit 2; fi; exec 3>"$1" && [ -f /proc/self/fd/3 ] && exec cat >&3';
  const child = await vm.spawn("sh", ["-c", script, "sh", path], { pty: false, signal });
  const stop = () => child.kill("SIGKILL");
  signal.addEventListener("abort", stop, { once: true });
  if (signal.aborted) stop();
  try {
    signal.throwIfAborted();
    await Promise.all([child.stdout.cancel(), child.stderr.cancel()]);
    const writer = child.stdin.getWriter();
    const bytes = typeof content === "string" ? Buffer.from(content) : content;
    const writeAll = async () => {
      try {
        if (bytes.byteLength > 0) await writer.write(bytes);
        await writer.close();
      } catch (error) {
        if ((error as { code?: string }).code !== "EPIPE" && !signal.aborted) throw error;
      }
    };
    const [end] = await Promise.all([child.ended, writeAll()]);
    if (cancelSignal?.aborted) throw abortError(cancelSignal);
    if (timeoutSignal.aborted) throw new Error("Writing the guest file timed out.");
    if (end.type !== "exit" || end.code !== 0) throw new Error("Could not write a regular guest file.");
  } finally {
    signal.removeEventListener("abort", stop);
    await child.close();
  }
}

async function handle(request: Request & { id: number }, cancelSignal?: AbortSignal) {
  switch (request.op) {
    case "boot": {
      if (request.sentAt !== undefined) calibrateClockOffset(request.sentAt);
      disk = request.disk;
      const prepared = await prepareDisk(disk, request.spec.diskMiB);
      const { distro, network, memoryMiB } = request.spec;
      const image = distro === "none" ? undefined : request.alpineImage ?? await fetchDistro(distro);
      const boot = async (path: string, staged = false) => {
        const kernel = await createKernel({
          worker: staged, distro: image, cpus: request.cpus, disks: [{ kind: "file", path }],
          memoryMiB, net: network && !staged ? filteredBackend(createNetPolicy(request.net)) : undefined,
        });
        const mounts = await kernel.exec("cat", ["/proc/mounts"]);
        if (!/^\S+ \/data ext4 rw[, ]/m.test(mounts.stdout)) throw new Error("The guest data disk did not mount.");
        return kernel;
      };
      // The staged installer has a dedicated thread and no network. Its synchronous
      // APK writes and disk flushes leave the lease watchdog responsive.
      const result = request.alpineImage
        ? await upgradeAlpineDisk(disk, boot, () => process.send?.({ id: request.id, phase: "upgrading" }), request.keepFreeBytes)
        : { kernel: await boot(disk) };
      vm = result.kernel;
      void vm.exited.then(exit => process.exit(exit.code));
      return { ...prepared, warning: result.warning, ...(result.upgraded ? { upgraded: true } : {}) };
    }
    case "sync":
      // This thread serves all host block writes, including for SMP guests.
      // A synchronous copy after the flush excludes other host writes throughout the copy.
      if (!await vm.sync()) throw new Error("The guest disk did not flush.");
      copyImageSync(disk, request.path);
      return;
    case "stats":
      return { rssBytes: process.memoryUsage().rss };
    case "stop": vm.write("poweroff\n"); return;
    case "exec": return run(request.command, request.options, cancelSignal);
    case "read": return readGuestFile(request.path, cancelSignal);
    case "write": return writeGuestFile(request.path, request.content, cancelSignal);
  }
}

// The parent can be suspended independently of its children. Let the guest
// exit before another host can reclaim its disk after a missed heartbeat.
// Uses monotonic performance.now() + relative remainingMs so NTP wall-clock jumps
// can never trigger false kills or split-brain lease extensions.
let watchdog: NodeJS.Timeout | undefined;
let pendingExit: NodeJS.Immediate | undefined;
let minClockOffset = Number.POSITIVE_INFINITY;
let lastWatchdogSentAt = Number.NEGATIVE_INFINITY;

function calibrateClockOffset(sentAt: number) {
  const offset = performance.now() - sentAt;
  if (offset < minClockOffset) minClockOffset = offset;
}

function armWatchdog(remainingMs: number) {
  clearTimeout(watchdog);
  clearImmediate(pendingExit);
  watchdog = setTimeout(() => {
    // Process a renewal already queued in IPC before acting on an overdue timer.
    pendingExit = setImmediate(() => process.exit(72));
  }, Math.max(1, Math.ceil(remainingMs)));
}

function renewWatchdog(remainingMs: number, sentAt?: number) {
  if (sentAt !== undefined) {
    if (sentAt < lastWatchdogSentAt) return;
    lastWatchdogSentAt = sentAt;
    calibrateClockOffset(sentAt);
    const queueDelay = Math.max(0, (performance.now() - sentAt) - minClockOffset);
    const effectiveRemaining = remainingMs - queueDelay;
    // An old renewal received after a blocking disk operation cannot extend the lease.
    if (effectiveRemaining > 0) armWatchdog(effectiveRemaining);
    return;
  }
  if (remainingMs > 0) armWatchdog(remainingMs);
}

// The first watchdog follows the host lease as the parent last renewed it, which a slow start
// (network policy, image checks) may already have used part of. The parent measures what was left
// when it forked this process; this process's own startup (performance.now() counts from it) has
// used more since.
const leftAtFork = process.env.BOTYARD_WATCHDOG_REMAINING_MS ? Number(process.env.BOTYARD_WATCHDOG_REMAINING_MS) : NaN;
armWatchdog(Math.min(25_000, Number.isFinite(leftAtFork) ? leftAtFork - performance.now() : Infinity));
process.on("disconnect", () => process.exit(73));
// Whichever way this process exits (the watchdog, a lost parent), a file system tool it
// started goes with it rather than running on against the disk image. A SIGKILL from the
// parent cannot run this: the parent kills the whole process group then (see unkernel.ts).
process.on("exit", killTools);
process.on("message", async (message: (Request & { id: number }) | ControlMessage) => {
  if (message.op === "watchdog") {
    renewWatchdog(message.remainingMs, message.sentAt);
    return;
  }
  if (message.op === "cancel") {
    inflight.get(message.id)?.abort(new Error("The operation was aborted."));
    return;
  }
  const cancellable = message.op === "exec" || message.op === "read" || message.op === "write";
  const controller = cancellable ? new AbortController() : undefined;
  if (controller) inflight.set(message.id, controller);
  try {
    const value = await handle(message, controller?.signal);
    process.send?.({ id: message.id, value } satisfies Reply);
  } catch (error) {
    // Guest output, paths, environment and commands may contain secrets. A DiskError holds only sizes.
    const safe = error instanceof DiskError ? error.message
      : message.op === "read"
        ? "Could not read the file. Choose a regular guest file up to 5 MiB that can be read within 10 seconds."
        : message.op === "write"
          ? "Could not write the file. Choose a regular guest file path that can be written within 15 seconds."
          : "The computer could not complete the " + message.op + " operation.";
    const debugError = error instanceof Error ? (error.stack ?? error.message) : String(error);
    process.send?.({ id: message.id, error: safe, debugError } satisfies Reply);
  } finally {
    if (controller) inflight.delete(message.id);
  }
});

// A protected launch reaches Node only after the native launcher enrolled and probed the guard.
if (process.env.BOTYARD_WORKER_DIRECTORY) process.send?.({ id: 0 } satisfies Reply);
