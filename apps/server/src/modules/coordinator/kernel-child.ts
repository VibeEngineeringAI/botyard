// One inline kernel per child. Synchronous disk copying here also pauses guest execution.
import { constants, copyFileSync, existsSync } from "node:fs";
import { open, rename, rm } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createKernel, fetchDistro, openDisk, type KernelHandle, type Subprocess } from "unkernel/node";
import type { ComputerSpec, ExecOptions, ExecResult } from "@botyard/core";
import { createNetPolicy, filteredBackend, type NetPolicySpec } from "./netfilter.ts";
import { outputLimit, truncated } from "./provider.ts";

export type Request =
  | { op: "boot"; spec: ComputerSpec; disk: string; net: NetPolicySpec }
  | { op: "exec"; command: string; options: ExecOptions }
  | { op: "read"; path: string }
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

async function handle(request: Request) {
  switch (request.op) {
    case "boot": {
      disk = request.disk;
      if (!existsSync(disk)) {
        const tmp = disk + ".new-" + process.pid;
        const file = await open(tmp, "wx", 0o600);
        try {
          try { await file.truncate(64 * 1024 ** 2); } finally { await file.close(); }
          await promisify(execFile)("mkfs.ext4", ["-q", "-L", "kwdata", tmp]);
          await rename(tmp, disk);
        } finally { await rm(tmp, { force: true }); }
      }
      const { distro, network, memoryMiB } = request.spec;
      vm = await createKernel({
        distro: distro === "none" ? undefined : await fetchDistro(distro),
        disks: [await openDisk(disk)], memoryMiB, net: network ? filteredBackend(createNetPolicy(request.net)) : undefined,
      });
      void vm.exited.then(exit => process.exit(exit.code));
      const mounts = await vm.exec("cat", ["/proc/mounts"]);
      if (!/^\S+ \/data ext4 rw[, ]/m.test(mounts.stdout)) throw new Error("The guest data disk did not mount.");
      return;
    }
    case "sync":
      // The kernel runs on this thread, so the synchronous copy right after the
      // flush is one point in the guest's time: a crash-consistent image.
      if (!await vm.sync()) throw new Error("The guest disk did not flush.");
      copyFileSync(disk, request.path, constants.COPYFILE_FICLONE);
      return;
    case "stop": vm.write("poweroff\n"); return;
    case "exec": return run(request.command, request.options);
    case "read": {
      const value = await vm.exec("cat", ["--", request.path], { encoding: "buffer" });
      if (value.exitCode !== 0) throw new Error("Could not read the guest file.");
      return value.stdout;
    }
    case "write": {
      const value = await vm.exec("sh", ["-c", 'cat > "$1"', "sh", request.path], { input: request.content });
      if (value.exitCode !== 0) throw new Error("Could not write the guest file.");
      return;
    }
  }
}
// The parent can be suspended independently of its children. Let the guest
// exit before another host can reclaim its disk after a missed heartbeat.
let watchdog = setTimeout(() => process.exit(1), 25_000);
process.on("disconnect", () => process.exit(1));
process.on("message", async (message: (Request & { id: number }) | { op: "watchdog"; remainingMs: number }) => {
  if (message.op === "watchdog") {
    clearTimeout(watchdog);
    watchdog = setTimeout(() => process.exit(1), message.remainingMs);
    return;
  }
  try {
    const value = await handle(message);
    process.send?.({ id: message.id, value });
  } catch {
    // Guest output, paths, environment and commands may contain secrets.
    process.send?.({ id: message.id, error: "The computer could not complete the " + message.op + " operation." });
  }
});
