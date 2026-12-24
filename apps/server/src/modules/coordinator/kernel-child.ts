// One inline kernel per child. Its main thread services host block I/O for every guest CPU.
import { createKernel, fetchDistro, PtyError, type KernelHandle, type Subprocess } from "unkernel/node";
import type { ComputerSpec, ExecOptions, ExecResult, SpawnProcessOptions } from "@botyard/core";
import { upgradeAlpineDisk } from "./chromium-upgrade.ts";
import { copyImageSync, DiskError, killTools, prepareDisk } from "./disk.ts";
import { createNetPolicy, filteredBackend, type NetPolicySpec } from "./netfilter.ts";
import { randomBytes } from "node:crypto";
import { open, rm } from "node:fs/promises";
import { ExportError, ImportError, SpawnError, guestFileLimit, monotonicMs, outputLimit, truncated } from "./provider.ts";
import { MAX_GUEST_STDIO_SESSIONS, STDIO_MAX_BUFFER_BYTES, STDIO_MAX_STDERR_BYTES } from "./stdio-pipe.ts";

export type ExecWireOptions = Omit<ExecOptions, "signal">;
export type SpawnWireOptions = Omit<SpawnProcessOptions, "signal">;

export type Request =
  | { op: "boot"; alpineImage?: string; spec: ComputerSpec; disk: string; net: NetPolicySpec; cpus: number; keepFreeBytes?: number; sentAt?: number }
  | { op: "exec"; command: string; options: ExecWireOptions }
  | { op: "read"; path: string }
  | { op: "export"; path: string; target: string; maxBytes: number; timeoutMs: number }
  | { op: "import"; source: string; path: string; timeoutMs: number }
  | { op: "write"; path: string; content: Uint8Array | string }
  | { op: "sync"; path: string }
  | { op: "stats" }
  | { op: "cdp.open"; userDataDir?: string }
  | { op: "cdp.write"; data: Uint8Array }
  | { op: "cdp.close" }
  | { op: "stdio.open"; streamId: number; command: string; args: string[]; options?: SpawnWireOptions }
  | { op: "stdio.write"; streamId: number; data: Uint8Array }
  | { op: "stdio.close"; streamId: number }
  | { op: "stop" };

export type ControlMessage =
  | { op: "watchdog"; expiresAt?: number; remainingMs?: number; sentAt?: number }
  | { op: "cancel"; id: number };

export interface Reply {
  id: number;
  value?: unknown;
  error?: string;
  spawnReason?: SpawnError["reason"];
  debugError?: string;
  phase?: "upgrading";
}

export type ChildEvent =
  | { event: "cdp"; data: Uint8Array }
  | { event: "cdp.closed"; reason: string }
  | { event: "stdio.data"; streamId: number; data: Uint8Array }
  | { event: "stdio.stderr"; streamId: number; data: Uint8Array }
  | { event: "stdio.closed"; streamId: number; reason: string };

const writeTimeoutMs = 15_000;
const readTimeoutMs = 10_000;
/** Bound individual CDP pipe writes below unkernel's 15s RPC VM-kill timeout so a hung Chromium closes cleanly instead of killing the VM. */
const cdpWriteTimeoutMs = 10_000;
/** Bound queued parent->child CDP bytes so a stalled guest cannot exhaust child memory. */
const cdpMaxWriteQueueBytes = 4 * 1024 * 1024;
/** Bound unacknowledged child->parent IPC sends so stdout pumping applies backpressure and keeps watchdog responsive. */
const cdpMaxPendingIpcSends = 32;

let vm: KernelHandle;
let disk: string;
const inflight = new Map<number, AbortController>();

interface CdpSessionState {
  child: Subprocess;
  writer: WritableStreamDefaultWriter<Uint8Array | string>;
  writeChain: Promise<void>;
  queuedWriteBytes: number;
  closed: boolean;
  wakePump?: () => void;
}
let cdpSession: CdpSessionState | undefined;

function sendChildEvent(msg: ChildEvent): Promise<void> {
  if (!process.connected || !process.send) return Promise.resolve();
  return new Promise((resolve) => {
    try {
      process.send!(msg, () => resolve());
    } catch {
      resolve();
    }
  });
}

async function closeCdp(reason = "closed"): Promise<void> {
  const active = cdpSession;
  if (!active) return;
  cdpSession = undefined;
  if (!active.closed) {
    active.closed = true;
    active.wakePump?.();
    active.wakePump = undefined;
    try { active.child.kill("SIGKILL"); } catch { /* ignore */ }
    try { await active.writer.close(); } catch { /* ignore */ }
    try { await active.child.close(); } catch { /* ignore */ }
    void sendChildEvent({ event: "cdp.closed", reason }).catch(() => {});
  }
}

/**
 * Cuts Chromium's background work, cross-origin renderer spawning, UDP/QUIC retries, and V8
 * double-JIT overhead under aarch64-in-WASM emulation while preserving guest WebAssembly and
 * per-conversation BrowserContext isolation.
 */
const CHROMIUM_LEAN_FLAGS = [
  "--disable-background-networking",
  "--disable-component-update",
  "--disable-sync",
  "--disable-default-apps",
  "--disable-extensions",
  "--metrics-recording-only",
  "--no-pings",
  "--disable-background-timer-throttling",
  "--disable-renderer-backgrounding",
  "--disable-site-isolation-trials",
  "--disable-features=SitePerProcess,IsolateOrigins,StrictOriginIsolation,PaintHolding,Translate,OptimizationHints,MediaRouter,CalculateNativeWinOcclusion,AudioServiceOutOfProcess",
  "--enable-features=NetworkServiceInProcess2",
  "--renderer-process-limit=1",
  "--disable-quic",
  "--disable-v8-idle-tasks",
  "--disable-smooth-scrolling",
  "--disk-cache-dir=/tmp/chromium-cache",
  '--js-flags="--no-sparkplug --no-maglev --no-turbofan"',
].join(" ");

/** Coalesce up to this many bytes of an incomplete CDP message before flushing to parent IPC. */
const cdpCoalesceMaxBytes = 256 * 1024;
/** Yield the stdout pump to service watchdog/IPC messages at most once per 16 chunks or 4 ms. */
const pumpYieldEveryChunks = 16;
const pumpYieldEveryMs = 4;

async function openCdp(userDataDir = "/tmp/botyard-chromium", cancelSignal?: AbortSignal): Promise<{ ok: true }> {
  if (cancelSignal?.aborted) throw abortError(cancelSignal);
  if (!userDataDir || userDataDir.includes("\0") || !userDataDir.startsWith("/")) {
    throw new Error("Invalid browser profile directory.");
  }
  await closeCdp("reopened");
  const commonFlags = `--remote-debugging-pipe --no-first-run --no-default-browser-check --disable-gpu --disable-dev-shm-usage --no-sandbox ${CHROMIUM_LEAN_FLAGS} --user-data-dir="$1"`;
  const script = [
    'mkdir -p -- "$1" /tmp/chromium-cache',
    `if command -v chromium-headless-shell >/dev/null 2>&1; then exec chromium-headless-shell ${commonFlags} 3<&0 4>&1 2>/dev/null; else exec chromium --headless=new ${commonFlags} 3<&0 4>&1 2>/dev/null; fi`,
  ].join(" && ");
  const child = await vm.spawn("sh", ["-c", script, "sh", userDataDir], { pty: false, signal: cancelSignal });
  // Cancel unused stderr so kwtty never buffers it.
  void child.stderr.cancel().catch(() => {});
  const writer = child.stdin.getWriter();
  const state: CdpSessionState = {
    child,
    writer,
    writeChain: Promise.resolve(),
    queuedWriteBytes: 0,
    closed: false,
  };
  cdpSession = state;

  // Pump raw stdout bytes straight to the parent (no JSON parsing or base64 decoding on this VM thread).
  // Coalesce multi-chunk frames up to NUL (or 256 KiB) and yield periodically instead of every chunk:
  // on a busy inline guest each setImmediate waits for a full guest CPU time slice (~20 ms).
  void (async () => {
    const reader = child.stdout.getReader();
    let pendingSends = 0;
    const waitPumpReady = () => new Promise<void>((resolve) => {
      state.wakePump = () => {
        state.wakePump = undefined;
        resolve();
      };
    });
    const yieldTick = () => new Promise<void>((resolve) => setImmediate(resolve));
    const emit = async (payload: Uint8Array) => {
      while (pendingSends >= cdpMaxPendingIpcSends && !state.closed) {
        await waitPumpReady();
      }
      if (state.closed) return;
      pendingSends++;
      void sendChildEvent({ event: "cdp", data: payload })
        .catch(() => {})
        .finally(() => {
          pendingSends = Math.max(0, pendingSends - 1);
          if (pendingSends < cdpMaxPendingIpcSends) state.wakePump?.();
        });
    };
    const buffered: Uint8Array[] = [];
    let bufferedBytes = 0;
    const flushBuffered = async () => {
      if (bufferedBytes === 0) return;
      const payload = buffered.length === 1 ? buffered[0]! : Buffer.concat(buffered, bufferedBytes);
      buffered.length = 0;
      bufferedBytes = 0;
      await emit(payload);
    };
    let chunksSinceYield = 0;
    let lastYieldAt = performance.now();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          await flushBuffered();
          break;
        }
        if (state.closed) break;
        if (!value || value.byteLength === 0) continue;
        buffered.push(value);
        bufferedBytes += value.byteLength;
        // Flush immediately whenever a CDP message boundary (NUL) arrives or the coalesce buffer fills.
        if (value.includes(0) || bufferedBytes >= cdpCoalesceMaxBytes) {
          await flushBuffered();
        }
        chunksSinceYield++;
        const now = performance.now();
        if (chunksSinceYield >= pumpYieldEveryChunks || now - lastYieldAt >= pumpYieldEveryMs) {
          chunksSinceYield = 0;
          lastYieldAt = now;
          await yieldTick();
        }
      }
    } catch {
      // Pipe closed or process died; ended handler emits cdp.closed.
    } finally {
      reader.releaseLock();
    }
  })();

  void child.ended.then((end) => {
    if (cdpSession === state) cdpSession = undefined;
    if (!state.closed) {
      state.closed = true;
      state.wakePump?.();
      state.wakePump = undefined;
      const reason = end.type === "exit" ? `exit:${end.code}` : end.type;
      void sendChildEvent({ event: "cdp.closed", reason }).catch(() => {});
    }
  }).catch(() => {
    if (cdpSession === state) cdpSession = undefined;
    if (!state.closed) {
      state.closed = true;
      state.wakePump?.();
      state.wakePump = undefined;
      void sendChildEvent({ event: "cdp.closed", reason: "error" }).catch(() => {});
    }
  });

  return { ok: true };
}

async function writeCdp(data: Uint8Array): Promise<void> {
  const active = cdpSession;
  if (!active || active.closed) throw new Error("Browser CDP pipe is not open.");
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (active.queuedWriteBytes + bytes.byteLength > cdpMaxWriteQueueBytes) {
    throw new Error("Browser CDP write queue limit exceeded.");
  }
  active.queuedWriteBytes += bytes.byteLength;
  const next = active.writeChain.then(async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (active.closed) throw new Error("Browser CDP pipe closed.");
      await Promise.race([
        active.writer.write(bytes),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            void closeCdp("write_timeout");
            reject(new Error("Browser CDP write timed out."));
          }, cdpWriteTimeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      active.queuedWriteBytes = Math.max(0, active.queuedWriteBytes - bytes.byteLength);
    }
  });
  active.writeChain = next.catch(() => {});
  await next;
}

interface StdioSessionState {
  streamId: number;
  child: Subprocess;
  writer: WritableStreamDefaultWriter<Uint8Array | string>;
  writeChain: Promise<void>;
  queuedWriteBytes: number;
  closed: boolean;
  wakePumps: Set<() => void>;
}
const stdioSessions = new Map<number, StdioSessionState>();
const openingStdioIds = new Set<number>();
const cancelledStdioIds = new Set<number>();
let pendingStdioOpens = 0;

function validateStdioSpawn(streamId: number, command: string, args: string[], options?: SpawnWireOptions): void {
  if (!Number.isSafeInteger(streamId) || streamId <= 0) throw new SpawnError("invalid");
  if (!command || command.includes("\0")) throw new SpawnError("invalid");
  if (!Array.isArray(args) || args.some((a) => typeof a !== "string" || a.includes("\0"))) throw new SpawnError("invalid");
  if (options?.cwd !== undefined && (!options.cwd || options.cwd.includes("\0"))) throw new SpawnError("invalid");
  if (options?.env !== undefined) {
    for (const [k, v] of Object.entries(options.env)) {
      if (!k || k.includes("\0") || k.includes("=") || typeof v !== "string" || v.includes("\0")) {
        throw new SpawnError("invalid");
      }
    }
  }
}

async function closeStdio(streamId: number, reason = "closed"): Promise<void> {
  if (openingStdioIds.has(streamId)) {
    cancelledStdioIds.add(streamId);
  }
  const active = stdioSessions.get(streamId);
  if (!active) return;
  stdioSessions.delete(streamId);
  if (!active.closed) {
    active.closed = true;
    for (const wake of active.wakePumps) wake();
    active.wakePumps.clear();
    // Kill and close the subprocess/vsock connection FIRST so a stalled stdin write unblocks immediately
    // instead of hanging writer.close() until the parent RPC timeout kills the whole VM.
    try { active.child.kill("SIGKILL"); } catch { /* ignore */ }
    try { await active.child.close(); } catch { /* ignore */ }
    try { await active.writer.abort().catch(() => {}); } catch { /* ignore */ }
    void sendChildEvent({ event: "stdio.closed", streamId, reason }).catch(() => {});
  }
}

async function closeAllStdio(reason = "closed"): Promise<void> {
  for (const id of openingStdioIds) cancelledStdioIds.add(id);
  const ids = [...stdioSessions.keys()];
  await Promise.allSettled(ids.map((streamId) => closeStdio(streamId, reason)));
}

async function openStdio(
  streamId: number,
  command: string,
  args: string[],
  options: SpawnWireOptions | undefined,
  cancelSignal?: AbortSignal,
): Promise<{ ok: true }> {
  if (cancelSignal?.aborted) throw abortError(cancelSignal);
  validateStdioSpawn(streamId, command, args, options);
  if (stdioSessions.has(streamId)) await closeStdio(streamId, "reopened");
  if (stdioSessions.size + pendingStdioOpens >= MAX_GUEST_STDIO_SESSIONS) throw new SpawnError("limit_exceeded");

  // Reserve capacity synchronously before awaiting vm.spawn so concurrent opens cannot bypass the cap.
  pendingStdioOpens++;
  openingStdioIds.add(streamId);
  cancelledStdioIds.delete(streamId);
  let child: Subprocess;
  try {
    try {
      child = await vm.spawn(command, args, {
        pty: false,
        cwd: options?.cwd,
        env: options?.env,
        signal: cancelSignal,
      });
    } catch (error) {
      if (cancelSignal?.aborted) throw abortError(cancelSignal);
      const guestCode = error instanceof PtyError ? error.guestCode : undefined;
      const code = guestCode ?? (error as { code?: string })?.code ?? "";
      const msg = error instanceof Error ? error.message : String(error);
      if (code === "ENOENT" || /no such file or directory|not found|enoent/i.test(msg)) {
        throw new SpawnError("not_found");
      }
      if (code === "EACCES" || /permission denied|eacces/i.test(msg)) {
        throw new SpawnError("permission_denied");
      }
      throw error;
    }

    // If cancelled or closed while vm.spawn was in flight, kill immediately so no orphan survives.
    if (cancelSignal?.aborted || cancelledStdioIds.has(streamId)) {
      try { child.kill("SIGKILL"); } catch { /* ignore */ }
      try { await child.close(); } catch { /* ignore */ }
      throw cancelSignal?.aborted ? abortError(cancelSignal) : new Error("The operation was aborted.");
    }

    const writer = child.stdin.getWriter();
    const state: StdioSessionState = {
      streamId,
      child,
      writer,
      writeChain: Promise.resolve(),
      queuedWriteBytes: 0,
      closed: false,
      wakePumps: new Set(),
    };
    stdioSessions.set(streamId, state);

    let pendingSends = 0;
    const waitPumpReady = () => new Promise<void>((resolve) => {
      const wake = () => {
        state.wakePumps.delete(wake);
        resolve();
      };
      state.wakePumps.add(wake);
    });
    const notifyPumpReady = () => {
      for (const wake of [...state.wakePumps]) wake();
    };
    const yieldTick = () => new Promise<void>((resolve) => setImmediate(resolve));

    const pumpStream = async (
      stream: ReadableStream<Uint8Array>,
      eventName: "stdio.data" | "stdio.stderr",
      byteLimit?: number,
    ) => {
      const reader = stream.getReader();
      let forwardedBytes = 0;
      let chunksSinceYield = 0;
      let lastYieldAt = performance.now();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done || state.closed) break;
          if (!value || value.byteLength === 0) continue;
          // Always keep draining stderr even after hitting byteLimit so kwtty never blocks stdout.
          let chunk: Uint8Array | undefined = value;
          if (byteLimit !== undefined) {
            const remaining = byteLimit - forwardedBytes;
            if (remaining <= 0) {
              chunk = undefined;
            } else {
              chunk = value.byteLength > remaining ? value.subarray(0, remaining) : value;
              forwardedBytes += chunk.byteLength;
            }
          }
          if (chunk) {
            while (pendingSends >= cdpMaxPendingIpcSends && !state.closed) {
              await waitPumpReady();
            }
            if (state.closed) break;
            pendingSends++;
            void sendChildEvent({ event: eventName, streamId, data: chunk })
              .catch(() => {})
              .finally(() => {
                pendingSends = Math.max(0, pendingSends - 1);
                if (pendingSends < cdpMaxPendingIpcSends) notifyPumpReady();
              });
          }
          chunksSinceYield++;
          const now = performance.now();
          if (chunksSinceYield >= pumpYieldEveryChunks || now - lastYieldAt >= pumpYieldEveryMs) {
            chunksSinceYield = 0;
            lastYieldAt = now;
            await yieldTick();
          }
        }
      } catch {
        // Pipe closed or process died; ended handler emits stdio.closed.
      } finally {
        reader.releaseLock();
      }
    };

    const stdoutDone = pumpStream(child.stdout, "stdio.data");
    const stderrDone = pumpStream(child.stderr, "stdio.stderr", STDIO_MAX_STDERR_BYTES);

    void child.ended.then(async (end) => {
      // Wait for stdout/stderr pumps to drain final bytes before marking closed & emitting stdio.closed.
      await Promise.allSettled([stdoutDone, stderrDone]);
      if (stdioSessions.get(streamId) === state) stdioSessions.delete(streamId);
      if (!state.closed) {
        state.closed = true;
        notifyPumpReady();
        const reason = end.type === "exit" ? `exit:${end.code}` : end.type;
        void sendChildEvent({ event: "stdio.closed", streamId, reason }).catch(() => {});
      }
    }).catch(async () => {
      await Promise.allSettled([stdoutDone, stderrDone]);
      if (stdioSessions.get(streamId) === state) stdioSessions.delete(streamId);
      if (!state.closed) {
        state.closed = true;
        notifyPumpReady();
        void sendChildEvent({ event: "stdio.closed", streamId, reason: "error" }).catch(() => {});
      }
    });

    return { ok: true };
  } finally {
    pendingStdioOpens = Math.max(0, pendingStdioOpens - 1);
    openingStdioIds.delete(streamId);
    cancelledStdioIds.delete(streamId);
  }
}

async function writeStdio(streamId: number, data: Uint8Array): Promise<void> {
  const active = stdioSessions.get(streamId);
  if (!active || active.closed) throw new Error("Guest stdio pipe is not open.");
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (active.queuedWriteBytes + bytes.byteLength > STDIO_MAX_BUFFER_BYTES) {
    throw new Error("Guest stdio write queue limit exceeded.");
  }
  active.queuedWriteBytes += bytes.byteLength;
  const next = active.writeChain.then(async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (active.closed) throw new Error("Guest stdio pipe closed.");
      await Promise.race([
        active.writer.write(bytes),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            void closeStdio(streamId, "write_timeout");
            reject(new Error("Guest stdio write timed out."));
          }, cdpWriteTimeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      active.queuedWriteBytes = Math.max(0, active.queuedWriteBytes - bytes.byteLength);
    }
  });
  active.writeChain = next.catch(() => {});
  await next;
}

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

/**
 * Copies a regular guest file to a new host file, for files too large to pass through memory.
 * The size and time limits are enforced on this side of the VM boundary, and a copy that
 * fails leaves no host file behind.
 */
async function exportGuestFile(path: string, target: string, maxBytes: number, timeoutMs: number, cancelSignal?: AbortSignal): Promise<{ bytes: number }> {
  if (cancelSignal?.aborted) throw abortError(cancelSignal);
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = cancelSignal ? AbortSignal.any([timeoutSignal, cancelSignal]) : timeoutSignal;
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
    if (cancelSignal?.aborted) throw abortError(cancelSignal);
    if (end.type !== "exit" || end.code !== 0) throw new ExportError("unreadable");
    await out.close();
    return { bytes };
  } catch (error) {
    await out.close().catch(() => {});
    await rm(target, { force: true });
    if (cancelSignal?.aborted) throw abortError(cancelSignal);
    if (error instanceof ExportError) throw error;
    throw new ExportError(timeoutSignal.aborted ? "timeout" : "unreadable");
  } finally {
    signal.removeEventListener("abort", stop);
    await child?.close();
  }
}

/**
 * The guest side of `importGuestFile`. $1 is the target, $2 a random suffix. The bytes go to a new
 * hidden file beside the target (noclobber: never an existing file, and the opened descriptor must be
 * a regular file), which is then hard-linked to the target: a link never replaces a file, so the
 * target appears complete or not at all. Exit 4: the target exists; any other failure is 3 or 5.
 */
const importScript = [
  'set -C',
  't="$1"; d="$(dirname -- "$t")"; p="$d/.botyard-load-$2"',
  'mkdir -p -- "$d" || exit 3',
  'if [ -e "$t" ] || [ -L "$t" ]; then exit 4; fi',
  'exec 3>"$p" || exit 3',
  '[ -f /proc/self/fd/3 ] || { rm -f -- "$p"; exit 3; }',
  'cat >&3 || { rm -f -- "$p"; exit 5; }',
  'exec 3>&-',
  'ln -- "$p" "$t" 2>/dev/null; s=$?',
  'rm -f -- "$p"',
  'if [ $s -ne 0 ]; then if [ -e "$t" ] || [ -L "$t" ]; then exit 4; fi; exit 3; fi',
].join("\n");

/**
 * Copies the host file `source` into a new guest file, for files too large to pass through memory:
 * the reverse of exportGuestFile. Nothing is left at `path` when it fails.
 */
async function importGuestFile(source: string, path: string, timeoutMs: number, cancelSignal?: AbortSignal): Promise<{ bytes: number }> {
  if (cancelSignal?.aborted) throw abortError(cancelSignal);
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = cancelSignal ? AbortSignal.any([timeoutSignal, cancelSignal]) : timeoutSignal;
  const suffix = randomBytes(8).toString("hex");
  const input = await open(source, "r");
  let child: Subprocess | undefined;
  const stop = () => child?.kill("SIGKILL");
  let bytes = 0;
  try {
    child = await vm.spawn("sh", ["-c", importScript, "sh", path, suffix], { pty: false, signal });
    signal.addEventListener("abort", stop, { once: true });
    signal.throwIfAborted();
    await Promise.all([child.stdout.cancel(), child.stderr.cancel()]);
    const writer = child.stdin.getWriter();
    const send = async () => {
      try {
        for await (const chunk of input.createReadStream({ autoClose: false, highWaterMark: 1024 * 1024 })) {
          signal.throwIfAborted();
          await writer.write(chunk as Buffer);
          bytes += (chunk as Buffer).byteLength;
        }
        await writer.close();
      } catch (error) {
        // The guest script stopped reading: its exit code says why.
        if ((error as { code?: string }).code !== "EPIPE" && !signal.aborted) throw error;
      }
    };
    const [end] = await Promise.all([child.ended, send()]);
    if (cancelSignal?.aborted) throw abortError(cancelSignal);
    if (timeoutSignal.aborted) throw new ImportError("timeout");
    if (end.type !== "exit" || end.code !== 0) throw new ImportError(end.type === "exit" && end.code === 4 ? "exists" : "unwritable");
    return { bytes };
  } catch (error) {
    // A copy cut short (killed, timed out, or the host file unreadable) can leave the hidden file; never the
    // target. The script must be gone before that file is removed: still running, it could open it again or
    // link it once its input ends.
    if (child) {
      stop();
      await Promise.race([child.ended.catch(() => {}), new Promise((resolve) => setTimeout(resolve, 10_000).unref())]);
      await removePartial(path, suffix);
    }
    if (cancelSignal?.aborted) throw abortError(cancelSignal);
    if (error instanceof ImportError) throw error;
    throw new ImportError(timeoutSignal.aborted ? "timeout" : "unwritable");
  } finally {
    signal.removeEventListener("abort", stop);
    await input.close().catch(() => {});
    await child?.close();
  }
}

async function removePartial(path: string, suffix: string): Promise<void> {
  try {
    const cleanup = await vm.spawn("sh", ["-c", 'rm -f -- "$(dirname -- "$1")/.botyard-load-$2"', "sh", path, suffix], { pty: false, signal: AbortSignal.timeout(10_000) });
    try {
      await Promise.all([cleanup.stdin.close(), cleanup.stdout.cancel(), cleanup.stderr.cancel()]);
      await cleanup.ended;
    } finally {
      await cleanup.close();
    }
  } catch {
    // The guest may be gone; its disk then keeps a hidden partial file the user can delete.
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
          // unkernel turns this off by default for speed; the guest's browser opens untrusted pages.
          aslr: true,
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
    case "cdp.open":
      return openCdp(request.userDataDir, cancelSignal);
    case "cdp.write":
      return writeCdp(request.data);
    case "cdp.close":
      return closeCdp("requested");
    case "stdio.open":
      return openStdio(request.streamId, request.command, request.args, request.options, cancelSignal);
    case "stdio.write":
      return writeStdio(request.streamId, request.data);
    case "stdio.close":
      return closeStdio(request.streamId, "requested");
    case "stop":
      await closeCdp("stopping");
      await closeAllStdio("stopping");
      vm.write("poweroff\n");
      return;
    case "exec": return run(request.command, request.options, cancelSignal);
    case "read": return readGuestFile(request.path, cancelSignal);
    case "export": return exportGuestFile(request.path, request.target, request.maxBytes, request.timeoutMs, cancelSignal);
    case "import": return importGuestFile(request.source, request.path, request.timeoutMs, cancelSignal);
    case "write": return writeGuestFile(request.path, request.content, cancelSignal);
  }
}

// The parent can be suspended independently of its children. Let the guest
// exit before another host can reclaim its disk after a missed heartbeat. Deadlines are on the
// monotonic clock this process shares with the parent (see `monotonicMs`), so a wall-clock step
// between the parent's send and this process's receipt neither shortens nor stretches them.
let watchdog: NodeJS.Timeout | undefined;
let pendingExit: NodeJS.Immediate | undefined;
let minClockOffset = Number.POSITIVE_INFINITY;
let lastWatchdogSentAt = Number.NEGATIVE_INFINITY;

function calibrateClockOffset(sentAt: number) {
  const offset = performance.now() - sentAt;
  if (offset < minClockOffset) minClockOffset = offset;
}

function armWatchdog(expiresAt: number) {
  clearTimeout(watchdog);
  clearImmediate(pendingExit);
  watchdog = setTimeout(() => {
    // Process a renewal already queued in IPC before acting on an overdue timer.
    pendingExit = setImmediate(() => process.exit(72));
  }, Math.max(1, expiresAt - monotonicMs()));
}

function renewWatchdogRelative(remainingMs: number, sentAt?: number) {
  if (sentAt !== undefined) {
    if (sentAt < lastWatchdogSentAt) return;
    lastWatchdogSentAt = sentAt;
    calibrateClockOffset(sentAt);
    const queueDelay = Math.max(0, (performance.now() - sentAt) - minClockOffset);
    const effectiveRemaining = remainingMs - queueDelay;
    if (effectiveRemaining > 0) armWatchdog(monotonicMs() + effectiveRemaining);
    return;
  }
  if (remainingMs > 0) armWatchdog(monotonicMs() + remainingMs);
}

const leftAtFork = process.env.BOTYARD_WATCHDOG_REMAINING_MS ? Number(process.env.BOTYARD_WATCHDOG_REMAINING_MS) : NaN;
const envDeadline = Number(process.env.BOTYARD_WATCHDOG_EXPIRES_AT)
  || (Number.isFinite(leftAtFork) ? monotonicMs() + Math.max(0, leftAtFork - performance.now()) : Infinity);
armWatchdog(Math.min(monotonicMs() + 25_000, envDeadline));
process.on("disconnect", () => process.exit(73));
// Whichever way this process exits (the watchdog, a lost parent), a file system tool it
// started goes with it rather than running on against the disk image. A SIGKILL from the
// parent cannot run this: the parent kills the whole process group then (see unkernel.ts).
process.on("exit", killTools);
process.on("message", async (message: (Request & { id: number }) | ControlMessage) => {
  if (message.op === "watchdog") {
    if (message.expiresAt !== undefined) {
      // An old renewal received after a blocking disk operation cannot extend the lease.
      if (message.expiresAt > monotonicMs()) armWatchdog(message.expiresAt);
    } else if (message.remainingMs !== undefined) {
      renewWatchdogRelative(message.remainingMs, message.sentAt);
    }
    return;
  }
  if (message.op === "cancel") {
    inflight.get(message.id)?.abort(new Error("The operation was aborted."));
    return;
  }
  const cancellable = message.op === "exec" || message.op === "read" || message.op === "write" || message.op === "export" || message.op === "import" || message.op === "cdp.open" || message.op === "stdio.open";
  const controller = cancellable ? new AbortController() : undefined;
  if (controller) inflight.set(message.id, controller);
  try {
    const value = await handle(message, controller?.signal);
    process.send?.({ id: message.id, value } satisfies Reply);
  } catch (error) {
    // Guest output, paths, environment and commands may contain secrets. DiskError, ExportError, ImportError and SpawnError hold only safe messages.
    const safe = error instanceof DiskError || error instanceof ExportError || error instanceof ImportError || error instanceof SpawnError ? error.message
      : message.op === "read"
        ? "Could not read the file. Choose a regular guest file up to 5 MiB that can be read within 10 seconds."
        : message.op === "write"
          ? "Could not write the file. Choose a regular guest file path that can be written within 15 seconds."
          : "The computer could not complete the " + message.op + " operation.";
    const debugError = error instanceof Error ? (error.stack ?? error.message) : String(error);
    process.send?.({
      id: message.id,
      error: safe,
      ...(error instanceof SpawnError ? { spawnReason: error.reason } : {}),
      debugError,
    } satisfies Reply);
  } finally {
    if (controller) inflight.delete(message.id);
  }
});

// A protected launch reaches Node only after the native launcher enrolled and probed the guard.
if (process.env.BOTYARD_WORKER_DIRECTORY) process.send?.({ id: 0 } satisfies Reply);
