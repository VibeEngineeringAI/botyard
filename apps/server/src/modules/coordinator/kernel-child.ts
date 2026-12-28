// One inline kernel per child. Its main thread services host block I/O for every guest CPU.
import { terminalCommand, type TerminalOptions } from "./terminal.ts";
import { createKernel, fetchDistro, PtyError, type KernelHandle, type Subprocess, type Pty } from "unkernel/node";
import type { ComputerSpec, ExecOptions, ExecResult } from "@botyard/core";
import { upgradeAlpineDisk } from "./chromium-upgrade.ts";
import { copyImageSync, DiskError, killTools, prepareDisk } from "./disk.ts";
import { createNetPolicy, filteredBackend, type NetPolicySpec } from "./netfilter.ts";
import { randomBytes } from "node:crypto";
import { open, rm } from "node:fs/promises";
import {
  ExportError,
  ImportError,
  MAX_GUEST_STDIO_SESSIONS,
  STDIO_MAX_BUFFER_BYTES,
  STDIO_MAX_STDERR_BYTES,
  SpawnError,
  guestFileLimit,
  monotonicMs,
  outputLimit,
  truncated,
} from "./guest-values.ts";
import { trackerHostResolverRules } from "./tracker-hosts.ts";

export type ExecWireOptions = Omit<ExecOptions, "signal">;
export type SpawnWireOptions = Omit<TerminalOptions, "signal">;

export interface RestoreWireOptions {
  path?: string;
  token?: string;
  diskUid: string;
  diskGen: number;
  restoredDiskStamp?: string;
  cdpSessionId?: string;
  cdpUserDataDir?: string;
}

export type Request =
  | { op: "boot"; alpineImage?: string; spec: ComputerSpec; disk: string; net: NetPolicySpec; cpus: number; memorySaves?: boolean; keepFreeBytes?: number; sentAt?: number; restore?: RestoreWireOptions }
  | { op: "exec"; command: string; options: ExecWireOptions }
  | { op: "read"; path: string }
  | { op: "export"; path: string; target: string; maxBytes: number; timeoutMs: number }
  | { op: "import"; source: string; path: string; timeoutMs: number }
  | { op: "write"; path: string; content: Uint8Array | string }
  | { op: "sync"; path: string }
  | { op: "saveMemory"; target: string }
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
  importReason?: ImportError["reason"];
  exportReason?: ExportError["reason"];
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
let memorySavesEnabled = true;
let exitingForSave = false;
const inflight = new Map<number, AbortController>();

const cdpSessionIdPattern = /^cdp-[0-9a-f]{24}$/;
const cdpSessionDir = (sessionId: string) => `/tmp/botyard-${sessionId}`;
const cdpResyncProbeId1 = 2_000_000_001;
const cdpResyncProbeId2 = 2_000_000_002;
const cdpResyncTimeoutMs = 5_000;
const cdpResyncMaxBytes = 8 * 1024 * 1024;
const kernelStopTimeoutMs = Math.max(100, Number(process.env.BOTYARD_KERNEL_STOP_TIMEOUT_MS) || 10_000);

class KernelStopError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "KernelStopError";
  }
}

async function stopKernelAndWait(kernel: KernelHandle, timeoutMs = kernelStopTimeoutMs): Promise<void> {
  let stopPromise: Promise<unknown>;
  try {
    if (typeof kernel.stop !== "function") {
      throw new Error("Kernel handle does not support stop().");
    }
    stopPromise = Promise.resolve(kernel.stop());
  } catch (cause) {
    throw new KernelStopError("A previous VM kernel could not be stopped safely.", { cause });
  }
  const settled = Promise.all([stopPromise, kernel.exited]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      settled,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new KernelStopError("A previous VM kernel did not exit in time."));
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } catch (error) {
    if (error instanceof KernelStopError) throw error;
    throw new KernelStopError("A previous VM kernel failed while stopping.", { cause: error });
  } finally {
    if (timer) clearTimeout(timer);
  }
}

interface CdpSessionState {
  sessionId?: string;
  sessionDir?: string;
  userDataDir: string;
  claimed: boolean;
  ended: Promise<{ type: string; code?: number }>;
  write: (data: Uint8Array) => Promise<void>;
  closeStdin: () => Promise<void>;
  killBridge: (signal?: "SIGTERM" | "SIGKILL") => void;
  closeBridge: () => Promise<void>;
  writeChain: Promise<void>;
  queuedWriteBytes: number;
  closed: boolean;
  wakePump?: () => void;
}
let cdpSession: CdpSessionState | undefined;
/** Detached guest Chromium session awaiting lazy reattach after a VM memory resume or failed save. */
let resumedCdp: { sessionId: string; userDataDir: string } | undefined;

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

async function killGuestCdpSession(sessionDir: string): Promise<void> {
  if (!vm) return;
  const script = [
    'dir="$1"',
    '[ -d "$dir" ] || exit 0',
    'if [ -r "$dir/holder.pid" ]; then hpid=$(cat "$dir/holder.pid" 2>/dev/null); case "$hpid" in ""|*[!0-9]*) ;; *) kill -9 -"$hpid" 2>/dev/null || true; kill -9 "$hpid" 2>/dev/null || true ;; esac; fi',
    'if [ -r "$dir/pid" ]; then cpid=$(cat "$dir/pid" 2>/dev/null); case "$cpid" in ""|*[!0-9]*) ;; *) kill -9 "$cpid" 2>/dev/null || true ;; esac; fi',
    'if [ -r "$dir/bridge.pids" ]; then for p in $(cat "$dir/bridge.pids" 2>/dev/null); do case "$p" in ""|*[!0-9]*) ;; *) kill -9 "$p" 2>/dev/null || true ;; esac; done; fi',
    'rm -rf -- "$dir"',
  ].join("\n");
  try {
    await vm.exec("sh", ["-c", script, "sh", sessionDir], { timeout: 3_000 });
  } catch {
    // Best-effort cleanup; the guest may already be shutting down.
  }
}

async function isGuestCdpAlive(sessionDir: string): Promise<boolean> {
  if (!vm) return false;
  const script = [
    'dir="$1"',
    '[ -p "$dir/in" ] && [ -p "$dir/out" ] && [ -r "$dir/pid" ] || exit 1',
    'cpid=$(cat "$dir/pid" 2>/dev/null)',
    'case "$cpid" in ""|*[!0-9]*) exit 1 ;; esac',
    'kill -0 "$cpid" 2>/dev/null',
  ].join("\n");
  try {
    const check = await vm.exec("sh", ["-c", script, "sh", sessionDir], { timeout: 2_000 });
    return check.exitCode === 0;
  } catch {
    return false;
  }
}

async function closeCdp(reason = "closed"): Promise<void> {
  const unclaimed = resumedCdp;
  resumedCdp = undefined;
  const active = cdpSession;
  cdpSession = undefined;
  if (active && !active.closed) {
    active.closed = true;
    active.wakePump?.();
    active.wakePump = undefined;
    try { active.killBridge("SIGKILL"); } catch { /* ignore */ }
    try { await active.closeBridge(); } catch { /* ignore */ }
    if (active.sessionDir) {
      await killGuestCdpSession(active.sessionDir);
    }
    if (active.claimed) {
      void sendChildEvent({ event: "cdp.closed", reason }).catch(() => {});
    }
  }
  if (unclaimed) {
    await killGuestCdpSession(cdpSessionDir(unclaimed.sessionId));
  }
}

/**
 * Detaches the host-side pipe bridge before VM memory save while keeping the guest Chromium
 * process and its FIFO holder alive in guest RAM so a resumed VM can reattach over pipes.
 */
async function detachCdpBridgeForSave(): Promise<{ cdpSessionId: string; cdpUserDataDir: string } | undefined> {
  const active = cdpSession;
  if (active && !active.closed && active.sessionId && active.sessionDir) {
    cdpSession = undefined;
    active.closed = true;
    active.wakePump?.();
    active.wakePump = undefined;
    // Let any in-flight host->guest CDP write flush before closing the bridge stdin.
    await Promise.race([
      active.writeChain.catch(() => {}),
      new Promise<void>((resolve) => setTimeout(resolve, 2_000).unref()),
    ]);
    try { await active.closeStdin(); } catch { /* ignore */ }
    try { active.killBridge("SIGTERM"); } catch { /* ignore */ }
    await Promise.race([
      active.ended.catch(() => {}),
      new Promise<void>((resolve) => setTimeout(resolve, 2_000).unref()),
    ]);
    try { await active.closeBridge(); } catch { /* ignore */ }
    resumedCdp = { sessionId: active.sessionId, userDataDir: active.userDataDir };
    return { cdpSessionId: active.sessionId, cdpUserDataDir: active.userDataDir };
  }
  if (resumedCdp) {
    if (await isGuestCdpAlive(cdpSessionDir(resumedCdp.sessionId))) {
      return { cdpSessionId: resumedCdp.sessionId, cdpUserDataDir: resumedCdp.userDataDir };
    }
    resumedCdp = undefined;
  }
  return undefined;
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
  // Trackers fail DNS inside Chromium, so blocking them needs no CDP Network events.
  `--host-resolver-rules="${trackerHostResolverRules}"`,
].join(" ");

/** Coalesce up to this many bytes of an incomplete CDP message before flushing to parent IPC. */
const cdpCoalesceMaxBytes = 256 * 1024;
/** Yield the stdout pump to service watchdog/IPC messages at most once per 16 chunks or 4 ms. */
const pumpYieldEveryChunks = 16;
const pumpYieldEveryMs = 4;

function startCdpPump(
  state: CdpSessionState,
  stream: ReadableStream<Uint8Array>,
  initialChunk?: Uint8Array,
): void {
  // Pump raw stdout bytes straight to the parent (no JSON parsing or base64 decoding on this VM thread).
  // Coalesce multi-chunk frames up to NUL (or 256 KiB) and yield periodically instead of every chunk:
  // on a busy inline guest each setImmediate waits for a full guest CPU time slice (~20 ms).
  void (async () => {
    const reader = stream.getReader();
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
    const handleValue = async (value: Uint8Array) => {
      buffered.push(value);
      bufferedBytes += value.byteLength;
      // Flush immediately whenever a CDP message boundary (NUL) arrives or the coalesce buffer fills.
      if (value.includes(0) || bufferedBytes >= cdpCoalesceMaxBytes) {
        await flushBuffered();
      }
    };
    try {
      if (initialChunk && initialChunk.byteLength > 0 && !state.closed) {
        await handleValue(initialChunk);
      }
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          await flushBuffered();
          break;
        }
        if (state.closed) break;
        if (!value || value.byteLength === 0) continue;
        await handleValue(value);
        chunksSinceYield++;
        if (chunksSinceYield >= pumpYieldEveryChunks || performance.now() - lastYieldAt >= pumpYieldEveryMs) {
          chunksSinceYield = 0;
          await yieldTick();
          // Measured after the yield: on a busy guest the yield itself takes a time slice (~20 ms).
          lastYieldAt = performance.now();
        }
      }
    } catch {
      // Pipe closed or process died; ended handler emits cdp.closed.
    } finally {
      reader.releaseLock();
    }
  })();
}

/**
 * Resynchronizes a reattached NUL-delimited CDP pipe stream after VM resume so no partial or
 * pre-resume message is ever delivered to BrowserDriver. Sends a high-id Browser.getVersion probe
 * and discards all bytes up to and including the matching probe reply's NUL delimiter.
 */
async function resyncFifoCdp(
  stream: ReadableStream<Uint8Array>,
  writer: WritableStreamDefaultWriter<Uint8Array | string>,
  cancelSignal?: AbortSignal,
): Promise<Uint8Array | undefined> {
  const timeoutSignal = AbortSignal.timeout(cdpResyncTimeoutMs);
  const signal = cancelSignal ? AbortSignal.any([timeoutSignal, cancelSignal]) : timeoutSignal;
  const reader = stream.getReader();
  const encoder = new TextEncoder();
  const onAbort = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", onAbort, { once: true });

  const sendProbe = async (id: number) => {
    await writer.write(encoder.encode(JSON.stringify({ id, method: "Browser.getVersion" }) + "\0"));
  };

  try {
    if (signal.aborted) throw cancelSignal?.aborted ? abortError(cancelSignal) : new Error("CDP stream resync timed out.");
    let targetId = cdpResyncProbeId1;
    await sendProbe(targetId);

    let discardedBytes = 0;
    let frameChunks: Buffer[] = [];
    let frameBytes = 0;

    for (;;) {
      if (signal.aborted) throw cancelSignal?.aborted ? abortError(cancelSignal) : new Error("CDP stream resync timed out.");
      const { done, value } = await reader.read();
      if (done) throw new Error("Resumed browser closed during CDP stream resync.");
      if (!value || value.byteLength === 0) continue;

      let start = 0;
      while (start < value.byteLength) {
        const nul = value.indexOf(0, start);
        if (nul === -1) {
          const piece = Buffer.from(value.buffer, value.byteOffset + start, value.byteLength - start);
          discardedBytes += piece.byteLength;
          if (discardedBytes > cdpResyncMaxBytes) {
            throw new Error("Resumed browser CDP stream resync exceeded buffer limit.");
          }
          frameChunks.push(piece);
          frameBytes += piece.byteLength;
          break;
        }
        const piece = Buffer.from(value.buffer, value.byteOffset + start, nul - start);
        discardedBytes += piece.byteLength + 1;
        if (discardedBytes > cdpResyncMaxBytes) {
          throw new Error("Resumed browser CDP stream resync exceeded buffer limit.");
        }
        let frameBuf: Buffer;
        if (frameChunks.length === 0) {
          frameBuf = piece;
        } else {
          if (piece.byteLength > 0) {
            frameChunks.push(piece);
            frameBytes += piece.byteLength;
          }
          frameBuf = Buffer.concat(frameChunks, frameBytes);
          frameChunks = [];
          frameBytes = 0;
        }
        start = nul + 1;

        if (frameBuf.byteLength === 0) continue;
        const text = frameBuf.toString("utf8");
        let parsed: { id?: unknown } | undefined;
        try {
          parsed = JSON.parse(text) as { id?: unknown };
        } catch {
          // If an unterminated partial fragment was concatenated ahead of probe 1's reply,
          // send probe 2 now so the next frame starts cleanly after probe 1's NUL.
          if (targetId === cdpResyncProbeId1 && text.includes(String(cdpResyncProbeId1))) {
            targetId = cdpResyncProbeId2;
            await sendProbe(targetId);
          }
          continue;
        }
        if (parsed && typeof parsed === "object" && parsed.id === targetId) {
          return start < value.byteLength ? value.subarray(start) : undefined;
        }
      }
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
}

function registerCdpEnded(state: CdpSessionState, ended: Promise<{ type: string; code?: number }>): void {
  void ended.then((end) => {
    if (cdpSession === state) cdpSession = undefined;
    if (!state.closed) {
      state.closed = true;
      state.wakePump?.();
      state.wakePump = undefined;
      if (state.claimed) {
        const reason = end.type === "exit" ? `exit:${end.code}` : end.type;
        void sendChildEvent({ event: "cdp.closed", reason }).catch(() => {});
      }
    }
  }).catch(() => {
    if (cdpSession === state) cdpSession = undefined;
    if (!state.closed) {
      state.closed = true;
      state.wakePump?.();
      state.wakePump = undefined;
      if (state.claimed) {
        void sendChildEvent({ event: "cdp.closed", reason: "error" }).catch(() => {});
      }
    }
  });
}

function makePipeCdpState(
  child: Subprocess,
  userDataDir: string,
  meta?: { sessionId: string; sessionDir: string },
): { state: CdpSessionState; writer: WritableStreamDefaultWriter<Uint8Array | string> } {
  const writer = child.stdin.getWriter();
  const state: CdpSessionState = {
    ...(meta ? { sessionId: meta.sessionId, sessionDir: meta.sessionDir } : {}),
    userDataDir,
    claimed: true,
    ended: child.ended,
    write: (bytes) => writer.write(bytes),
    closeStdin: async () => {
      try { await writer.close(); } catch { /* ignore */ }
    },
    killBridge: (sig = "SIGKILL") => child.kill(sig),
    closeBridge: async () => {
      try { await writer.abort().catch(() => {}); } catch { /* ignore */ }
      await child.close();
    },
    writeChain: Promise.resolve(),
    queuedWriteBytes: 0,
    closed: false,
  };
  return { state, writer };
}

async function attachFifoCdp(
  sessionId: string,
  userDataDir: string,
  cancelSignal?: AbortSignal,
): Promise<{ ok: true; reused: true } | undefined> {
  if (!cdpSessionIdPattern.test(sessionId)) return undefined;
  const sessionDir = cdpSessionDir(sessionId);
  const attachScript = [
    'dir="$1"',
    '[ -p "$dir/in" ] && [ -p "$dir/out" ] && [ -r "$dir/pid" ] || exit 1',
    'cpid=$(cat "$dir/pid" 2>/dev/null)',
    'case "$cpid" in ""|*[!0-9]*) exit 1 ;; esac',
    'kill -0 "$cpid" 2>/dev/null || exit 1',
    'if [ -r "$dir/bridge.pids" ]; then for p in $(cat "$dir/bridge.pids" 2>/dev/null); do case "$p" in ""|*[!0-9]*) ;; *) kill -9 "$p" 2>/dev/null || true ;; esac; done; rm -f -- "$dir/bridge.pids"; fi',
    'exec 6<&0',
    'cat < "$dir/out" 6<&- &',
    'r=$!',
    'cat <&6 > "$dir/in" &',
    'w=$!',
    'exec 6<&-',
    'printf "%s %s %s\\n" "$$" "$r" "$w" > "$dir/bridge.pids"',
    'trap \'kill -9 "$r" "$w" 2>/dev/null; wait "$r" "$w" 2>/dev/null; exit 0\' TERM HUP INT',
    'wait "$r" 2>/dev/null',
    'kill -9 "$w" 2>/dev/null',
    'wait "$w" 2>/dev/null',
  ].join("\n");

  let bridge: Subprocess | undefined;
  try {
    bridge = await vm.spawn("sh", ["-c", attachScript, "sh", sessionDir], {
      pty: false,
      signal: cancelSignal,
    });
    void bridge.stderr.cancel().catch(() => {});
    const { state, writer } = makePipeCdpState(bridge, userDataDir, { sessionId, sessionDir });
    const initialChunk = await resyncFifoCdp(bridge.stdout, writer, cancelSignal);
    cdpSession = state;
    startCdpPump(state, bridge.stdout, initialChunk);
    registerCdpEnded(state, bridge.ended);
    return { ok: true, reused: true };
  } catch (error) {
    if (bridge) {
      try { bridge.kill("SIGKILL"); } catch { /* ignore */ }
      try { await bridge.close(); } catch { /* ignore */ }
    }
    await killGuestCdpSession(sessionDir);
    if (cancelSignal?.aborted) throw abortError(cancelSignal);
    return undefined;
  }
}

async function openCdp(userDataDir = "/tmp/botyard-chromium", cancelSignal?: AbortSignal): Promise<{ ok: true; reused?: boolean }> {
  if (cancelSignal?.aborted) throw abortError(cancelSignal);
  if (!userDataDir || userDataDir.includes("\0") || !userDataDir.startsWith("/")) {
    throw new Error("Invalid browser profile directory.");
  }

  // Reattach to a detached FIFO Chromium session that survived a VM memory resume with the same profile dir.
  if (memorySavesEnabled && resumedCdp && resumedCdp.userDataDir === userDataDir) {
    const candidate = resumedCdp;
    resumedCdp = undefined;
    if (cdpSession) await closeCdp("reopened");
    const attached = await attachFifoCdp(candidate.sessionId, candidate.userDataDir, cancelSignal);
    if (attached) return attached;
  }

  await closeCdp("reopened");

  const commonFlags = `--remote-debugging-pipe --no-first-run --no-default-browser-check --disable-gpu --disable-dev-shm-usage --no-sandbox ${CHROMIUM_LEAN_FLAGS}`;

  // When memory saves are disabled, use the exact plain pipe launch with zero relay overhead.
  if (!memorySavesEnabled) {
    const plainScript = [
      'mkdir -p -- "$1" /tmp/chromium-cache',
      'if command -v chromium-headless-shell >/dev/null 2>&1; then BIN=chromium-headless-shell; EXTRA=""; elif command -v chromium >/dev/null 2>&1; then BIN=chromium; EXTRA="--headless=new"; else exit 127; fi',
      `exec "$BIN" $EXTRA ${commonFlags} --user-data-dir="$1" 3<&0 4>&1 </dev/null >/dev/null 2>/dev/null`,
    ].join(" && ");
    const pipeChild = await vm.spawn("sh", ["-c", plainScript, "sh", userDataDir], {
      pty: false,
      signal: cancelSignal,
    });
    if (cancelSignal?.aborted) {
      try { pipeChild.kill("SIGKILL"); } catch { /* ignore */ }
      try { await pipeChild.close(); } catch { /* ignore */ }
      throw abortError(cancelSignal);
    }
    void pipeChild.stderr.cancel().catch(() => {});
    const { state } = makePipeCdpState(pipeChild, userDataDir);
    cdpSession = state;
    startCdpPump(state, pipeChild.stdout);
    registerCdpEnded(state, pipeChild.ended);
    return { ok: true };
  }

  // Memory saves enabled: launch Chromium detached in the guest on FIFOs held open by a setsid
  // holder so Chromium never sees EOF/EPIPE across suspend/resume, bridged to the host over pipes.
  const sessionId = `cdp-${randomBytes(12).toString("hex")}`;
  const sessionDir = cdpSessionDir(sessionId);
  const holderScript = [
    'dir="$1"; bin="$2"; extra="$3"; profile="$4"',
    'printf "%s\\n" "$$" > "$dir/holder.pid"',
    `"$bin" $extra ${commonFlags} --user-data-dir="$profile" 3<"$dir/in" 4>"$dir/out" 7>&- 8>&- </dev/null >/dev/null 2>/dev/null &`,
    'cpid=$!',
    'printf "%s\\n" "$cpid" > "$dir/pid.tmp" && mv "$dir/pid.tmp" "$dir/pid"',
    'wait "$cpid"',
    'rc=$?',
    'rm -rf -- "$dir"',
    'exit "$rc"',
  ].join("\n");
  const fifoScript = [
    'mkdir -p -- "$1" /tmp/chromium-cache || exit 1',
    'if command -v chromium-headless-shell >/dev/null 2>&1; then BIN=chromium-headless-shell; EXTRA=""; elif command -v chromium >/dev/null 2>&1; then BIN=chromium; EXTRA="--headless=new"; else exit 127; fi',
    `dir="\${2:-${sessionDir}}"`,
    'rm -rf -- "$dir" && mkdir -m 700 -- "$dir" && mkfifo "$dir/in" "$dir/out" || exit 1',
    'exec 7<>"$dir/in" 8<>"$dir/out"',
    `setsid sh -c '${holderScript}' sh "$dir" "$BIN" "$EXTRA" "$1" </dev/null >/dev/null 2>/dev/null &`,
    'exec 7>&- 8>&-',
    'exec 6<&0',
    'cat < "$dir/out" 6<&- &',
    'r=$!',
    'cat <&6 > "$dir/in" &',
    'w=$!',
    'exec 6<&-',
    'printf "%s %s %s\\n" "$$" "$r" "$w" > "$dir/bridge.pids"',
    'trap \'kill -9 "$r" "$w" 2>/dev/null; wait "$r" "$w" 2>/dev/null; exit 0\' TERM HUP INT',
    'wait "$r" 2>/dev/null',
    'kill -9 "$w" 2>/dev/null',
    'wait "$w" 2>/dev/null',
  ].join("\n");

  let bridge: Subprocess | undefined;
  try {
    bridge = await vm.spawn("sh", ["-c", fifoScript, "sh", userDataDir, sessionDir], {
      pty: false,
      signal: cancelSignal,
    });
    if (cancelSignal?.aborted) {
      try { bridge.kill("SIGKILL"); } catch { /* ignore */ }
      try { await bridge.close(); } catch { /* ignore */ }
      await killGuestCdpSession(sessionDir);
      throw abortError(cancelSignal);
    }
    void bridge.stderr.cancel().catch(() => {});
    const { state } = makePipeCdpState(bridge, userDataDir, { sessionId, sessionDir });
    cdpSession = state;
    startCdpPump(state, bridge.stdout);
    registerCdpEnded(state, bridge.ended);
    return { ok: true };
  } catch (error) {
    if (bridge) {
      try { bridge.kill("SIGKILL"); } catch { /* ignore */ }
      try { await bridge.close(); } catch { /* ignore */ }
    }
    await killGuestCdpSession(sessionDir);
    throw error;
  }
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
        active.write(bytes),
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
  child: Subprocess | Pty;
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
  let child: Subprocess | Pty;
  try {
    try {
      child = options?.terminal && command === terminalCommand
        ? await vm.spawn("sh", ["-il"], { ...options.terminal, pty: true, env: { TERM: "xterm-256color" }, signal: cancelSignal })
        : await vm.spawn(command, args, {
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

    const writer = "output" in child ? terminalWriter(child) : child.stdin.getWriter();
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
          if (chunksSinceYield >= pumpYieldEveryChunks || performance.now() - lastYieldAt >= pumpYieldEveryMs) {
            chunksSinceYield = 0;
            await yieldTick();
            lastYieldAt = performance.now();
          }
        }
      } catch {
        // Pipe closed or process died; ended handler emits stdio.closed.
      } finally {
        reader.releaseLock();
      }
    };

    const stdoutDone = pumpStream("output" in child ? child.output : child.stdout, "stdio.data");
    const stderrDone = "output" in child ? Promise.resolve() : pumpStream(child.stderr, "stdio.stderr", STDIO_MAX_STDERR_BYTES);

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

// A single guest-process write is one message across both local IPC and runner HTTP.
function terminalWriter(pty: Pty) {
  return new WritableStream<Uint8Array | string>({
    write(frame) {
      if (typeof frame !== "string") {
        if (frame[0] === 0) return pty.write(frame.subarray(1));
        if (frame[0] === 1 && frame.length === 5) {
          const view = new DataView(frame.buffer, frame.byteOffset);
          return pty.resize(view.getUint16(1), view.getUint16(3));
        }
      }
      throw new Error("Invalid terminal input.");
    },
  }).getWriter();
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

/**
 * Closes a guest program's connection. After the program exited normally unkernel has already
 * started the close when the exit arrived, so the reply does not wait for the guest's shutdown
 * round trip; after an error, abort or timeout the close is awaited.
 */
async function closeAfter(child: Subprocess | undefined, exited: boolean): Promise<void> {
  if (!child) return;
  if (exited) void child.close().catch(() => {});
  else await child.close();
}

async function run(command: string, options: ExecWireOptions, cancelSignal?: AbortSignal): Promise<ExecResult> {
  if (cancelSignal?.aborted) throw abortError(cancelSignal);
  const timeoutSignal = AbortSignal.timeout(options.timeoutMs ?? 60_000);
  const signal = cancelSignal ? AbortSignal.any([timeoutSignal, cancelSignal]) : timeoutSignal;
  let child: Subprocess | undefined;
  let exited = false;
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
    exited = !timeoutSignal.aborted;
    return { stdout, stderr, exitCode: end.type === "exit" && !timeoutSignal.aborted ? end.code : null, timedOut: timeoutSignal.aborted };
  } catch (error) {
    if (cancelSignal?.aborted) throw abortError(cancelSignal);
    if (!timeoutSignal.aborted) throw error;
    return { stdout: "", stderr: "", timedOut: true, exitCode: null };
  } finally {
    signal.removeEventListener("abort", kill);
    await closeAfter(child, exited);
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
  let exited = false;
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
    exited = true;
    return Buffer.concat(chunks, size);
  } finally {
    signal.removeEventListener("abort", stop);
    await closeAfter(child, exited);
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
  let exited = false;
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
    exited = true;
  } finally {
    signal.removeEventListener("abort", stop);
    await closeAfter(child, exited);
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
  let exited = false;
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
    exited = true;
    return { bytes };
  } catch (error) {
    await out.close().catch(() => {});
    await rm(target, { force: true });
    if (cancelSignal?.aborted) throw abortError(cancelSignal);
    if (error instanceof ExportError) throw error;
    throw new ExportError(timeoutSignal.aborted ? "timeout" : "unreadable");
  } finally {
    signal.removeEventListener("abort", stop);
    await closeAfter(child, exited);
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
  let exited = false;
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
    exited = true;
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
    await closeAfter(child, exited);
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
      memorySavesEnabled = request.memorySaves !== false;
      resumedCdp = undefined;
      const prepared = await prepareDisk(disk, request.spec.diskMiB);
      const { distro, network, memoryMiB } = request.spec;
      const imagePath = distro === "none" ? undefined : request.alpineImage ?? await fetchDistro(distro);
      const memHelper = imagePath || request.restore ? await import("./memory-save.ts") : undefined;
      const image = imagePath ? await memHelper!.distroSourceWithSha256(imagePath) : undefined;
      let pendingRestore: Extract<Awaited<ReturnType<NonNullable<typeof memHelper>["loadMemorySnapshotForRestore"]>>, { ok: true }>["snapshot"] | undefined;
      let resumeFallbackReason: string | undefined;
      if (request.restore) {
        if (prepared.change !== "unchanged") {
          resumeFallbackReason = "The computer's disk changed size, so it booted fresh from its disk.";
        } else {
          const loaded = await memHelper!.loadMemorySnapshotForRestore(request.restore, {
            expectedMemoryMiB: memoryMiB,
            expectedCpus: request.cpus,
            hasDistro: image !== undefined,
          });
          if (loaded.ok) pendingRestore = loaded.snapshot;
          else resumeFallbackReason = loaded.reason;
        }
      }
      // Track every kernel created during boot so no second kernel can ever open the same disk
      // while a previous attempt is still running.
      const liveBootKernels = new Set<KernelHandle>();
      const drainLiveBootKernels = async () => {
        for (const k of [...liveBootKernels]) {
          await stopKernelAndWait(k);
          liveBootKernels.delete(k);
        }
      };
      const boot = async (path: string, staged = false) => {
        // Never open a disk while an earlier boot attempt's kernel has not fully exited.
        await drainLiveBootKernels();
        const restoreSnapshot = staged ? undefined : pendingRestore;
        const kernel = await createKernel({
          worker: staged, distro: image, cpus: request.cpus, disks: [{ kind: "file", path }],
          // unkernel turns this off by default for speed; the guest's browser opens untrusted pages.
          aslr: true,
          // Compressed swap in guest memory: no host memory beyond memoryMiB and nothing on the data
          // disk (zswap's swap file would grow the sparse image and every snapshot of it for good).
          // The staged installer gets it too: under memory pressure its apk transaction slows down
          // instead of being OOM-killed, and without pressure zram costs nothing.
          memoryMiB, zram: true, net: network && !staged ? filteredBackend(createNetPolicy(request.net)) : undefined,
          ...(restoreSnapshot ? { restore: restoreSnapshot } : {}),
        });
        liveBootKernels.add(kernel);
        void kernel.exited.then(() => liveBootKernels.delete(kernel), () => liveBootKernels.delete(kernel));
        try {
          const state = await kernel.exec("cat", ["/proc/mounts", "/proc/sys/kernel/randomize_va_space"]);
          if (!/^\S+ \/data ext4 rw[, ]/m.test(state.stdout)) throw new Error("The guest data disk did not mount.");
          // The setting lives in guest memory, so `aslr` cannot change it on a resume: a save made with
          // it off would keep it off through every later save.
          if (restoreSnapshot && !/^2$/m.test(state.stdout)) {
            await kernel.sync();
            throw new Error("The saved memory has address randomisation turned off.");
          }
          return kernel;
        } catch (error) {
          await stopKernelAndWait(kernel);
          liveBootKernels.delete(kernel);
          throw error;
        }
      };
      let resumed = false;
      let result: { kernel: KernelHandle; warning?: string; upgraded?: boolean } | undefined;
      try {
        if (pendingRestore) {
          let restoredKernel: KernelHandle | undefined;
          try {
            restoredKernel = await boot(disk);
            if (
              memorySavesEnabled
              && request.restore?.cdpSessionId
              && request.restore.cdpUserDataDir
              && cdpSessionIdPattern.test(request.restore.cdpSessionId)
            ) {
              resumedCdp = {
                sessionId: request.restore.cdpSessionId,
                userDataDir: request.restore.cdpUserDataDir,
              };
            }
            result = { kernel: restoredKernel };
            resumed = true;
          } catch (error) {
            resumedCdp = undefined;
            if (error instanceof KernelStopError) throw error;
            if (restoredKernel && liveBootKernels.has(restoredKernel)) {
              await stopKernelAndWait(restoredKernel);
              liveBootKernels.delete(restoredKernel);
            }
            pendingRestore = undefined;
            resumeFallbackReason = memHelper!.formatResumeFallbackReason(error);
          }
        }
        if (!result) {
          pendingRestore = undefined;
          // The staged installer has a dedicated thread and no network. Its synchronous
          // APK writes and disk flushes leave the lease watchdog responsive.
          result = request.alpineImage
            ? await upgradeAlpineDisk(disk, boot, () => process.send?.({ id: request.id, phase: "upgrading" }), request.keepFreeBytes)
            : { kernel: await boot(disk) };
        }
      } catch (error) {
        await drainLiveBootKernels().catch(() => {});
        throw error;
      }
      vm = result.kernel;
      void vm.exited.then(exit => { if (!exitingForSave) process.exit(exit.code); });
      return {
        ...prepared,
        warning: result.warning,
        ...(result.upgraded ? { upgraded: true } : {}),
        ...(resumed ? { resumed: true } : {}),
        ...(resumeFallbackReason ? { resumeFallbackReason } : {}),
      };
    }
    case "saveMemory": {
      if (cancelSignal?.aborted) throw abortError(cancelSignal);
      await closeAllStdio("stopping");
      if (cancelSignal?.aborted) throw abortError(cancelSignal);
      const activeCdp = memorySavesEnabled ? await detachCdpBridgeForSave() : undefined;
      if (cancelSignal?.aborted) throw abortError(cancelSignal);
      const syncOk = cancelSignal
        ? await new Promise<boolean>((resolve, reject) => {
            const onAbort = () => reject(abortError(cancelSignal));
            if (cancelSignal.aborted) { onAbort(); return; }
            cancelSignal.addEventListener("abort", onAbort, { once: true });
            vm.sync().then(
              (ok) => { cancelSignal.removeEventListener("abort", onAbort); resolve(ok); },
              (err) => { cancelSignal.removeEventListener("abort", onAbort); reject(err); },
            );
          })
        : await vm.sync();
      if (cancelSignal?.aborted) throw abortError(cancelSignal);
      if (!syncOk) throw new Error("The guest disk did not flush.");
      const memHelper = await import("./memory-save.ts");
      exitingForSave = true;
      let savedResult: Awaited<ReturnType<typeof memHelper.saveSnapshotToFile>> | undefined;
      try {
        await vm.snapshot({
          commit: async (snap, commitSignal) => {
            if (cancelSignal?.aborted) throw abortError(cancelSignal);
            const sig = cancelSignal ? AbortSignal.any([commitSignal, cancelSignal]) : commitSignal;
            savedResult = await memHelper.saveSnapshotToFile(snap, request.target, sig);
          },
        });
      } catch (error) {
        exitingForSave = false;
        await rm(request.target, { force: true }).catch(() => {});
        if (cancelSignal?.aborted) throw abortError(cancelSignal);
        throw error;
      }
      if (cancelSignal?.aborted) {
        await rm(request.target, { force: true }).catch(() => {});
        throw abortError(cancelSignal);
      }
      if (!savedResult) {
        exitingForSave = false;
        throw new Error("The memory snapshot did not complete.");
      }
      return {
        ...savedResult,
        ...(activeCdp ?? {}),
      };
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
  const cancellable = message.op === "exec" || message.op === "read" || message.op === "write" || message.op === "export" || message.op === "import" || message.op === "cdp.open" || message.op === "stdio.open" || message.op === "saveMemory";
  const controller = cancellable ? new AbortController() : undefined;
  if (controller) inflight.set(message.id, controller);
  try {
    const value = await handle(message, controller?.signal);
    if (message.op === "saveMemory") {
      // Wait for the IPC reply to flush before exiting 0 so the parent always receives MemorySaveResult.
      process.send?.({ id: message.id, value } satisfies Reply, () => process.exit(0));
    } else {
      process.send?.({ id: message.id, value } satisfies Reply);
    }
  } catch (error) {
    // Guest output, paths, environment and commands may contain secrets. DiskError, ExportError, ImportError and SpawnError hold only safe messages.
    const safe = error instanceof DiskError || error instanceof ExportError || error instanceof ImportError || error instanceof SpawnError ? error.message
      : message.op === "read"
        ? "Could not read the file. Choose a regular guest file up to 5 MiB that can be read within 10 seconds."
        : message.op === "write"
          ? "Could not write the file. Choose a regular guest file path that can be written within 15 seconds."
          : "The computer could not complete the " + message.op + " operation.";
    const debugError = error instanceof Error ? (error.stack ?? error.message) : String(error);
    const shouldExitAfterSaveAbort = message.op === "saveMemory" && exitingForSave;
    const errorReply: Reply = {
      id: message.id,
      error: safe,
      ...(error instanceof ImportError ? { importReason: error.reason } : {}),
      ...(error instanceof ExportError ? { exportReason: error.reason } : {}),
      ...(error instanceof SpawnError ? { spawnReason: error.reason } : {}),
      debugError,
    };
    if (shouldExitAfterSaveAbort) {
      process.send?.(errorReply, () => process.exit(0));
    } else {
      process.send?.(errorReply);
    }
  } finally {
    if (controller) inflight.delete(message.id);
  }
});

// A protected launch reaches Node only after the native launcher enrolled and probed the guard.
if (process.env.BOTYARD_WORKER_DIRECTORY) process.send?.({ id: 0 } satisfies Reply);
