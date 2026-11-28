// One inline kernel per child. Its main thread services host block I/O for every guest CPU.
import { createKernel, fetchDistro, type KernelHandle, type Subprocess } from "unkernel/node";
import type { ComputerSpec, ExecOptions, ExecResult } from "@botyard/core";
import { upgradeAlpineDisk } from "./chromium-upgrade.ts";
import { copyImageSync, DiskError, killTools, prepareDisk } from "./disk.ts";
import { createNetPolicy, filteredBackend, type NetPolicySpec } from "./netfilter.ts";
import { open, rm } from "node:fs/promises";
import { ExportError, guestFileLimit, monotonicMs, outputLimit, truncated } from "./provider.ts";

export type Request =
  | { op: "boot"; alpineImage?: string; spec: ComputerSpec; disk: string; net: NetPolicySpec; cpus: 1 | 2; keepFreeBytes?: number }
  | { op: "exec"; command: string; options: ExecOptions }
  | { op: "read"; path: string }
  | { op: "export"; path: string; target: string; maxBytes: number; timeoutMs: number }
  | { op: "write"; path: string; content: Uint8Array | string }
  | { op: "sync"; path: string }
  | { op: "stop" };
let vm: KernelHandle;
let disk: string;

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

async function run(command: string, options: ExecOptions): Promise<ExecResult> {
  const signal = AbortSignal.timeout(options.timeoutMs ?? 60_000);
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
        if ((error as { code?: string }).code !== "EPIPE") throw error;
      }
    };
    const [stdout, stderr, end] = await Promise.all([capture(child.stdout), capture(child.stderr), child.ended, input()]);
    if ((end.type === "lost" || end.type === "closed") && !signal.aborted) throw new Error("Guest process disconnected.");
    return { stdout, stderr, exitCode: end.type === "exit" && !signal.aborted ? end.code : null, timedOut: signal.aborted };
  } catch (error) {
    if (!signal.aborted) throw error;
    return { stdout: "", stderr: "", timedOut: true, exitCode: null };
  } finally {
    signal.removeEventListener("abort", kill);
    await child?.close();
  }
}

async function readGuestFile(path: string): Promise<Buffer> {
  const signal = AbortSignal.timeout(10_000);
  // An initial check avoids opening a FIFO. Check the opened descriptor again in
  // case the path changed, and read that descriptor rather than reopening the path.
  const script = '[ -f "$1" ] && exec 3<"$1" && [ -f /proc/self/fd/3 ] && exec cat <&3';
  const child = await vm.spawn("sh", ["-c", script, "sh", path], { pty: false, signal });
  const stop = () => child.kill("SIGKILL");
  signal.addEventListener("abort", stop, { once: true });
  try {
    signal.throwIfAborted();
    await child.stderr.cancel();
    // Enforce the byte and time limits on this side of the VM boundary.
    const buffer = Buffer.allocUnsafe(guestFileLimit);
    let size = 0;
    await child.stdout.pipeTo(new WritableStream({
      write(chunk) {
        if (chunk.byteLength > guestFileLimit - size) throw new Error("The guest file exceeds 5 MiB.");
        buffer.set(chunk, size);
        size += chunk.byteLength;
      },
    }), { signal });
    const end = await child.ended;
    if (end.type !== "exit" || end.code !== 0) throw new Error("Could not read a regular guest file.");
    return buffer.subarray(0, size);
  } finally {
    signal.removeEventListener("abort", stop);
    await child.close();
  }
}

/**
 * Copies a regular guest file to a new host file, for files too large to pass through memory.
 * The size and time limits are enforced on this side of the VM boundary, and a copy that
 * fails leaves no host file behind.
 */
async function exportGuestFile(path: string, target: string, maxBytes: number, timeoutMs: number): Promise<{ bytes: number }> {
  const signal = AbortSignal.timeout(timeoutMs);
  // Same descriptor checks as readGuestFile: never a FIFO or a device, and the file that was checked is the one read.
  const script = '[ -f "$1" ] && exec 3<"$1" && [ -f /proc/self/fd/3 ] && exec cat <&3';
  const out = await open(target, "wx", 0o600);
  let child: Subprocess | undefined;
  const stop = () => child?.kill("SIGKILL");
  let bytes = 0;
  try {
    child = await vm.spawn("sh", ["-c", script, "sh", path], { pty: false, signal });
    signal.addEventListener("abort", stop, { once: true });
    signal.throwIfAborted();
    await child.stderr.cancel();
    await child.stdout.pipeTo(new WritableStream({
      async write(chunk) {
        if (chunk.byteLength > maxBytes - bytes) throw new ExportError("too_large");
        bytes += chunk.byteLength;
        await out.write(chunk);
      },
    }), { signal });
    const end = await child.ended;
    if (end.type !== "exit" || end.code !== 0) throw new ExportError("unreadable");
    await out.close();
    return { bytes };
  } catch (error) {
    await out.close().catch(() => {});
    await rm(target, { force: true });
    if (error instanceof ExportError) throw error;
    throw new ExportError(signal.aborted ? "timeout" : "unreadable");
  } finally {
    signal.removeEventListener("abort", stop);
    await child?.close();
  }
}

async function handle(request: Request & { id: number }) {
  switch (request.op) {
    case "boot": {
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
    case "stop": vm.write("poweroff\n"); return;
    case "exec": return run(request.command, request.options);
    case "read": return readGuestFile(request.path);
    case "export": return exportGuestFile(request.path, request.target, request.maxBytes, request.timeoutMs);
    case "write": {
      const value = await vm.exec("sh", ["-c", 'cat > "$1"', "sh", request.path], { input: request.content });
      if (value.exitCode !== 0) throw new Error("Could not write the guest file.");
      return;
    }
  }
}
// The parent can be suspended independently of its children. Let the guest
// exit before another host can reclaim its disk after a missed heartbeat. Deadlines are on the
// monotonic clock this process shares with the parent (see `monotonicMs`), so a wall-clock step
// between the parent's send and this process's receipt neither shortens nor stretches them.
let watchdog: NodeJS.Timeout | undefined;
let pendingExit: NodeJS.Immediate | undefined;
function armWatchdog(expiresAt: number) {
  clearTimeout(watchdog);
  clearImmediate(pendingExit);
  watchdog = setTimeout(() => {
    // Process a renewal already queued in IPC before acting on an overdue timer.
    pendingExit = setImmediate(() => process.exit(72));
  }, Math.max(1, expiresAt - monotonicMs()));
}
armWatchdog(Math.min(monotonicMs() + 25_000, Number(process.env.BOTYARD_WATCHDOG_EXPIRES_AT) || Infinity));
process.on("disconnect", () => process.exit(73));
// Whichever way this process exits (the watchdog, a lost parent), a file system tool it
// started goes with it rather than running on against the disk image. A SIGKILL from the
// parent cannot run this: the parent kills the whole process group then (see unkernel.ts).
process.on("exit", killTools);
process.on("message", async (message: (Request & { id: number }) | { op: "watchdog"; expiresAt: number }) => {
  if (message.op === "watchdog") {
    // An old renewal received after a blocking disk operation cannot extend the lease.
    if (message.expiresAt > monotonicMs()) armWatchdog(message.expiresAt);
    return;
  }
  try {
    const value = await handle(message);
    process.send?.({ id: message.id, value });
  } catch (error) {
    // Guest output, paths, environment and commands may contain secrets. A DiskError holds only sizes.
    const safe = error instanceof DiskError || error instanceof ExportError ? error.message : message.op === "read"
      ? "Could not read the file. Choose a regular guest file up to 5 MiB that can be read within 10 seconds."
      : "The computer could not complete the " + message.op + " operation.";
    process.send?.({ id: message.id, error: safe });
  }
});

// A protected launch reaches Node only after the native launcher enrolled and probed the guard.
if (process.env.BOTYARD_WORKER_DIRECTORY) process.send?.({ id: 0 });
