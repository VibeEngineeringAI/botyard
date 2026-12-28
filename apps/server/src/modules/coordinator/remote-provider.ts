// A computer provider whose guests run on separate runner processes reached over HTTP
// (see runner-server.ts). Runners outlive API restarts, so running guests are reattached.
import type { TerminalOptions } from "./terminal.ts";
import { randomUUID } from "node:crypto";
import { open, rm } from "node:fs/promises";
import { Readable } from "node:stream";
import { CoordinatorError, type BrowserAction, type BrowserFence, type BrowserInputEvent, type BrowserObservation, type BrowserProfileScope, type ComputerSpec, type ExecOptions, type ExecResult, type GuestProcess, type ScreenFrame } from "@botyard/core";
import { BrowserDriverError } from "./browser.ts";
import { injectTraceHeaders } from "../../lib/telemetry.ts";
import type { PreparedDisk } from "./disk.ts";
import { isSnapshotEncoding, legacySnapshotEncoding } from "./snapshot.ts";
import {
  DEFAULT_DETACH_GRACE_MS, MAX_DETACH_GRACE_MS, ExportError, ImportError, SpawnError,
  guestFileLimit, type ComputerProvider, type DiscoveryResult, type Guest, type GuestBrowser, type GuestStats, type MemoryExport, type MemoryImport, type RestoreMemoryOptions, type RunnerDiskInfo, type RunningGuestInfo,
  type SnapshotExport, type SnapshotImport,
} from "./provider.ts";
import { decodeScreenFrames } from "./screen-hub.ts";
import {
  STDIO_FRAME_CLOSED, STDIO_FRAME_STDERR, STDIO_FRAME_STDOUT,
  createGuestProcessController, readStdioFrames,
} from "./stdio-pipe.ts";

type Log = (message: string, extra?: Record<string, unknown>) => void;

export interface RemoteProviderOptions {
  urls: string[];
  token: string;
  name?: ComputerProvider["name"];
  fetch?: typeof globalThis.fetch;
  log?: Log;
  /** How often running guests are checked for having ended on their runner. Default 5 s. */
  exitPollMs?: number;
  /**
   * How long a runner may stay unreachable before its guests are treated as gone. Default the larger of
   * 2 min and the detach grace plus 30 s. The provider waits longer still while a runner may be keeping
   * a guest alive: past every lease it asked for and the grace the runner says it grants, plus 30 s.
   */
  unreachableExitMs?: number;
  /** Deadline for short requests (stats, read, write, stop, kill, listing). Default 30 s. */
  requestTimeoutMs?: number;
  /**
   * Allows plain `http:` runner URLs on hosts other than loopback. The runner token and every browser
   * keystroke of a human takeover cross that link, so this must only be set when the network itself is
   * private and trusted (BOTYARD_RUNNER_ALLOW_INSECURE_HTTP=1).
   */
  allowInsecureHttp?: boolean;
  /**
   * Minimum watchdog window asked for on each lease renewal, 0 to 30 min. Runners already apply
   * their own BOTYARD_RUNNER_DETACH_GRACE_MS; this lets an API server ask for more. Default 5 min,
   * the runners' default; 0 asks for no more than each renewal's own window.
   */
  detachGraceMs?: number;
}

/** Splits a comma or whitespace separated list of runner base URLs, dropping blanks, duplicates and trailing slashes. */
export function parseRunnerUrls(raw: string | undefined): string[] {
  const urls: string[] = [];
  for (const part of (raw ?? "").split(/[\s,]+/)) {
    if (!part) continue;
    const url = URL.parse(part);
    if (!url || (url.protocol !== "http:" && url.protocol !== "https:")) {
      throw new Error(`BOTYARD_RUNNER_URLS has an entry that is not an http(s) URL: ${part}`);
    }
    const base = url.href.replace(/\/+$/, "");
    if (!urls.includes(base)) urls.push(base);
  }
  return urls;
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "[::1]" || /^127(?:\.\d{1,3}){3}$/.test(hostname);
}

/** Refuses cleartext runner URLs off loopback unless explicitly allowed. */
export function assertRunnerUrlsSecure(urls: string[], allowInsecureHttp: boolean): void {
  if (allowInsecureHttp) return;
  for (const raw of urls) {
    const url = URL.parse(raw);
    if (url?.protocol === "http:" && !isLoopbackHost(url.hostname)) {
      throw new Error(
        `The runner URL ${url.origin} uses plain http on a non-loopback host, which would send the runner token and takeover keystrokes unencrypted. `
          + "Use https, or set BOTYARD_RUNNER_ALLOW_INSECURE_HTTP=1 if this network is private and trusted.",
      );
    }
  }
}

/** An error a runner answered with, or a failure to reach it. `status` is 0 when no answer came. */
export class RunnerError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "RunnerError";
    this.status = status;
    this.code = code;
  }
}

const bootTimeoutMs = 10 * 60_000;
const syncTimeoutMs = 15 * 60_000;
const execGraceMs = 30_000;
/** How long a runner may take to start sending an exported snapshot (a live export syncs the disk first). */
const exportStartMs = 15 * 60_000;
const sha256Pattern = /^[0-9a-f]{64}$/i;
/** The longest single lease renewal a runner accepts. */
const maxRunnerLeaseMs = MAX_DETACH_GRACE_MS;
const defaultUnreachableExitMs = 120_000;
/** Slack past the last moment a runner may still keep a guest alive, for clock skew and in-flight renewals. */
const runnerHoldMarginMs = 30_000;

interface Health { ok: boolean; hostId: string; runningCount: number; maxConcurrent?: number }
interface RequestOptions {
  /** A JSON body. */
  body?: unknown;
  /** A raw binary body (e.g. stdio stdin chunk). */
  rawBody?: Uint8Array;
  /** A raw streamed body, sent as it is read, with `headers`. */
  stream?: ReadableStream<Uint8Array>;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  /** Deadline in ms; `Infinity` for none (the caller's signal then bounds the request). */
  timeoutMs?: number;
  /** The deadline covers only the wait for the response headers, not reading a streamed response body. */
  headersOnly?: boolean;
}
/** `detachGraceMs` is the runner's own BOTYARD_RUNNER_DETACH_GRACE_MS; older runners leave it out. */
interface GuestList { hostId: string; maxConcurrent?: number; detachGraceMs?: number; items: RunningGuestInfo[] }

const goneMessage = "The computer stopped on its runner.";
const replacedMessage = "The computer is now run by another server process.";
const incarnationReplacedMessage = "Guest incarnation was replaced on runner.";
const isGone = (error: unknown) => error instanceof RunnerError && error.status === 404;
/** The runner runs another incarnation of the guest, or one another owner session claimed since. */
const isReplaced = (error: unknown) => error instanceof RunnerError && error.status === 409 && error.code !== "suspending";

/** The runner's answer about a computer's disk, checked so a malformed answer is never read as a clean disk. */
function diskInfo(value: unknown): RunnerDiskInfo {
  const raw = value as { exists?: unknown; bytes?: unknown; stamp?: unknown } | null;
  if (!raw || typeof raw.exists !== "boolean") throw new Error("The computer runner sent an unreadable answer about the computer's disk.");
  if (!raw.exists) return { exists: false };
  const info: RunnerDiskInfo = { exists: true };
  if (typeof raw.bytes === "number" && Number.isSafeInteger(raw.bytes) && raw.bytes >= 0) info.bytes = raw.bytes;
  if (raw.stamp && typeof raw.stamp === "object") {
    const { key, sha256, etag, dirty, generation } = raw.stamp as Record<string, unknown>;
    info.stamp = {
      ...(typeof key === "string" ? { key } : {}),
      ...(typeof sha256 === "string" ? { sha256: sha256.toLowerCase() } : {}),
      ...(typeof etag === "string" ? { etag } : {}),
      ...(typeof dirty === "boolean" ? { dirty } : {}),
      ...(typeof generation === "string" ? { generation } : {}),
    };
  }
  return info;
}

export class RemoteComputerProvider implements ComputerProvider {
  readonly name: ComputerProvider["name"];
  readonly usesLocalDisk = false;
  readonly remote = true;
  private readonly urls: string[];
  private readonly token: string;
  private readonly fetch: typeof globalThis.fetch;
  private readonly log: Log;
  private readonly exitPollMs: number;
  private readonly unreachableExitMs: number;
  private readonly requestTimeoutMs: number;
  private readonly detachGraceMs: number;
  /** Runner host id -> base URL, learned from the runners' own answers. */
  private readonly hosts = new Map<string, string>();
  /** Live guest handles, by base URL then computer id, for exit polling. */
  private readonly live = new Map<string, Map<string, RemoteGuest>>();
  /** When each runner was last reached, for treating a long-silent runner's guests as gone. */
  private readonly lastReached = new Map<string, number>();
  /** The detach grace each runner said it grants on every renewal, boot and reattach. */
  private readonly runnerGrace = new Map<string, number>();
  /** Until when each runner may keep guests alive on the leases it acknowledged, even with no answer since. */
  private readonly leaseHeldUntil = new Map<string, number>();
  private poller: ReturnType<typeof setInterval> | undefined;
  private polling = false;

  constructor(options: RemoteProviderOptions) {
    if (!options.urls.length) throw new Error("A remote computer provider needs at least one runner URL.");
    if (!options.token) throw new Error("A remote computer provider needs a runner token.");
    assertRunnerUrlsSecure(options.urls, options.allowInsecureHttp ?? false);
    this.urls = options.urls.map(url => url.replace(/\/+$/, ""));
    this.token = options.token;
    this.name = options.name ?? "unkernel";
    this.fetch = options.fetch ?? globalThis.fetch;
    this.log = options.log ?? (() => {});
    this.exitPollMs = options.exitPollMs ?? 5000;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
    const detachGraceMs = options.detachGraceMs ?? DEFAULT_DETACH_GRACE_MS;
    if (!Number.isInteger(detachGraceMs) || detachGraceMs < 0 || detachGraceMs > maxRunnerLeaseMs) {
      throw new Error(`A remote computer provider's detach grace must be a whole number of milliseconds between 0 and ${maxRunnerLeaseMs}.`);
    }
    this.detachGraceMs = detachGraceMs;
    // A runner keeps a guest for the detach grace after the last renewal it got: treating the guest as
    // gone sooner would fail it on this side while it keeps running (and holding its disk) on the runner.
    this.unreachableExitMs = options.unreachableExitMs
      ?? Math.max(defaultUnreachableExitMs, detachGraceMs + runnerHoldMarginMs);
  }

  /** One request to a runner. Resolves with the response when it is 2xx; otherwise throws a RunnerError. */
  async request(base: string, method: "GET" | "POST", path: string,
    { body, rawBody, stream, headers = {}, signal, timeoutMs = this.requestTimeoutMs, headersOnly = false }: RequestOptions = {}): Promise<Response> {
    const deadline = new AbortController();
    const timer = Number.isFinite(timeoutMs)
      ? setTimeout(() => deadline.abort(new Error("The computer runner did not answer in time.")), timeoutMs)
      : undefined;
    timer?.unref?.();
    const combined = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
    const reqHeaders = new Headers({
      authorization: `Bearer ${this.token}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...(stream || rawBody ? { "content-type": "application/octet-stream" } : {}),
      ...headers,
    });
    injectTraceHeaders(reqHeaders);
    const init: RequestInit & { duplex?: "half" } = {
      method,
      headers: reqHeaders,
      signal: combined,
    };
    if (stream) {
      init.body = stream;
      // Required by fetch for a streamed request body.
      init.duplex = "half";
    } else if (rawBody !== undefined) {
      init.body = new Uint8Array(rawBody);
    } else if (body !== undefined) {
      init.body = JSON.stringify(body);
    }
    let response: Response;
    try {
      response = await this.fetch(base + path, init);
    } catch (error) {
      clearTimeout(timer);
      // The caller's own cancellation is passed on as is, so it reads as an abort and not a runner fault.
      if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : error;
      if (deadline.signal.aborted) throw new RunnerError(0, "timeout", `The computer runner at ${base} did not answer in time.`, { cause: error });
      throw new RunnerError(0, "unreachable", `The computer runner at ${base} could not be reached.`, { cause: error });
    }
    if (headersOnly) clearTimeout(timer);
    if (response.ok) {
      this.lastReached.set(base, Date.now());
      return response;
    }
    clearTimeout(timer);
    const text = await response.text().catch(() => "");
    let code = "runner_error";
    let message = `The computer runner answered with status ${response.status}.`;
    try {
      const parsed = JSON.parse(text) as { error?: { code?: unknown; message?: unknown } };
      if (typeof parsed.error?.code === "string") code = parsed.error.code;
      if (typeof parsed.error?.message === "string" && parsed.error.message) message = parsed.error.message;
    } catch {
      // Not the runner's JSON error shape (a proxy's page, say); the status sentence stands.
    }
    throw new RunnerError(response.status, code, message);
  }

  async json<T>(base: string, method: "GET" | "POST", path: string, options?: RequestOptions): Promise<T> {
    const response = await this.request(base, method, path, options);
    return await response.json() as T;
  }

  private async guestsOn(base: string): Promise<GuestList> {
    const list = await this.json<GuestList>(base, "GET", "/v1/guests");
    this.hosts.set(list.hostId, base);
    const grace = list.detachGraceMs;
    if (typeof grace === "number" && Number.isInteger(grace) && grace >= 0 && grace <= maxRunnerLeaseMs) this.runnerGrace.set(base, grace);
    return list;
  }

  /** Every runner's guests, and the runners (by URL and by any host id they answered with before) that could not be listed. */
  async discoverRunning(): Promise<DiscoveryResult> {
    const results = await Promise.allSettled(this.urls.map(base => this.guestsOn(base)));
    const items: RunningGuestInfo[] = [];
    const unreachable: string[] = [];
    results.forEach((result, i) => {
      const base = this.urls[i]!;
      if (result.status === "fulfilled") {
        for (const item of result.value.items) items.push({ ...item, hostId: item.hostId || result.value.hostId });
        return;
      }
      this.log("a computer runner could not be listed; its guests are skipped for now", { runner: base, error: String(result.reason) });
      unreachable.push(base);
      for (const [hostId, known] of this.hosts) if (known === base) unreachable.push(hostId);
    });
    return { items, unreachable };
  }

  async listRunning(): Promise<RunningGuestInfo[]> {
    return (await this.discoverRunning()).items;
  }

  /** The base URL of runner `hostId`, asking every runner who it is when it is not known yet. Undefined when none is. */
  private async baseOf(hostId: string, signal?: AbortSignal): Promise<{ base?: string; unreachable: boolean }> {
    const known = this.hosts.get(hostId);
    if (known) return { base: known, unreachable: false };
    const results = await Promise.allSettled(this.urls.map(base =>
      this.json<{ hostId: string }>(base, "GET", "/healthz/live", { timeoutMs: 10_000, ...(signal ? { signal } : {}) })
        .then(live => { if (live.hostId) this.hosts.set(live.hostId, base); })));
    signal?.throwIfAborted();
    const base = this.hosts.get(hostId);
    return base ? { base, unreachable: false } : { unreachable: results.some(r => r.status === "rejected") };
  }

  /** The base URL of runner `hostId`, or a plain error saying it cannot be reached. */
  private async requireBase(hostId: string, signal?: AbortSignal): Promise<string> {
    const { base, unreachable } = await this.baseOf(hostId, signal);
    if (base) return base;
    throw new CoordinatorError("not_running", unreachable
      ? `The computer runner ${hostId} could not be reached.`
      : `No configured computer runner is ${hostId}.`);
  }

  /** The runner to boot on: the preferred one when it is healthy and has room, else the reachable runner with the most free slots. */
  private async choose(preferred: string | undefined, signal?: AbortSignal): Promise<{ base: string; hostId: string }> {
    const results = await Promise.allSettled(this.urls.map(base =>
      this.json<Health>(base, "GET", "/healthz/ready", { timeoutMs: 10_000, ...(signal ? { signal } : {}) }).then(health => ({ base, health }))));
    signal?.throwIfAborted();
    let best: { base: string; hostId: string; free: number; running: number } | undefined;
    for (const [i, result] of results.entries()) {
      if (result.status === "rejected") {
        this.log("a computer runner is unreachable or not ready; it is passed over for this boot", { runner: this.urls[i], error: String(result.reason) });
        continue;
      }
      const { base, health } = result.value;
      if (health.hostId) this.hosts.set(health.hostId, base);
      if (!health.ok) continue;
      const free = health.maxConcurrent === undefined ? Infinity : health.maxConcurrent - health.runningCount;
      if (free <= 0) continue;
      if (preferred && health.hostId === preferred) return { base, hostId: health.hostId };
      if (!best || free > best.free || (free === best.free && health.runningCount < best.running)) {
        best = { base, hostId: health.hostId, free, running: health.runningCount };
      }
    }
    if (best) return { base: best.base, hostId: best.hostId };
    if (results.every(r => r.status === "rejected")) throw new CoordinatorError("capacity", "No computer runner could be reached.");
    throw new CoordinatorError("capacity", "Every computer runner is full or unhealthy.");
  }

  /**
   * The runner a boot goes to. `requiredRunnerId` (a runner holding the newest disk) is that runner
   * or an error, never another; `preferredRunnerId` is taken when it is ready and has room.
   */
  async selectRunner(options: { preferredRunnerId?: string; requiredRunnerId?: string } = {}): Promise<string> {
    const required = options.requiredRunnerId;
    if (!required) return (await this.choose(options.preferredRunnerId)).hostId;
    const base = await this.requireBase(required);
    let health: Health;
    try {
      health = await this.json<Health>(base, "GET", "/healthz/ready", { timeoutMs: 10_000 });
    } catch (error) {
      throw new CoordinatorError("not_running", `The computer runner ${required} is not reachable or not ready: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
    if (health.hostId && health.hostId !== required) {
      this.hosts.delete(required);
      this.hosts.set(health.hostId, base);
      throw new CoordinatorError("not_running", `The computer runner ${required} is gone; ${base} is now runner ${health.hostId}.`);
    }
    if (!health.ok) throw new CoordinatorError("not_running", `The computer runner ${required} is not ready.`);
    if (health.maxConcurrent !== undefined && health.runningCount >= health.maxConcurrent) {
      throw new CoordinatorError("capacity", `The computer runner ${required}, which holds this computer's newest disk, is full. Try again when one of its computers stops.`);
    }
    return required;
  }

  /** Streams the computer's disk, compressed, straight from the runner that holds it. */
  async exportSnapshot(computerId: string, runnerId: string,
    options: { live?: boolean; signal?: AbortSignal; incarnation?: string; ownerSession?: string } = {}): Promise<SnapshotExport> {
    const base = await this.requireBase(runnerId, options.signal);
    // A live export names the run it copies: the runner refuses it once another run or owner has the guest.
    const fence = {
      ...(options.incarnation ? { incarnation: options.incarnation } : {}),
      ...(options.ownerSession ? { ownerSession: options.ownerSession } : {}),
    };
    const response = await this.request(base, "POST", `/v1/guests/${encodeURIComponent(computerId)}/snapshot/export`, {
      body: { live: options.live === true, ...fence },
      headers: {
        ...(fence.incarnation ? { "x-botyard-incarnation": fence.incarnation } : {}),
        ...(fence.ownerSession ? { "x-botyard-owner-session": fence.ownerSession } : {}),
      },
      timeoutMs: exportStartMs, headersOnly: true, ...(options.signal ? { signal: options.signal } : {}),
    });
    const stream = response.body;
    const close = async () => {
      // Cancelling a consumed or still-piped body has nothing left to do; the runner clears its copy when the connection ends.
      if (stream && !stream.locked) await stream.cancel().catch(() => {});
    };
    if (!stream) throw new Error("The computer runner sent no snapshot.");
    // Runners from before the header was sent always packed the legacy encoding.
    const encoding = response.headers.get("x-botyard-encoding") ?? legacySnapshotEncoding;
    if (encoding === "raw" || !isSnapshotEncoding(encoding)) {
      await close();
      throw new Error(`The computer runner sent a snapshot in an unknown encoding (${encoding}).`);
    }
    const bytes = Number(response.headers.get("x-botyard-bytes"));
    const sha256 = response.headers.get("x-botyard-sha256") ?? undefined;
    const length = response.headers.get("content-length");
    if (!Number.isSafeInteger(bytes) || bytes < 0 || (sha256 !== undefined && !sha256Pattern.test(sha256))) {
      await close();
      throw new Error("The computer runner sent a snapshot without a valid size or checksum.");
    }
    const storedBytes = length === null ? undefined : Number(length);
    return {
      stream, bytes, encoding,
      ...(sha256 ? { sha256: sha256.toLowerCase() } : {}),
      ...(storedBytes !== undefined && Number.isSafeInteger(storedBytes) ? { storedBytes } : {}),
      close,
    };
  }

  /** Whether runner `runnerId` holds a disk for the computer, and which saved snapshot it is unchanged from, if any. */
  async inspectDisk(computerId: string, runnerId: string): Promise<RunnerDiskInfo> {
    const base = await this.requireBase(runnerId);
    return diskInfo(await this.json<unknown>(base, "GET", `/v1/guests/${encodeURIComponent(computerId)}/disk`));
  }

  /** Streams a saved snapshot onto the runner's own disk for the computer; the runner verifies it before replacing its disk. */
  async importSnapshot(computerId: string, runnerId: string, snapshot: SnapshotImport, signal?: AbortSignal): Promise<{ hostId: string }> {
    const base = await this.requireBase(runnerId, signal);
    const answer = await this.json<{ ok: boolean; hostId?: string }>(base, "POST", `/v1/guests/${encodeURIComponent(computerId)}/snapshot/import`, {
      stream: snapshot.stream,
      headers: {
        "x-botyard-bytes": String(snapshot.bytes),
        "x-botyard-encoding": snapshot.encoding ?? "raw",
        "x-botyard-key": snapshot.key,
        "x-botyard-etag": snapshot.etag,
        ...(snapshot.sha256 ? { "x-botyard-sha256": snapshot.sha256 } : {}),
        // Which bytes the checksum covers: the stored (compressed) object, or the image of snapshots from before that was recorded.
        ...(snapshot.checksumOf ? { "x-botyard-checksum-of": snapshot.checksumOf } : {}),
        ...(snapshot.diskUid ? { "x-botyard-disk-uid": snapshot.diskUid } : {}),
        ...(snapshot.diskGen !== undefined ? { "x-botyard-disk-gen": String(snapshot.diskGen) } : {}),
      },
      // Bounded by the caller's stall watch, however large the disk is.
      timeoutMs: Infinity,
      ...(signal ? { signal } : {}),
    });
    const hostId = answer.hostId || runnerId;
    this.hosts.set(hostId, base);
    return { hostId };
  }

  /** Suspends a running guest on runner `runnerId`, sealing its disk and streaming its zstd-compressed memory save. Returns null if the runner does not support memory saves. */
  async suspendMemory(
    computerId: string,
    runnerId: string,
    options: { signal?: AbortSignal; incarnation?: string; ownerSession?: string } = {},
  ): Promise<MemoryExport | null> {
    const base = await this.requireBase(runnerId, options.signal);
    const fence = {
      ...(options.incarnation ? { incarnation: options.incarnation } : {}),
      ...(options.ownerSession ? { ownerSession: options.ownerSession } : {}),
    };
    let response: Response;
    try {
      response = await this.request(base, "POST", `/v1/guests/${encodeURIComponent(computerId)}/memory/suspend`, {
        body: fence,
        headers: {
          ...(fence.incarnation ? { "x-botyard-incarnation": fence.incarnation } : {}),
          ...(fence.ownerSession ? { "x-botyard-owner-session": fence.ownerSession } : {}),
        },
        timeoutMs: exportStartMs,
        headersOnly: true,
        ...(options.signal ? { signal: options.signal } : {}),
      });
    } catch (error) {
      if (error instanceof RunnerError && (error.status === 501 || (error.status === 404 && error.code === "not_found"))) {
        return null;
      }
      if (isGone(error)) {
        this.live.get(base)?.get(computerId)?.markExited(goneMessage);
        throw new CoordinatorError("not_running", "The computer has stopped.", { cause: error });
      }
      if (isReplaced(error)) {
        this.live.get(base)?.get(computerId)?.markExited(replacedMessage);
        throw new CoordinatorError("not_running", replacedMessage, { cause: error });
      }
      throw error;
    }
    // The runner has already parked and stopped the VM once headers arrive.
    this.live.get(base)?.get(computerId)?.markExited(undefined);
    const stream = response.body;
    const close = async () => {
      if (stream && !stream.locked) await stream.cancel().catch(() => {});
    };
    if (!stream) throw new Error("The computer runner sent no memory save.");
    const encoding = response.headers.get("x-botyard-encoding") ?? "zstd";
    const bytes = Number(response.headers.get("x-botyard-bytes"));
    const cpus = Number(response.headers.get("x-botyard-cpus"));
    const diskUid = response.headers.get("x-botyard-disk-uid")?.trim();
    const diskGen = Number(response.headers.get("x-botyard-disk-gen"));
    if (
      encoding !== "zstd"
      || !Number.isSafeInteger(bytes) || bytes <= 0
      || !Number.isInteger(cpus) || cpus < 1
      || !diskUid
      || !Number.isSafeInteger(diskGen) || diskGen < 0
    ) {
      await close();
      throw new Error("The computer runner sent a memory save without valid metadata.");
    }
    const cdpSessionId = response.headers.get("x-botyard-cdp-session-id")?.trim() || undefined;
    const rawCdpDir = response.headers.get("x-botyard-cdp-user-data-dir")?.trim();
    let cdpUserDataDir: string | undefined;
    if (rawCdpDir) {
      try { cdpUserDataDir = decodeURIComponent(rawCdpDir); } catch { /* ignore */ }
    }
    return {
      stream,
      bytes,
      encoding,
      cpus,
      diskUid,
      diskGen,
      ...(cdpSessionId ? { cdpSessionId } : {}),
      ...(cdpUserDataDir ? { cdpUserDataDir } : {}),
      close,
    };
  }

  /** Streams a zstd-compressed memory save onto runner `runnerId` before a resumed boot. */
  async importMemory(
    computerId: string,
    runnerId: string,
    memory: MemoryImport,
    signal?: AbortSignal,
  ): Promise<{ token: string }> {
    const base = await this.requireBase(runnerId, signal);
    const answer = await this.json<{ ok: boolean; token?: string }>(base, "POST", `/v1/guests/${encodeURIComponent(computerId)}/memory/import`, {
      stream: memory.stream,
      headers: {
        "x-botyard-bytes": String(memory.bytes),
        "x-botyard-encoding": memory.encoding,
        "x-botyard-sha256": memory.sha256,
      },
      timeoutMs: Infinity,
      ...(signal ? { signal } : {}),
    });
    if (!answer.token) throw new Error("The computer runner did not return a memory restore token.");
    return { token: answer.token };
  }

  async boot(spec: ComputerSpec, disk: string, signal: AbortSignal,
    options: { keepFreeBytes?: number; computerId?: string; cold?: boolean; hostId?: string; ownerSession?: string; incarnation?: string; restore?: RestoreMemoryOptions } = {}): Promise<Guest> {
    signal.throwIfAborted();
    const { computerId } = options;
    if (!computerId) throw new Error("A remote boot needs the computer id.");
    // A named runner was chosen by selectRunner (and may hold the disk): the boot goes there or nowhere.
    const base = options.hostId ? await this.requireBase(options.hostId, signal) : (await this.choose(undefined, signal)).base;
    const path = `/v1/guests/${encodeURIComponent(computerId)}`;
    // Chosen before asking, so every request about this attempt (the cleanup of an abandoned one
    // included) names it, and none of them can reach a later attempt at the same computer.
    const incarnation = options.incarnation ?? randomUUID();
    const fence = { incarnation, ...(options.ownerSession ? { ownerSession: options.ownerSession } : {}) };
    const restoreMemory = options.restore?.token ? {
      token: options.restore.token,
      diskUid: options.restore.diskUid,
      diskGen: options.restore.diskGen,
      ...(options.restore.cdpSessionId ? { cdpSessionId: options.restore.cdpSessionId } : {}),
      ...(options.restore.cdpUserDataDir ? { cdpUserDataDir: options.restore.cdpUserDataDir } : {}),
    } : undefined;
    let answer: { hostId: string; incarnation?: string; disk?: PreparedDisk; detachGraceMs?: number; resumed?: boolean; resumeFallbackReason?: string };
    try {
      answer = await this.json(base, "POST", path + "/boot", {
        body: {
          spec, disk, ...(options.keepFreeBytes === undefined ? {} : { keepFreeBytes: options.keepFreeBytes }), ...(options.cold ? { cold: true } : {}),
          ...(restoreMemory ? { restoreMemory } : {}),
          ...fence,
        },
        signal, timeoutMs: bootTimeoutMs,
      });
    } catch (error) {
      // An abandoned boot may still finish on the runner; it is ended there so it does not run unowned.
      // Only this attempt is ended: a retry or a takeover that runs the computer meanwhile is another incarnation.
      if (!(error instanceof RunnerError && error.status >= 400 && error.status < 500)) this.endAbandoned(base, path, computerId, fence);
      throw error;
    }
    this.hosts.set(answer.hostId, base);
    if (typeof answer.detachGraceMs === "number" && Number.isInteger(answer.detachGraceMs) && answer.detachGraceMs >= 0 && answer.detachGraceMs <= maxRunnerLeaseMs) {
      this.runnerGrace.set(base, answer.detachGraceMs);
    }
    if (answer.incarnation && answer.incarnation !== incarnation) {
      // A runner that picks its own incarnation stamps the disk with it, which the record would not recognise.
      this.endAbandoned(base, path, computerId, { ...fence, incarnation: answer.incarnation });
      throw new Error("The computer runner booted the guest under another incarnation than the one asked for; update the runner.");
    }
    return this.track(new RemoteGuest(this, base, answer.hostId, computerId, {
      ...(answer.disk ? { disk: answer.disk } : {}),
      incarnation,
      ...(options.ownerSession ? { ownerSession: options.ownerSession } : {}),
      ...(answer.resumed ? { resumed: true } : {}),
      ...(answer.resumeFallbackReason ? { resumeFallbackReason: answer.resumeFallbackReason } : {}),
    }));
  }

  private endAbandoned(base: string, path: string, computerId: string, fence: { incarnation: string; ownerSession?: string }) {
    void this.request(base, "POST", path + "/kill", { body: fence }).catch(killError => {
      if (!isGone(killError) && !isReplaced(killError)) this.log("could not end an abandoned boot on its runner", { runner: base, computerId, error: String(killError) });
    });
  }

  /**
   * Takes back a guest still running on runner `hostId`, as owned by `ownerSession` from now on.
   * With `expectedOwnerSession` the claim succeeds only while that session still owns the guest.
   * Null only when the runner answered and does not run it (or no configured runner is `hostId`);
   * throws when the runner cannot be reached, so an outage is never mistaken for a stopped guest,
   * and when another session claimed the guest first.
   */
  async attach(computerId: string, hostId: string, ownerSession?: string, expectedOwnerSession?: string): Promise<Guest | null> {
    const { base, unreachable } = await this.baseOf(hostId);
    if (!base) {
      if (unreachable) throw new RunnerError(0, "unreachable", `The computer runner ${hostId} could not be reached.`);
      return null;
    }
    const list = await this.guestsOn(base);
    // The address now answers as another runner: the one that ran the guest is gone.
    if (list.hostId !== hostId) {
      this.hosts.delete(hostId);
      this.hosts.set(list.hostId, base);
      return null;
    }
    const listed = list.items.find(item => item.computerId === computerId);
    if (!listed) return null;
    let incarnation = listed.incarnation;
    if (ownerSession) {
      try {
        const claimed = await this.json<{ hostId?: string; incarnation?: string; detachGraceMs?: number }>(base, "POST", `/v1/guests/${encodeURIComponent(computerId)}/attach`, {
          body: { ownerSession, ...(expectedOwnerSession ? { expectedOwnerSession } : {}) },
        });
        if (claimed.incarnation) incarnation = claimed.incarnation;
        if (typeof claimed.detachGraceMs === "number" && Number.isInteger(claimed.detachGraceMs) && claimed.detachGraceMs >= 0 && claimed.detachGraceMs <= maxRunnerLeaseMs) {
          this.runnerGrace.set(base, claimed.detachGraceMs);
        }
      } catch (error) {
        // It ended between the listing and the claim.
        if (isGone(error)) return null;
        if (isReplaced(error)) {
          throw new CoordinatorError("not_running", `Another server process already took over this computer on runner ${hostId}.`, { cause: error });
        }
        throw error;
      }
    }
    return this.track(new RemoteGuest(this, base, list.hostId, computerId, {
      ...(incarnation ? { incarnation } : {}),
      ...(ownerSession ? { ownerSession } : {}),
    }));
  }

  renewHostLease(remainingMs: number, ownerSession?: string): void {
    const leaseMs = Math.min(maxRunnerLeaseMs, Math.max(remainingMs, this.detachGraceMs));
    const body = { remainingMs: leaseMs, ...(ownerSession ? { ownerSession } : {}) };
    for (const base of this.urls) {
      void this.request(base, "POST", "/v1/lease/renew", { body, timeoutMs: Math.min(10_000, Math.max(1000, remainingMs)) })
        .then(() => {
          // Counted only once answered: renewals sent into an outage must not keep its guests alive here
          // forever. The answer's time bounds when the runner took it, so the hold is never cut short.
          const heldUntil = Date.now() + Math.max(leaseMs, this.runnerGrace.get(base) ?? 0);
          if (heldUntil > (this.leaseHeldUntil.get(base) ?? 0)) this.leaseHeldUntil.set(base, heldUntil);
        })
        .catch(error => this.log("could not renew the host lease on a computer runner", { runner: base, error: String(error) }));
    }
  }

  private track(guest: RemoteGuest) {
    let guests = this.live.get(guest.base);
    if (!guests) this.live.set(guest.base, guests = new Map());
    guests.get(guest.computerId)?.markExited(undefined);
    guests.set(guest.computerId, guest);
    this.lastReached.set(guest.base, Date.now());
    void guest.exited.then(() => this.untrack(guest));
    this.poller ??= setInterval(() => void this.poll(), this.exitPollMs);
    this.poller.unref?.();
    return guest;
  }

  private untrack(guest: RemoteGuest) {
    const guests = this.live.get(guest.base);
    if (guests?.get(guest.computerId) === guest) guests.delete(guest.computerId);
    if (guests && !guests.size) this.live.delete(guest.base);
    if (!this.live.size && this.poller) {
      clearInterval(this.poller);
      this.poller = undefined;
    }
  }

  /**
   * When the guests of a runner that stopped answering are treated as gone: after `unreachableExitMs`
   * of silence, and never while the runner may still keep them alive on its detach grace or on a lease
   * this provider asked for. Until then an outage that heals finds the same guests still running.
   */
  private unreachableDeadline(base: string): number {
    const lastReached = this.lastReached.get(base) ?? 0;
    const graceMs = this.runnerGrace.get(base);
    const silentMs = Math.max(this.unreachableExitMs, graceMs === undefined ? 0 : graceMs + runnerHoldMarginMs);
    return Math.max(lastReached + silentMs, (this.leaseHeldUntil.get(base) ?? 0) + runnerHoldMarginMs);
  }

  /**
   * Ends the handles of guests their runner no longer lists or now runs as another incarnation, or
   * whose runner has been silent past `unreachableDeadline`.
   */
  private async poll() {
    if (this.polling) return;
    this.polling = true;
    try {
      await Promise.all([...this.live.entries()].map(async ([base, guests]) => {
        let list: GuestList;
        try { list = await this.guestsOn(base); }
        catch (error) {
          if (Date.now() < this.unreachableDeadline(base)) return;
          this.log("a computer runner has not answered for too long; its guests are treated as gone", { runner: base, error: String(error) });
          for (const guest of [...guests.values()]) guest.markExited("The computer's runner stopped answering.");
          return;
        }
        const running = new Map(list.items.map(item => [item.computerId, item]));
        for (const guest of [...guests.values()]) {
          const listed = running.get(guest.computerId);
          if (!listed) guest.markExited(goneMessage);
          else if (guest.incarnation && listed.incarnation && listed.incarnation !== guest.incarnation) guest.markExited(incarnationReplacedMessage);
        }
      }));
    } finally {
      this.polling = false;
    }
  }
}

export class RemoteGuest implements Guest {
  readonly exited: Promise<string | void>;
  readonly disk?: PreparedDisk;
  /** The runner's token for this run of the guest; every op names it, so none reaches a later run. */
  readonly incarnation?: string;
  /** The session this handle claimed the guest as. */
  readonly ownerSession?: string;
  readonly resumed?: boolean;
  readonly resumeFallbackReason?: string;
  private resolveExited!: (reason: string | void) => void;
  private ended = false;
  private readonly activeStdio = new Set<(reason: string) => void>();
  private readonly path: string;
  readonly provider: RemoteComputerProvider;
  readonly base: string;
  readonly hostId: string;
  readonly computerId: string;

  constructor(provider: RemoteComputerProvider, base: string, hostId: string, computerId: string,
    options: { disk?: PreparedDisk; incarnation?: string; ownerSession?: string; resumed?: boolean; resumeFallbackReason?: string } = {}) {
    this.provider = provider;
    this.base = base;
    this.hostId = hostId;
    this.computerId = computerId;
    if (options.disk) this.disk = options.disk;
    if (options.incarnation) this.incarnation = options.incarnation;
    if (options.ownerSession) this.ownerSession = options.ownerSession;
    if (options.resumed) this.resumed = true;
    if (options.resumeFallbackReason) this.resumeFallbackReason = options.resumeFallbackReason;
    this.path = `/v1/guests/${encodeURIComponent(computerId)}`;
    this.exited = new Promise(resolve => { this.resolveExited = resolve; });
  }

  markExited(reason: string | undefined) {
    if (this.ended) return;
    this.ended = true;
    for (const stop of [...this.activeStdio]) {
      stop(reason ?? goneMessage);
    }
    this.activeStdio.clear();
    this.resolveExited(reason);
  }

  private check() {
    if (this.ended) throw new CoordinatorError("not_running", "The computer has stopped.");
  }

  /** Headers naming this run of the guest, so the runner refuses an op meant for an earlier one. */
  private get fence(): Record<string, string> {
    return {
      ...(this.incarnation ? { "x-botyard-incarnation": this.incarnation } : {}),
      ...(this.ownerSession ? { "x-botyard-owner-session": this.ownerSession } : {}),
    };
  }

  /** The body for stop and kill: the runner ends the guest only while it is still this run. */
  private get fenceBody(): { ownerSession?: string; incarnation?: string } | undefined {
    if (!this.incarnation && !this.ownerSession) return undefined;
    return { ...(this.ownerSession ? { ownerSession: this.ownerSession } : {}), ...(this.incarnation ? { incarnation: this.incarnation } : {}) };
  }

  /**
   * A guest op; a 404 means the runner no longer has the guest, and a 409 that it runs another
   * incarnation of it or another session owns it. Either ends this handle.
   */
  private async call(method: "GET" | "POST", op: string, options: {
    body?: unknown; stream?: ReadableStream<Uint8Array>; headers?: Record<string, string>; signal?: AbortSignal; timeoutMs?: number; headersOnly?: boolean;
  } = {}) {
    this.check();
    try {
      return await this.provider.request(this.base, method, `${this.path}/${op}`, { ...options, headers: { ...options.headers, ...this.fence } });
    } catch (error) {
      if (isGone(error)) {
        this.markExited(goneMessage);
        throw new CoordinatorError("not_running", "The computer has stopped.", { cause: error });
      }
      if (isReplaced(error)) {
        this.markExited(replacedMessage);
        throw new CoordinatorError("not_running", replacedMessage, { cause: error });
      }
      throw error;
    }
  }

  async exec(command: string, options: ExecOptions): Promise<ExecResult> {
    const { signal, ...wire } = options;
    const response = await this.call("POST", "exec", {
      body: { command, options: wire }, timeoutMs: (wire.timeoutMs ?? 60_000) + execGraceMs, ...(signal ? { signal } : {}),
    });
    return await response.json() as ExecResult;
  }

  async readFile(path: string, options?: { signal?: AbortSignal }): Promise<Uint8Array> {
    const response = await this.call("POST", "read", { body: { path }, ...(options?.signal ? { signal: options.signal } : {}) });
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > guestFileLimit) {
      await response.body?.cancel().catch(() => {});
      throw new Error("The guest file exceeds 5 MiB.");
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    if (response.body) {
      for await (const chunk of response.body) {
        total += chunk.byteLength;
        if (total > guestFileLimit) throw new Error("The guest file exceeds 5 MiB.");
        chunks.push(chunk);
      }
    }
    return new Uint8Array(Buffer.concat(chunks));
  }

  async writeFile(path: string, content: string | Uint8Array, options?: { signal?: AbortSignal }): Promise<void> {
    const contentBase64 = Buffer.from(content).toString("base64");
    await this.call("POST", "write", { body: { path, contentBase64 }, ...(options?.signal ? { signal: options.signal } : {}) });
  }

  async exportFile(path: string, target: string, options: { maxBytes: number; timeoutMs: number; signal?: AbortSignal }): Promise<{ bytes: number }> {
    const { maxBytes, timeoutMs, signal: callerSignal } = options;
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = callerSignal ? AbortSignal.any([timeoutSignal, callerSignal]) : timeoutSignal;
    let response: Response;
    try {
      response = await this.call("POST", "export", {
        body: { path, maxBytes, timeoutMs },
        timeoutMs: timeoutMs + execGraceMs,
        headersOnly: true,
        signal,
      });
    } catch (error) {
      if (error instanceof CoordinatorError) throw error;
      if (callerSignal?.aborted) throw error;
      if (error instanceof RunnerError) {
        if (error.code === "export_too_large" || error.status === 413) throw new ExportError("too_large");
        if (error.code === "export_timeout" || error.code === "timeout" || error.status === 408) throw new ExportError("timeout");
        if (error.code === "export_unreadable" || error.status === 422) throw new ExportError("unreadable");
      }
      throw new ExportError(timeoutSignal.aborted ? "timeout" : "unreadable");
    }
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => {});
      throw new ExportError("too_large");
    }
    const out = await open(target, "wx", 0o600);
    let bytes = 0;
    try {
      if (response.body) {
        await response.body.pipeTo(new WritableStream<Uint8Array>({
          async write(chunk) {
            if (chunk.byteLength > maxBytes - bytes) throw new ExportError("too_large");
            bytes += chunk.byteLength;
            await out.write(chunk);
          },
        }), { signal });
      }
      await out.close();
      return { bytes };
    } catch (error) {
      await out.close().catch(() => {});
      await rm(target, { force: true });
      if (callerSignal?.aborted) throw error;
      if (error instanceof ExportError) throw error;
      throw new ExportError(timeoutSignal.aborted ? "timeout" : "unreadable");
    }
  }

  async importFile(source: string, path: string, options: { timeoutMs: number; signal?: AbortSignal; keepFreeBytes?: number }): Promise<{ bytes: number }> {
    const { timeoutMs, signal: callerSignal, keepFreeBytes } = options;
    const timeoutSignal = AbortSignal.timeout(timeoutMs + execGraceMs);
    const signal = callerSignal ? AbortSignal.any([timeoutSignal, callerSignal]) : timeoutSignal;
    const file = await open(source, "r");
    try {
      const { size } = await file.stat();
      const stream = Readable.toWeb(file.createReadStream({ autoClose: false })) as ReadableStream<Uint8Array>;
      const response = await this.call("POST", "file/import", {
        stream,
        headers: {
          "x-botyard-bytes": String(size), "x-botyard-timeout-ms": String(timeoutMs), "x-botyard-path": encodeURIComponent(path),
          ...(keepFreeBytes !== undefined ? { "x-botyard-keep-free-bytes": String(keepFreeBytes) } : {}),
        },
        timeoutMs: Infinity,
        signal,
      });
      return await response.json() as { bytes: number };
    } catch (error) {
      if (error instanceof CoordinatorError || callerSignal?.aborted) throw error;
      if (error instanceof RunnerError) {
        if (error.code === "import_exists") throw new ImportError("exists");
        if (error.code === "import_timeout" || error.status === 408) throw new ImportError("timeout");
        if (error.code === "import_unwritable") throw new ImportError("unwritable");
        // The runner's sentence names only sizes.
        if (error.code === "insufficient_storage") throw new CoordinatorError("capacity", error.message);
      }
      if (timeoutSignal.aborted) throw new ImportError("timeout");
      throw error;
    } finally {
      await file.close();
    }
  }

  async sync(copy: string): Promise<void> {
    await this.call("POST", "sync", { body: { copy }, timeoutMs: syncTimeoutMs });
  }

  async stats(): Promise<GuestStats> {
    const response = await this.call("GET", "stats");
    return await response.json() as GuestStats;
  }

  /** Calls a stdio route on the runner without marking the guest exited on session-level 404/409s. */
  private async stdioCall(method: "GET" | "POST", op: string, options: {
    body?: unknown; rawBody?: Uint8Array; headers?: Record<string, string>; signal?: AbortSignal; timeoutMs?: number; headersOnly?: boolean;
  } = {}): Promise<Response> {
    this.check();
    try {
      return await this.provider.request(this.base, method, `${this.path}/stdio/${op}`, {
        ...options,
        headers: { ...options.headers, ...this.fence },
      });
    } catch (error) {
      if (error instanceof RunnerError) {
        if (error.code === "spawn_not_found") throw new SpawnError("not_found");
        if (error.code === "spawn_permission_denied") throw new SpawnError("permission_denied");
        if (error.code === "spawn_limit_exceeded") throw new SpawnError("limit_exceeded");
        if (error.code === "spawn_invalid") throw new SpawnError("invalid");
        if (error.code === "stdio_not_found" || error.code === "stdio_already_attached") throw error;
        // Version skew: an older runner without /stdio/* routes answers 404 with code "not_found".
        // Do not mark a healthy computer as exited on a missing route.
        if (error.status === 404 && error.code === "not_found") {
          throw new Error("This computer runner does not support stdio processes.");
        }
        if (isGone(error)) {
          this.markExited(goneMessage);
          throw new CoordinatorError("not_running", "The computer has stopped.", { cause: error });
        }
        if (isReplaced(error)) {
          this.markExited(replacedMessage);
          throw new CoordinatorError("not_running", replacedMessage, { cause: error });
        }
      }
      throw error;
    }
  }

  async spawn(command: string, args: string[], options: TerminalOptions = {}): Promise<GuestProcess> {
    this.check();
    options.signal?.throwIfAborted();
    const openResp = await this.stdioCall("POST", "open", {
      body: {
        command,
        args,
        ...(options.terminal && { terminal: options.terminal }),
        ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
        ...(options.env !== undefined ? { env: options.env } : {}),
        ...this.fenceBody,
      },
      timeoutMs: 30_000,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    const { sessionId } = await openResp.json() as { sessionId?: string };
    if (!sessionId) throw new Error("Runner did not return a stdio session id.");
    const encodedId = encodeURIComponent(sessionId);

    // AbortController for the long-lived stream; options.signal only cancels the initial handshake.
    const streamAbort = new AbortController();
    const onSpawnAbort = () => streamAbort.abort(options.signal?.reason);
    options.signal?.addEventListener("abort", onSpawnAbort, { once: true });
    let streamResp: Response;
    try {
      streamResp = await this.stdioCall("GET", `${encodedId}/stream`, {
        headersOnly: true,
        timeoutMs: 30_000,
        signal: streamAbort.signal,
      });
    } catch (error) {
      options.signal?.removeEventListener("abort", onSpawnAbort);
      void this.provider.request(this.base, "POST", `${this.path}/stdio/${encodedId}/close`, {
        body: this.fenceBody ?? {},
        headers: this.fence,
        timeoutMs: 5_000,
      }).catch(() => {});
      throw error;
    }
    options.signal?.removeEventListener("abort", onSpawnAbort);
    if (!streamResp.body) {
      void this.provider.request(this.base, "POST", `${this.path}/stdio/${encodedId}/close`, {
        body: this.fenceBody ?? {},
        headers: this.fence,
        timeoutMs: 5_000,
      }).catch(() => {});
      throw new Error("Runner returned an empty stdio stream.");
    }

    const decoder = new TextDecoder();
    let closeRemotePromise: Promise<void> | undefined;
    const closeRemote = () => {
      if (!closeRemotePromise) {
        this.activeStdio.delete(onGuestExit);
        if (!streamAbort.signal.aborted) streamAbort.abort();
        closeRemotePromise = this.ended
          ? Promise.resolve()
          : this.provider.request(this.base, "POST", `${this.path}/stdio/${encodedId}/close`, {
              body: this.fenceBody ?? {},
              headers: this.fence,
              timeoutMs: 5_000,
            }).then(() => {}, () => {});
      }
      return closeRemotePromise;
    };

    const controller = createGuestProcessController({
      write: async (data, writeSignal) => {
        try {
          await this.stdioCall("POST", `${encodedId}/write`, {
            rawBody: data,
            timeoutMs: 15_000,
            ...(writeSignal ? { signal: writeSignal } : {}),
          });
        } catch (error) {
          if (error instanceof RunnerError && error.code === "stdio_not_found") {
            controller.emitClose("closed");
            throw new CoordinatorError("not_running", "The guest stdio process is closed.", { cause: error });
          }
          throw error;
        }
      },
      close: closeRemote,
    });

    const onGuestExit = (reason: string) => {
      if (!streamAbort.signal.aborted) streamAbort.abort();
      controller.emitClose(reason);
    };
    this.activeStdio.add(onGuestExit);

    void readStdioFrames(
      streamResp.body,
      (type, payload) => {
        if (type === STDIO_FRAME_STDOUT) {
          controller.pushData(payload);
        } else if (type === STDIO_FRAME_STDERR) {
          controller.pushStderr(payload);
        } else if (type === STDIO_FRAME_CLOSED) {
          this.activeStdio.delete(onGuestExit);
          controller.emitClose(decoder.decode(payload) || "closed");
        }
      },
      streamAbort.signal,
    ).catch(() => {
      void closeRemote();
      controller.emitClose(streamAbort.signal.aborted ? "closed" : "stream_error");
    }).finally(() => {
      this.activeStdio.delete(onGuestExit);
      controller.emitClose("eof");
    });

    return controller.process;
  }

  /** Calls a browser route on the runner without marking the guest replaced on browser-level 409s (stale_fence/consent_invalidated). */
  private async browserCall(method: "GET" | "POST", op: string, options: {
    body?: unknown; headers?: Record<string, string>; signal?: AbortSignal; timeoutMs?: number; headersOnly?: boolean;
  } = {}): Promise<Response> {
    this.check();
    try {
      return await this.provider.request(this.base, method, `${this.path}/browser/${op}`, {
        ...options,
        headers: { ...options.headers, ...this.fence },
      });
    } catch (error) {
      if (error instanceof RunnerError) {
        if (
          error.code === "stale_fence"
          || error.code === "lifecycle_fenced"
          || error.code === "consent_invalidated"
          || error.code === "control_conflict"
          || error.code === "private_takeover"
          || error.code === "sensitive_field"
          || error.code === "stale_ref"
          || error.code === "invalid_url"
          || error.code === "insufficient_memory"
          || error.code === "input_timeout"
        ) {
          throw new BrowserDriverError(error.code, error.message, { cause: error });
        }
        if (isGone(error)) {
          this.markExited(goneMessage);
          throw new CoordinatorError("not_running", "The computer has stopped.", { cause: error });
        }
        if (isReplaced(error)) {
          this.markExited(replacedMessage);
          throw new CoordinatorError("not_running", replacedMessage, { cause: error });
        }
      }
      throw error;
    }
  }

  private async decodeObservationResponse(response: Response): Promise<BrowserObservation> {
    const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
    if (contentType.includes("application/vnd.botyard.observation")) {
      const buf = new Uint8Array(await response.arrayBuffer());
      if (buf.byteLength < 8) {
        throw new BrowserDriverError("protocol", "Runner browser observation payload was truncated.");
      }
      const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
      const metaLen = view.getUint32(0, false);
      if (8 + metaLen > buf.byteLength) {
        throw new BrowserDriverError("protocol", "Runner browser observation metadata length out of bounds.");
      }
      const meta = JSON.parse(Buffer.from(buf.buffer, buf.byteOffset + 4, metaLen).toString("utf8")) as Omit<BrowserObservation, "screenshot">;
      const jpegLen = view.getUint32(4 + metaLen, false);
      const jpegStart = 8 + metaLen;
      if (jpegStart + jpegLen > buf.byteLength) {
        throw new BrowserDriverError("protocol", "Runner browser observation screenshot length out of bounds.");
      }
      const screenshot = jpegLen > 0 ? buf.slice(jpegStart, jpegStart + jpegLen) : undefined;
      return { ...meta, ...(screenshot ? { screenshot } : {}) };
    }
    return await response.json() as BrowserObservation;
  }

  readonly browser: GuestBrowser = {
    observe: async (conversationId, options) => {
      const response = await this.browserCall("POST", "observe", {
        body: {
          conversationId,
          screenshot: options.screenshot,
          fence: options.fence,
          ...(options.profile ? { profile: options.profile } : {}),
          ...(options.redact !== undefined ? { redact: options.redact } : {}),
          ...this.fenceBody,
        },
        timeoutMs: 45_000,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      return this.decodeObservationResponse(response);
    },
    act: async (conversationId, action: BrowserAction, fence: BrowserFence, options?: { profile?: BrowserProfileScope; signal?: AbortSignal }) => {
      const response = await this.browserCall("POST", "act", {
        body: {
          conversationId,
          action,
          fence,
          ...(options?.profile ? { profile: options.profile } : {}),
          ...this.fenceBody,
        },
        timeoutMs: 45_000,
        ...(options?.signal ? { signal: options.signal } : {}),
      });
      return this.decodeObservationResponse(response);
    },
    prewarm: async (options) => {
      this.check();
      const q = new URLSearchParams(options?.profile ? { profile: options.profile } : {});
      // Straight to the runner, not browserCall: a runner too old to know this route answers 404,
      // which browserCall would read as the guest having gone.
      await this.provider.request(this.base, "POST", `${this.path}/browser/prewarm?${q.toString()}`, {
        headers: this.fence,
        timeoutMs: 120_000,
        ...(options?.signal ? { signal: options.signal } : {}),
      });
    },
    info: async (conversationId, options) => {
      const q = new URLSearchParams({ session: conversationId, ...(options?.profile ? { profile: options.profile } : {}) });
      const response = await this.browserCall("GET", `info?${q.toString()}`, {
        ...(options?.signal ? { signal: options.signal } : {}),
      });
      return await response.json() as { url?: string; origin?: string; title?: string; targetId?: string; mode?: import("@botyard/core").ScreenMode; epoch?: number };
    },
    control: async (conversationId, options) => {
      const response = await this.browserCall("POST", "control", {
        body: {
          conversationId,
          action: options.action,
          epoch: options.epoch,
          ...(options.controllerSession !== undefined ? { controllerSession: options.controllerSession } : {}),
          ...(options.userId !== undefined ? { userId: options.userId } : {}),
          ...(options.profile ? { profile: options.profile } : {}),
          ...(options.expectedOrigin !== undefined ? { expectedOrigin: options.expectedOrigin } : {}),
          ...(options.expectedTargetId !== undefined ? { expectedTargetId: options.expectedTargetId } : {}),
          ...(options.force ? { reconcile: true } : {}),
          ...(options.rollback !== undefined ? { rollback: options.rollback } : {}),
          ...this.fenceBody,
        },
        timeoutMs: 45_000,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      const parsed = await response.json() as {
        ok: true;
        epoch: number;
        url?: string;
        origin?: string;
        title?: string;
        targetId?: string;
        observation?: Omit<BrowserObservation, "screenshot"> & { screenshotBase64?: string };
      };
      if (parsed.observation) {
        const { screenshotBase64, ...restObs } = parsed.observation;
        const screenshot = screenshotBase64 ? new Uint8Array(Buffer.from(screenshotBase64, "base64")) : undefined;
        return {
          ...parsed,
          observation: { ...restObs, ...(screenshot ? { screenshot } : {}) },
        };
      }
      return parsed as { ok: true; epoch: number; url?: string; origin?: string; title?: string; targetId?: string };
    },
    input: async (conversationId, options: { fence: BrowserFence; events: BrowserInputEvent[]; signal?: AbortSignal }) => {
      const response = await this.browserCall("POST", "input", {
        body: {
          conversationId,
          fence: options.fence,
          events: options.events,
          ...this.fenceBody,
        },
        ...(options.signal ? { signal: options.signal } : {}),
      });
      return await response.json() as { ok: true; epoch: number };
    },
    frames: async (conversationId, options): Promise<ReadableStream<ScreenFrame>> => {
      const q = new URLSearchParams({ session: conversationId, ...(options.profile ? { profile: options.profile } : {}) });
      const headers: Record<string, string> = {};
      if (options.fence) {
        headers["x-botyard-browser-actor"] = options.fence.actor;
        headers["x-botyard-browser-epoch"] = String(options.fence.epoch);
        if (options.fence.controllerSession) headers["x-botyard-browser-controller"] = options.fence.controllerSession;
        if (options.fence.userId) headers["x-botyard-browser-user"] = options.fence.userId;
      }
      const response = await this.browserCall("GET", `frames?${q.toString()}`, {
        headers,
        headersOnly: true,
        signal: options.signal,
      });
      if (!response.body) throw new BrowserDriverError("not_running", "Runner returned an empty browser frame stream.");
      return decodeScreenFrames(response.body, options.signal);
    },
  };

  /** Throws when the runner now runs another incarnation, so no snapshot is taken of a disk that one is using. */
  async stop(): Promise<void> {
    if (this.ended) return;
    const body = this.fenceBody;
    try { await this.provider.request(this.base, "POST", `${this.path}/stop`, { timeoutMs: 120_000, ...(body ? { body } : {}) }); }
    catch (error) {
      if (isReplaced(error)) {
        this.markExited(replacedMessage);
        throw new CoordinatorError("not_running", replacedMessage, { cause: error });
      }
      if (!isGone(error)) throw error;
    }
    this.markExited(undefined);
  }

  /** Ends this run of the guest. Another incarnation the runner runs instead is left alone: this one is gone either way. */
  async kill(): Promise<void> {
    if (this.ended) return;
    const body = this.fenceBody;
    try { await this.provider.request(this.base, "POST", `${this.path}/kill`, body ? { body } : {}); }
    catch (error) { if (!isGone(error) && !isReplaced(error)) throw error; }
    this.markExited(undefined);
  }
}
