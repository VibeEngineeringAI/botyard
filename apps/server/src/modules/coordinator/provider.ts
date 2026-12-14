import type { PreparedDisk } from "./disk.ts";
import { SpawnError, type BrowserAction, type BrowserFence, type BrowserInputEvent, type BrowserObservation, type BrowserProfileScope, type ComputerSpec, type ExecOptions, type ExecResult, type GuestProcess, type ScreenFrame, type ScreenMode, type SpawnProcessOptions } from "@botyard/core";
export { SpawnError };
export { ExportError, ImportError, deadline, guestFileLimit, monotonicMs, outputLimit, truncated } from "./guest-values.ts";

/** Raw byte-stream pipe connected to guest Chromium's `--remote-debugging-pipe` (fd 3 in / fd 4 out). */
export interface CdpPipe {
  readonly closed: boolean;
  /** True when the pipe reattached to a Chromium process that survived a VM memory resume. */
  readonly reused?: boolean;
  write(data: Uint8Array): Promise<void>;
  close(): Promise<void>;
  onData(listener: (chunk: Uint8Array) => void): () => void;
  onClose(listener: (reason: string) => void): () => void;
}

/** High-level browser control surface on a Guest (implemented by BrowserDriver locally, RemoteGuest remotely, or MockProvider in tests). */
export interface GuestBrowser {
  observe(conversationId: string, options: {
    screenshot: boolean;
    fence: BrowserFence;
    profile?: BrowserProfileScope;
    redact?: boolean;
    signal?: AbortSignal;
  }): Promise<BrowserObservation>;
  act(conversationId: string, action: BrowserAction, fence: BrowserFence, options?: {
    profile?: BrowserProfileScope;
    signal?: AbortSignal;
  }): Promise<BrowserObservation>;
  info(conversationId: string, options?: { profile?: BrowserProfileScope; signal?: AbortSignal }): Promise<{
    url?: string;
    origin?: string;
    title?: string;
    targetId?: string;
    mode?: ScreenMode;
    epoch?: number;
  }>;
  /**
   * Transitions runner/driver-side control state for a conversation.
   * For `take`: atomically bumps generation/epoch, rejects new bot ops, drains already-dispatched bot input,
   * rejects if another controller already holds human-control (`control_conflict`), and verifies
   * `expectedOrigin` / `expectedTargetId` against authoritative browser state when provided.
   * For `return`: requires `epoch` to equal the current epoch exactly (rollbacks included) and a matching
   * `controllerSession`/`userId`, except `force: true`, which is orphan reconciliation: it skips the identity
   * check but is still compare-and-set on the epoch. Releases held keys/buttons, captures a redacted handback
   * observation, and returns control to idle.
   */
  control(conversationId: string, options: {
    action: "take" | "return";
    epoch: number;
    controllerSession?: string;
    userId?: string;
    profile?: BrowserProfileScope;
    expectedOrigin?: string;
    expectedTargetId?: string;
    force?: boolean;
    rollback?: boolean;
    signal?: AbortSignal;
  }): Promise<{
    ok: true;
    epoch: number;
    url?: string;
    origin?: string;
    title?: string;
    targetId?: string;
    observation?: BrowserObservation;
  }>;
  input(conversationId: string, options: {
    fence: BrowserFence;
    events: BrowserInputEvent[];
    signal?: AbortSignal;
  }): Promise<{ ok: true; epoch: number }>;
  /** Subscribes to live screencast frames for a conversation. Enforces controller-only fence during human takeover. */
  frames(conversationId: string, options: {
    profile?: BrowserProfileScope;
    fence?: BrowserFence;
    signal: AbortSignal;
  }): Promise<ReadableStream<ScreenFrame>>;
  /**
   * Starts Chromium ahead of first use so its cold start overlaps with the person opening the screen.
   * Never restarts a browser that is already running or opening. Resolves once Chromium answers over CDP;
   * rejects when it cannot start (callers treat that as best-effort and ignore it).
   */
  prewarm?(options?: { profile?: BrowserProfileScope; signal?: AbortSignal }): Promise<void>;
  /** Fences and drains browser activity before snapshot/suspend/stop/disconnect. For "snapshot", returns a disposer to release the fence after sync. */
  fenceLifecycle?(reason: "snapshot" | "restore" | "disconnect" | "suspend"): Promise<(() => void) | void>;
  close?(): Promise<void>;
}

export interface GuestStats {
  rssMiB?: number;
  diskAllocatedBytes?: number;
}

export interface RunningGuestInfo {
  computerId: string;
  hostId: string;
  ownerSession?: string;
  incarnation?: string;
  memoryMiB?: number;
  rssMiB?: number;
  diskAllocatedBytes?: number;
}

export interface RunnerDiskInfo {
  exists: boolean;
  bytes?: number;
  stamp?: { key?: string; sha256?: string; etag?: string; dirty?: boolean; generation?: string };
}

export interface DiscoveryResult {
  items: RunningGuestInfo[];
  /** Runner URLs or host IDs that could not be reached during discovery. */
  unreachable: string[];
}

export interface SnapshotExport {
  stream: ReadableStream<Uint8Array>;
  /** Uncompressed logical disk size in bytes. */
  bytes: number;
  /** Compressed snapshot SHA-256 hex digest (computed by the runner when available). */
  sha256?: string;
  /** Stored compressed byte length when known up front. */
  storedBytes?: number;
  /** The snapshot encoding the runner packed it with (see snapshot.ts); kept as the stored object's `encoding`. */
  encoding: string;
  /** Call after reading or aborting to clean up any runner-side temporary copy. */
  close?: () => Promise<void>;
}

export interface SnapshotImport {
  stream: ReadableStream<Uint8Array>;
  bytes: number;
  sha256?: string;
  checksumOf?: "stored" | "image";
  key: string;
  etag: string;
  encoding?: string;
  /** Unkernel `.kwsnap` disk seal written beside the imported disk when this snapshot has a matching memory save. */
  diskUid?: string;
  diskGen?: number;
}

/** Metadata returned when a guest suspends and saves its memory image alongside its sealed disk. */
export interface MemorySaveResult {
  /** Byte length of the uncompressed encoded unkernel snapshot (`encodeSnapshot`). */
  bytes: number;
  /** CPU count the VM ran with when saved. */
  cpus: number;
  /** Unkernel data disk seal (`<disk>.kwsnap` uid and write generation). */
  diskUid: string;
  diskGen: number;
  /** Detachable Chromium CDP PTY session metadata if Chromium was warm when suspended. */
  cdpSessionId?: string;
  cdpUserDataDir?: string;
}

/** Streamed zstd-compressed memory save exported from a remote runner when suspending a guest. */
export interface MemoryExport extends MemorySaveResult {
  stream: ReadableStream<Uint8Array>;
  encoding: string;
  close?: () => Promise<void>;
}

/** Streamed zstd-compressed memory save imported onto a remote runner before a resumed boot. */
export interface MemoryImport {
  stream: ReadableStream<Uint8Array>;
  bytes: number;
  sha256: string;
  encoding: string;
}

/** Memory restore parameters passed to `provider.boot()`. */
export interface RestoreMemoryOptions {
  /** Local provider: path to the uncompressed encoded unkernel snapshot beside the computer's disk. */
  path?: string;
  /** Remote provider: staged memory token returned by `importMemory()`. */
  token?: string;
  /** Expected unkernel data disk seal (`<disk>.kwsnap` uid and generation). */
  diskUid: string;
  diskGen: number;
  /**
   * Freshly unpacked file's `size=<bytes> mtime=<mtimeNs>` stamp when the disk was restored from object
   * storage onto another host or replaced locally. Omitted when resuming against the untouched local disk.
   */
  restoredDiskStamp?: string;
  /** Detachable Chromium CDP PTY session to reattach after resume, if Chromium was warm at suspend. */
  cdpSessionId?: string;
  cdpUserDataDir?: string;
}

export interface Guest {
  /** The data disk as booted. A provider without real disks leaves it out. */
  disk?: PreparedDisk;
  /** Owning runner/host id when hosted remotely. */
  hostId?: string;
  /** Unique guest incarnation token to fence delayed stop/kill requests across takeovers. */
  incarnation?: string;
  /** The base image it booted (see `Computer.image`). Unset when it has none. */
  image?: string;
  /** True when this guest resumed from saved memory rather than booting fresh from disk. */
  resumed?: boolean;
  /** Plain sentence explaining why a memory resume fell back to a normal disk boot, when it did. */
  resumeFallbackReason?: string;
  exited: Promise<string | void>;
  exec(command: string, options: ExecOptions): Promise<ExecResult>;
  readFile(path: string, options?: { signal?: AbortSignal }): Promise<Uint8Array>;
  writeFile(path: string, content: string | Uint8Array, options?: { signal?: AbortSignal }): Promise<void>;
  /**
   * Copies a regular guest file of any size up to `maxBytes` to the new host file `target`.
   * Rejects with an ExportError, leaving no file at `target`, when it cannot.
   */
  exportFile(path: string, target: string, options: { maxBytes: number; timeoutMs: number; signal?: AbortSignal }): Promise<{ bytes: number }>;
  /**
   * Copies the host file `source` of any size to a new regular guest file at `path`, creating its folder.
   * The guest file appears only once it is complete and never replaces one. Rejects with an ImportError,
   * leaving nothing at `path`, when it cannot. Optional: a provider without it cannot load large files.
   * `keepFreeBytes`: where the file is staged on another machine (a remote runner), the free space that
   * machine must keep once it has the file.
   */
  importFile?(source: string, path: string, options: { timeoutMs: number; signal?: AbortSignal; keepFreeBytes?: number }): Promise<{ bytes: number }>;
  /** Flush and copy a stable disk image for upload. */
  sync(copy: string): Promise<void>;
  /** Optional live resource telemetry (RSS MiB, allocated sparse disk bytes). */
  stats?(): Promise<GuestStats>;
  /** Optional raw CDP pipe to Chromium inside the guest (local unkernel guests). */
  cdp?(options?: { userDataDir?: string; signal?: AbortSignal }): Promise<CdpPipe>;
  /** Optional raw stdio process spawn (`pty: false`, no shell) inside the guest. */
  spawn?(command: string, args: string[], options?: SpawnProcessOptions): Promise<GuestProcess>;
  /** Optional high-level browser surface (remote runners and mock guests). */
  browser?: GuestBrowser;
  /**
   * Flushes guest disks, writes an encoded memory snapshot to `target`, seals the data disk (`.kwsnap`),
   * and stops the VM atomically. Leaves the guest running if snapshotting fails.
   */
  saveMemory?(target: string, options?: { signal?: AbortSignal }): Promise<MemorySaveResult>;
  stop(): Promise<void>;
  kill(): Promise<void>;
}

export interface ComputerProvider {
  name: "unkernel" | "mock";
  /** True when this provider manages local disk files on the coordinator's filesystem. */
  readonly usesLocalDisk?: boolean;
  /** True when guests run on a separate runner process/pod that survives API restarts. */
  readonly remote?: boolean;
  /** Extend child watchdogs only after the store acknowledges this host's heartbeat. */
  renewHostLease?(remainingMs: number, ownerSession?: string): void;
  /** List guests currently running on remote runner(s) for API restart reattachment. */
  listRunning?(): Promise<RunningGuestInfo[]>;
  /** Discovery with explicit unreachable runner reporting so startup never prematurely marks guests stopped. */
  discoverRunning?(): Promise<DiscoveryResult>;
  /** Inspect a runner's local disk and stamp before assuming a warm boot can skip snapshot import. */
  inspectDisk?(computerId: string, runnerId: string): Promise<RunnerDiskInfo>;
  /** Reattach to a guest already running on a remote runner after an API restart. */
  attach?(computerId: string, hostId: string, ownerSession?: string, expectedOwnerSession?: string): Promise<Guest | null>;
  /** Export a zstd-compressed disk snapshot directly from the owning remote runner (live or stopped). */
  exportSnapshot?(computerId: string, runnerId: string, options?: { live?: boolean; signal?: AbortSignal; incarnation?: string; ownerSession?: string }): Promise<SnapshotExport>;
  /** Stream a snapshot directly onto a target remote runner's disk before booting. */
  importSnapshot?(computerId: string, runnerId: string, snapshot: SnapshotImport, signal?: AbortSignal): Promise<{ hostId: string }>;
  /** Suspend a running guest on a remote runner, sealing its disk and streaming its zstd-compressed memory save. */
  suspendMemory?(computerId: string, runnerId: string, options?: { signal?: AbortSignal; incarnation?: string; ownerSession?: string }): Promise<MemoryExport | null>;
  /** Stream a zstd-compressed memory save onto a target remote runner before a resumed boot. */
  importMemory?(computerId: string, runnerId: string, memory: MemoryImport, signal?: AbortSignal): Promise<{ token: string }>;
  /** Select a runner for a new boot (or verify a required runner for a dirty local disk). */
  selectRunner?(options?: { preferredRunnerId?: string; requiredRunnerId?: string }): Promise<string>;
  /** `keepFreeBytes`: what a copy made during boot (beyond growing the disk) must leave free on the data volume. */
  boot(spec: ComputerSpec, disk: string, signal: AbortSignal, options?: {
    keepFreeBytes?: number;
    computerId?: string;
    cold?: boolean;
    hostId?: string;
    ownerSession?: string;
    incarnation?: string;
    restore?: RestoreMemoryOptions;
  }): Promise<Guest>;
  /** Number of vCPUs this provider boots for `distro` (used to skip mismatched memory saves upfront). */
  cpusFor?(distro: string): number;
  /**
   * The image a boot of `distro` would use now, named as `Guest.image` names it. A computer
   * running another one has an update. Throws when the image a boot needs is missing or invalid.
   * Optional: remote or image-less providers omit it.
   */
  currentImage?(distro: string): Promise<string | undefined>;
}

/**
 * How long a remote guest outlives its API server's last heartbeat (5 min), so an API rollout or crash
 * can reattach before the runner's child watchdog fires. Shared by the API server and the runners.
 */
export const DEFAULT_DETACH_GRACE_MS = 300_000;
/** Upper bound for the detach grace and for any single runner lease renewal (30 min). */
export const MAX_DETACH_GRACE_MS = 1_800_000;

/**
 * Parses one detach-grace setting named `name`: undefined when unset or blank, otherwise a whole
 * number of milliseconds from 0 (off) to MAX_DETACH_GRACE_MS. Anything else throws.
 */
export function parseDetachGraceMsValue(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const trimmed = raw.trim();
  const value = /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
  if (!Number.isSafeInteger(value) || value > MAX_DETACH_GRACE_MS) {
    throw new Error(`${name} must be a whole number of milliseconds from 0 to ${MAX_DETACH_GRACE_MS} (30 minutes), not "${raw}".`);
  }
  return value;
}

/** The API server's detach grace: BOTYARD_API_DETACH_GRACE_MS, else BOTYARD_RUNNER_DETACH_GRACE_MS, else the default. */
export function resolveDetachGraceMs(env: Record<string, string | undefined>): number {
  return parseDetachGraceMsValue(env.BOTYARD_API_DETACH_GRACE_MS, "BOTYARD_API_DETACH_GRACE_MS")
    ?? parseDetachGraceMsValue(env.BOTYARD_RUNNER_DETACH_GRACE_MS, "BOTYARD_RUNNER_DETACH_GRACE_MS")
    ?? DEFAULT_DETACH_GRACE_MS;
}
