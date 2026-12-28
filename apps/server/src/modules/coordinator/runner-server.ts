// Standalone HTTP RPC server for Botyard's VM runner role (BOTYARD_ROLE=runner).
// Holds zero API store/database or OIDC/auth credentials — only the bearer token shared
// with API servers and the local VM provider (per-turn guest stdio env vars are forwarded
// transiently to the guest process in memory and never persisted or logged).
import { dimensions } from "./terminal-schema.ts";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import { lstat, mkdir, open, readdir, realpath, rename, rm, stat, statfs } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { serve, type ServerType } from "@hono/node-server";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { BrowserInputEventSchema, BrowserProfileScope, ComputerSpec, CoordinatorError, type BrowserAction, type BrowserFence, type BrowserObservation, type GuestProcess } from "@botyard/core";
import { HttpError } from "../../context.ts";
import { createLogger } from "../../lib/logger.ts";
import { HEADERS_TIMEOUT_MS, requestDeadline } from "../../lib/request-deadline.ts";
import { createTelemetry, observabilityMiddleware } from "../../lib/telemetry.ts";
import { requireChromiumImage } from "./alpine-image.ts";
import { BrowserDriver, BrowserDriverError } from "./browser.ts";
import { MiB } from "./disk.ts";
import { clearDiskStamp, readDiskStamp, writeDiskStamp, type DiskStamp } from "./disk-stamp.ts";
import {
  clearKwsnapSidecar, fileStampOf, MAX_MEMORY_SAVE_BYTES, memorySaveEncoding,
  packMemoryFile, readKwsnapSidecar, unpackMemoryStream, writeKwsnapSidecar,
} from "./memory-save.ts";
import { MockProvider } from "./mock.ts";
import { localAddresses, parseNetAllow, type NetPolicySpec } from "./netfilter.ts";
import {
  DEFAULT_DETACH_GRACE_MS, MAX_DETACH_GRACE_MS, ExportError, ImportError, SpawnError, parseDetachGraceMsValue,
  deadline, guestFileLimit, type ComputerProvider, type Guest, type GuestBrowser, type GuestStats, type RestoreMemoryOptions, type RunnerDiskInfo, type RunningGuestInfo,
} from "./provider.ts";
import { encodeScreenFrame } from "./screen-hub.ts";
import { isSnapshotEncoding, packImage, stallTimer, transferStallMs, unpackImage } from "./snapshot.ts";
import {
  MAX_GUEST_STDIO_SESSIONS, STDIO_FRAME_CLOSED, STDIO_FRAME_HEARTBEAT, STDIO_FRAME_STDERR, STDIO_FRAME_STDOUT,
  STDIO_MAX_BUFFER_BYTES, encodeStdioChunks, encodeStdioFrame,
} from "./stdio-pipe.ts";
import { parseAlpineVcpus, UnkernelProvider, workerLauncher } from "./unkernel.ts";

const COMPUTER_ID_RE = /^[A-Za-z0-9_.-]{1,128}$/;
const DISK_UID_RE = /^[0-9a-zA-Z_-]{1,128}$/;
const DEFAULT_MAX_STAGED_MEMORIES = 8;
/** Enough room for a 5 MiB binary file base64-encoded (~6.67 MiB) plus JSON framing, and over-limit checks. */
const RUNNER_BODY_LIMIT = 16 * 1024 * 1024;
/** Generous upper bound for logical disk size declared on snapshot import (100 GiB). */
const MAX_SNAPSHOT_IMPORT_BYTES = 100 * 1024 * MiB;
const DEFAULT_POWEROFF_MS = 20_000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 100_000;
const DEFAULT_RUNNER_PORT = 8788;
/**
 * How long a guest outlives its API server's last heartbeat. Covers an API rollout or crash:
 * the replacement reattaches (`/attach`) within this window, so the child watchdog never fires.
 */
export const DEFAULT_RUNNER_DETACH_GRACE_MS = DEFAULT_DETACH_GRACE_MS;
/** Upper bound for the detach grace and for any single lease renewal (30 min). */
export const MAX_RUNNER_LEASE_MS = MAX_DETACH_GRACE_MS;

export type RunnerLogger = (scope: string, message: string, extra?: Record<string, unknown>) => void;

const STDIO_SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
/** Reap a runner stdio session if the API never opens its `/stream` within this window. */
const STDIO_UNCLAIMED_MS = 30_000;
/** Heartbeat interval on open runner stdio streams so idle proxies do not drop the connection. */
const STDIO_HEARTBEAT_MS = 15_000;

/** High-water mark for the Web ReadableStream queue on an attached stdio stream (256 KiB). */
const STDIO_STREAM_HIGH_WATER_BYTES = 256 * 1024;

interface RunnerStdioSession {
  id: string;
  proc: GuestProcess;
  attached: boolean;
  closed: boolean;
  forceClosing: boolean;
  closeReason?: string;
  pendingFrames: Uint8Array[];
  pendingBytes: number;
  streamController?: ReadableStreamDefaultController<Uint8Array>;
  heartbeatTimer?: ReturnType<typeof setInterval>;
  unclaimedTimer?: ReturnType<typeof setTimeout>;
  close(reason: string): Promise<void>;
}

export interface RunningGuestEntry {
  computerId: string;
  guest: Guest;
  browser?: GuestBrowser;
  stdioSessions?: Map<string, RunnerStdioSession>;
  pendingStdioOpens?: number;
  spec: ComputerSpec;
  disk: string;
  bootedAt: number;
  incarnation: string;
  ownerSession?: string;
  suspending?: { done: Promise<void>; abort(): void };
}

interface OwnerAssignableProvider extends ComputerProvider {
  setOwnerSession?(computerId: string, ownerSession: string | undefined): void;
}

export interface RunnerAppOptions {
  hostId: string;
  token: string;
  dataDir: string;
  provider: ComputerProvider;
  maxConcurrent?: number;
  log?: RunnerLogger;
  /** How long each guest gets to power off cleanly during shutdown before kill(). Default 20 s. */
  shutdownPoweroffMs?: number;
  /**
   * Minimum watchdog window granted to a guest on boot, reattach and every lease renewal, so it survives
   * its API server going away for that long. 0 disables it (the child keeps its own 25 s default). Default 5 min.
   */
  detachGraceMs?: number;
  /** Tests: reads the free space of the data volume. Default: statfs. */
  statfs?: (path: string) => Promise<{ bavail: number; bsize: number }>;
  /** Maximum number of staged memory saves kept on this runner at once. Default 8. */
  maxStagedMemories?: number;
}

export interface RunnerApp {
  app: Hono;
  shutdown(): Promise<void>;
  guests: Map<string, RunningGuestEntry>;
  /** Settles once the files earlier runs left from copies into or out of guests are gone; how many there were. */
  stagingSwept: Promise<number>;
}

export interface StartRunnerOptions {
  /** Override the constructed provider (tests). */
  provider?: ComputerProvider;
  /** Attach SIGINT/SIGTERM handlers. Default true. */
  registerSignals?: boolean;
  /** Custom logger. */
  log?: RunnerLogger;
}

export interface StartedRunner extends RunnerApp {
  hostId: string;
  port: number;
  server: ServerType;
  /** Stops listening and shuts down all running guests. */
  close(): Promise<void>;
}

const fenceFields = {
  incarnation: z.string().min(1).max(256).optional(),
  ownerSession: z.string().min(1).max(256).optional(),
};

const fenceBodySchema = z.object(fenceFields);

const bootBodySchema = z.object({
  spec: ComputerSpec,
  disk: z.string().optional(),
  keepFreeBytes: z.number().int().nonnegative().optional(),
  cold: z.boolean().optional(),
  ownerSession: z.string().min(1).max(256).optional(),
  incarnation: z.string().trim().min(1).max(256).optional(),
  restoreMemory: z.object({
    token: z.string().min(1).max(256),
    diskUid: z.string().regex(DISK_UID_RE),
    diskGen: z.number().int().nonnegative(),
    cdpSessionId: z.string().min(1).max(256).optional(),
    cdpUserDataDir: z.string().min(1).max(1024).optional(),
  }).optional(),
});

const attachBodySchema = z.object({
  ownerSession: z.string().trim().min(1, "ownerSession is required").max(256),
  expectedOwnerSession: z.string().trim().min(1).max(256).optional(),
});

const execOptionsSchema = z.object({
  cwd: z.string().optional(),
  env: z.record(z.string(), z.string()).optional(),
  timeoutMs: z.number().int().positive().optional(),
  user: z.string().optional(),
  input: z.string().optional(),
});

const execBodySchema = z.object({
  command: z.string(),
  options: execOptionsSchema.default({}),
  ...fenceFields,
});

const stdioOpenBodySchema = z.object({
  terminal: dimensions.optional(),
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  cwd: z.string().min(1).optional(),
  env: z.record(z.string(), z.string()).optional(),
  ...fenceFields,
});

const readBodySchema = z.object({
  path: z.string().min(1),
  ...fenceFields,
});

const writeBodySchema = z.object({
  path: z.string().min(1),
  contentBase64: z.string(),
  ...fenceFields,
});

const exportBodySchema = z.object({
  path: z.string().min(1),
  maxBytes: z.number().int().positive(),
  timeoutMs: z.number().int().positive(),
  ...fenceFields,
});

const syncBodySchema = z.object({
  copy: z.string().min(1),
  ...fenceFields,
});

const renewLeaseBodySchema = z.object({
  remainingMs: z.number().finite().nonnegative().max(MAX_RUNNER_LEASE_MS),
  ownerSession: z.string().optional(),
});

const snapshotExportBodySchema = z.object({
  live: z.boolean().optional(),
  ...fenceFields,
});

const browserFenceSchema = z.object({
  actor: z.enum(["bot", "human"]),
  /** Monotonic generation / epoch validated at runner dispatch. */
  epoch: z.number().int().nonnegative(),
  userId: z.string().max(128).optional(),
  controllerSession: z.string().min(1).max(256).optional(),
  targetId: z.string().max(256).optional(),
  refsEpoch: z.number().int().nonnegative().optional(),
}).refine((val) => val.actor !== "human" || Boolean(val.controllerSession), {
  message: "controllerSession is required for human fences.",
});

const browserActionSchema: z.ZodType<BrowserAction> = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("open"), url: z.string().min(1).max(4096), newTab: z.boolean().optional() }),
  z.object({
    kind: z.literal("click"),
    ref: z.string().max(32).optional(),
    x: z.number().finite().optional(),
    y: z.number().finite().optional(),
    button: z.enum(["left", "right", "middle"]).optional(),
    double: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal("type"),
    text: z.string().max(2000),
    ref: z.string().max(32).optional(),
    submit: z.boolean().optional(),
    clear: z.boolean().optional(),
  }),
  z.object({ kind: z.literal("key"), keys: z.string().min(1).max(64) }),
  z.object({ kind: z.literal("scroll"), dx: z.number().finite().optional(), dy: z.number().finite().optional(), ref: z.string().max(32).optional() }),
  z.object({ kind: z.literal("wait"), ms: z.number().int().min(0).max(10_000).optional(), text: z.string().max(500).optional() }),
  z.object({ kind: z.literal("back") }),
  z.object({ kind: z.literal("tabs"), select: z.number().int().min(0).max(64).optional() }),
]);

const browserObserveBodySchema = z.object({
  conversationId: z.string().min(1).max(128),
  screenshot: z.boolean().default(false),
  redact: z.boolean().optional(),
  profile: BrowserProfileScope.optional(),
  fence: browserFenceSchema,
  ...fenceFields,
});

const browserActBodySchema = z.object({
  conversationId: z.string().min(1).max(128),
  action: browserActionSchema,
  profile: BrowserProfileScope.optional(),
  fence: browserFenceSchema,
  ...fenceFields,
});

const browserControlBodySchema = z.object({
  conversationId: z.string().min(1).max(128),
  action: z.enum(["take", "return"]),
  epoch: z.number().int().nonnegative(),
  controllerSession: z.string().min(1).max(256).optional(),
  userId: z.string().max(128).optional(),
  profile: BrowserProfileScope.optional(),
  expectedOrigin: z.string().max(500).optional(),
  expectedTargetId: z.string().max(256).optional(),
  /**
   * Ends a takeover no API process owns any more. There is no unconditional `force` on the wire: the driver
   * only honours this as compare-and-set on the exact current epoch.
   */
  reconcile: z.literal(true).optional(),
  rollback: z.boolean().optional(),
  ...fenceFields,
}).refine((val) => val.action !== "take" || Boolean(val.controllerSession), {
  message: "controllerSession is required when taking control.",
}).refine((val) => val.action === "return" || val.reconcile === undefined, {
  message: "reconcile only applies when returning control.",
});

const browserInputBodySchema = z.object({
  conversationId: z.string().min(1).max(128),
  fence: browserFenceSchema,
  events: z.array(BrowserInputEventSchema).min(1).max(200),
  ...fenceFields,
});

function defaultLog(scope: string, message: string, extra?: Record<string, unknown>) {
  console.log(`[${scope}] ${message}${extra ? ` ${JSON.stringify(extra)}` : ""}`);
}

/** Constant-time token comparison that never leaks length or first differing byte. */
function tokenEquals(actual: string, expected: string): boolean {
  const actualHash = createHash("sha256").update(actual).digest();
  const expectedHash = createHash("sha256").update(expected).digest();
  return timingSafeEqual(actualHash, expectedHash);
}

/** Validates a computerId parameter against safe ASCII characters and rejects dot segments. */
export function validateComputerId(computerId: string): string {
  if (!COMPUTER_ID_RE.test(computerId) || computerId === "." || computerId === "..") {
    throw new HttpError(400, "invalid_computer_id", "Computer id must match ^[A-Za-z0-9_.-]{1,128}$ and must not be '.' or '..'.");
  }
  return computerId;
}

function isStrictlyInside(parentDir: string, candidate: string): boolean {
  const rel = relative(parentDir, candidate);
  return Boolean(rel) && rel !== "." && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function isSameOrInside(parentDir: string, candidate: string): boolean {
  const rel = relative(parentDir, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function computerDirectory(dataDir: string, computerId: string): string {
  const computersRoot = resolve(dataDir, "computers");
  const dir = resolve(computersRoot, computerId);
  if (!isStrictlyInside(computersRoot, dir)) {
    throw new HttpError(400, "invalid_computer_id", "Computer directory escapes the runner data directory.");
  }
  return dir;
}

/**
 * Resolves the local disk path for a guest under `dataDir/computers/<computerId>/`.
 * Uses the caller-provided disk path only when it is already an absolute path strictly
 * inside this computer's directory; otherwise computes `<computerDir>/data.img`.
 */
async function resolveLocalDiskPath(dataDir: string, computerId: string, requestedDisk: string | undefined): Promise<string> {
  const dir = computerDirectory(dataDir, computerId);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const fallback = join(dir, "data.img");
  if (!requestedDisk || requestedDisk.includes("\0") || !isAbsolute(requestedDisk)) {
    return fallback;
  }
  const candidate = resolve(requestedDisk);
  if (!isStrictlyInside(dir, candidate)) {
    return fallback;
  }
  // Reject symlink escape if parent or file already exists.
  const realDir = await realpath(dir);
  const parent = dirname(candidate);
  const realParent = await realpath(parent).catch(() => undefined);
  if (realParent && !isSameOrInside(realDir, realParent)) {
    return fallback;
  }
  const existing = await lstat(candidate).catch(() => undefined);
  if (existing?.isSymbolicLink()) {
    return fallback;
  }
  return candidate;
}

/** Validates that a sync destination stays strictly inside the computer's own directory without symlink escape. */
async function resolveSafeSyncTarget(dataDir: string, computerId: string, copy: string, liveDisk: string): Promise<string> {
  if (!copy || copy.includes("\0")) {
    throw new HttpError(400, "invalid_path", "Sync target must be a valid path inside the computer directory.");
  }
  const dir = computerDirectory(dataDir, computerId);
  const resolved = resolve(dir, copy);
  if (!isStrictlyInside(dir, resolved)) {
    throw new HttpError(400, "invalid_path", "Sync target must stay inside the computer's own directory.");
  }
  if (resolved === resolve(liveDisk)) {
    throw new HttpError(400, "invalid_path", "Sync target must not overwrite the active disk image.");
  }
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const realDir = await realpath(dir);
  // Walk existing ancestors of the destination to prevent symlink escapes.
  let probe = dirname(resolved);
  while (isSameOrInside(dir, probe)) {
    const statResult = await lstat(probe).catch(() => undefined);
    if (statResult) {
      if (statResult.isSymbolicLink()) {
        throw new HttpError(400, "invalid_path", "Sync target must not traverse a symbolic link.");
      }
      const realProbe = await realpath(probe);
      if (!isSameOrInside(realDir, realProbe)) {
        throw new HttpError(400, "invalid_path", "Sync target escapes the computer's own directory.");
      }
      break;
    }
    const next = dirname(probe);
    if (next === probe) break;
    probe = next;
  }
  const existing = await lstat(resolved).catch(() => undefined);
  if (existing?.isSymbolicLink()) {
    throw new HttpError(400, "invalid_path", "Sync target must not be a symbolic link.");
  }
  await mkdir(dirname(resolved), { recursive: true, mode: 0o700 });
  return resolved;
}

async function readJsonBody<S extends z.ZodType>(c: Context, schema: S): Promise<z.output<S>> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new HttpError(400, "invalid_json", "Request body is not valid JSON.");
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.length ? `${issue.path.join(".")}: ` : "";
    throw new HttpError(400, "invalid_request", `${where}${issue?.message ?? "Invalid request."}`);
  }
  return parsed.data;
}

async function readOptionalJsonBody<S extends z.ZodType>(c: Context, schema: S): Promise<z.output<S>> {
  const text = await c.req.text();
  let raw: unknown = {};
  if (text.trim().length > 0) {
    try {
      raw = JSON.parse(text);
    } catch {
      throw new HttpError(400, "invalid_json", "Request body is not valid JSON.");
    }
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.length ? `${issue.path.join(".")}: ` : "";
    throw new HttpError(400, "invalid_request", `${where}${issue?.message ?? "Invalid request."}`);
  }
  return parsed.data;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
}

function runnerErrorResponse(error: unknown): { status: number; body: { error: { code: string; message: string } } } {
  if (error instanceof HttpError) {
    return { status: error.status, body: { error: { code: error.code, message: error.message } } };
  }
  if (error instanceof CoordinatorError) {
    const status = error.code === "not_running" || error.code === "not_found"
      ? 404
      : error.code === "capacity" || error.code === "leased"
        ? 409
        : 500;
    return { status, body: { error: { code: error.code, message: error.message } } };
  }
  if (error instanceof ExportError) {
    const status = error.reason === "too_large" ? 413 : error.reason === "timeout" ? 408 : 422;
    return { status, body: { error: { code: `export_${error.reason}`, message: error.message } } };
  }
  if (error instanceof SpawnError) {
    const status = error.reason === "invalid" ? 400 : error.reason === "limit_exceeded" ? 429 : 422;
    return { status, body: { error: { code: `spawn_${error.reason}`, message: error.message } } };
  }
  if (isAbortError(error)) {
    return { status: 408, body: { error: { code: "aborted", message: error instanceof Error ? error.message : "The operation was aborted." } } };
  }
  if (error instanceof Error && /exceeds\s+5\s*MiB/i.test(error.message)) {
    return { status: 413, body: { error: { code: "file_too_large", message: error.message } } };
  }
  const message = error instanceof Error && error.message ? error.message : "Runner operation failed.";
  return { status: 500, body: { error: { code: "runner_error", message } } };
}

export function createRunnerApp(options: RunnerAppOptions): RunnerApp {
  if (!options.hostId.trim()) throw new Error("Runner hostId must be non-empty.");
  if (!options.token) throw new Error("Runner token must be non-empty.");
  if (options.maxConcurrent !== undefined && (!Number.isInteger(options.maxConcurrent) || options.maxConcurrent <= 0)) {
    throw new Error("Runner maxConcurrent must be a positive integer.");
  }
  const detachGraceMs = options.detachGraceMs ?? DEFAULT_RUNNER_DETACH_GRACE_MS;
  if (!Number.isInteger(detachGraceMs) || detachGraceMs < 0 || detachGraceMs > MAX_RUNNER_LEASE_MS) {
    throw new Error(`Runner detachGraceMs must be a whole number of milliseconds between 0 and ${MAX_RUNNER_LEASE_MS}.`);
  }

  const { hostId, token, dataDir, provider, maxConcurrent } = options;
  const log: RunnerLogger = options.log ?? defaultLog;
  const poweroffMs = options.shutdownPoweroffMs ?? DEFAULT_POWEROFF_MS;

  const guests = new Map<string, RunningGuestEntry>();
  const booting = new Map<string, { controller: AbortController; incarnation: string; ownerSession?: string }>();
  const importing = new Set<string>();
  const diskLocks = new Map<string, Promise<void>>();
  async function withDiskLock<T>(computerId: string, fn: () => Promise<T>): Promise<T> {
    const previous = diskLocks.get(computerId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const next = previous.catch(() => {}).then(() => gate);
    diskLocks.set(computerId, next);
    await previous.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (diskLocks.get(computerId) === next) {
        diskLocks.delete(computerId);
      }
    }
  }
  const shutdownController = new AbortController();
  /** Files being staged for a guest (`file/import`, `memory/import`, `memory/suspend`), and the bytes held for them on the data volume. */
  const staging = new Set<string>();
  let stagingHeld = 0;
  /** Disk stamps captured right after a verified snapshot unpack for a cross-runner memory resume. */
  const restoredDiskStamps = new Map<string, { uid: string; gen: number; stamp: string }>();
  /** Memory saves staged by `memory/import` waiting to be consumed by `boot`. */
  const stagedMemories = new Map<string, { computerId: string; path: string; timer: ReturnType<typeof setTimeout>; releaseSpace: () => void }>();
  const STAGED_MEMORY_TTL_MS = 5 * 60_000;
  const maxStagedMemories = Math.max(1, options.maxStagedMemories ?? DEFAULT_MAX_STAGED_MEMORIES);
  function discardStagedMemory(memToken: string): Promise<void> {
    const entry = stagedMemories.get(memToken);
    if (!entry) return Promise.resolve();
    stagedMemories.delete(memToken);
    clearTimeout(entry.timer);
    return rm(entry.path, { force: true }).catch(() => {}).finally(() => {
      staging.delete(entry.path);
      entry.releaseSpace();
    });
  }
  async function discardStagedMemoriesForComputer(computerId: string): Promise<void> {
    const removals: Promise<void>[] = [];
    for (const [memToken, entry] of stagedMemories) {
      if (entry.computerId === computerId) removals.push(discardStagedMemory(memToken));
    }
    if (removals.length) await Promise.all(removals);
  }
  async function enforceStagedMemoryCap(reserveSlots = 0): Promise<void> {
    const limit = Math.max(0, maxStagedMemories - reserveSlots);
    const evicted: Promise<void>[] = [];
    while (stagedMemories.size > limit) {
      const oldest = stagedMemories.keys().next().value;
      if (oldest === undefined) break;
      evicted.push(discardStagedMemory(oldest));
    }
    if (evicted.length) await Promise.all(evicted);
  }
  async function removeTempSiblings(targetPath: string): Promise<void> {
    await rm(targetPath, { force: true }).catch(() => {});
    const dir = dirname(targetPath);
    const prefix = basename(targetPath) + ".";
    const names = await readdir(dir).catch(() => [] as string[]);
    for (const name of names) {
      if (name.startsWith(prefix) && name.endsWith(".tmp")) {
        await rm(join(dir, name), { force: true }).catch(() => {});
      }
    }
  }
  /**
   * Holds `bytes` of the data volume for a file on its way into a guest, or refuses (507) when the
   * volume would then have less than `keepFree` left, counting the other files being staged.
   */
  async function holdStagingSpace(bytes: number, keepFree: number): Promise<() => void> {
    await mkdir(dataDir, { recursive: true });
    const volume = await (options.statfs ?? statfs)(dataDir);
    const left = volume.bavail * volume.bsize - stagingHeld;
    if (left - bytes < keepFree) {
      throw new HttpError(507, "insufficient_storage",
        `The computer's server has ${Math.max(0, Math.floor(left / MiB))} MiB of disk space left, too little for a file of ${Math.ceil(bytes / MiB)} MiB. An admin needs to free space there.`);
    }
    stagingHeld += bytes;
    let held = true;
    return () => {
      if (held) stagingHeld -= bytes;
      held = false;
    };
  }
  /**
   * Files a killed runner left while copying into or out of a guest. They are never reused, so all of
   * them go, except the ones this process is writing.
   */
  async function sweepStaging(): Promise<number> {
    const root = join(dataDir, "computers");
    let removed = 0;
    let computers: string[];
    try {
      computers = await readdir(root);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
      throw error;
    }
    for (const computerId of computers) {
      let names: string[];
      try {
        names = await readdir(join(root, computerId));
      } catch {
        continue;
      }
      for (const name of names) {
        const full = join(root, computerId, name);
        const baseStaging = full.replace(/\.[0-9a-f]+\.tmp$/, "");
        if (!/^data\.img\.(file|mem)-(import|export)-[0-9a-f]{16}(\.[0-9a-f]+\.tmp)?$/.test(name) || staging.has(full) || staging.has(baseStaging)) continue;
        await rm(full, { force: true });
        removed++;
      }
    }
    return removed;
  }
  const stagingSwept = sweepStaging().then((removed) => {
    if (removed) log("runner", "Removed files left over from copies into or out of computers.", { removed });
    return removed;
  }, (error: unknown) => {
    log("runner", "Could not remove files left over from copies into or out of computers.", { error: String(error) });
    return 0;
  });
  let shuttingDown = false;
  let shutdownPromise: Promise<void> | undefined;

  const app = new Hono();

  // Security headers on every runner response.
  app.use("*", async (c, next) => {
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "no-referrer");
    c.header("Cache-Control", "no-store");
    await next();
    c.res.headers.set("X-Content-Type-Options", "nosniff");
    c.res.headers.set("Referrer-Policy", "no-referrer");
    if (!c.res.headers.has("Cache-Control")) c.res.headers.set("Cache-Control", "no-store");
  });

  // Public health endpoints used by Kubernetes probes and API servers for capacity selection.
  app.get("/healthz", (c) => {
    return c.json({
      ok: !shuttingDown,
      hostId,
      runningCount: guests.size,
      ...(maxConcurrent !== undefined ? { maxConcurrent } : {}),
    });
  });

  app.get("/healthz/live", (c) => {
    return c.json({
      ok: true,
      hostId,
    });
  });

  app.get("/healthz/ready", (c) => {
    if (shuttingDown) {
      return c.json({ ok: false, hostId, reason: "shutting_down" }, 503);
    }
    return c.json({
      ok: true,
      hostId,
      runningCount: guests.size,
      ...(maxConcurrent !== undefined ? { maxConcurrent } : {}),
    });
  });

  // Constant-time bearer authentication on all /v1/* endpoints.
  app.use("/v1/*", async (c, next) => {
    const authHeader = c.req.header("authorization");
    if (!authHeader) {
      throw new HttpError(401, "unauthorized", "Missing Authorization header.");
    }
    const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
    if (!match || !tokenEquals(match[1]!, token)) {
      throw new HttpError(401, "unauthorized", "Invalid runner bearer token.");
    }
    await next();
  });

  // Bound request sizes on JSON RPC endpoints before parsing JSON.
  // Streaming disk snapshot imports bypass the 16 MiB JSON cap and enforce exact imageBytes via unpackImage.
  const rpcBodyLimit = bodyLimit({
    maxSize: RUNNER_BODY_LIMIT,
    onError: () => {
      throw new HttpError(413, "body_too_large", "Request body exceeds the runner limit.");
    },
  });
  app.use("/v1/*", async (c, next) => {
    if (c.req.method === "POST" && /^\/v1\/guests\/[^/]+\/(snapshot\/import|memory\/import|file\/import)$/.test(c.req.path)) {
      return next();
    }
    return rpcBodyLimit(c, next);
  });

  /** Extends the watchdogs of a session's children to at least the detach grace. */
  function renewOwnerLease(ownerSession: string, requestedMs = 0): void {
    const effectiveMs = Math.max(requestedMs, detachGraceMs);
    if (effectiveMs > 0) provider.renewHostLease?.(effectiveMs, ownerSession);
  }

  function closeGuestStdio(entry: RunningGuestEntry, reason: string): Promise<void> {
    const sessions = entry.stdioSessions;
    if (!sessions || sessions.size === 0) return Promise.resolve();
    const list = [...sessions.values()];
    sessions.clear();
    return Promise.allSettled(list.map((s) => s.close(reason))).then(() => {});
  }

  /** Unregisters a guest known to have ended, unless a newer run of it has taken its place. */
  function forget(entry: RunningGuestEntry): void {
    void entry.browser?.fenceLifecycle?.("disconnect").catch(() => {});
    void closeGuestStdio(entry, "guest_exited");
    if (guests.get(entry.computerId)?.guest === entry.guest) {
      guests.delete(entry.computerId);
    }
  }

  function browserOf(entry: RunningGuestEntry): GuestBrowser {
    if (entry.browser) return entry.browser;
    if (entry.guest.browser) {
      entry.browser = entry.guest.browser;
      return entry.browser;
    }
    if (entry.guest.cdp) {
      entry.browser = new BrowserDriver({
        openPipe: (userDataDir, signal) => entry.guest.cdp!({ userDataDir, signal }),
        memoryMiB: entry.spec.memoryMiB,
        computerId: entry.computerId,
      });
      return entry.browser;
    }
    throw new HttpError(501, "unsupported", "This computer does not support browser automation.");
  }

  function mapBrowserError(error: unknown): never {
    if (error instanceof BrowserDriverError) {
      if (error.code === "private_takeover") {
        throw new HttpError(403, error.code, error.message);
      }
      if (error.code === "stale_fence" || error.code === "lifecycle_fenced" || error.code === "consent_invalidated" || error.code === "control_conflict") {
        throw new HttpError(409, error.code, error.message);
      }
      if (error.code === "stale_ref" || error.code === "invalid_url" || error.code === "sensitive_field") {
        throw new HttpError(400, error.code, error.message);
      }
      if (error.code === "insufficient_memory") {
        throw new HttpError(422, error.code, error.message);
      }
      if (error.code === "input_timeout") {
        throw new HttpError(504, error.code, error.message);
      }
      if (error.code === "not_running") {
        throw new HttpError(404, error.code, error.message);
      }
      throw new HttpError(502, error.code, error.message);
    }
    throw error;
  }

  /** Encodes an observation with screenshot in a length-prefixed binary body so large CJK AXTrees never exceed HTTP header limits. */
  function observationResponse(c: Context, obs: BrowserObservation): Response {
    const { screenshot, ...meta } = obs;
    if (screenshot && screenshot.byteLength > 0) {
      const metaBytes = Buffer.from(JSON.stringify(meta), "utf8");
      const out = new Uint8Array(8 + metaBytes.byteLength + screenshot.byteLength);
      const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
      view.setUint32(0, metaBytes.byteLength, false);
      out.set(metaBytes, 4);
      view.setUint32(4 + metaBytes.byteLength, screenshot.byteLength, false);
      out.set(screenshot, 8 + metaBytes.byteLength);
      return c.body(out, 200, {
        "Content-Type": "application/vnd.botyard.observation",
        "Content-Length": String(out.byteLength),
      });
    }
    return c.json(meta);
  }

  function requireRunning(computerId: string): RunningGuestEntry {
    validateComputerId(computerId);
    const entry = guests.get(computerId);
    if (!entry) {
      throw new HttpError(404, "not_running", `Guest ${computerId} is not running.`);
    }
    if (entry.suspending) {
      throw new HttpError(409, "suspending", `Guest ${computerId} is currently suspending.`);
    }
    return entry;
  }

  function assertFenceMatch(
    c: Context,
    computerId: string,
    liveIncarnation: string,
    liveOwnerSession: string | undefined,
    body?: { incarnation?: string; ownerSession?: string },
  ): void {
    const headerIncarnation = c.req.header("x-botyard-incarnation")?.trim() || undefined;
    const headerOwnerSession = c.req.header("x-botyard-owner-session")?.trim() || undefined;
    const bodyIncarnation = body?.incarnation?.trim() || undefined;
    const bodyOwnerSession = body?.ownerSession?.trim() || undefined;

    const suppliedIncarnation = bodyIncarnation ?? headerIncarnation;
    const suppliedOwnerSession = bodyOwnerSession ?? headerOwnerSession;

    if (liveOwnerSession !== undefined) {
      if (suppliedIncarnation === undefined) {
        throw new HttpError(409, "stale_incarnation", `Guest ${computerId} requires a matching incarnation.`);
      }
      if (suppliedOwnerSession === undefined) {
        throw new HttpError(409, "stale_incarnation", `Guest ${computerId} requires a matching owner session.`);
      }
    }

    if (
      (bodyIncarnation !== undefined && liveIncarnation !== bodyIncarnation)
      || (headerIncarnation !== undefined && liveIncarnation !== headerIncarnation)
    ) {
      throw new HttpError(409, "stale_incarnation", `Guest ${computerId} incarnation does not match.`);
    }
    if (
      (bodyOwnerSession !== undefined && liveOwnerSession !== bodyOwnerSession)
      || (headerOwnerSession !== undefined && liveOwnerSession !== headerOwnerSession)
    ) {
      throw new HttpError(409, "stale_incarnation", `Guest ${computerId} owner session does not match.`);
    }
  }

  app.get("/v1/guests", async (c) => {
    const entries = [...guests.values()];
    const items: RunningGuestInfo[] = await Promise.all(entries.map(async (entry) => {
      let stats: GuestStats | undefined;
      if (entry.guest.stats) {
        stats = await entry.guest.stats().catch(() => undefined);
      }
      return {
        computerId: entry.computerId,
        hostId,
        incarnation: entry.incarnation,
        ...(entry.ownerSession !== undefined ? { ownerSession: entry.ownerSession } : {}),
        memoryMiB: entry.spec.memoryMiB,
        ...(stats?.rssMiB !== undefined ? { rssMiB: stats.rssMiB } : {}),
        ...(stats?.diskAllocatedBytes !== undefined ? { diskAllocatedBytes: stats.diskAllocatedBytes } : {}),
      };
    }));
    return c.json({
      hostId,
      ...(maxConcurrent !== undefined ? { maxConcurrent } : {}),
      // Lets the API wait out this grace before treating an unreachable runner's guests as gone.
      detachGraceMs,
      items,
    });
  });

  app.get("/v1/guests/:computerId/disk", async (c) => {
    const computerId = validateComputerId(c.req.param("computerId"));
    const dir = computerDirectory(dataDir, computerId);
    const diskPath = join(dir, "data.img");
    const info = await lstat(diskPath).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (!info) {
      const response: RunnerDiskInfo = { exists: false };
      return c.json(response);
    }
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new HttpError(400, "invalid_path", "Disk image path must be a regular file.");
    }
    const stamp = await readDiskStamp(diskPath);
    const response: RunnerDiskInfo = {
      exists: true,
      bytes: info.size,
      ...(stamp ? { stamp } : {}),
    };
    return c.json(response);
  });

  app.post("/v1/guests/:computerId/boot", async (c) => {
    const computerId = validateComputerId(c.req.param("computerId"));
    const body = await readJsonBody(c, bootBodySchema);

    if (shuttingDown) {
      throw new HttpError(503, "shutting_down", "Runner is shutting down and not accepting new boots.");
    }
    if (guests.has(computerId)) {
      throw new HttpError(409, "already_running", `Guest ${computerId} is already running.`);
    }
    if (booting.has(computerId)) {
      throw new HttpError(409, "already_booting", `Guest ${computerId} is already booting.`);
    }
    if (importing.has(computerId)) {
      throw new HttpError(409, "already_importing", `Guest ${computerId} is currently importing a snapshot.`);
    }
    if (maxConcurrent !== undefined && guests.size + booting.size >= maxConcurrent) {
      throw new HttpError(409, "capacity", `Runner ${hostId} is at capacity (${maxConcurrent}).`);
    }

    const incarnation = body.incarnation ?? randomUUID();
    const ownerSession = body.ownerSession?.trim() || undefined;
    const bootController = new AbortController();
    booting.set(computerId, {
      controller: bootController,
      incarnation,
      ...(ownerSession !== undefined ? { ownerSession } : {}),
    });
    const combinedSignal = AbortSignal.any([c.req.raw.signal, bootController.signal, shutdownController.signal]);

    let stagedMemoryPath: string | undefined;
    let releaseStagedSpace: (() => void) | undefined;
    try {
      const localDisk = await withDiskLock(computerId, async () => {
        const resolvedDisk = await resolveLocalDiskPath(dataDir, computerId, body.disk);
        if (body.cold) {
          await rm(resolvedDisk, { force: true });
          await clearKwsnapSidecar(resolvedDisk);
          restoredDiskStamps.delete(computerId);
        }
        // Booting mounts and mutates localDisk, so replace any cached snapshot stamp with a dirty generation stamp.
        await writeDiskStamp(resolvedDisk, { dirty: true, generation: incarnation });
        return resolvedDisk;
      });
      let restore: RestoreMemoryOptions | undefined;
      let missingTokenReason: string | undefined;
      const diskStampEntry = restoredDiskStamps.get(computerId);
      restoredDiskStamps.delete(computerId);
      if (body.restoreMemory && !body.cold) {
        const staged = stagedMemories.get(body.restoreMemory.token);
        if (staged && staged.computerId === computerId) {
          stagedMemories.delete(body.restoreMemory.token);
          clearTimeout(staged.timer);
          stagedMemoryPath = staged.path;
          releaseStagedSpace = staged.releaseSpace;
          const restoredDiskStamp = diskStampEntry
            && diskStampEntry.uid === body.restoreMemory.diskUid
            && diskStampEntry.gen === body.restoreMemory.diskGen
            ? diskStampEntry.stamp
            : undefined;
          restore = {
            path: staged.path,
            diskUid: body.restoreMemory.diskUid,
            diskGen: body.restoreMemory.diskGen,
            ...(restoredDiskStamp ? { restoredDiskStamp } : {}),
            ...(body.restoreMemory.cdpSessionId ? { cdpSessionId: body.restoreMemory.cdpSessionId } : {}),
            ...(body.restoreMemory.cdpUserDataDir ? { cdpUserDataDir: body.restoreMemory.cdpUserDataDir } : {}),
          };
        } else {
          missingTokenReason = "The staged memory save expired before boot.";
        }
      }
      // Drop any unused staged memory save for this computer now that it is booting.
      await discardStagedMemoriesForComputer(computerId);
      const guest = await provider.boot(body.spec, localDisk, combinedSignal, {
        ...(body.keepFreeBytes !== undefined ? { keepFreeBytes: body.keepFreeBytes } : {}),
        computerId,
        ...(body.cold ? { cold: true } : {}),
        hostId,
        ...(ownerSession !== undefined ? { ownerSession } : {}),
        incarnation,
        ...(restore ? { restore } : {}),
      });

      if (shuttingDown || bootController.signal.aborted) {
        await guest.kill().catch(() => {});
        throw new HttpError(shuttingDown ? 503 : 408, shuttingDown ? "shutting_down" : "aborted", "Boot was cancelled.");
      }

      const entry: RunningGuestEntry = {
        computerId,
        guest,
        spec: body.spec,
        disk: localDisk,
        bootedAt: Date.now(),
        incarnation,
        ...(ownerSession !== undefined ? { ownerSession } : {}),
      };
      guests.set(computerId, entry);

      // Remove automatically when the guest process exits on its own, fencing any open browser session.
      void guest.exited.finally(() => {
        forget(entry);
      });

      // The API server may die right after this reply; grant the full grace before its first heartbeat.
      if (ownerSession !== undefined) renewOwnerLease(ownerSession);

      return c.json({
        hostId,
        incarnation,
        detachGraceMs,
        ...(guest.disk ? { disk: guest.disk } : {}),
        ...(guest.resumed ? { resumed: true } : {}),
        ...(guest.resumeFallbackReason
          ? { resumeFallbackReason: guest.resumeFallbackReason }
          : missingTokenReason ? { resumeFallbackReason: missingTokenReason } : {}),
      });
    } finally {
      if (stagedMemoryPath) {
        await rm(stagedMemoryPath, { force: true }).catch(() => {});
        staging.delete(stagedMemoryPath);
      }
      releaseStagedSpace?.();
      if (booting.get(computerId)?.controller === bootController) {
        booting.delete(computerId);
      }
    }
  });

  app.post("/v1/guests/:computerId/attach", async (c) => {
    const computerId = validateComputerId(c.req.param("computerId"));
    const body = await readOptionalJsonBody(c, attachBodySchema);
    const entry = requireRunning(computerId);
    if (entry.ownerSession !== body.expectedOwnerSession) {
      throw new HttpError(409, "owner_mismatch", `Guest ${entry.computerId} is owned by a different session.`);
    }
    if (entry.ownerSession !== body.ownerSession) {
      await closeGuestStdio(entry, "owner_changed");
    }
    entry.ownerSession = body.ownerSession;
    (provider as OwnerAssignableProvider).setOwnerSession?.(entry.computerId, body.ownerSession);
    renewOwnerLease(body.ownerSession);
    return c.json({
      ok: true,
      hostId,
      computerId: entry.computerId,
      incarnation: entry.incarnation,
      ownerSession: entry.ownerSession,
      detachGraceMs,
      ...(entry.guest.disk ? { disk: entry.guest.disk } : {}),
    });
  });

  app.post("/v1/guests/:computerId/exec", async (c) => {
    const computerId = validateComputerId(c.req.param("computerId"));
    const body = await readJsonBody(c, execBodySchema);
    const entry = requireRunning(computerId);
    assertFenceMatch(c, entry.computerId, entry.incarnation, entry.ownerSession, body);
    const result = await entry.guest.exec(body.command, {
      ...body.options,
      signal: c.req.raw.signal,
    });
    return c.json(result);
  });

  app.post("/v1/guests/:computerId/read", async (c) => {
    const computerId = validateComputerId(c.req.param("computerId"));
    const body = await readJsonBody(c, readBodySchema);
    const entry = requireRunning(computerId);
    assertFenceMatch(c, entry.computerId, entry.incarnation, entry.ownerSession, body);
    const data = await entry.guest.readFile(body.path, { signal: c.req.raw.signal });
    if (data.byteLength > guestFileLimit) {
      throw new HttpError(413, "file_too_large", "The guest file exceeds 5 MiB.");
    }
    const copy = new Uint8Array(data.byteLength);
    copy.set(data);
    return c.body(copy, 200, {
      "Content-Type": "application/octet-stream",
      "Content-Length": String(copy.byteLength),
    });
  });

  app.post("/v1/guests/:computerId/write", async (c) => {
    const computerId = validateComputerId(c.req.param("computerId"));
    const body = await readJsonBody(c, writeBodySchema);
    const entry = requireRunning(computerId);
    assertFenceMatch(c, entry.computerId, entry.incarnation, entry.ownerSession, body);
    const decoded = Buffer.from(body.contentBase64, "base64");
    if (decoded.byteLength > guestFileLimit) {
      throw new HttpError(413, "file_too_large", "The file exceeds the 5 MiB limit.");
    }
    await entry.guest.writeFile(body.path, decoded, { signal: c.req.raw.signal });
    return c.json({ ok: true });
  });

  app.post("/v1/guests/:computerId/export", async (c) => {
    const computerId = validateComputerId(c.req.param("computerId"));
    const body = await readJsonBody(c, exportBodySchema);
    const entry = requireRunning(computerId);
    assertFenceMatch(c, entry.computerId, entry.incarnation, entry.ownerSession, body);
    const dir = computerDirectory(dataDir, computerId);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const tempPath = join(dir, `data.img.file-export-${randomBytes(8).toString("hex")}`);
    // Known to the startup sweep, so a concurrent start never removes an export in progress.
    staging.add(tempPath);
    try {
      const { bytes } = await entry.guest.exportFile(body.path, tempPath, {
        maxBytes: body.maxBytes,
        timeoutMs: body.timeoutMs,
        signal: c.req.raw.signal,
      });
      const file = await open(tempPath, "r");
      const source = Readable.toWeb(file.createReadStream({ autoClose: false })) as ReadableStream<Uint8Array>;
      const reader = source.getReader();
      let cleanupPromise: Promise<void> | undefined;
      const cleanup = (): Promise<void> => {
        if (!cleanupPromise) {
          c.req.raw.signal.removeEventListener("abort", onAbort);
          cleanupPromise = file.close().catch(() => {}).finally(() => rm(tempPath, { force: true }).catch(() => {}).finally(() => { staging.delete(tempPath); }));
        }
        return cleanupPromise;
      };
      const onAbort = () => {
        void reader.cancel().catch(() => {});
        void cleanup();
      };
      c.req.raw.signal.addEventListener("abort", onAbort, { once: true });

      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const { done, value } = await reader.read();
            if (done) {
              await cleanup();
              controller.close();
              return;
            }
            controller.enqueue(value);
          } catch (error) {
            await cleanup();
            controller.error(error);
          }
        },
        async cancel(reason) {
          await reader.cancel(reason).catch(() => {});
          await cleanup();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(bytes),
        },
      });
    } catch (error) {
      await rm(tempPath, { force: true }).catch(() => {});
      staging.delete(tempPath);
      throw error;
    }
  });

  /**
   * Writes the streamed body to a new guest file (`ComputerHandle.loadFile` on a remote runner). The
   * body lands in a file beside the disk first, its size checked against x-botyard-bytes, so the
   * guest only ever receives a complete file. Room for it is checked before anything is written:
   * x-botyard-keep-free-bytes (the API server's floor) must stay free once it and every other file
   * being staged here have arrived. A deadline passed answers 408 `import_timeout`.
   */
  app.post("/v1/guests/:computerId/file/import", async (c) => {
    const computerId = validateComputerId(c.req.param("computerId"));
    const entry = requireRunning(computerId);
    assertFenceMatch(c, entry.computerId, entry.incarnation, entry.ownerSession);
    const rawBytes = c.req.header("x-botyard-bytes")?.trim();
    const rawTimeout = c.req.header("x-botyard-timeout-ms")?.trim();
    const rawPath = c.req.header("x-botyard-path");
    const rawKeepFree = c.req.header("x-botyard-keep-free-bytes")?.trim();
    if (!rawBytes || !/^\d+$/.test(rawBytes) || !rawTimeout || !/^\d+$/.test(rawTimeout) || !rawPath || (rawKeepFree !== undefined && !/^\d+$/.test(rawKeepFree))) {
      throw new HttpError(400, "invalid_request", "A file import needs x-botyard-bytes, x-botyard-timeout-ms and x-botyard-path.");
    }
    const bytes = Number(rawBytes);
    const timeoutMs = Number(rawTimeout);
    const keepFree = rawKeepFree === undefined ? 0 : Number(rawKeepFree);
    let path: string;
    try {
      path = decodeURIComponent(rawPath);
    } catch {
      throw new HttpError(400, "invalid_request", "x-botyard-path is not a valid encoded path.");
    }
    if (!Number.isSafeInteger(bytes) || !Number.isSafeInteger(timeoutMs) || !Number.isSafeInteger(keepFree) || timeoutMs < 1 || !path) {
      throw new HttpError(400, "invalid_request", "A file import's size, timeout or path is invalid.");
    }
    const guest = entry.guest;
    if (!guest.importFile) throw new HttpError(501, "unsupported", "This runner cannot copy files into its computers.");
    const dir = computerDirectory(dataDir, computerId);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const release = await holdStagingSpace(bytes, keepFree);
    const tempPath = join(dir, `data.img.file-import-${randomBytes(8).toString("hex")}`);
    staging.add(tempPath);
    const deadline = AbortSignal.timeout(timeoutMs);
    const signal = AbortSignal.any([c.req.raw.signal, shutdownController.signal, deadline]);
    /** Why the copy stopped, when a deadline or a shutdown stopped it; otherwise undefined. */
    const stopped = () => deadline.aborted
      ? new HttpError(408, "import_timeout", "Copying the file into the computer took too long.")
      : shutdownController.signal.aborted ? new HttpError(503, "shutting_down", "Runner is shutting down.") : undefined;
    try {
      const out = await open(tempPath, "wx", 0o600);
      let received = 0;
      try {
        if (c.req.raw.body) {
          await c.req.raw.body.pipeTo(new WritableStream<Uint8Array>({
            async write(chunk) {
              if (chunk.byteLength > bytes - received) throw new HttpError(400, "invalid_request", "The file is larger than x-botyard-bytes.");
              received += chunk.byteLength;
              for (let offset = 0; offset < chunk.byteLength;) offset += (await out.write(chunk, offset, chunk.byteLength - offset)).bytesWritten;
            },
          }), { signal });
        }
      } catch (error) {
        if (error instanceof HttpError) throw error;
        throw stopped() ?? error;
      } finally {
        await out.close();
      }
      if (received !== bytes) throw new HttpError(400, "invalid_request", "The file is smaller than x-botyard-bytes.");
      try {
        return c.json(await guest.importFile(tempPath, path, { timeoutMs, signal }));
      } catch (error) {
        // Not 409: that status tells the server the guest was replaced.
        if (error instanceof ImportError) {
          throw new HttpError(error.reason === "timeout" ? 408 : 422, `import_${error.reason}`, error.message);
        }
        throw stopped() ?? error;
      }
    } finally {
      await rm(tempPath, { force: true }).catch(() => {});
      staging.delete(tempPath);
      release();
    }
  });

  app.post("/v1/guests/:computerId/sync", async (c) => {
    const computerId = validateComputerId(c.req.param("computerId"));
    const body = await readJsonBody(c, syncBodySchema);
    const entry = requireRunning(computerId);
    assertFenceMatch(c, entry.computerId, entry.incarnation, entry.ownerSession, body);
    const safeTarget = await resolveSafeSyncTarget(dataDir, entry.computerId, body.copy, entry.disk);
    await entry.guest.sync(safeTarget);
    return c.json({ ok: true });
  });

  app.post("/v1/guests/:computerId/snapshot/export", async (c) => {
    const computerId = validateComputerId(c.req.param("computerId"));
    const body = await readOptionalJsonBody(c, snapshotExportBodySchema);
    const dir = computerDirectory(dataDir, computerId);

    let sourcePath: string;
    let tempCopyPath: string | undefined;
    let bytes: number;
    let stoppedSnapshotMeta: { ino: number; size: number; mtimeMs: number } | undefined;

    try {
      if (body.live) {
        const entry = requireRunning(computerId);
        assertFenceMatch(c, entry.computerId, entry.incarnation, entry.ownerSession, body);
        // Hold the browser snapshot fence across guest.sync() so bot mutations cannot race disk copy.
        const releaseFence = await entry.browser?.fenceLifecycle?.("snapshot").catch(() => undefined);
        try {
          await mkdir(dir, { recursive: true, mode: 0o700 });
          tempCopyPath = join(dir, `data.img.export-${randomBytes(8).toString("hex")}`);
          await entry.guest.sync(tempCopyPath);
          const info = await stat(tempCopyPath);
          sourcePath = tempCopyPath;
          bytes = info.size;
        } finally {
          if (typeof releaseFence === "function") releaseFence();
        }
      } else {
        if (guests.has(computerId)) {
          throw new HttpError(409, "already_running", `Guest ${computerId} is currently running; use live=true to export a live snapshot.`);
        }
        if (booting.has(computerId)) {
          throw new HttpError(409, "already_booting", `Guest ${computerId} is currently booting.`);
        }
        if (importing.has(computerId)) {
          throw new HttpError(409, "already_importing", `Guest ${computerId} is currently importing a snapshot.`);
        }
        sourcePath = join(dir, "data.img");
        const info = await lstat(sourcePath).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") {
            throw new HttpError(404, "not_found", `No disk image found for computer ${computerId}.`);
          }
          throw error;
        });
        if (info.isSymbolicLink() || !info.isFile()) {
          throw new HttpError(400, "invalid_path", "Disk image path must be a regular file.");
        }
        bytes = info.size;
        stoppedSnapshotMeta = { ino: info.ino, size: info.size, mtimeMs: info.mtimeMs };
      }

      const packed = packImage(sourcePath);
      const reader = packed.body.getReader();
      const storedHash = stoppedSnapshotMeta ? createHash("sha256") : undefined;
      let cleanupPromise: Promise<void> | undefined;
      const cleanup = (): Promise<void> => {
        if (!cleanupPromise) {
          c.req.raw.signal.removeEventListener("abort", onAbort);
          packed.destroy();
          cleanupPromise = tempCopyPath ? rm(tempCopyPath, { force: true }).catch(() => {}) : Promise.resolve();
        }
        return cleanupPromise;
      };
      const onAbort = () => {
        void reader.cancel().catch(() => {});
        void cleanup();
      };
      c.req.raw.signal.addEventListener("abort", onAbort, { once: true });

      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const { done, value } = await reader.read();
            if (done) {
              if (storedHash && stoppedSnapshotMeta) {
                const exportMeta = stoppedSnapshotMeta;
                const exportSha256 = storedHash.digest("hex");
                await withDiskLock(computerId, async () => {
                  if (guests.has(computerId) || booting.has(computerId) || importing.has(computerId)) return;
                  const after = await stat(sourcePath).catch(() => null);
                  if (!after || after.ino !== exportMeta.ino || after.size !== exportMeta.size || after.mtimeMs !== exportMeta.mtimeMs) return;
                  let existingStamp: DiskStamp | undefined;
                  try {
                    existingStamp = await readDiskStamp(sourcePath);
                  } catch {
                    // Skip updating the stamp when reading it fails so we never overwrite an existing dirty generation.
                    return;
                  }
                  if (guests.has(computerId) || booting.has(computerId) || importing.has(computerId)) return;
                  // Preserve any dirty/generation metadata until the coordinator commits the snapshot record:
                  // if the upload or record save fails, the next warm boot still recognizes this intact disk.
                  await writeDiskStamp(sourcePath, {
                    ...existingStamp,
                    sha256: exportSha256,
                  }).catch(() => {});
                });
              }
              await cleanup();
              controller.close();
              return;
            }
            storedHash?.update(value);
            controller.enqueue(value);
          } catch (error) {
            await cleanup();
            controller.error(error);
          }
        },
        async cancel(reason) {
          await reader.cancel(reason).catch(() => {});
          await cleanup();
        },
      });

      return new Response(stream, {
        status: 200,
        headers: {
          "Content-Type": "application/octet-stream",
          "x-botyard-bytes": String(bytes),
          "x-botyard-encoding": packed.encoding,
        },
      });
    } catch (error) {
      if (tempCopyPath) {
        await rm(tempCopyPath, { force: true }).catch(() => {});
      }
      throw error;
    }
  });

  app.post("/v1/guests/:computerId/snapshot/import", async (c) => {
    const computerId = validateComputerId(c.req.param("computerId"));
    if (shuttingDown) {
      throw new HttpError(503, "shutting_down", "Runner is shutting down and not accepting snapshot imports.");
    }
    if (guests.has(computerId)) {
      throw new HttpError(409, "already_running", `Guest ${computerId} is currently running.`);
    }
    if (booting.has(computerId)) {
      throw new HttpError(409, "already_booting", `Guest ${computerId} is currently booting.`);
    }
    if (importing.has(computerId)) {
      throw new HttpError(409, "already_importing", `Snapshot import for ${computerId} is already in progress.`);
    }

    const rawBytes = c.req.header("x-botyard-bytes");
    if (rawBytes === undefined || !/^\d+$/.test(rawBytes.trim())) {
      throw new HttpError(400, "invalid_request", "Header x-botyard-bytes must be a non-negative integer.");
    }
    const imageBytes = Number(rawBytes.trim());
    if (!Number.isSafeInteger(imageBytes) || imageBytes < 0 || imageBytes > MAX_SNAPSHOT_IMPORT_BYTES) {
      throw new HttpError(400, "invalid_request", "Header x-botyard-bytes is out of range.");
    }

    const rawEncoding = c.req.header("x-botyard-encoding")?.trim().toLowerCase();
    let encoding: string | undefined;
    if (!rawEncoding || rawEncoding === "raw") {
      encoding = undefined;
    } else if (isSnapshotEncoding(rawEncoding)) {
      encoding = rawEncoding;
    } else {
      throw new HttpError(400, "invalid_encoding", `Unsupported snapshot encoding "${rawEncoding}".`);
    }

    const rawChecksumOf = c.req.header("x-botyard-checksum-of")?.trim().toLowerCase();
    let checksumOf: "stored" | "image" = "stored";
    if (rawChecksumOf === "image") {
      checksumOf = "image";
    } else if (rawChecksumOf && rawChecksumOf !== "stored") {
      throw new HttpError(400, "invalid_request", `Unsupported x-botyard-checksum-of "${rawChecksumOf}".`);
    }

    const rawSha256 = c.req.header("x-botyard-sha256")?.trim();
    const expectedSha256 = rawSha256 ? rawSha256.toLowerCase() : undefined;
    const key = c.req.header("x-botyard-key")?.trim() || undefined;
    const etag = c.req.header("x-botyard-etag")?.trim() || undefined;
    const rawDiskUid = c.req.header("x-botyard-disk-uid")?.trim();
    const rawDiskGen = c.req.header("x-botyard-disk-gen")?.trim();
    let diskSeal: { uid: string; gen: number } | undefined;
    if (rawDiskUid !== undefined || rawDiskGen !== undefined) {
      if (!rawDiskUid || !DISK_UID_RE.test(rawDiskUid) || !rawDiskGen || !/^\d+$/.test(rawDiskGen)) {
        throw new HttpError(400, "invalid_request", "Headers x-botyard-disk-uid and x-botyard-disk-gen must both be valid when set.");
      }
      const gen = Number(rawDiskGen);
      if (!Number.isSafeInteger(gen) || gen < 0) {
        throw new HttpError(400, "invalid_request", "Header x-botyard-disk-gen is out of range.");
      }
      diskSeal = { uid: rawDiskUid, gen };
    }

    importing.add(computerId);
    const dir = computerDirectory(dataDir, computerId);
    const diskPath = join(dir, "data.img");
    const tmpPath = join(dir, `data.img.import-${randomBytes(8).toString("hex")}`);
    const stall = stallTimer(transferStallMs, "Importing the snapshot timed out.");

    try {
      const fastHit = await withDiskLock(computerId, async () => {
        await mkdir(dir, { recursive: true, mode: 0o700 });
        const existing = await lstat(diskPath).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return undefined;
          throw error;
        });
        if (existing?.isSymbolicLink()) {
          throw new HttpError(400, "invalid_path", "Disk image path must not be a symbolic link.");
        }

        // Fast-path: if local disk already matches a verified stamp, skip unpack.
        // A stopped export preserves dirty/generation alongside sha256 until the snapshot is durable;
        // when the coordinator later requests that exact sha256, promote the stamp to clean.
        if (existing?.isFile() && existing.size === imageBytes && expectedSha256) {
          const stamp = await readDiskStamp(diskPath);
          if (stamp && stamp.sha256 === expectedSha256 && (!key || !stamp.key || stamp.key === key)) {
            if (diskSeal) {
              const existingKwsnap = await readKwsnapSidecar(diskPath);
              if (!existingKwsnap || existingKwsnap.uid !== diskSeal.uid || existingKwsnap.gen !== diskSeal.gen) {
                // Never synthesize .kwsnap or restoredDiskStamps on the fast path without verifying
                // the disk bytes; fall through to the full SHA-256-verified unpack.
                return false;
              }
              // Keep unkernel's untouched .kwsnap and mtime check on a local disk.
              restoredDiskStamps.delete(computerId);
            } else {
              restoredDiskStamps.delete(computerId);
            }
            if (stamp.dirty) {
              await writeDiskStamp(diskPath, {
                ...(key ? { key } : {}),
                sha256: expectedSha256,
                ...(etag ? { etag } : {}),
              });
            }
            return true;
          }
        }
        return false;
      });
      if (fastHit) {
        await c.req.raw.body?.cancel().catch(() => {});
        return c.json({ ok: true, hostId });
      }

      const rawBody: ReadableStream<Uint8Array> | null = c.req.raw.body;
      let bodyStream: ReadableStream<Uint8Array>;
      if (rawBody) {
        bodyStream = rawBody;
      } else if (imageBytes === 0 && encoding === undefined) {
        bodyStream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.close();
          },
        });
      } else {
        throw new HttpError(400, "invalid_request", "Snapshot import requires a request body.");
      }

      const signal = AbortSignal.any([c.req.raw.signal, shutdownController.signal, stall.signal]);
      let sha256: string;
      try {
        ({ sha256 } = await unpackImage(bodyStream, tmpPath, {
          encoding,
          imageBytes,
          checksumOf,
          signal,
          onProgress: stall.touch,
        }));
      } catch (error) {
        if (shutdownController.signal.aborted) {
          throw new HttpError(503, "shutting_down", "Runner is shutting down.");
        }
        if (stall.signal.aborted) {
          const msg = stall.signal.reason instanceof Error ? stall.signal.reason.message : "Snapshot import timed out.";
          throw new HttpError(408, "aborted", msg);
        }
        if (c.req.raw.signal.aborted || isAbortError(error)) {
          throw new HttpError(408, "aborted", "Snapshot import was aborted.");
        }
        throw new HttpError(422, "invalid_snapshot", error instanceof Error ? error.message : "Snapshot could not be unpacked.");
      }

      if (expectedSha256 !== undefined && sha256 !== expectedSha256) {
        throw new HttpError(422, "checksum_mismatch", "Imported snapshot SHA-256 does not match x-botyard-sha256.");
      }

      await withDiskLock(computerId, async () => {
        // Unlink any previous stamp and .kwsnap BEFORE replacing data.img so a crash between rename
        // and writeDiskStamp can never leave a stale seal pointing at the new image.
        await clearDiskStamp(diskPath);
        await clearKwsnapSidecar(diskPath);
        restoredDiskStamps.delete(computerId);
        await rename(tmpPath, diskPath);
        await writeDiskStamp(diskPath, {
          ...(key ? { key } : {}),
          sha256,
          ...(etag ? { etag } : {}),
        });
        if (diskSeal) {
          await writeKwsnapSidecar(diskPath, diskSeal.uid, diskSeal.gen);
          restoredDiskStamps.set(computerId, { uid: diskSeal.uid, gen: diskSeal.gen, stamp: await fileStampOf(diskPath) });
        }
      });

      return c.json({ ok: true, hostId });
    } finally {
      stall.stop();
      await rm(tmpPath, { force: true }).catch(() => {});
      importing.delete(computerId);
    }
  });

  app.post("/v1/guests/:computerId/memory/suspend", async (c) => {
    const computerId = validateComputerId(c.req.param("computerId"));
    if (shuttingDown) {
      throw new HttpError(503, "shutting_down", "Runner is shutting down and not accepting memory suspends.");
    }
    const rawKeepFree = c.req.header("x-botyard-keep-free-bytes")?.trim();
    if (rawKeepFree !== undefined && !/^\d+$/.test(rawKeepFree)) {
      throw new HttpError(400, "invalid_request", "Header x-botyard-keep-free-bytes must be a non-negative integer.");
    }
    const keepFree = rawKeepFree === undefined ? 0 : Number(rawKeepFree);
    if (!Number.isSafeInteger(keepFree) || keepFree < 0) {
      throw new HttpError(400, "invalid_request", "Header x-botyard-keep-free-bytes is out of range.");
    }
    const body = await readOptionalJsonBody(c, fenceBodySchema);
    if (shuttingDown) {
      throw new HttpError(503, "shutting_down", "Runner is shutting down and not accepting memory suspends.");
    }
    const entry = requireRunning(computerId);
    assertFenceMatch(c, entry.computerId, entry.incarnation, entry.ownerSession, body);
    if (!entry.guest.saveMemory) {
      throw new HttpError(501, "unsupported", "This runner does not support memory saves.");
    }
    let finishSuspend!: () => void;
    const suspendDone = new Promise<void>((resolve) => { finishSuspend = resolve; });
    const suspendAbort = new AbortController();
    const suspendToken = {
      done: suspendDone,
      abort: () => suspendAbort.abort(new Error("Runner shutting down.")),
    };
    entry.suspending = suspendToken;
    const clearSuspending = () => {
      if (entry.suspending === suspendToken) entry.suspending = undefined;
      finishSuspend();
    };
    const dir = computerDirectory(dataDir, computerId);
    const tempMemPath = join(dir, `data.img.mem-export-${randomBytes(8).toString("hex")}`);
    let releaseSpace: (() => void) | undefined;
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      releaseSpace = await holdStagingSpace(entry.spec.memoryMiB * MiB, keepFree);
      staging.add(tempMemPath);
      await entry.browser?.fenceLifecycle?.("suspend").catch(() => {});
      await closeGuestStdio(entry, "suspending");
      const saveSignal = AbortSignal.any([c.req.raw.signal, suspendAbort.signal]);
      const saved = await entry.guest.saveMemory(tempMemPath, { signal: saveSignal });
      // The guest has already committed its memory save and exited; unregister before streaming so
      // the subsequent stopped disk export sees the guest as stopped immediately.
      if (guests.get(entry.computerId)?.guest === entry.guest) {
        guests.delete(entry.computerId);
      }
      clearSuspending();
      const packed = packMemoryFile(tempMemPath);
      const reader = packed.body.getReader();
      const heldSpace = releaseSpace;
      releaseSpace = undefined;
      let cleanupPromise: Promise<void> | undefined;
      const cleanup = (): Promise<void> => {
        if (!cleanupPromise) {
          c.req.raw.signal.removeEventListener("abort", onAbort);
          packed.destroy();
          cleanupPromise = removeTempSiblings(tempMemPath).finally(() => {
            staging.delete(tempMemPath);
            heldSpace?.();
          });
        }
        return cleanupPromise;
      };
      const onAbort = () => {
        void reader.cancel().catch(() => {});
        void cleanup();
      };
      c.req.raw.signal.addEventListener("abort", onAbort, { once: true });

      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const { done, value } = await reader.read();
            if (done) {
              await cleanup();
              controller.close();
              return;
            }
            controller.enqueue(value);
          } catch (error) {
            await cleanup();
            controller.error(error);
          }
        },
        async cancel(reason) {
          await reader.cancel(reason).catch(() => {});
          await cleanup();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: {
          "Content-Type": "application/octet-stream",
          "x-botyard-encoding": packed.encoding,
          "x-botyard-bytes": String(saved.bytes),
          "x-botyard-cpus": String(saved.cpus),
          "x-botyard-disk-uid": saved.diskUid,
          "x-botyard-disk-gen": String(saved.diskGen),
          ...(saved.cdpSessionId ? { "x-botyard-cdp-session-id": saved.cdpSessionId } : {}),
          ...(saved.cdpUserDataDir ? { "x-botyard-cdp-user-data-dir": encodeURIComponent(saved.cdpUserDataDir) } : {}),
        },
      });
    } catch (error) {
      clearSuspending();
      await removeTempSiblings(tempMemPath);
      if (guests.get(entry.computerId) === entry) {
        // If saveMemory failed or timed out while the child was still writing a temp sibling, clean up again on exit.
        void entry.guest.exited.finally(() => { void removeTempSiblings(tempMemPath); });
      }
      staging.delete(tempMemPath);
      releaseSpace?.();
      throw error;
    }
  });

  app.post("/v1/guests/:computerId/memory/import", async (c) => {
    const computerId = validateComputerId(c.req.param("computerId"));
    if (shuttingDown) {
      throw new HttpError(503, "shutting_down", "Runner is shutting down and not accepting memory imports.");
    }
    if (guests.has(computerId)) {
      throw new HttpError(409, "already_running", `Guest ${computerId} is currently running.`);
    }
    if (booting.has(computerId)) {
      throw new HttpError(409, "already_booting", `Guest ${computerId} is currently booting.`);
    }
    if (importing.has(computerId)) {
      throw new HttpError(409, "already_importing", `An import for ${computerId} is already in progress.`);
    }

    const rawBytes = c.req.header("x-botyard-bytes")?.trim();
    if (!rawBytes || !/^\d+$/.test(rawBytes)) {
      throw new HttpError(400, "invalid_request", "Header x-botyard-bytes must be a positive integer.");
    }
    const bytes = Number(rawBytes);
    if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > MAX_MEMORY_SAVE_BYTES) {
      throw new HttpError(400, "invalid_request", "Header x-botyard-bytes is out of range.");
    }
    const rawKeepFree = c.req.header("x-botyard-keep-free-bytes")?.trim();
    if (rawKeepFree !== undefined && !/^\d+$/.test(rawKeepFree)) {
      throw new HttpError(400, "invalid_request", "Header x-botyard-keep-free-bytes must be a non-negative integer.");
    }
    const keepFree = rawKeepFree === undefined ? 0 : Number(rawKeepFree);
    if (!Number.isSafeInteger(keepFree) || keepFree < 0) {
      throw new HttpError(400, "invalid_request", "Header x-botyard-keep-free-bytes is out of range.");
    }
    const rawEncoding = c.req.header("x-botyard-encoding")?.trim().toLowerCase();
    if (rawEncoding !== memorySaveEncoding) {
      throw new HttpError(400, "invalid_encoding", `Unsupported memory save encoding "${rawEncoding ?? ""}".`);
    }
    const rawSha256 = c.req.header("x-botyard-sha256")?.trim().toLowerCase();
    if (!rawSha256 || !/^[0-9a-f]{64}$/.test(rawSha256)) {
      throw new HttpError(400, "invalid_request", "Header x-botyard-sha256 must be a valid SHA-256 hex digest.");
    }
    const rawBody = c.req.raw.body;
    if (!rawBody) {
      throw new HttpError(400, "invalid_request", "Memory import requires a request body.");
    }

    importing.add(computerId);
    const dir = computerDirectory(dataDir, computerId);
    const tempPath = join(dir, `data.img.mem-import-${randomBytes(8).toString("hex")}`);
    const stall = stallTimer(transferStallMs, "Importing the memory save timed out.");
    const signal = AbortSignal.any([c.req.raw.signal, shutdownController.signal, stall.signal]);
    let releaseSpace: (() => void) | undefined;
    try {
      await discardStagedMemoriesForComputer(computerId);
      await enforceStagedMemoryCap(1);
      releaseSpace = await holdStagingSpace(bytes, keepFree);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      staging.add(tempPath);
      await unpackMemoryStream(rawBody, tempPath, {
        expectedBytes: bytes,
        encoding: memorySaveEncoding,
        expectedSha256: rawSha256,
        signal,
        onProgress: stall.touch,
      });
      if (shuttingDown) {
        throw new HttpError(503, "shutting_down", "Runner is shutting down.");
      }
      await discardStagedMemoriesForComputer(computerId);
      await enforceStagedMemoryCap(1);
      const heldSpace = releaseSpace;
      releaseSpace = undefined;
      const memToken = randomUUID();
      const timer = setTimeout(() => { void discardStagedMemory(memToken); }, STAGED_MEMORY_TTL_MS);
      timer.unref?.();
      stagedMemories.set(memToken, { computerId, path: tempPath, timer, releaseSpace: heldSpace });
      return c.json({ ok: true, token: memToken });
    } catch (error) {
      await rm(tempPath, { force: true }).catch(() => {});
      staging.delete(tempPath);
      releaseSpace?.();
      if (error instanceof HttpError) {
        throw error;
      }
      if (shutdownController.signal.aborted) {
        throw new HttpError(503, "shutting_down", "Runner is shutting down.");
      }
      if (stall.signal.aborted) {
        const msg = stall.signal.reason instanceof Error ? stall.signal.reason.message : "Memory import timed out.";
        throw new HttpError(408, "aborted", msg);
      }
      if (c.req.raw.signal.aborted || isAbortError(error)) {
        throw new HttpError(408, "aborted", "Memory import was aborted.");
      }
      throw new HttpError(422, "invalid_memory_save", error instanceof Error ? error.message : "Memory save could not be unpacked.");
    } finally {
      stall.stop();
      importing.delete(computerId);
    }
  });

  app.get("/v1/guests/:computerId/stats", async (c) => {
    const entry = requireRunning(c.req.param("computerId"));
    assertFenceMatch(c, entry.computerId, entry.incarnation, entry.ownerSession);
    const stats: GuestStats = entry.guest.stats ? await entry.guest.stats() : {};
    return c.json(stats);
  });

  // --- Browser CDP RPC routes (full runner-side control fencing) --------------

  app.get("/v1/guests/:computerId/browser/info", async (c) => {
    const entry = requireRunning(c.req.param("computerId"));
    assertFenceMatch(c, entry.computerId, entry.incarnation, entry.ownerSession);
    const conversationId = c.req.query("session")?.trim();
    if (!conversationId || conversationId.length > 128) {
      throw new HttpError(400, "invalid_request", "Query parameter session is required.");
    }
    const rawProfile = c.req.query("profile");
    const profile = rawProfile === "bot" ? "bot" : "conversation";
    try {
      const info = await browserOf(entry).info(conversationId, { profile, signal: c.req.raw.signal });
      return c.json(info);
    } catch (error) {
      mapBrowserError(error);
    }
  });

  app.post("/v1/guests/:computerId/browser/prewarm", async (c) => {
    const entry = requireRunning(c.req.param("computerId"));
    assertFenceMatch(c, entry.computerId, entry.incarnation, entry.ownerSession);
    const profile = c.req.query("profile") === "bot" ? "bot" : "conversation";
    const browser = browserOf(entry);
    if (!browser.prewarm) return c.json({ ok: true });
    try {
      await browser.prewarm({ profile, signal: c.req.raw.signal });
      return c.json({ ok: true });
    } catch (error) {
      mapBrowserError(error);
    }
  });

  app.post("/v1/guests/:computerId/browser/observe", async (c) => {
    const entry = requireRunning(c.req.param("computerId"));
    const body = await readJsonBody(c, browserObserveBodySchema);
    assertFenceMatch(c, entry.computerId, entry.incarnation, entry.ownerSession, body);
    try {
      const obs = await browserOf(entry).observe(body.conversationId, {
        screenshot: body.screenshot,
        fence: body.fence as BrowserFence,
        ...(body.profile ? { profile: body.profile } : {}),
        ...(body.redact !== undefined ? { redact: body.redact } : {}),
        signal: c.req.raw.signal,
      });
      return observationResponse(c, obs);
    } catch (error) {
      mapBrowserError(error);
    }
  });

  app.post("/v1/guests/:computerId/browser/act", async (c) => {
    const entry = requireRunning(c.req.param("computerId"));
    const body = await readJsonBody(c, browserActBodySchema);
    assertFenceMatch(c, entry.computerId, entry.incarnation, entry.ownerSession, body);
    try {
      const obs = await browserOf(entry).act(body.conversationId, body.action, body.fence as BrowserFence, {
        ...(body.profile ? { profile: body.profile } : {}),
        signal: c.req.raw.signal,
      });
      return observationResponse(c, obs);
    } catch (error) {
      mapBrowserError(error);
    }
  });

  app.post("/v1/guests/:computerId/browser/control", async (c) => {
    const entry = requireRunning(c.req.param("computerId"));
    const body = await readJsonBody(c, browserControlBodySchema);
    assertFenceMatch(c, entry.computerId, entry.incarnation, entry.ownerSession, body);
    try {
      const res = await browserOf(entry).control(body.conversationId, {
        action: body.action,
        epoch: body.epoch,
        ...(body.controllerSession !== undefined ? { controllerSession: body.controllerSession } : {}),
        ...(body.userId !== undefined ? { userId: body.userId } : {}),
        ...(body.profile ? { profile: body.profile } : {}),
        ...(body.expectedOrigin !== undefined ? { expectedOrigin: body.expectedOrigin } : {}),
        ...(body.expectedTargetId !== undefined ? { expectedTargetId: body.expectedTargetId } : {}),
        ...(body.reconcile ? { force: true } : {}),
        ...(body.rollback !== undefined ? { rollback: body.rollback } : {}),
        signal: c.req.raw.signal,
      });
      const { observation, ...rest } = res;
      if (observation) {
        const { screenshot, ...obsMeta } = observation;
        return c.json({
          ...rest,
          observation: {
            ...obsMeta,
            ...(screenshot ? { screenshotBase64: Buffer.from(screenshot).toString("base64") } : {}),
          },
        });
      }
      return c.json(rest);
    } catch (error) {
      mapBrowserError(error);
    }
  });

  // Never log input POST bodies (may contain typed passwords/MFA codes during human takeover).
  app.post("/v1/guests/:computerId/browser/input", async (c) => {
    const entry = requireRunning(c.req.param("computerId"));
    const body = await readJsonBody(c, browserInputBodySchema);
    assertFenceMatch(c, entry.computerId, entry.incarnation, entry.ownerSession, body);
    try {
      const res = await browserOf(entry).input(body.conversationId, {
        fence: body.fence as BrowserFence,
        events: body.events,
        signal: c.req.raw.signal,
      });
      return c.json(res);
    } catch (error) {
      mapBrowserError(error);
    }
  });

  app.get("/v1/guests/:computerId/browser/frames", async (c) => {
    const entry = requireRunning(c.req.param("computerId"));
    assertFenceMatch(c, entry.computerId, entry.incarnation, entry.ownerSession);
    const conversationId = c.req.query("session")?.trim();
    if (!conversationId || conversationId.length > 128) {
      throw new HttpError(400, "invalid_request", "Query parameter session is required.");
    }
    const rawProfile = c.req.query("profile");
    const profile = rawProfile === "bot" ? "bot" : "conversation";
    const actorHeader = c.req.header("x-botyard-browser-actor")?.trim();
    const epochHeader = c.req.header("x-botyard-browser-epoch")?.trim();
    const controllerHeader = c.req.header("x-botyard-browser-controller")?.trim();
    const userHeader = c.req.header("x-botyard-browser-user")?.trim();
    let frameFence: BrowserFence | undefined;
    if (actorHeader === "human" || actorHeader === "bot") {
      const parsedEpoch = epochHeader !== undefined ? Number(epochHeader) : 0;
      if (Number.isInteger(parsedEpoch) && parsedEpoch >= 0) {
        frameFence = {
          actor: actorHeader,
          epoch: parsedEpoch,
          ...(controllerHeader ? { controllerSession: controllerHeader } : {}),
          ...(userHeader ? { userId: userHeader } : {}),
        };
      }
    }
    let frameStream: ReadableStream<import("@botyard/core").ScreenFrame>;
    try {
      frameStream = await browserOf(entry).frames(conversationId, {
        profile,
        ...(frameFence ? { fence: frameFence } : {}),
        signal: c.req.raw.signal,
      });
    } catch (error) {
      mapBrowserError(error);
    }
    const reader = frameStream.getReader();
    const out = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            controller.close();
            return;
          }
          controller.enqueue(encodeScreenFrame(value));
        } catch (error) {
          controller.error(error);
        }
      },
      async cancel(reason) {
        await reader.cancel(reason).catch(() => {});
      },
    });
    return new Response(out, {
      status: 200,
      headers: {
        "Content-Type": "application/vnd.botyard.frames",
        "Cache-Control": "no-store",
      },
    });
  });

  // --- Stdio process RPC routes (guest MCP stdio bridge, never logged) --------

  function requireStdioSession(entry: RunningGuestEntry, sessionId: string): RunnerStdioSession {
    if (!STDIO_SESSION_ID_RE.test(sessionId)) {
      throw new HttpError(400, "invalid_request", "Invalid stdio session id.");
    }
    const session = entry.stdioSessions?.get(sessionId);
    if (!session) {
      throw new HttpError(404, "stdio_not_found", "The guest stdio session is no longer active.");
    }
    return session;
  }

  function flushStdioStream(session: RunnerStdioSession): void {
    const ctrl = session.streamController;
    if (!ctrl) return;
    while (session.pendingFrames.length > 0 && (ctrl.desiredSize ?? 0) > 0) {
      const frame = session.pendingFrames.shift()!;
      session.pendingBytes = Math.max(0, session.pendingBytes - frame.byteLength);
      try {
        ctrl.enqueue(frame);
      } catch {
        void session.close("stream_closed");
        return;
      }
    }
    if (session.closed && session.pendingFrames.length === 0) {
      session.streamController = undefined;
      try { ctrl.close(); } catch { /* ignore */ }
    }
  }

  // Never log request bodies: `env` may contain expanded install secrets.
  app.post("/v1/guests/:computerId/stdio/open", async (c) => {
    const computerId = validateComputerId(c.req.param("computerId"));
    const body = await readJsonBody(c, stdioOpenBodySchema);
    const entry = requireRunning(computerId);
    assertFenceMatch(c, entry.computerId, entry.incarnation, entry.ownerSession, body);
    if (!entry.guest.spawn) {
      throw new HttpError(501, "unsupported", "This computer does not support stdio processes.");
    }
    const sessions = entry.stdioSessions ?? (entry.stdioSessions = new Map());
    const pendingOpens = entry.pendingStdioOpens ?? 0;
    if (sessions.size + pendingOpens >= MAX_GUEST_STDIO_SESSIONS) {
      throw new SpawnError("limit_exceeded");
    }

    const expectedIncarnation = entry.incarnation;
    const expectedOwnerSession = entry.ownerSession;
    entry.pendingStdioOpens = pendingOpens + 1;
    let proc: GuestProcess;
    try {
      proc = await entry.guest.spawn(body.command, body.args, {
        ...(body.terminal && { terminal: body.terminal }),
        ...(body.cwd !== undefined ? { cwd: body.cwd } : {}),
        ...(body.env !== undefined ? { env: body.env } : {}),
        signal: c.req.raw.signal,
      });

      // Re-verify guest liveness & ownership after async spawn so takeover/stop cannot race open.
      if (
        shuttingDown
        || guests.get(computerId) !== entry
        || entry.suspending
        || entry.incarnation !== expectedIncarnation
        || entry.ownerSession !== expectedOwnerSession
      ) {
        await proc.close().catch(() => {});
        if (guests.get(computerId) !== entry) {
          throw new HttpError(404, "not_running", `Guest ${computerId} is not running.`);
        }
        if (entry.suspending) {
          throw new HttpError(409, "suspending", `Guest ${computerId} is currently suspending.`);
        }
        throw new HttpError(409, "stale_incarnation", `Guest ${computerId} ownership changed while opening stdio.`);
      }

      const sessionId = randomUUID();
      const enqueueOrBuffer = (session: RunnerStdioSession, frame: Uint8Array) => {
        if (session.pendingBytes + frame.byteLength > STDIO_MAX_BUFFER_BYTES) {
          void session.close("stdout_buffer_overflow");
          return;
        }
        session.pendingFrames.push(frame);
        session.pendingBytes += frame.byteLength;
        flushStdioStream(session);
      };

      const finishStream = (session: RunnerStdioSession, reason: string, immediate: boolean) => {
        if (session.heartbeatTimer) {
          clearInterval(session.heartbeatTimer);
          session.heartbeatTimer = undefined;
        }
        // Keep unclaimedTimer alive if /stream has not attached yet so terminal unclaimed sessions still expire.
        if (session.attached && session.unclaimedTimer) {
          clearTimeout(session.unclaimedTimer);
          session.unclaimedTimer = undefined;
        }
        const closeFrame = encodeStdioFrame(STDIO_FRAME_CLOSED, new TextEncoder().encode(reason));
        if (immediate && session.streamController) {
          const ctrl = session.streamController;
          session.streamController = undefined;
          session.pendingFrames = [];
          session.pendingBytes = 0;
          try { ctrl.enqueue(closeFrame); } catch { /* ignore */ }
          try { ctrl.close(); } catch { /* ignore */ }
          return;
        }
        session.pendingFrames.push(closeFrame);
        session.pendingBytes += closeFrame.byteLength;
        flushStdioStream(session);
      };

      const session: RunnerStdioSession = {
        id: sessionId,
        proc,
        attached: false,
        closed: false,
        forceClosing: false,
        pendingFrames: [],
        pendingBytes: 0,
        async close(reason: string) {
          if (session.forceClosing) return;
          session.forceClosing = true;
          const wasClosed = session.closed;
          session.closed = true;
          session.closeReason ??= reason;
          sessions.delete(sessionId);
          if (session.unclaimedTimer) {
            clearTimeout(session.unclaimedTimer);
            session.unclaimedTimer = undefined;
          }
          if (!wasClosed || session.streamController) {
            finishStream(session, reason, true);
          }
          await proc.close().catch(() => {});
        },
      };

      sessions.set(sessionId, session);
      session.unclaimedTimer = setTimeout(() => {
        if (!session.attached) {
          sessions.delete(sessionId);
          void session.close("unclaimed_timeout");
        }
      }, STDIO_UNCLAIMED_MS);
      session.unclaimedTimer.unref?.();

      proc.onData((chunk) => {
        if (session.closed) return;
        for (const frame of encodeStdioChunks(STDIO_FRAME_STDOUT, chunk)) {
          enqueueOrBuffer(session, frame);
          if (session.closed) return;
        }
      });
      proc.onStderr?.((chunk) => {
        if (session.closed) return;
        for (const frame of encodeStdioChunks(STDIO_FRAME_STDERR, chunk)) {
          enqueueOrBuffer(session, frame);
          if (session.closed) return;
        }
      });
      proc.onClose((reason) => {
        if (session.closed) return;
        session.closed = true;
        session.closeReason = reason;
        if (session.attached) sessions.delete(sessionId);
        finishStream(session, reason, false);
      });

      return c.json({ sessionId });
    } finally {
      entry.pendingStdioOpens = Math.max(0, (entry.pendingStdioOpens ?? 1) - 1);
    }
  });

  app.get("/v1/guests/:computerId/stdio/:sessionId/stream", async (c) => {
    const entry = requireRunning(c.req.param("computerId"));
    assertFenceMatch(c, entry.computerId, entry.incarnation, entry.ownerSession);
    const session = requireStdioSession(entry, c.req.param("sessionId"));
    if (session.attached) {
      throw new HttpError(409, "stdio_already_attached", "The guest stdio stream is already attached.");
    }
    session.attached = true;
    if (session.unclaimedTimer) {
      clearTimeout(session.unclaimedTimer);
      session.unclaimedTimer = undefined;
    }
    if (session.closed) {
      entry.stdioSessions?.delete(session.id);
    }

    const out = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          session.streamController = controller;
          flushStdioStream(session);
          if (session.closed) return;
          session.heartbeatTimer = setInterval(() => {
            if (session.closed || !session.streamController) return;
            if (session.pendingFrames.length === 0 && (session.streamController.desiredSize ?? 0) > 0) {
              try {
                session.streamController.enqueue(encodeStdioFrame(STDIO_FRAME_HEARTBEAT));
              } catch {
                void session.close("stream_closed");
              }
            }
          }, STDIO_HEARTBEAT_MS);
          session.heartbeatTimer.unref?.();
          c.req.raw.signal.addEventListener("abort", () => {
            void session.close("stream_aborted");
          }, { once: true });
        },
        pull() {
          flushStdioStream(session);
        },
        cancel() {
          void session.close("stream_cancelled");
        },
      },
      {
        highWaterMark: STDIO_STREAM_HIGH_WATER_BYTES,
        size: (chunk) => chunk.byteLength,
      },
    );

    return new Response(out, {
      status: 200,
      headers: {
        "Content-Type": "application/vnd.botyard.stdio",
        "Cache-Control": "no-store",
        "X-Accel-Buffering": "no",
      },
    });
  });

  // Never log raw stdin bytes (may contain tool arguments or secrets).
  app.post("/v1/guests/:computerId/stdio/:sessionId/write", async (c) => {
    const entry = requireRunning(c.req.param("computerId"));
    assertFenceMatch(c, entry.computerId, entry.incarnation, entry.ownerSession);
    const session = requireStdioSession(entry, c.req.param("sessionId"));
    if (session.closed || session.proc.closed) {
      throw new HttpError(404, "stdio_not_found", "The guest stdio session is closed.");
    }
    const bytes = new Uint8Array(await c.req.arrayBuffer());
    if (bytes.byteLength > STDIO_MAX_BUFFER_BYTES) {
      throw new HttpError(413, "body_too_large", "Stdio write payload exceeds limit.");
    }
    try {
      await session.proc.write(bytes);
    } catch (error) {
      if (session.closed || session.proc.closed) {
        throw new HttpError(404, "stdio_not_found", "The guest stdio session is closed.");
      }
      throw error;
    }
    return c.json({ ok: true });
  });

  app.post("/v1/guests/:computerId/stdio/:sessionId/close", async (c) => {
    const entry = requireRunning(c.req.param("computerId"));
    const body = await readOptionalJsonBody(c, fenceBodySchema);
    assertFenceMatch(c, entry.computerId, entry.incarnation, entry.ownerSession, body);
    const sessionId = c.req.param("sessionId");
    if (!STDIO_SESSION_ID_RE.test(sessionId)) {
      throw new HttpError(400, "invalid_request", "Invalid stdio session id.");
    }
    const session = entry.stdioSessions?.get(sessionId);
    if (session) {
      await session.close("requested");
    }
    return c.json({ ok: true });
  });

  app.post("/v1/guests/:computerId/stop", async (c) => {
    const computerId = validateComputerId(c.req.param("computerId"));
    const body = await readOptionalJsonBody(c, fenceBodySchema);
    const entry = requireRunning(computerId);
    assertFenceMatch(c, entry.computerId, entry.incarnation, entry.ownerSession, body);
    await entry.browser?.fenceLifecycle?.("disconnect").catch(() => {});
    await closeGuestStdio(entry, "stopping");
    // A failed stop may leave the guest running on its disk: it stays registered (so boots, imports and
    // stopped exports keep refusing, and the caller can fall back to /kill) until it exits.
    await entry.guest.stop();
    forget(entry);
    return c.json({ ok: true });
  });

  app.post("/v1/guests/:computerId/kill", async (c) => {
    const computerId = validateComputerId(c.req.param("computerId"));
    const body = await readOptionalJsonBody(c, fenceBodySchema);
    const inflight = booting.get(computerId);
    if (inflight) {
      assertFenceMatch(c, computerId, inflight.incarnation, inflight.ownerSession, body);
      inflight.controller.abort(new Error("Boot cancelled by kill request."));
      return c.json({ ok: true });
    }
    const entry = guests.get(computerId);
    if (!entry) {
      throw new HttpError(404, "not_running", `Guest ${computerId} is not running.`);
    }
    assertFenceMatch(c, entry.computerId, entry.incarnation, entry.ownerSession, body);
    await entry.guest.kill();
    forget(entry);
    return c.json({ ok: true });
  });

  app.post("/v1/lease/renew", async (c) => {
    const body = await readJsonBody(c, renewLeaseBodySchema);
    const ownerSession = body.ownerSession?.trim();
    if (!ownerSession) {
      throw new HttpError(400, "invalid_request", "ownerSession is required");
    }
    if (ownerSession.length > 256) {
      throw new HttpError(400, "invalid_request", "ownerSession must be at most 256 characters.");
    }
    const hasOwnedGuest = [...guests.values()].some((entry) => entry.ownerSession === ownerSession)
      || [...booting.values()].some((entry) => entry.ownerSession === ownerSession);
    if (hasOwnedGuest) {
      renewOwnerLease(ownerSession, body.remainingMs);
    }
    return c.json({ ok: true });
  });

  app.onError((error, c) => {
    const { status, body } = runnerErrorResponse(error);
    if (status >= 500) {
      log("runner", `${c.req.method} ${c.req.path} failed`, {
        error: error instanceof Error ? (error.stack ?? error.message) : String(error),
      });
    }
    return c.json(body, status as 400);
  });

  app.notFound((c) => {
    return c.json({ error: { code: "not_found", message: `No route for ${c.req.method} ${c.req.path}` } }, 404);
  });

  function shutdown(): Promise<void> {
    if (shutdownPromise) return shutdownPromise;
    shuttingDown = true;
    shutdownController.abort(new Error("Runner shutting down."));
    for (const entry of booting.values()) {
      entry.controller.abort(new Error("Runner shutting down."));
    }
    const discardPromises = [...stagedMemories.keys()].map((memToken) => discardStagedMemory(memToken));
    restoredDiskStamps.clear();
    shutdownPromise = (async () => {
      const running = [...guests.values()];
      await Promise.allSettled([
        ...discardPromises,
        ...running.map(async (entry) => {
          if (entry.suspending) {
            const suspending = entry.suspending;
            try {
              await deadline(suspending.done, poweroffMs, `Guest ${entry.computerId} did not finish suspending in time.`);
            } catch {
              suspending.abort();
            }
            if (guests.get(entry.computerId) !== entry) return;
          }
          try {
            await deadline(entry.guest.stop(), poweroffMs, `Guest ${entry.computerId} did not power off in time.`);
          } catch (error) {
            log("runner", "Guest did not stop cleanly during shutdown; killing it.", {
              computerId: entry.computerId,
              error: error instanceof Error ? error.message : String(error),
            });
            try {
              await entry.guest.kill();
            } catch (killError) {
              // Still registered: `guest.exited` unregisters it once the process really ends.
              log("runner", "Could not kill a guest during shutdown.", {
                computerId: entry.computerId,
                error: killError instanceof Error ? killError.message : String(killError),
              });
              return;
            }
          }
          forget(entry);
        }),
      ]);
    })();
    return shutdownPromise;
  }

  return { app, shutdown, guests, stagingSwept };
}

function parsePositiveInt(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined || raw === "") return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive whole number, not "${raw}".`);
  }
  return value;
}

function runnerNetworkPolicy(env: Record<string, string | undefined>, log: RunnerLogger): () => Promise<NetPolicySpec> {
  const allow = parseNetAllow(env.BOTYARD_COMPUTER_NET_ALLOW);
  const publicUrl = env.BOTYARD_PUBLIC_URL?.trim();
  return async () => {
    const self = localAddresses();
    const host = publicUrl ? URL.parse(publicUrl)?.hostname.replace(/^\[|\]$/g, "") : undefined;
    if (host) {
      try {
        self.push(...(await lookup(host, { all: true })).map((addr) => addr.address));
      } catch {
        log("runner", "Could not resolve BOTYARD_PUBLIC_URL host; refusing only local interface addresses.");
      }
    }
    return { ...allow, selfAddresses: self };
  };
}

export async function startRunner(
  env: Record<string, string | undefined> = process.env,
  options: StartRunnerOptions = {},
): Promise<StartedRunner> {
  const hostId = env.BOTYARD_HOST_ID?.trim() || `runner_${randomBytes(4).toString("hex")}`;
  const token = env.BOTYARD_RUNNER_TOKEN?.trim();
  if (!token) {
    throw new Error("BOTYARD_RUNNER_TOKEN is required when BOTYARD_ROLE=runner.");
  }
  const runnerLogger = createLogger({
    env,
    hostId,
    service: env.OTEL_SERVICE_NAME || "botyard-runner",
    getActiveSecrets: () => [token],
  });
  const log = options.log ?? runnerLogger;
  const telemetry = createTelemetry({
    env: { ...env, OTEL_SERVICE_NAME: env.OTEL_SERVICE_NAME || "botyard-runner" },
    log: runnerLogger,
  });

  const rawPort = env.BOTYARD_PORT;
  const port = rawPort === undefined || rawPort === "" ? DEFAULT_RUNNER_PORT : Number(rawPort);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`BOTYARD_PORT must be an integer between 0 and 65535, not "${rawPort}".`);
  }

  const dataDir = env.BOTYARD_DATA_DIR?.trim() || ".data";
  const maxConcurrent = parsePositiveInt(env.BOTYARD_COMPUTER_MAX_CONCURRENT, "BOTYARD_COMPUTER_MAX_CONCURRENT");
  const shutdownTimeoutMs = parsePositiveInt(env.BOTYARD_SHUTDOWN_TIMEOUT_MS, "BOTYARD_SHUTDOWN_TIMEOUT_MS") ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
  // A runner reads only its own setting; BOTYARD_API_DETACH_GRACE_MS is the API server's.
  const detachGraceMs = parseDetachGraceMsValue(env.BOTYARD_RUNNER_DETACH_GRACE_MS, "BOTYARD_RUNNER_DETACH_GRACE_MS")
    ?? DEFAULT_DETACH_GRACE_MS;

  let provider = options.provider;
  if (!provider) {
    const kind = env.BOTYARD_COMPUTERS ?? "unkernel";
    if (kind !== "mock" && kind !== "unkernel") {
      throw new Error("BOTYARD_COMPUTERS must be unkernel or mock.");
    }
    const launcher = workerLauncher(env);
    // BOTYARD_LANDLOCK_WORKER=off (or unset) resolves to no launcher, so a mock runner starts.
    if (launcher && kind === "mock") {
      throw new Error("A worker launcher (BOTYARD_WORKER_LAUNCHER, BOTYARD_LANDLOCK_WORKER or BOTYARD_SHIRUDO_DISK_GUARD) requires BOTYARD_COMPUTERS=unkernel; turn it off for a mock runner.");
    }
    if (kind === "mock") {
      provider = new MockProvider();
    } else {
      const alpineCpus = parseAlpineVcpus(env.BOTYARD_ALPINE_VCPUS);
      const requireBrowser = env.BOTYARD_REQUIRE_CHROMIUM === "1";
      if (requireBrowser) await requireChromiumImage();
      provider = new UnkernelProvider(
        runnerNetworkPolicy(env, log),
        launcher,
        alpineCpus,
        requireBrowser,
        { log: (message, extra) => log("unkernel", message, extra), env },
      );
    }
  }

  const runner = createRunnerApp({
    hostId,
    token,
    dataDir,
    provider,
    ...(maxConcurrent !== undefined ? { maxConcurrent } : {}),
    detachGraceMs,
    log,
  });
  const instrumentedApp = new Hono();
  instrumentedApp.use("*", observabilityMiddleware({ logger: runnerLogger, telemetry, logRequests: true }));
  instrumentedApp.route("/", runner.app);

  let actualPort = port;
  const server: ServerType = await new Promise<ServerType>((resolveServer, rejectServer) => {
    // Disk and file transfers to and from the API server may run for longer than Node's 5-minute request
    // deadline; it is put back on every other route by requestDeadline below.
    const instance = serve({ fetch: instrumentedApp.fetch, port, serverOptions: { requestTimeout: 0, headersTimeout: HEADERS_TIMEOUT_MS } }, (info) => {
      actualPort = info.port;
      log("runner", `Botyard runner listening on http://localhost:${info.port}`, {
        hostId,
        provider: provider.name,
        ...(maxConcurrent !== undefined ? { maxConcurrent } : {}),
      });
      resolveServer(instance);
    });
    instance.once("error", rejectServer);
  });
  // Streamed disk/file uploads and long-lived browser/stdio streams are bounded by their own timers/signals.
  requestDeadline(server as unknown as import("node:http").Server, {
    exempt: (method, path) =>
      (method === "POST" && /^\/v1\/guests\/[^/]+\/(file|snapshot|memory)\/import$/.test(path))
      || (method === "GET" && /^\/v1\/guests\/[^/]+\/(browser\/frames|stdio\/[^/]+\/stream)$/.test(path)),
  });

  let closingListener: Promise<void> | undefined;
  function stopListening(): Promise<void> {
    if (!closingListener) {
      closingListener = new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      if ("closeIdleConnections" in server) server.closeIdleConnections();
    }
    return closingListener;
  }

  async function close(): Promise<void> {
    const listenerClosed = stopListening();
    await runner.shutdown();
    await telemetry.shutdown();
    if ("closeAllConnections" in server) server.closeAllConnections();
    await listenerClosed;
  }

  if (options.registerSignals !== false) {
    let stopping = false;
    const handleSignal = async (signal: string) => {
      if (stopping) {
        log("runner", `${signal} received again; exiting immediately.`);
        process.exit(1);
      }
      stopping = true;
      log("runner", `${signal} received, shutting down runner`, { hostId, timeoutMs: shutdownTimeoutMs });
      void stopListening();
      const timer = setTimeout(() => {
        log("runner", `Runner shutdown did not finish within ${shutdownTimeoutMs} ms; exiting.`);
        process.exit(1);
      }, shutdownTimeoutMs);
      timer.unref();
      try {
        await close();
        clearTimeout(timer);
        process.exit(process.exitCode ?? 0);
      } catch (error) {
        clearTimeout(timer);
        log("runner", "Runner shutdown failed.", {
          error: error instanceof Error ? (error.stack ?? error.message) : String(error),
        });
        process.exit(1);
      }
    };
    process.on("SIGINT", () => void handleSignal("SIGINT"));
    process.on("SIGTERM", () => void handleSignal("SIGTERM"));
  }

  return {
    ...runner,
    hostId,
    port: actualPort,
    server,
    close,
  };
}
