import { createHash, randomUUID } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, readlink, rename, rm, stat, statfs, type FileHandle } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { Readable } from "node:stream";
import {
  ConditionFailedError, CoordinatorError, CoordinatorPolicy, DEFAULT_COMPUTER_DISK_MIB, computerIdForBot, keys, newId,
  type Bot, type Computer, type ComputerBackup, type ComputerBackups, type ComputerCoordinator, type ComputerEvent, type ComputerHandle, type ComputerUpdate,
  type Doc, type GuestProcess, type Lease, type ObjectStore, type SpawnProcessOptions, type StoreFileOptions, type TransactOp,
} from "@botyard/core";
import type { AppContext } from "../../context.ts";
import { queryAll, update } from "../../lib/http.ts";
import {
  allBackupsPrefix, backupIdPattern, backupKey, backupPrefix, DAY_MS, listAll, listBackups, manifestKey, readManifest, takenAt, toBackup,
  type BackupManifest, type UpdateBackups,
} from "./backups.ts";
import {
  activeComputers, activeEntry, activePrefix, deliveriesSettled, deliverStagedEvent, isActive, retryEvents, sessionKey, stagedEvents, transition,
  type ActiveEntry, type EventNote,
} from "./records.ts";
import { MiB } from "./disk.ts";
import { clearDiskStamp, readDiskStamp, writeDiskStamp, type DiskStamp } from "./disk-stamp.ts";
import {
  clearKwsnapSidecar, fileStampOf, formatResumeFallbackReason, MAX_MEMORY_SAVE_BYTES,
  memorySaveEncoding, packMemoryFile, parseMemorySavesEnabled, unpackMemoryStream, writeKwsnapSidecar,
} from "./memory-save.ts";
import {
  DEFAULT_DETACH_GRACE_MS, ExportError, MAX_DETACH_GRACE_MS, deadline, resolveDetachGraceMs,
  type ComputerProvider, type DiscoveryResult, type Guest, type GuestBrowser, type MemoryExport, type MemorySaveResult, type RestoreMemoryOptions, type RunningGuestInfo,
} from "./provider.ts";
import { BrowserDriver } from "./browser.ts";
import { DEFAULT_TAKEOVER_MAX_MS, ScreenHub } from "./screen-hub.ts";
import { isSnapshotEncoding, packImage, stallTimer, transferStallMs, unpackImage } from "./snapshot.ts";

type StoredMemorySave = {
  key: string;
  bytes: number;
  storedBytes: number;
  storedSha256: string;
  encoding: "zstd";
  memoryMiB: number;
  diskMiB: number;
  cpus: number;
  distro: string;
  network: boolean;
  image?: string;
  diskUid: string;
  diskGen: number;
  cdpSessionId?: string;
  cdpUserDataDir?: string;
};
/**
 * The record as stored. Beyond the API's shape it keeps the disk's checksum with
 * the snapshot that holds it, whether that snapshot still holds the disk, and
 * which host's local disk is newer than the snapshot.
 */
type StoredComputer = Computer & {
  lastSnapshot?: NonNullable<Computer["lastSnapshot"]> & { storedSha256?: string; memory?: StoredMemorySave };
  /** True from a snapshot of the powered-off disk until the computer is next leased. */
  snapshotCurrent?: boolean;
  /** With `dirtyLocal`: the host whose local disk holds the changes the snapshot lacks. */
  dirtyHostId?: string;
  /** Remote runners: the runner that last ran the computer, and so holds its disk. Kept while it is stopped. */
  runnerId?: string;
  /** Remote runners, with `dirtyLocal`: the runner whose disk holds the changes the snapshot lacks. Boots go there or fail. */
  dirtyRunnerId?: string;
  /** Remote runners: the snapshot key `runnerId`'s disk was restored from or saved to, while nothing changed it since. */
  runnerSnapshotKey?: string;
  /** Remote runners: the server process session that owns the guest, so a takeover claims it only from that owner. */
  ownerSession?: string;
  /**
   * Remote runners: the incarnation of the last boot on `runnerId`, which the runner stamps on the disk as
   * it boots it. With `dirtyLocal`, only a disk carrying this stamp holds the changes the snapshot lacks;
   * an older copy of the volume (restored from a backup, say) carries an older one.
   */
  dirtyGeneration?: string;
  /**
   * Remote runners, while a boot is unconfirmed: the generation the runner's disk was checked to hold
   * before it. A boot that failed before the runner stamped the disk leaves that one on it.
   */
  priorDirtyGeneration?: string;
  /**
   * Set when saving the disk failed or was cut short after the computer powered off: the
   * latest changes then exist only in the local disk on the data volume. Cleared by the next
   * successful save, and by a restore that had to do without them.
   */
  unsavedSince?: number;
  /**
   * Local disks: set by each boot and written beside the local disk before the guest starts, so only
   * the host whose guest last wrote the disk holds a local copy carrying this value. A snapshot stamp
   * cannot show that: every host that restored a snapshot carries its stamp. A backup restore sets a
   * generation of no host (`hostId` empty): the restored copy is on no local disk.
   */
  diskWriter?: { generation: string; hostId: string };
};
/** A provider whose disks live on remote runners and move to and from the object store through them. */
type RemoteDisks = ComputerProvider & Required<Pick<ComputerProvider, "exportSnapshot" | "importSnapshot" | "selectRunner" | "inspectDisk">>;
type ComputerDoc = Doc<StoredComputer>;
/** What a boot starts from. `runnerSnapshotKey`: the snapshot the remote runner's disk now holds unchanged. */
type Restored = { doc: ComputerDoc; kind: "cold" | "warm"; runnerSnapshotKey?: string };
type Admission = (doc: ComputerDoc, policy: CoordinatorPolicy, guest: Guest) => Promise<void>;
type StopOptions = Parameters<ComputerCoordinator["stop"]>[1];
type RestartOptions = NonNullable<Parameters<NonNullable<ComputerCoordinator["restart"]>>[1]>;
type BootMode = { cold?: boolean; discardDirty?: boolean };
type BotLookup = (botId: string) => Promise<Bot | undefined>;
const noSnapshotToRestore = "There is no saved snapshot to restore. Use a cold boot to start over from nothing.";
const ws = keys.workspace;
const hostTimeout = 30_000;
/** How often the host record is renewed. */
const renewEveryMs = 5000;
/**
 * A renewal whose wall clock moved this much more than its monotonic clock while it was under way
 * saw a step of the wall clock, and renews again at once (see `heartbeatHost`). Store latency
 * moves both clocks alike, and slewing (NTP's usual correction) moves them apart by well under a
 * second; a full second is a real step, and one extra write per step is cheap.
 */
const wallStepMs = 1000;
/**
 * A boot renews the host lease first, so a host that lost it finds out before starting a guest, and the
 * guest's own watchdog starts from a fresh lease. A renewal sent this recently is as good as a new one.
 */
const renewalReuseMs = 1500;
/** While no computer other than this host's own guests is active, recovery lists the active index only every this many sweeps. */
const idleRecoverySweeps = 3;
/**
 * Every this many sweeps (and on the first), recovery reads every computer record rather than the active
 * index: for records written before the index existed, and to repair the index should it disagree.
 */
const fullScanSweeps = 60;
/** Maintenance trusts the record of a computer this process hosts, as it last wrote or read it, for this long. */
const hostedRecordMs = 60_000;
/** Maintenance reads a running computer's bot (archived, idle timeout) at most this often. */
const botCacheMs = 30_000;
/** Most disks one computer keeps aside with unsaved changes (`unsaved-*` in its folder) before the oldest is removed. */
const maxKeptDisks = 3;
/** Longest a single command may run. Longer work runs in the background inside the guest. */
export const maxExecMs = 10 * 60_000;
/** How long copying a file of up to `maxBytes` out of a guest may take: a minute, plus the time at 1 MiB a second. */
export const exportTimeoutMs = (maxBytes: number) => 60_000 + Math.ceil(maxBytes / MiB) * 1000;
/** How much a guest file may grow between reading its size and copying it out. */
const growthAllowance = 64 * MiB;
/** Writes every byte of `chunk`: a file handle may take part of a buffer at a time. */
export async function writeAll(handle: FileHandle, chunk: Uint8Array): Promise<void> {
  for (let offset = 0; offset < chunk.byteLength;) offset += (await handle.write(chunk, offset, chunk.byteLength - offset)).bytesWritten;
}
/** The size of a regular guest file, or undefined when it cannot be read (the copy then finds out why). */
async function guestFileSize(guest: Guest, path: string): Promise<number | undefined> {
  const quoted = `'${path.replace(/'/g, `'\\''`)}'`;
  try {
    const result = await guest.exec(`[ -f ${quoted} ] && stat -L -c %s -- ${quoted}`, { timeoutMs: 15_000 });
    const size = result.exitCode === 0 ? /^(\d+)\s*$/.exec(result.stdout)?.[1] : undefined;
    return size === undefined ? undefined : Number(size);
  } catch (error) {
    if (error instanceof CoordinatorError) throw error;
    return undefined;
  }
}
/**
 * Longest one `/api/computers/:id/exec` request may run end-to-end (cold/snapshot restore + boot + command).
 * 18 minutes covers up to 8 minutes of restore+boot plus a 10-minute max command while staying inside both
 * nginx proxies' 1200s (20-minute) timeout with 2 minutes of headroom.
 */
export const maxExecRequestMs = 1_080_000;
/**
 * How long a guest gets to power off before it is killed. Unmounting writes out what the
 * guest still holds in memory, which with disks of gigabytes can be hundreds of megabytes
 * and takes more than a few seconds on a busy host.
 */
const poweroffMs = 20_000;
/**
 * How long shutdown gives each computer to power off and save its disk, once its turn at the disk
 * transfers comes, when the server names no budget of its own. The server process exits 30 seconds
 * after SIGTERM (apps/server/src/index.ts), so this leaves time to kill the guest (3 s), record that
 * its disk was not saved (2 s) and unregister the host (5 s) first.
 */
export const shutdownBudgetMs = 20_000;
const onlyLocal = "Its latest changes are only in the local disk on the data volume; any copy saved earlier in object storage is kept.";
const unsavedError = "The server shut down before this computer's disk was saved. " + onlyLocal;
/** Bumped by each new computer record, so the record cap holds when several processes create at once. */
const recordsRevision = "meta#computers-revision";
const snapshotPrefix = (id: string) => `computers/${id}/`;
/** Most leases one computer holds at once, so its record stays small. */
export const maxLeases = 32;
/** While a lease is held, a command records activity at most this often. */
const activityEveryMs = 30_000;
/** Policy reads on the hot path (every acquire, release and exec) are served from memory for this long. */
const policyCacheMs = 5000;
/** A running guest's memory and disk use are read at most this often, and written when they moved by a tenth. */
const statsEveryMs = 60_000;
/** Folders of computers whose record is gone, and dead hosts' markers, are cleared this often. */
const collectEveryMs = 10 * 60_000;
/**
 * Restoring writes the image sparsely, so it allocates no more than its non-zero data. A
 * compressed object of N bytes holds at most this many times N of it on ordinary disks.
 */
const compressionAllowance = 8;
/** How long a runner may take to confirm a restored disk once all of it was sent. */
const restoreConfirmMs = 5 * 60_000;
/** The record as the API returns it. */
export function computerView(data: StoredComputer): Computer {
  const { snapshotCurrent: _current, dirtyHostId: _dirtyHost, runnerId: _runner, dirtyRunnerId: _dirtyRunner,
    runnerSnapshotKey: _runnerKey, ownerSession: _owner, dirtyGeneration: _generation, priorDirtyGeneration: _prior,
    unsavedSince: _unsaved, diskWriter: _writer, lastSnapshot, ...rest } = data;
  if (!lastSnapshot) return rest;
  const { storedSha256: _checksum, memory: _memory, ...snapshot } = lastSnapshot;
  return { ...rest, lastSnapshot: snapshot };
}
/** After a failed automatic update, that computer is not updated automatically again for this long. */
const updateRetryMs = 15 * 60_000;
/** How often expired pre-update backups are looked for across the whole bucket. */
const backupSweepMs = 3_600_000;

export interface CoordinatorLimits {
  /** Most memory a bot's computer may be booted with (BOTYARD_COMPUTER_MAX_MEMORY_MIB). */
  maxMemoryMiB: number;
  /**
   * Most memory all computers on this host may be booted with together
   * (BOTYARD_COMPUTER_MAX_TOTAL_MEMORY_MIB). Unset: only `maxConcurrent` limits them.
   */
  maxTotalMemoryMiB?: number;
  /**
   * Largest data disk a bot's computer may be booted with, and the largest image
   * accepted back from object storage (BOTYARD_COMPUTER_MAX_DISK_MIB).
   */
  maxDiskMiB: number;
  /**
   * No real computer starts while the data folder's volume has less free space than
   * this (BOTYARD_COMPUTER_MIN_FREE_MIB, 0 to turn off). Disks are sparse files that
   * grow as guests write, on the volume the database may share.
   */
  minFreeMiB: number;
  /** Most computer records the workspace may hold (BOTYARD_COMPUTER_MAX_RECORDS). */
  maxRecords: number;
  /** Most commands one person runs at once through the exec route (BOTYARD_COMPUTER_EXEC_PER_PERSON). */
  execPerPerson: number;
  /** Most commands the exec route runs at once on one computer (BOTYARD_COMPUTER_EXEC_PER_COMPUTER). */
  execPerComputer: number;
  /** Most disk images copied, uploaded or restored at once (BOTYARD_MAX_DISK_TRANSFERS). */
  maxDiskTransfers: number;
}

function wholeNumber(env: Record<string, string | undefined>, name: string, fallback: number, least: 0 | 1) {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < least) throw new Error(`${name} must be ${least ? "a positive whole number" : "a whole number, 0 or more"}.`);
  return value;
}
const positiveInt = (env: Record<string, string | undefined>, name: string, fallback: number) => wholeNumber(env, name, fallback, 1);

export const defaultDetachGraceMs = DEFAULT_DETACH_GRACE_MS;
export const maxDetachGraceMs = MAX_DETACH_GRACE_MS;
export const parseDetachGraceMs = resolveDetachGraceMs;

export function coordinatorLimits(env: Record<string, string | undefined>): CoordinatorLimits {
  const totalMemory = env.BOTYARD_COMPUTER_MAX_TOTAL_MEMORY_MIB;
  return {
    maxMemoryMiB: positiveInt(env, "BOTYARD_COMPUTER_MAX_MEMORY_MIB", 1024),
    ...(totalMemory ? { maxTotalMemoryMiB: positiveInt(env, "BOTYARD_COMPUTER_MAX_TOTAL_MEMORY_MIB", 0) } : {}),
    maxDiskMiB: positiveInt(env, "BOTYARD_COMPUTER_MAX_DISK_MIB", 5120),
    minFreeMiB: wholeNumber(env, "BOTYARD_COMPUTER_MIN_FREE_MIB", 1024, 0),
    maxRecords: positiveInt(env, "BOTYARD_COMPUTER_MAX_RECORDS", 50),
    execPerPerson: positiveInt(env, "BOTYARD_COMPUTER_EXEC_PER_PERSON", 2),
    execPerComputer: positiveInt(env, "BOTYARD_COMPUTER_EXEC_PER_COMPUTER", 4),
    maxDiskTransfers: positiveInt(env, "BOTYARD_MAX_DISK_TRANSFERS", 2),
  };
}

/** The disk size a bot asks for. Bots saved before the setting existed get the default. */
export function wantedDiskMiB(bot: Bot) { return bot.computer.diskMiB ?? DEFAULT_COMPUTER_DISK_MIB; }
const offline = {
  hostId: undefined, startedAt: undefined, idleSince: undefined, shutdownAt: undefined, leases: [],
  phase: undefined, phaseStartedAt: undefined, rssMiB: undefined, ownerSession: undefined,
};
const unavailable = () => new CoordinatorError("not_running", "The computer is not running on this server.");
const foreign = (c: Computer) => new CoordinatorError("not_running", `The computer is hosted elsewhere (${c.hostId}).`);
const capacity = (message: string) => new CoordinatorError("capacity", message);
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
/**
 * `token` is new with each write of the record, so a read can tell whether one particular write
 * landed. `at` cannot: a wall clock that steps back can repeat it.
 */
interface Host { session: string; at: number; pid?: number; namespace?: string; token?: string }

/**
 * Whether a remote runner's disk is, unchanged, the saved snapshot: its stamp names the snapshot's
 * checksum (or, for snapshots saved before checksums were kept, its key). A runner replaces the stamp
 * with `{ dirty: true, generation }` (no checksum or key) whenever it boots the disk, so a matching
 * checksum only comes from an unmodified import or a stopped export that has not booted since.
 */
function holdsSnapshot(stamp: DiskStamp | undefined, snapshot: { key: string; sha256?: string; storedSha256?: string }) {
  if (!stamp) return false;
  const recorded = snapshot.storedSha256 ?? snapshot.sha256;
  if (recorded) return stamp.sha256 === recorded;
  return !stamp.dirty && stamp.key === snapshot.key;
}

/** The file's status, or undefined when there is none. (`throwIfNoEntry` is not honoured by every Node version's promise API.) */
async function statIfAny(path: string) {
  try { return await stat(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * Legacy `.etag` stamps held either just the etag or `key\netag`. Checking the key too
 * matters because an etag can repeat (S3's is the MD5 of the bytes, and restoring one backup
 * twice stores the same bytes under two keys).
 */
function stampMatches(stamp: string, key: string, etag: string) {
  const [first, second] = stamp.split("\n");
  return second === undefined ? first === etag : first === key && second === etag;
}

/**
 * At startup, a working copy that names no session (a snapshot's copy `snap_*`, a disk resize's
 * `new-<pid>`, a marker's temporary `*.tmp`) is removed only when its computer's record, read just
 * before, names no other host, and the copy's mtime is older than that read by more than this.
 * Such copies are made only while the record names the host making them (a resize and a snapshot
 * of a running guest come after its boot is recorded, and a snapshot's copy goes before the
 * record says stopped), so a copy older than the read belongs to a host that has given the
 * computer up, or to an earlier process of this host. The margin is for a copy another host made
 * after the read, with an mtime stamped by a clock that runs behind this one (another host, or the
 * server of a network volume): the host lease already fails when hosts' clocks disagree by its own
 * 5 s margin (30 s for other hosts, 25 s for the watchdog), so the same bound is used. A copy with
 * an mtime ahead of this clock, or one from an earlier process just before a quick restart, is kept
 * until its computer next boots here.
 */
const workingCopySkewMs = 5000;

/**
 * Removes the working copies a process killed during a snapshot, a restore or a disk resize left
 * beside `image`, but those `spare` (given the part of the name after the disk's) keeps.
 */
async function clearWorkingCopies(image: string, spare?: (suffix: string, path: string) => Promise<boolean>, stop?: () => boolean) {
  const prefix = basename(image) + ".";
  for (const name of await readdir(dirname(image))) {
    if (stop?.()) return;
    const rest = name.slice(prefix.length);
    if (name.startsWith(prefix) && !["etag", "stamp", "generation", "saved", "kwsnap"].includes(rest) && !/^claim-\w+$/.test(rest)) {
      const full = join(dirname(image), name);
      if (spare && await spare(rest, full)) continue;
      if (stop?.()) return;
      await rm(full, { force: true });
    }
  }
}
/** Removes a local memory save file and any temporary siblings (`<path>.tmp`, `<path>.*.tmp`). */
async function removeMemorySaveFiles(memPath: string): Promise<void> {
  await rm(memPath, { force: true }).catch(() => {});
  const dir = dirname(memPath);
  const prefix = basename(memPath) + ".";
  const entries = await readdir(dir).catch(() => [] as string[]);
  for (const name of entries) {
    if (name.startsWith(prefix) && name.endsWith(".tmp")) {
      await rm(join(dir, name), { force: true }).catch(() => {});
    }
  }
}
const generationFile = (image: string) => image + ".generation";
/** The generation whose disk, powered off, is wholly in object storage. */
const savedFile = (image: string) => image + ".saved";
/**
 * A boot's claim on the disk, one file per generation, written beside it before the record names that
 * generation: where the boot starts from and, when that is a file already (the local disk it keeps,
 * or the checked download it is about to move into place), the file's inode. A rename keeps the
 * inode, so after an interruption a claim vouches only for the very file it named: a replacement that
 * never finished cannot pass the older disk off as the new one. A later boot writes a claim of its
 * own and leaves earlier ones be, so whichever generation the record ends up naming keeps its claim.
 * Claims go once a guest has booted on the disk `.generation` names.
 */
type Claim = { from: "local" | "snapshot" | "empty"; ino?: string };
/** Where a local boot starts from, decided before anything changes. `note` says why it starts from an older copy. */
type DiskPlan = { from: Claim["from"]; note?: string };
const claimFile = (image: string, generation: string) => `${image}.claim-${generation}`;
/** A snapshot fetched and checked beside the disk, not yet in its place. */
type Download = { path: string; stamp: DiskStamp; ino: string; durationMs: number; discard(): Promise<void> };
/** The disk file itself, never what a link there points to, with an inode number that fits; undefined when there is none. */
async function fileAt(path: string): Promise<BigIntStats | undefined> {
  try { return await lstat(path, { bigint: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}
async function readClaim(disk: string, generation: string) {
  const raw = await readMarker(claimFile(disk, generation));
  return raw === undefined ? undefined : JSON.parse(raw) as Claim;
}
/** Removes this disk's claims, but for the one of `keep` (which the record may still name). */
async function dropClaims(disk: string, keep?: string) {
  const prefix = basename(disk) + ".claim-";
  for (const name of await readdir(dirname(disk))) {
    if (name.startsWith(prefix) && /^\w+$/.test(name.slice(prefix.length)) && name.slice(prefix.length) !== keep) await rm(join(dirname(disk), name), { force: true });
  }
}
/** Whether the file at `disk` is the one this generation names: written under it, or claimed for it. */
async function isWritersDisk(disk: string, generation: string, present: BigIntStats) {
  if (await readMarker(generationFile(disk)) === generation) return true;
  const claim = await readClaim(disk, generation);
  return claim?.ino !== undefined && claim.ino === present.ino.toString();
}
/** Whether anything this version writes beside a disk is there: such a disk is not one from before disk writers. */
async function hasMarkers(disk: string) {
  const prefix = basename(disk) + ".";
  return (await readdir(dirname(disk))).some(name => name.startsWith(prefix) && /^(generation|saved|claim-\w+)$/.test(name.slice(prefix.length)));
}
/**
 * Writes a small marker: temporary file, then rename. With `sync` (real disks) it survives power loss
 * once this returns: the file and the folder are fsynced. The mock's disks are scratch files, so their
 * markers skip that.
 */
async function writeMarkerFile(path: string, content: string, sync: boolean) {
  const tmp = path + ".tmp";
  const file = await open(tmp, "w", 0o600);
  try {
    await file.writeFile(content);
    if (sync) await file.sync();
  } finally { await file.close(); }
  await rename(tmp, path);
  if (!sync) return;
  const folder = await open(dirname(path), "r");
  try { await folder.sync(); } finally { await folder.close(); }
}
async function readMarker(path: string) {
  try { return await readFile(path, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function previousProcessExited(host: Host, namespace?: string) {
  if (!namespace || host.namespace !== namespace || !host.pid) return false;
  try { process.kill(host.pid, 0); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
}

/** Lets at most `size` tasks run at once; the rest wait their turn in order. */
class Semaphore {
  private active = 0;
  private readonly waiting: (() => void)[] = [];
  private readonly size: number;
  constructor(size: number) { this.size = size; }
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active < this.size) this.active++;
    else await new Promise<void>(resolve => this.waiting.push(resolve));
    try { return await fn(); }
    finally {
      // Hand the place straight to the next task, so a newcomer cannot slip in between.
      const next = this.waiting.shift();
      if (next) next();
      else this.active--;
    }
  }
}

export interface CoordinatorOptions {
  /**
   * Called once this process has lost its claim on the host and stopped every guest. It can
   * serve no computer until restarted. Default: with BOTYARD_EXIT_ON_FENCE=1, end the process
   * (exit code 75) so a supervisor restarts it; otherwise keep serving everything else.
   */
  onFence?: (reason: string) => void;
  /** Pre-update backup bucket, when configured. */
  backups?: UpdateBackups;
}

function exitOnFence() {
  process.exitCode = 75;
  // The server's own SIGTERM handling drains requests and closes the stores.
  process.kill(process.pid, "SIGTERM");
}

export class Coordinator implements ComputerCoordinator {
  private readonly ctx: AppContext;
  private readonly provider: ComputerProvider;
  private readonly limits: CoordinatorLimits;
  private readonly guests = new Map<string, Guest>();
  /** Browser drivers attached to running guests (either local BrowserDriver over CDP pipe or guest.browser). */
  private readonly browsers = new Map<string, GuestBrowser>();
  /** Chromium prewarms started when a computer came up, aborted when it goes away. */
  private readonly prewarms = new Map<string, AbortController>();
  readonly screens: ScreenHub;
  /** Memory each running guest was booted with, for the total-memory cap. */
  private readonly guestMemory = new Map<string, number>();
  private readonly session: string;
  private namespace?: string;
  private readonly queues = new Map<string | symbol, Promise<void>>();
  private readonly cancelBoots = new AbortController();
  /** Held only to decide admissions and pick eviction victims, never while a victim stops. */
  private readonly capacityLock = Symbol("capacity");
  /** Computers booting here, with the memory they were admitted with. */
  private readonly booting = new Map<string, number>();
  /** Guests chosen for eviction and being stopped. They no longer count as running. */
  private readonly evicting = new Set<string>();
  /** Room promised to admissions that wait for their eviction victims to stop. */
  private readonly claims = { slots: 0, memoryMiB: 0 };
  private readonly transfers: Semaphore;
  private readonly statsAt = new Map<string, number>();
  /**
   * Computers this host ran on a remote runner that could not be asked at startup, with when that was.
   * They keep their record until their runner answers that it does not run them, or a cold boot discards them.
   */
  private readonly pendingReattach = new Map<string, number>();
  private readonly onFence?: (reason: string) => void;
  private readonly detachGraceMs: number;
  private readonly memorySavesEnabled: boolean;
  /** Bytes of the data volume promised to disk copies in progress. */
  private reserved = 0;
  private readonly admissions = new Map<string, {
    requests: { apply: Admission; reject(error: unknown): void; signal?: AbortSignal; cleanup(): void }[];
    started: boolean;
    cancelGroup(): void;
  }>();
  private closing = false;
  /** Runs the sweep passes. */
  private timer?: NodeJS.Timeout;
  /** Renews the host lease, from the claim on: startup's own work can take longer than the lease. */
  private renewals?: NodeJS.Timeout;
  private watchdog?: NodeJS.Timeout;
  private fenced = false;
  private fenceReason?: string;
  /** The host record as this process last wrote it, so a renewal needs no read. */
  private host?: { data: Host; version: number };
  private collectedAt = Number.NEGATIVE_INFINITY;
  /**
   * The host lease as last armed: when its write was sent, on the monotonic clock, and the wall-clock
   * `at` it wrote, which other hosts judge it by.
   */
  private lease?: { sent: number; at: number };
  /**
   * Records of computers this process runs a guest for, as it last wrote (or read) them, with when that was
   * on the wall clock. Only the hosting process writes a running computer's record (others take it over only
   * after its host lease ran out, by when it is fenced), so a lease is checked here rather than in the store.
   * Dropped on any write that failed or whose outcome is unknown, and when the guest goes.
   */
  private readonly hosted = new Map<string, { doc: ComputerDoc; at: number }>();
  /** Bots of running computers as maintenance last read them, by computer id. */
  private readonly botCache = new Map<string, { bot: Bot | undefined; at: number }>();
  /** Timer sweeps so far, for the recovery cadence. */
  private sweeps = 0;
  private lastRecoverySweep = 0;
  /** Whether the last recovery listing found active computers that are not this host's own guests. */
  private activeElsewhere = false;
  private policyCache?: { value: CoordinatorPolicy; at: number };
  private eventSweep?: Promise<void>;
  private recoverySweep?: Promise<void>;
  private maintenanceSweep?: Promise<void>;
  private readonly deliveringEvents = new Map<string, Promise<void>>();
  private readonly checkingHosts = new Map<string, Promise<{ alive: boolean; owner: Doc<Host> | null | undefined }>>();
  private readonly recovering = new Map<string, Promise<void>>();
  private readonly maintaining = new Map<string, Promise<void>>();
  private pulse?: Promise<void>;
  /**
   * Set when shutdown starts giving the host record up. Renewals keep arming the watchdog while
   * shutdown halts guests (which can take longer than the lease), but none may arm it after this.
   */
  private released = false;
  private shutdownWork?: Promise<void>;
  /** Computers with an automatic image update queued or running. */
  private readonly updates = new Set<string>();
  /** Computers whose update (automatic or asked for) is running now; maintenance passes them by meanwhile. */
  private readonly updating = new Set<string>();
  /** Computers between the poweroff and the boot of an update, which shutdown waits for. */
  private readonly restarting = new Set<string>();
  /** Automatic updates run one at a time per host: each powers off a guest and uploads its whole disk. */
  private readonly updateLock = Symbol("update");
  /** The last reason each distro's current image was unknown, so it is logged once. */
  private readonly imageProblems = new Map<string, string>();
  private readonly backupBucket?: UpdateBackups;
  /** When each computer's last automatic update failed, so they back off. */
  private readonly updateFailures = new Map<string, number>();
  private lastBackupSweep = 0;
  private warnedNoBackups = false;
  constructor(
    ctx: AppContext,
    provider: ComputerProvider,
    limits: CoordinatorLimits = coordinatorLimits(ctx.config.env),
    options: CoordinatorOptions = {},
    backups?: UpdateBackups,
  ) {
    this.ctx = ctx;
    this.provider = provider;
    this.limits = limits;
    this.backupBucket = options.backups ?? backups;
    this.session = newId("host", ctx.now());
    this.transfers = new Semaphore(limits.maxDiskTransfers);
    this.onFence = options.onFence ?? (ctx.config.env.BOTYARD_EXIT_ON_FENCE === "1" ? exitOnFence : undefined);
    this.detachGraceMs = provider.remote ? resolveDetachGraceMs(ctx.config.env) : 0;
    this.memorySavesEnabled = parseMemorySavesEnabled(ctx.config.env);
    const envTakeoverMaxMs = Number(ctx.config.env.BOTYARD_TAKEOVER_MAX_MS);
    this.screens = new ScreenHub(ctx, {
      getBrowser: (computerId) => this.browserFor(computerId),
      acquireLease: (botId, opts) => this.acquire(botId, opts),
      getTakeoverMaxMs: async () => {
        if (Number.isFinite(envTakeoverMaxMs) && envTakeoverMaxMs >= 60_000) return envTakeoverMaxMs;
        const policy = await this.getPolicy();
        return (policy.takeoverMaxSeconds ?? DEFAULT_TAKEOVER_MAX_MS / 1000) * 1000;
      },
    });
  }
  private browserFor(computerId: string): GuestBrowser | undefined {
    const existing = this.browsers.get(computerId);
    if (existing) return existing;
    const guest = this.guests.get(computerId);
    if (!guest) return undefined;
    if (guest.browser) {
      this.browsers.set(computerId, guest.browser);
      return guest.browser;
    }
    if (guest.cdp) {
      const driver = new BrowserDriver({
        openPipe: (userDataDir, signal) => guest.cdp!({ userDataDir, signal }),
        memoryMiB: this.guestMemory.get(computerId),
        computerId,
        now: this.ctx.now,
      });
      this.browsers.set(computerId, driver);
      return driver;
    }
    return undefined;
  }
  // Serialize each computer's state changes. Guest I/O runs outside its queue.
  private serial<T>(key: string | symbol, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) {
      const work = (this.queues.get(key) ?? Promise.resolve()).then(fn);
      const clean = () => {
        if (this.queues.get(key) === tail) this.queues.delete(key);
      };
      const tail: Promise<void> = work.then(clean, clean);
      this.queues.set(key, tail);
      return work;
    }
    if (signal.aborted) {
      return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error("The operation was aborted."));
    }
    const previous = this.queues.get(key) ?? Promise.resolve();
    return new Promise<T>((resolve, reject) => {
      let cancelled = false;
      const onAbort = () => {
        cancelled = true;
        reject(signal.reason instanceof Error ? signal.reason : new Error("The operation was aborted."));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      const work = previous.then(async () => {
        signal.removeEventListener("abort", onAbort);
        if (cancelled) return;
        if (signal.aborted) {
          reject(signal.reason instanceof Error ? signal.reason : new Error("The operation was aborted."));
          return;
        }
        try { resolve(await fn()); } catch (error) { reject(error); }
      });
      const clean = () => {
        if (this.queues.get(key) === tail) this.queues.delete(key);
      };
      const tail: Promise<void> = work.then(clean, clean);
      this.queues.set(key, tail);
    });
  }
  private get hostKey() { return "host#" + this.ctx.config.hostId; }
  /** Objects stored on the data volume (the local disk driver), so storing a copy takes room there twice. */
  private get objectsOnDataVolume() { return this.ctx.config.objects === "fs"; }
  private get usesLocalDisk() { return this.provider.usesLocalDisk ?? this.provider.name === "unkernel"; }
  /** The provider, when its disks live on remote runners; this process's own disk is then never read or written. */
  private get remoteDisks(): RemoteDisks | undefined {
    const p = this.provider;
    return p.remote && p.exportSnapshot && p.importSnapshot && p.selectRunner && p.inspectDisk ? p as RemoteDisks : undefined;
  }
  health() {
    const reason = this.fenceReason ?? (this.closing ? "The server is shutting down." : undefined);
    return { ok: !this.fenced && !this.closing, fenced: this.fenced, closing: this.closing, ...(reason ? { reason } : {}) };
  }
  private async fence(reason: string) {
    if (this.fenced) return;
    this.fenced = true;
    this.fenceReason = reason;
    this.closing = true;
    this.cancelBoots.abort();
    this.abortPrewarms();
    clearInterval(this.timer);
    clearInterval(this.renewals);
    clearTimeout(this.watchdog);
    const guests = [...this.guests.values()];
    this.guests.clear();
    this.guestMemory.clear();
    this.hosted.clear();
    this.pendingReattach.clear();
    this.ctx.log("coordinator", "FENCED: this server lost its claim on its computer host and stopped serving computers until it restarts.",
      { hostId: this.ctx.config.hostId, reason, guests: guests.length, remote: Boolean(this.provider.remote) });
    if (!this.provider.remote) {
      const results = await Promise.allSettled(guests.map(vm => vm.kill()));
      if (results.some(r => r.status === "rejected")) this.ctx.log("coordinator", "Could not terminate an unowned guest.");
    }
    try { this.onFence?.(reason); }
    catch (error) { this.ctx.log("coordinator", "The fence hook failed.", { error: errorText(error) }); }
  }
  // Writes on the version this process last wrote, so a takeover (or any other write) fails the
  // condition. Only when that write is refused or unanswered is the record read: a write of ours
  // that landed but reported an error leaves the session ours with this write's token, and anything
  // else fences this process. Resolves true when the wall clock stepped forward during the write.
  private async renew() {
    const { ctx } = this;
    // Fenced, or the record given up (or being given up) by shutdown or a failed start: another host
    // may be taking this one's computers over, and no write may make the record look alive again.
    if (this.fenced || this.released) throw unavailable();
    let at = ctx.now();
    // The local lease runs on the monotonic clock from when its write was sent. Other hosts judge
    // the record by `at` on their wall clocks, which this write cannot precede, so a step of this
    // host's wall clock must neither cut the lease short nor stretch it past their 30 s.
    let sent = performance.now();
    let token = randomUUID();
    let stored: Doc<Host> | undefined;
    /** The write failed without saying whether it landed. A refused condition says it did not. */
    let unknown = false;
    if (this.host) {
      try {
        stored = await ctx.docs.put(ws, this.hostKey, { ...this.host.data, at, token }, { condition: { version: this.host.version } });
      } catch (error) {
        // Confirming now, not a sweep later, keeps a flaky store from running the watchdog out on a
        // host whose writes land.
        unknown = !(error instanceof ConditionFailedError);
      }
    }
    if (!stored) {
      const record = await ctx.docs.get<Host>(ws, this.hostKey);
      if (record?.data.session !== this.session) {
        await this.fence(!record ? "This host's registration was removed."
          : record.data.session ? "Another server took over this host id."
            : "Another server found this host silent and recovered its computers.");
        throw unavailable();
      }
      if (unknown && record.data.token === token) {
        // This very write, whose answer was lost. Writing again could only lose another answer.
        stored = record;
      } else {
        if (this.fenced || this.released) throw unavailable();
        at = ctx.now();
        sent = performance.now();
        token = randomUUID();
        try {
          stored = await ctx.docs.put(ws, this.hostKey, { ...record.data, at, token }, { condition: { version: record.version } });
        } catch (error) {
          // No answer to this write either: a read showing its token confirms it, as above. Without
          // that, a store that keeps losing answers would never confirm a renewal that landed.
          if (error instanceof ConditionFailedError) throw error;
          const again = await ctx.docs.get<Host>(ws, this.hostKey);
          if (again?.data.session !== this.session || again.data.token !== token) throw error;
          stored = again;
        }
      }
    }
    this.host = { data: stored.data, version: stored.version };
    if (this.fenced) throw unavailable();
    // Shutdown has given the record up, or is giving it up: nothing may lengthen the lease now.
    if (this.released) return false;
    await this.armLease(sent, stored.data.at);
    return ctx.now() - at - (performance.now() - sent) > wallStepMs;
  }
  /**
   * Arms this process's watchdog, and its guests', for the lease of a write of the host record sent
   * at `sent` on the monotonic clock. A lease already run out (the answer came after a stall of the
   * event loop) fences this process instead: its watchdog was due, and another host may take over.
   */
  private async armLease(sent: number, at: number) {
    const remainingMs = hostTimeout - 5000 - (performance.now() - sent);
    if (remainingMs <= 0) {
      await this.fence("The host heartbeat could not be saved in time.");
      throw unavailable();
    }
    this.lease = { sent, at };
    clearTimeout(this.watchdog);
    this.watchdog = setTimeout(() => {
      void this.fence("The host heartbeat could not be saved in time.")
        .catch(() => this.ctx.log("coordinator", "Could not terminate an unowned guest."));
    }, remainingMs).unref();
    this.provider.renewHostLease?.(remainingMs, this.session);
  }
  private heartbeatHost() {
    if (this.pulse) return this.pulse;
    const began = performance.now();
    this.pulse = (async () => {
      // A forward step of the wall clock while the write was under way left `at` that much older to
      // hosts reading that clock (other host ids on this machine), which take over at 30 s. Waiting
      // for the next renewal would leave it so for up to 5 s more; one more write now puts it right.
      if (await this.renew()) await this.renew();
    })().finally(() => {
      this.pulse = undefined;
      // A renewal that took the whole gap made the timer skip ticks: waiting for the next one would
      // send the next write up to 5 s late, so a store answering in 10-12.5 s would run the lease out
      // although every write lands. Renew again at once instead; two writes in a row fit a lease up
      // to 12.5 s each.
      if (performance.now() - began >= renewEveryMs && !this.fenced && !this.released && !this.closing) {
        void this.heartbeatHost().catch(() => this.ctx.log("coordinator", "Host heartbeat failed."));
      }
    });
    return this.pulse;
  }
  /**
   * Whether this process still holds its host lease by both clocks: the monotonic one its watchdog runs
   * on, and the wall clock against which other hosts judge the `at` it wrote, so a forward step of that
   * clock cannot let another host take over while this one still runs commands.
   */
  private leaseLive() {
    const lease = this.lease;
    return !this.closing && !this.fenced && lease !== undefined
      && performance.now() - lease.sent < hostTimeout - 5000 && this.ctx.now() - lease.at < hostTimeout - 5000;
  }
  /**
   * `leaseLive`, after renewing when only the wall clock says the lease ran out (it stepped forward, or
   * nothing renewed for a while): a renewal fences this process if another host took over meanwhile.
   */
  private async holdingLease() {
    if (this.leaseLive()) return true;
    const lease = this.lease;
    if (this.closing || this.fenced || !lease || performance.now() - lease.sent >= hostTimeout - 5000) return false;
    await this.heartbeatHost().catch(() => this.ctx.log("coordinator", "Host heartbeat failed."));
    return this.leaseLive();
  }
  /** Renews the host lease before a boot, unless a renewal is under way or was sent just now (see `renewalReuseMs`). */
  private confirmHost() {
    const lease = this.lease;
    if (!this.pulse && lease && !this.fenced && !this.released
      && performance.now() - lease.sent < renewalReuseMs && this.ctx.now() - lease.at < renewalReuseMs) return Promise.resolve();
    return this.heartbeatHost();
  }
  async initialize() {
    const { ctx } = this;
    const prior = await ctx.docs.get<Host>(ws, this.hostKey);
    if (process.platform === "linux") {
      const bootId = await readFile("/proc/sys/kernel/random/boot_id", "utf8");
      this.namespace = bootId.trim() + "/" + await readlink("/proc/self/ns/pid");
    }
    if (prior?.data.session && ctx.now() - prior.data.at < hostTimeout && !previousProcessExited(prior.data, this.namespace)) {
      throw new CoordinatorError("not_running", "Another coordinator is using this host id.");
    }
    const host: Host = { session: this.session, at: ctx.now(), pid: process.pid, namespace: this.namespace };
    const claim: TransactOp[] = [
      { type: "put", sk: this.hostKey, data: host, condition: prior ? { version: prior.version } : "absent" },
      { type: "put", sk: sessionKey(this.session), data: {}, condition: "absent" },
    ];
    if (prior?.data.session) claim.push({ type: "delete", sk: sessionKey(prior.data.session) });
    // The first lease runs, like every renewal's, on the monotonic clock from when the claim was sent.
    const sent = performance.now();
    try {
      try {
        await ctx.docs.transact(ws, claim);
        // A put raises the version by one. Should the store disagree, the first renewal's condition fails and it reads the record.
        this.host = { data: JSON.parse(JSON.stringify(host)) as Host, version: (prior?.version ?? 0) + 1 };
      } catch (error) {
        // The answer was lost, not the claim: if the record names this session, the whole transaction landed.
        if (error instanceof ConditionFailedError) throw error;
        const record = await ctx.docs.get<Host>(ws, this.hostKey);
        if (record?.data.session !== this.session) throw error;
        this.host = { data: record.data, version: record.version };
      }
      await this.armLease(sent, this.host!.data.at);
      // Renewals start with the claim: the work below reads and reconciles every computer record and
      // may take longer than the lease on a slow store.
      this.renewals = setInterval(() => {
        void this.heartbeatHost().catch(() => ctx.log("coordinator", "Host heartbeat failed."));
      }, renewEveryMs).unref();
      await retryEvents(ctx);
      if (this.fenced) throw unavailable();
      await this.reattach();
      if (this.fenced) throw unavailable();
      for (const doc of await this.records()) {
        // Fenced, another host may be recovering these records now.
        if (this.fenced) throw unavailable();
        await this.reconcile(doc);
      }
      // Copies left by a process killed mid-copy would otherwise stay until their computer next boots here.
      const folders = await this.folders();
      // A restore downloads into `<disk>.<session>`. Another process on a shared data volume may be
      // between that download and moving it into place, with nothing written to it for as long as
      // it likes, so no age makes such a copy safe to remove. Its session does: a process registers
      // its session before making any copy, and a session no longer registered gave its claim up or
      // had it taken over, so its boot can no longer succeed and nothing it holds is lost.
      const sessions = new Map<string, Promise<boolean>>();
      const registered = (session: string) => {
        let known = sessions.get(session);
        if (!known) sessions.set(session, known = ctx.docs.get(ws, sessionKey(session)).then(doc => doc !== null && doc !== undefined));
        return known;
      };
      for (const folder of folders) {
        if (this.fenced) throw unavailable();
        if (this.guests.has(folder)) continue;
        const readAt = Date.now();
        const current = await this.record(folder);
        if (current?.data.hostId && current.data.hostId !== ctx.config.hostId) continue;
        await clearWorkingCopies(this.path(folder), async (suffix, path) => {
          const sessionMatch = /^(host_\w+)(?:\.(?:memsnap|memsave))?$/.exec(suffix);
          if (sessionMatch) return sessionMatch[1] === this.session || await registered(sessionMatch[1]!);
          const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") return undefined;
            throw error;
          });
          // The earlier of the two readings: a wall clock stepped back since the record was read
          // would otherwise make a copy made just now look older than that read.
          return !info || info.mtimeMs >= Math.min(readAt, Date.now()) - workingCopySkewMs;
        }, () => this.fenced);
      }
      if (this.fenced) throw unavailable();
      this.timer = setInterval(() => {
        if (this.closing) return;
        // Each sweep pass tracks its own in-flight work so a slow call in one does not hold the
        // others back, while no kind runs two passes over the same work at once.
        if (!this.eventSweep) {
          void this.runPass("eventSweep", () => this.deliverEvents())
            .catch(() => ctx.log("coordinator", "Computer event delivery failed."));
        }
        this.sweeps++;
        // Recovery must notice a computer another host starts before that host can time out: listing the
        // index every few sweeps finds it in time (a host renews every 5 s, and is taken over 30 s after its
        // last renewal), and then every sweep looks again until nothing is active elsewhere.
        const full = this.sweeps % fullScanSweeps === 1;
        if (!this.recoverySweep && (full || this.activeElsewhere || this.pendingReattach.size
          || this.sweeps - this.lastRecoverySweep >= idleRecoverySweeps)) {
          this.lastRecoverySweep = this.sweeps;
          void this.runPass("recoverySweep", () => this.recover(false, full))
            .catch(() => ctx.log("coordinator", "Computer recovery failed."));
        }
        if (!this.maintenanceSweep) {
          void this.runPass("maintenanceSweep", () => this.maintain())
            .catch(() => ctx.log("coordinator", "Computer maintenance failed."));
        }
      }, 5000).unref();
    } catch (error) {
      // Every failure from the claim on may follow a claim that landed: give it up.
      this.closing = true;
      this.released = true;
      clearInterval(this.timer);
      this.timer = undefined;
      clearInterval(this.renewals);
      this.renewals = undefined;
      clearTimeout(this.watchdog);
      this.watchdog = undefined;
      await deadline(this.unregister(), 5000, "Timed out releasing the host claim after a failed start.")
        .catch(() => ctx.log("coordinator", "Could not release the host claim after a failed start."));
      throw error;
    }
  }
  /** What the runners run, with the runners that could not be asked. Undefined for a provider without remote runners. */
  private async discover(): Promise<DiscoveryResult | undefined> {
    const { provider } = this;
    if (!provider.remote || !provider.attach) return undefined;
    if (provider.discoverRunning) return provider.discoverRunning();
    if (provider.listRunning) return { items: await provider.listRunning(), unreachable: [] };
    return undefined;
  }
  /** Takes back a guest its runner still runs, as owned by this process. False when the runner does not run it. */
  private async takeBack(doc: ComputerDoc, runnerId: string, memoryMiB?: number, listedOwner?: string) {
    const id = doc.data.id;
    // Claimed only from the session the record names, so two processes never both take it over. A record
    // written before boots named their session falls back to the owner the runner listed: callers only
    // take back computers this host ran, and the runner still lets just one claim from that owner win.
    const expected = doc.data.ownerSession ?? (doc.data.hostId === this.ctx.config.hostId ? listedOwner : undefined);
    const guest = await this.provider.attach!(id, runnerId, this.session, expected);
    if (!guest) return false;
    this.pendingReattach.delete(id);
    this.adopt(id, guest, memoryMiB ?? doc.data.memoryMiB);
    const runner = guest.hostId ?? runnerId;
    const dirtyGeneration = guest.incarnation ?? doc.data.dirtyGeneration;
    if (
      doc.data.runnerId !== runner
      || doc.data.ownerSession !== this.session
      || doc.data.dirtyGeneration !== dirtyGeneration
      || doc.data.priorDirtyGeneration !== undefined
    ) {
      await this.save(doc, {
        runnerId: runner,
        ownerSession: this.session,
        dirtyGeneration,
        priorDirtyGeneration: undefined,
      });
    }
    this.provider.renewHostLease?.(hostTimeout, this.session);
    this.ctx.log("coordinator", "reattached to a running guest", { computerId: id, runner });
    return true;
  }
  /**
   * A provider whose guests run on runners that outlive this process: guests still running
   * for computers this host ran are taken back rather than recorded as stopped. A computer
   * whose runner cannot be asked is left as it is (see `pendingReattach`).
   */
  private async reattach() {
    const { ctx } = this;
    const discovery = await this.discover();
    if (!discovery) return;
    const records = new Map((await this.records()).map(doc => [doc.data.id, doc]));
    const ours = (doc: ComputerDoc | undefined): doc is ComputerDoc =>
      !!doc && doc.data.hostId === ctx.config.hostId && doc.data.state !== "stopped" && doc.data.state !== "failed";
    for (const info of discovery.items) {
      const doc = records.get(info.computerId);
      if (!ours(doc)) {
        ctx.log("coordinator", "a runner has a guest this server does not own; it is left alone", { computerId: info.computerId, runner: info.hostId });
        continue;
      }
      try {
        if (!await this.takeBack(doc, info.hostId, info.memoryMiB, info.ownerSession)) ctx.log("coordinator", "could not reattach to a running guest", { computerId: info.computerId, runner: info.hostId });
      } catch (error) {
        ctx.log("coordinator", "could not reach a runner to reattach a guest; it is retried", { computerId: info.computerId, runner: info.hostId, error: errorText(error) });
        this.pendingReattach.set(info.computerId, ctx.now());
      }
    }
    if (!discovery.unreachable.length) return;
    ctx.log("coordinator", "some computer runners could not be reached at startup; their computers are kept as they are until the runners answer",
      { runners: discovery.unreachable });
    for (const doc of records.values()) {
      if (!ours(doc) || this.guests.has(doc.data.id) || this.pendingReattach.has(doc.data.id)) continue;
      if (await this.confirmGone(doc, discovery)) continue;
      this.pendingReattach.set(doc.data.id, ctx.now());
    }
  }
  /**
   * Whether the runner of a computer this host ran answered that it does not run it (or is
   * running it again here). False while that cannot be known.
   */
  private async confirmGone(doc: ComputerDoc, discovery: DiscoveryResult, listed?: RunningGuestInfo) {
    const runnerId = listed?.hostId ?? doc.data.runnerId;
    if (!runnerId) return !discovery.unreachable.length;
    if (!listed && discovery.unreachable.length === 0) return true;
    try {
      return !await this.takeBack(doc, runnerId, listed?.memoryMiB, listed?.ownerSession);
    } catch (error) {
      this.ctx.log("coordinator", "the runner of a computer that ran here still does not answer", { computerId: doc.data.id, runner: runnerId, error: errorText(error) });
      return false;
    }
  }
  /**
   * Asks again after the computers whose runner did not answer at startup. Each is taken back, or
   * released to be recorded as stopped once its runner says it does not run it. While the runner
   * stays silent the computer stays as it is: its disk may hold changes no snapshot has, and only
   * that runner can say whether its guest is gone. A cold boot is the explicit way to give them up.
   */
  private async retryPending(id: string, discovery?: DiscoveryResult) {
    if (!this.pendingReattach.has(id)) return;
    const doc = await this.record(id);
    if (!doc || doc.data.hostId !== this.ctx.config.hostId || doc.data.state === "stopped" || doc.data.state === "failed" || this.guests.has(id)) {
      this.pendingReattach.delete(id);
      return;
    }
    discovery ??= await this.discover();
    if (!discovery) { this.pendingReattach.delete(id); return; }
    if (await this.confirmGone(doc, discovery, discovery.items.find(item => item.computerId === id))) {
      this.pendingReattach.delete(id);
    }
  }
  private records() { return queryAll<StoredComputer>(this.ctx.docs, ws, { prefix: "computer#" }); }
  private record(id: string) { return this.ctx.docs.get<StoredComputer>(ws, keys.computer(id)); }
  private async required(id: string) {
    const doc = await this.record(id);
    if (!doc) throw new CoordinatorError("not_found", "Computer not found.");
    return doc;
  }
  private async bot(id: string) {
    const bot = await this.ctx.docs.get<Bot>(ws, keys.bot(id));
    if (!bot) throw new CoordinatorError("not_found", "Bot not found.");
    return bot.data;
  }
  private get root() { return join(this.ctx.config.dataDir, "computers"); }
  private folder(id: string) {
    if (!/^[\w.:-]+$/.test(id)) throw new Error("Invalid computer id.");
    return join(this.root, id);
  }
  /** Names of the computer folders in the data folder. */
  private async folders() {
    const entries = await readdir(this.root, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    return entries.filter(entry => entry.isDirectory() && /^[\w.:-]+$/.test(entry.name)).map(entry => entry.name);
  }
  // Each provider keeps its own local disk file, so switching BOTYARD_COMPUTERS
  // on one data folder never hands one provider the other's image.
  private path(id: string) {
    return join(this.folder(id), this.usesLocalDisk ? "data.img" : `${this.provider.name}-disk.json`);
  }
  async list() {
    // Several running computers share one distro: its current image is looked up once per listing.
    const images = new Map<string, Promise<string | undefined>>();
    return Promise.all((await this.records()).map(d => this.view(d.data, images)));
  }
  async get(id: string) {
    const doc = await this.record(id);
    return doc ? this.view(doc.data) : null;
  }
  /** The image this host boots `distro` with now, or undefined when that cannot be told (nothing is updated then). */
  private currentImage(distro: string, images?: Map<string, Promise<string | undefined>>) {
    if (!this.provider.currentImage) return Promise.resolve(undefined);
    const known = images?.get(distro);
    if (known) return known;
    const lookup = this.provider.currentImage(distro).then(image => {
      this.imageProblems.delete(distro);
      return image;
    }, (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      if (this.imageProblems.get(distro) !== message) {
        this.ctx.log("coordinator", "the current base image is unavailable, so computers are not updated onto it", { distro, error: message });
      }
      this.imageProblems.set(distro, message);
      return undefined;
    });
    images?.set(distro, lookup);
    return lookup;
  }
  /** Is this computer running here on an image other than the one this host boots now? */
  private async outdated(c: Computer, images?: Map<string, Promise<string | undefined>>) {
    if (!this.guests.has(c.id) || c.hostId !== this.ctx.config.hostId || !c.image) return false;
    const current = await this.currentImage(c.distro, images);
    return current !== undefined && current !== c.image;
  }
  /** The record as the API returns it. `updateAvailable` is worked out for each response and never stored. */
  private async view(c: StoredComputer, images?: Map<string, Promise<string | undefined>>): Promise<Computer> {
    const shown = computerView(c);
    const screenSessions = this.screens.listForComputer(c.id);
    const withScreens = screenSessions.length ? { ...shown, screenSessions } : shown;
    return this.guests.has(c.id) ? { ...withScreens, updateAvailable: await this.outdated(c, images) } : withScreens;
  }
  getForBot(id: string) { return this.get(computerIdForBot(id)); }
  /** The policy, read from the store at most every few seconds; a change made here applies at once. */
  async getPolicy() {
    const cached = this.policyCache;
    if (cached && performance.now() - cached.at < policyCacheMs) return cached.value;
    const doc = await this.ctx.docs.get(ws, keys.coordinatorPolicy);
    const value = CoordinatorPolicy.parse(doc?.data ?? {});
    this.policyCache = { value, at: performance.now() };
    return value;
  }
  async setPolicy(input: CoordinatorPolicy) {
    const policy = CoordinatorPolicy.parse(input);
    this.policyCache = undefined;
    await update(this.ctx.docs, ws, keys.coordinatorPolicy, () => policy);
    this.policyCache = { value: policy, at: performance.now() };
    return policy;
  }
  async events({ limit = 100, computerId }: { limit?: number; computerId?: string } = {}) {
    // Transitions do not wait for their events' delivery; a reader still sees this process's own.
    await deliveriesSettled(this.ctx);
    if (computerId !== undefined) {
      if (!/^[\w.:-]{1,200}$/.test(computerId)) return [];
      const page = await this.ctx.docs.query<ComputerEvent>(keys.computerEventsOf(computerId), { reverse: true, limit: Math.min(1000, limit) });
      return page.items.map(item => item.data);
    }
    const result: ComputerEvent[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.ctx.docs.query<ComputerEvent>(keys.computerEvents, { reverse: true, cursor, limit: Math.min(1000, limit) });
      for (const { data } of page.items) {
        result.push(data);
        if (result.length >= limit) return result;
      }
      cursor = page.cursor;
    } while (cursor);
    return result;
  }
  private save(doc: ComputerDoc, patch: Partial<StoredComputer>, type?: ComputerEvent["type"], detail?: string, durationMs?: number) {
    const notes: EventNote[] = type ? [{ type, detail, ...(durationMs !== undefined ? { durationMs: Math.round(durationMs) } : {}) }] : [];
    return this.commit(doc, patch, notes);
  }
  /** Every write of a computer record this process makes, keeping `hosted` in step with it. */
  private async commit(doc: ComputerDoc, patch: Partial<StoredComputer>, notes: EventNote[], checks: TransactOp[] = []) {
    try {
      const next = await transition(this.ctx, this.session, doc, patch, notes, checks);
      this.remember(next);
      return next;
    } catch (error) {
      // Refused, or perhaps written: either way the record is no longer known here.
      this.hosted.delete(doc.data.id);
      throw error;
    }
  }
  /** Keeps the record of a computer this process runs a guest for; forgets any other. */
  private remember(doc: ComputerDoc) {
    const id = doc.data.id;
    if (doc.data.hostId !== this.ctx.config.hostId || !this.guests.has(id)) {
      this.hosted.delete(id);
      return;
    }
    const known = this.hosted.get(id);
    if (!known || known.doc.version <= doc.version) this.hosted.set(id, { doc, at: this.ctx.now() });
  }
  /**
   * The record of a computer this process runs, as it last wrote or read it within `maxAgeMs`, else read
   * from the store. Only this process writes that record while it hosts the computer (see `hosted`).
   */
  private async hostedRecord(id: string, maxAgeMs = Number.POSITIVE_INFINITY) {
    const known = this.hosted.get(id);
    if (known && this.guests.has(id) && Math.abs(this.ctx.now() - known.at) < maxAgeMs) return known.doc;
    const doc = await this.required(id);
    this.remember(doc);
    return doc;
  }
  /**
   * What to record about the local disk of a computer that stops without a fresh
   * snapshot: unless the last snapshot still holds the disk, the host's copy is newer.
   */
  private dirtied(doc: ComputerDoc, hostId = this.ctx.config.hostId): Partial<StoredComputer> {
    if (doc.data.snapshotCurrent && doc.data.lastSnapshot) return {};
    return { dirtyLocal: true, dirtyHostId: hostId, ...this.dirtyRunner(doc) };
  }
  /** With remote runners, the runner whose disk becomes newer than the snapshot. */
  private dirtyRunner(doc: ComputerDoc): Partial<StoredComputer> {
    return this.provider.remote && doc.data.runnerId ? { dirtyRunnerId: doc.data.runnerId, runnerSnapshotKey: undefined } : {};
  }
  private async listSnapshotKeys(id: string): Promise<string[]> {
    const keysList: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.ctx.objects.list(snapshotPrefix(id), { limit: 1000, ...(cursor ? { cursor } : {}) });
      for (const item of page.items) keysList.push(item.key);
      cursor = page.cursor;
    } while (cursor);
    return keysList;
  }
  private async reconcile(doc: ComputerDoc, knownOwner?: Doc<Host> | null) {
    const { ctx } = this;
    let current = doc;
    for (let attempt = 0; attempt < 3; attempt++) {
      const c = current.data;
      if (["stopped", "failed"].includes(c.state) || this.guests.has(c.id) || this.pendingReattach.has(c.id)) return current;
      const checks: TransactOp[] = [];
      if (c.hostId && c.hostId !== ctx.config.hostId) {
        const sk = "host#" + c.hostId;
        const owner = attempt === 0 && knownOwner !== undefined ? knownOwner : await ctx.docs.get<Host>(ws, sk);
        // A host that shut down cleanly empties its session and hosts nothing any more.
        if (owner?.data.session && ctx.now() - owner.data.at < hostTimeout) return current;
        if (owner?.data.session) {
          checks.push({ type: "delete", sk: sessionKey(owner.data.session) });
          checks.push({ type: "put", sk, data: { session: "", at: owner.data.at }, condition: { version: owner.version } });
        } else {
          checks.push(owner
            ? { type: "check", sk, condition: { version: owner.version } }
            : { type: "check", sk, condition: "absent" });
        }
      }
      // Snapshot objects listed before committing `stopped` cannot include any future host's upload.
      const priorObjects = await this.listSnapshotKeys(c.id).catch(() => [] as string[]);
      try {
        const reconciled = await this.commit(current, { ...offline, state: "stopped", ...(c.hostId ? this.dirtied(current, c.hostId) : {}) },
          [{ type: "stopped", detail: "Recovered an abandoned computer." }], checks);
        const keep = new Set<string>();
        if (reconciled.data.lastSnapshot?.key) keep.add(reconciled.data.lastSnapshot.key);
        if (reconciled.data.lastSnapshot?.memory?.key) keep.add(reconciled.data.lastSnapshot.memory.key);
        for (const orphan of priorObjects) {
          if (!keep.has(orphan)) {
            await ctx.objects.delete(orphan).catch(() => ctx.log("coordinator", "could not remove an orphaned snapshot object", { computerId: c.id, key: orphan }));
          }
        }
        return reconciled;
      } catch (error) {
        if (!(error instanceof ConditionFailedError)) throw error;
        current = await this.required(c.id);
        if (this.closing || !await ctx.docs.get(ws, sessionKey(this.session))) return current;
      }
    }
    return current;
  }
  private async seed(bot: Bot) {
    const id = computerIdForBot(bot.id);
    const current = await this.record(id);
    if (current) return current;
    for (let attempt = 0; ; attempt++) {
      const revision = await this.ctx.docs.get(ws, recordsRevision);
      const count = (await this.records()).length;
      const existing = await this.record(id);
      if (existing) return existing;
      if (count >= this.limits.maxRecords) {
        throw new CoordinatorError("capacity", `This workspace already has ${count} computers, the most this server allows. Delete a bot you no longer use first.`);
      }
      const now = this.ctx.now();
      const data: Computer = { id, botId: bot.id, name: bot.name + "-01", provider: this.provider.name,
        state: "stopped", leases: [], distro: bot.computer.distro, memoryMiB: bot.computer.memoryMiB, createdAt: now, updatedAt: now };
      try {
        await this.ctx.docs.transact(ws, [
          { type: "check", sk: sessionKey(this.session), condition: "exists" },
          { type: "put", sk: recordsRevision, data: {}, condition: revision ? { version: revision.version } : "absent" },
          { type: "put", sk: keys.computer(id), data, condition: "absent" },
        ]);
        return this.required(id);
      } catch (error) {
        if (!(error instanceof ConditionFailedError)) throw error;
        if (this.closing || !await this.ctx.docs.get(ws, sessionKey(this.session))) throw unavailable();
        if (attempt >= 9) throw error;
        await new Promise(resolve => setTimeout(resolve, Math.random() * 5 * 2 ** attempt));
      }
    }
  }
  /** Slots and memory taken by guests that are not being evicted, by boots, and by admissions waiting on evictions. */
  private usage() {
    let slots = this.booting.size + this.claims.slots;
    let memoryMiB = this.claims.memoryMiB;
    for (const value of this.booting.values()) memoryMiB += value;
    for (const id of this.guests.keys()) {
      // An updating computer is in both `guests` and `booting` before poweroff: count it once.
      if (this.evicting.has(id) || this.booting.has(id)) continue;
      slots++;
      memoryMiB += this.guestMemory.get(id) ?? 0;
    }
    return { slots, memoryMiB };
  }
  private full(policy: CoordinatorPolicy, used: { slots: number; memoryMiB: number }, wanted: number, idle: number) {
    const reason = idle ? "All available slots are in use." : "All are in use.";
    if (used.slots >= policy.maxConcurrent) {
      return capacity(`${used.slots} computers are running, which is the most allowed at once. ${reason}`);
    }
    return capacity(`This computer needs ${wanted} MiB of memory, and running computers already use ${used.memoryMiB} of the ${this.limits.maxTotalMemoryMiB} MiB this server allows in total (BOTYARD_COMPUTER_MAX_TOTAL_MEMORY_MIB). ${reason}`);
  }
  /**
   * Admits computer `id` to boot here, evicting idle computers (least recently used first)
   * when that makes room. Victims are chosen and the room promised under the capacity lock;
   * they are stopped (and snapshotted) after it is released, so other admissions are decided
   * meanwhile. On return `id` is counted as booting.
   */
  private async room(policy: CoordinatorPolicy, id: string, memoryMiB: number) {
    const total = this.limits.maxTotalMemoryMiB;
    if (total !== undefined && memoryMiB > total) {
      throw capacity(`This bot's computer asks for ${memoryMiB} MiB of memory, more than the ${total} MiB all computers on this server may use together (BOTYARD_COMPUTER_MAX_TOTAL_MEMORY_MIB). Lower the bot's computer memory.`);
    }
    const fits = (used: { slots: number; memoryMiB: number }) =>
      used.slots < policy.maxConcurrent && (total === undefined || used.memoryMiB + memoryMiB <= total);
    // Victims that could not be stopped (leased meanwhile, say) are not chosen again by this admission.
    const tried = new Set<string>();
    let claimed = false;
    const unclaim = () => {
      if (!claimed) return;
      this.claims.slots--;
      this.claims.memoryMiB -= memoryMiB;
      claimed = false;
    };
    try {
      for (;;) {
        const victims = await this.serial(this.capacityLock, async () => {
          unclaim();
          const used = this.usage();
          if (fits(used)) {
            this.booting.set(id, memoryMiB);
            return [];
          }
          const now = this.ctx.now();
          const idle = (await this.records()).filter(({ data }) => this.guests.has(data.id) && !this.evicting.has(data.id) &&
            !this.updating.has(data.id) && !tried.has(data.id) && data.hostId === this.ctx.config.hostId && data.leases.every(l => l.expiresAt <= now))
            .sort((a, b) => (a.data.lastActivityAt ?? 0) - (b.data.lastActivityAt ?? 0));
          const without = (from: typeof used, victim: string) =>
            ({ slots: from.slots - 1, memoryMiB: from.memoryMiB - (this.guestMemory.get(victim) ?? 0) });
          // The least recently used computer whose stop alone makes room; else the least recently used until there is room.
          const alone = idle.find(({ data }) => fits(without(used, data.id)));
          const chosen: string[] = alone ? [alone.data.id] : [];
          let after = alone ? without(used, alone.data.id) : used;
          for (const { data } of alone ? [] : idle) {
            if (fits(after)) break;
            chosen.push(data.id);
            after = without(after, data.id);
          }
          if (!policy.evictLruWhenFull || !fits(after)) throw this.full(policy, used, memoryMiB, idle.length);
          for (const victim of chosen) this.evicting.add(victim);
          this.claims.slots++;
          this.claims.memoryMiB += memoryMiB;
          claimed = true;
          return chosen;
        });
        if (!victims.length) return;
        await Promise.all(victims.map(async victim => {
          try { await this.stop(victim, { reason: "evicted", snapshot: policy.snapshotOnShutdown }); }
          catch (error) {
            tried.add(victim);
            this.ctx.log("coordinator", "could not evict a computer to make room", { computerId: victim, forComputerId: id, error: errorText(error) });
          } finally { this.evicting.delete(victim); }
        }));
      }
    } finally { unclaim(); }
  }
  /**
   * Holds `bytes` of the data volume for a disk copy about to be written, or refuses
   * when the copy would leave less than the floor. Copies running at the same time
   * count against each other. Only a floor: a guest that is already running can
   * still write its disk full. See docs/RUNNING.md.
   */
  private async reserveSpace(bytes: number, action: string, options: { onThisServer?: boolean } = {}): Promise<() => void> {
    // `onThisServer`: a copy made on this server's data volume (a file on its way into or out of a
    // computer), whichever provider runs the computers.
    if (!this.usesLocalDisk && !options.onThisServer) return () => {};
    await mkdir(this.ctx.config.dataDir, { recursive: true });
    const volume = await statfs(this.ctx.config.dataDir);
    const free = Math.floor((volume.bavail * volume.bsize - this.reserved) / MiB);
    const needed = Math.ceil(bytes / MiB);
    const floor = this.limits.minFreeMiB;
    if (free - needed < floor) {
      throw new CoordinatorError("capacity", needed
        ? `${action} needs ${needed} MiB of disk space, and the server has ${free} MiB left and keeps ${floor} MiB free. An admin needs to free space or enlarge the data volume.`
        : `The server has ${free} MiB of disk space left and starts no computer below ${floor} MiB. An admin needs to free space or enlarge the data volume.`);
    }
    this.reserved += bytes;
    let held = true;
    return () => {
      if (held) this.reserved -= bytes;
      held = false;
    };
  }
  /** What growing the local disk at boot copies: the data it holds, or nothing when it is not grown. */
  private async growthCopyBytes(id: string, bot: Bot) {
    const disk = await statIfAny(this.path(id));
    return disk && disk.size < wantedDiskMiB(bot) * MiB ? disk.blocks * 512 : 0;
  }
  /** Writes a marker beside a disk, durably when the disk is a real one. */
  private marker(path: string, content: string) {
    return writeMarkerFile(path, content, this.usesLocalDisk);
  }
  /**
   * Called before a restored snapshot (or an empty disk) takes the local disk's place. Unless that
   * disk is known to be wholly saved (its generation was saved powered off), it may hold the only
   * copy of changes, so it is renamed aside on the same file system rather than replaced. Disks
   * from before generations were recorded have no proof either way and are kept too. An admin
   * removes a kept disk once recovered or not needed; deleting the computer removes its folder.
   * At most `maxKeptDisks` stay: keeping one more removes the oldest other, and logs it.
   */
  private async keepUnsaved(id: string, disk: string) {
    if (!await statIfAny(disk)) return undefined;
    const generation = await readMarker(generationFile(disk));
    if (generation !== undefined && await readMarker(savedFile(disk)) === generation) return undefined;
    const kind = basename(disk).slice(basename(disk).indexOf("."));
    const tag = generation ?? newId("disk", this.ctx.now());
    let kept = join(dirname(disk), `unsaved-${tag}${kind}`);
    // Never over a disk kept earlier: it may hold other changes nobody saved.
    if (await statIfAny(kept)) kept = join(dirname(disk), `unsaved-${tag}-${newId("disk", this.ctx.now())}${kind}`);
    await rename(disk, kept);
    // Its stamp named the snapshot it came from; it goes, so it cannot vouch for the disk that replaces it.
    await clearDiskStamp(disk);
    await clearKwsnapSidecar(disk);
    this.ctx.log("coordinator", "kept a local disk with unsaved changes before replacing it", { computerId: id, kept });
    await this.pruneKept(id, kept);
    return kept;
  }
  /** Removes the disks kept aside before `newest` beyond the most a computer keeps, oldest written first. */
  private async pruneKept(id: string, newest: string) {
    const folder = dirname(newest);
    const others: { name: string; at: number }[] = [];
    for (const name of await readdir(folder)) {
      if (!name.startsWith("unsaved-") || name.endsWith(".etag") || name === basename(newest)) continue;
      others.push({ name, at: (await stat(join(folder, name))).mtimeMs });
    }
    others.sort((a, b) => b.at - a.at || b.name.localeCompare(a.name));
    for (const { name } of others.slice(maxKeptDisks - 1)) {
      await rm(join(folder, name), { force: true });
      // Disks kept by earlier versions took their stamp along.
      await rm(join(folder, name + ".etag"), { force: true });
      this.ctx.log("coordinator", `removed the oldest disk kept aside with unsaved changes, so at most ${maxKeptDisks} are kept`, { computerId: id, removed: name });
    }
  }
  /** Computers whose unsaved latest disk an admin chose to give up (BOTYARD_COMPUTER_ABANDON_DISK=<id>:<generation or legacy>,...). */
  private abandoned(id: string, generation: string) {
    return (this.ctx.config.env.BOTYARD_COMPUTER_ABANDON_DISK ?? "").split(",").map(item => item.trim()).includes(`${id}:${generation}`);
  }
  /**
   * Decides, before anything is changed, which disk a local boot starts from. A cold boot starts
   * from an empty disk and `discardDirty` from the last snapshot: both give up unsaved changes on
   * request (the disk they replace is kept aside unless wholly saved). Otherwise the computer is
   * clean when a powered-off snapshot holds everything its last guest wrote, and else the record's
   * writer generation names the only disk that does. A host without that disk does not start the
   * computer from an older copy unless an admin gave that disk up for this generation.
   */
  private async planDisk(doc: ComputerDoc, disk: string, cold: boolean, discardDirty: boolean): Promise<DiskPlan> {
    const { id, diskWriter: writer, lastSnapshot } = doc.data;
    if (cold) {
      this.ctx.log("coordinator", "cold boot: the computer starts with a fresh disk instead of its saved one", { computerId: id });
      return { from: "empty" };
    }
    if (discardDirty) {
      this.ctx.log("coordinator", "discardDirty: discarding unsaved local disk changes and restoring the last snapshot", { computerId: id, snapshot: lastSnapshot?.key });
      return { from: "snapshot" };
    }
    const present = await fileAt(disk);
    const clean = Boolean(doc.data.snapshotCurrent && lastSnapshot);
    // Never booted to the end (each successful boot sets `diskMiB`) and never saved: no guest has written anything to lose.
    if (!lastSnapshot && doc.data.diskMiB === undefined) return { from: present ? "local" : "empty" };
    if (writer) {
      if (present && await isWritersDisk(disk, writer.generation, present)) {
        if (!clean) this.ctx.log("coordinator", "booting the local disk, which holds changes newer than the last snapshot", { computerId: id, snapshot: lastSnapshot?.key });
        return { from: "local" };
      }
      // A boot here claimed the disk and stopped before its new disk was in place (the file there, if
      // any, is not the one it claimed for): replace it again, from the same source.
      const claim = await readClaim(disk, writer.generation);
      if (claim && claim.from !== "local") return { from: claim.from };
    }
    // The rule from before disk writers applies only to a disk this version never wrote beside.
    const legacy = !writer && present && !await hasMarkers(disk);
    if (legacy && doc.data.dirtyLocal && doc.data.dirtyHostId === this.ctx.config.hostId) {
      // Recorded by a server that tracked only which host's disk is newer: this one.
      this.ctx.log("coordinator", "booting the local disk, which holds changes newer than the last snapshot", { computerId: id, snapshot: lastSnapshot?.key });
      return { from: "local" };
    }
    if (clean) {
      // A disk from before generations were recorded that still matches the snapshot saves a download.
      if (legacy && await this.stampCurrent(doc, disk)) return { from: "local" };
      return { from: "snapshot" };
    }
    if (legacy) {
      // Recorded before generations: the stamp rule this server used before. Sound when one server
      // ran the computer, as the chart enforces; a newer snapshot replaces the disk and the disk is kept aside.
      return { from: await this.stampCurrent(doc, disk) ? "local" : "snapshot" };
    }
    const generation = writer?.generation ?? "legacy";
    const from = lastSnapshot ? "snapshot" as const : "empty" as const;
    const older = lastSnapshot ? "the last saved copy" : "an empty disk";
    if (this.abandoned(id, generation)) {
      this.ctx.log("coordinator", "starting from an older disk: an admin gave up the latest one", { computerId: id, generation });
      return { from, note: `An admin gave up the latest disk, so the computer started from ${older}. Changes made after that copy are not on it.` };
    }
    const where = !writer ? "Which server holds its latest disk was not recorded"
      : writer.hostId === this.ctx.config.hostId ? "Its latest disk was written on this server, which no longer has it"
        : `Its latest disk is on server ${writer.hostId}`;
    this.ctx.log("coordinator", "refused to start a computer without its latest disk", { computerId: id, writer: writer?.hostId ?? "unknown", generation });
    throw new CoordinatorError("not_running", `${where}, and it was not saved, so the computer was not started from an older copy.`
      + (writer && writer.hostId !== this.ctx.config.hostId ? ` Start it on ${writer.hostId} to keep its unsaved changes.` : "")
      + ` To give up its unsaved changes and start from ${older}, an admin sets BOTYARD_COMPUTER_ABANDON_DISK=${id}:${generation} on this server and restarts it.`);
  }
  /**
   * Whether a local disk from before writers were recorded may stand for the record's snapshot: the
   * rule this server used before. Its stamp names the snapshot it was restored from or saved to.
   */
  private async stampCurrent(doc: ComputerDoc, disk: string) {
    const snapshot = doc.data.lastSnapshot;
    if (!snapshot) return true;
    const stamp = await readDiskStamp(disk);
    // A disk from before stamps existed is kept, unless the record says the snapshot holds the
    // whole disk: saved powered off, or restored from a backup, since this host last had it.
    if (!stamp) return !doc.data.snapshotCurrent;
    if (stamp.dirty) return false;
    // A different snapshot key (e.g. a backup restored onto a new key with the same checksum/etag) must replace this disk.
    if (stamp.key && stamp.key !== snapshot.key) return false;
    const recorded = snapshot.storedSha256 ?? snapshot.sha256;
    if (stamp.sha256 && recorded) return stamp.sha256 === recorded;
    if (stamp.key) return stamp.key === snapshot.key;
    if (stamp.etag === undefined) return false;
    // Stamps from before checksums were kept name the object by its etag (or `key\netag`).
    const info = await this.ctx.objects.head(snapshot.key);
    // Gone from the store: the local disk is all there is, unless the record says the snapshot held all
    // of it, when the restore then says plainly that it is missing.
    if (!info) return !doc.data.snapshotCurrent;
    return stampMatches(stamp.etag, snapshot.key, info.etag);
  }
  /**
   * Fetches the record's snapshot into a working copy beside the disk and checks its size and
   * checksum. Neither the record nor the local disk changes here, so a download that fails costs
   * only the attempt. The caller moves the copy into place, and discards it either way. Takes its
   * turn at the disk transfers; the copy's room on the data volume stays reserved until it is discarded.
   */
  private async download(doc: ComputerDoc, disk: string): Promise<Download> {
    const id = doc.data.id;
    const snapshot = doc.data.lastSnapshot!;
    const { bytes, key } = snapshot;
    const recorded = snapshot.storedSha256 ?? snapshot.sha256;
    const began = performance.now();
    return this.transfers.run(async () => {
      const saved = await this.ctx.objects.get(key);
      if (!saved) throw new Error("The saved disk was not found.");
      const tmp = disk + "." + this.session;
      const stall = stallTimer(transferStallMs, "Restoring the saved disk timed out.");
      let release: (() => void) | undefined;
      try {
        const limit = this.limits.maxDiskMiB * MiB;
        // A compressed image is never much larger than the image; a megabyte covers the framing.
        if (bytes > limit || saved.size > limit + MiB) {
          await saved.body.cancel();
          throw new Error(`The saved disk is larger than the ${this.limits.maxDiskMiB} MiB this server allows, so it was not restored.`);
        }
        // Written sparsely: a plain image allocates at most what is stored, a compressed one at most its non-zero data.
        const stored = Math.max(saved.size, snapshot.storedBytes ?? 0);
        const bound = saved.metadata.encoding === undefined ? stored : stored * compressionAllowance + 64 * MiB;
        release = await this.reserveSpace(Math.min(bytes, bound), "Restoring this computer's disk").catch(async (error: unknown) => {
          await saved.body.cancel();
          throw error;
        });
        const { sha256 } = await unpackImage(saved.body, tmp, {
          encoding: saved.metadata.encoding, imageBytes: bytes, onProgress: stall.touch, checksumOf: recorded ? "stored" : "image",
          signal: AbortSignal.any([this.cancelBoots.signal, stall.signal]),
        });
        const expected = recorded ?? saved.metadata.sha256;
        // Snapshots from before checksums were recorded have none; their size was checked above.
        if (expected === undefined) this.ctx.log("coordinator", "restoring a snapshot that has no checksum", { computerId: id });
        else if (sha256 !== expected) throw new Error("The saved disk does not match its checksum, so it was not restored.");
        const ino = (await fileAt(tmp))!.ino.toString();
        const durationMs = performance.now() - began;
        this.ctx.log("coordinator", "restored a computer's disk", { computerId: id, snapshot: key, bytes, durationMs: Math.round(durationMs) });
        const held = release;
        return {
          path: tmp, stamp: { key, ...(recorded ? { sha256: recorded } : {}), etag: saved.etag }, ino, durationMs,
          discard: async () => { held(); await rm(tmp, { force: true }); },
        };
      } catch (error) {
        release?.();
        await rm(tmp, { force: true });
        // An abort surfaces as the pipeline's own error; say which deadline it was.
        throw stall.signal.aborted ? stall.signal.reason : error;
      } finally {
        stall.stop();
      }
    });
  }
  /**
   * Returns the saved memory metadata when it matches the computer's current spec and snapshot state,
   * or a plain sentence explaining why it was skipped (when spec changed).
   */
  private async eligibleMemorySave(doc: ComputerDoc, bot: Bot): Promise<{ mem?: StoredMemorySave; skipReason?: string }> {
    const mem = doc.data.lastSnapshot?.memory;
    if (!mem || !this.memorySavesEnabled) return {};
    if (!doc.data.snapshotCurrent || doc.data.dirtyLocal) return {};
    if (mem.memoryMiB !== bot.computer.memoryMiB) {
      return { skipReason: `Skipped saved memory because memory changed from ${mem.memoryMiB} MiB to ${bot.computer.memoryMiB} MiB.` };
    }
    const diskMiB = wantedDiskMiB(bot);
    if (mem.diskMiB !== diskMiB) {
      return { skipReason: `Skipped saved memory because disk size changed from ${mem.diskMiB} MiB to ${diskMiB} MiB.` };
    }
    if (mem.distro !== bot.computer.distro) {
      return { skipReason: `Skipped saved memory because the image changed from ${mem.distro} to ${bot.computer.distro}.` };
    }
    if (mem.network !== bot.computer.network) {
      return { skipReason: "Skipped saved memory because the network setting changed." };
    }
    const expectedCpus = this.provider.cpusFor?.(bot.computer.distro);
    if (expectedCpus !== undefined && mem.cpus !== expectedCpus) {
      return { skipReason: `Skipped saved memory because CPU count changed from ${mem.cpus} to ${expectedCpus}.` };
    }
    const currentImage = await this.currentImage(bot.computer.distro);
    if (mem.image && currentImage && mem.image !== currentImage) {
      return { skipReason: "Skipped saved memory because the base image was updated." };
    }
    return { mem };
  }
  /** Fetches and verifies a compressed memory save beside the local disk. */
  private async downloadMemory(id: string, disk: string, mem: StoredMemorySave): Promise<{ path: string; mem: StoredMemorySave; discard(): Promise<void> }> {
    return this.transfers.run(async () => {
      const saved = await this.ctx.objects.get(mem.key);
      if (!saved) throw new Error("The saved memory was not found.");
      if (mem.bytes > MAX_MEMORY_SAVE_BYTES || saved.size > MAX_MEMORY_SAVE_BYTES) {
        await saved.body.cancel();
        throw new Error("The saved memory is larger than this server allows.");
      }
      const tmp = `${disk}.${this.session}.memsnap`;
      const stall = stallTimer(transferStallMs, "Restoring the saved memory timed out.");
      let release: (() => void) | undefined;
      try {
        release = await this.reserveSpace(mem.bytes, "Restoring this computer's memory").catch(async (error: unknown) => {
          await saved.body.cancel();
          throw error;
        });
        await unpackMemoryStream(saved.body, tmp, {
          expectedBytes: mem.bytes,
          encoding: mem.encoding,
          expectedSha256: mem.storedSha256,
          onProgress: stall.touch,
          signal: AbortSignal.any([this.cancelBoots.signal, stall.signal]),
        });
        const held = release;
        return {
          path: tmp,
          mem,
          discard: async () => { held(); await rm(tmp, { force: true }); },
        };
      } catch (error) {
        release?.();
        await rm(tmp, { force: true });
        throw stall.signal.aborted ? stall.signal.reason : error;
      } finally {
        stall.stop();
      }
    });
  }
  /**
   * Boots a computer whose disk is a file on this host. Where it starts from is decided and any
   * snapshot fetched and checked before anything is claimed: a refusal or a failed download leaves
   * the record (its writer and its snapshot) and the local disk as they were, so nothing can later
   * take the older local disk for the restored one, and another host's latest disk stays the one
   * the record names.
   */
  private async bootLocal(doc: ComputerDoc, bot: Bot, cold: boolean, discardDirty: boolean, began: number) {
    const disk = this.path(doc.data.id);
    await mkdir(dirname(disk), { recursive: true, mode: 0o700 });
    // Nothing else touches this computer's folder while it boots.
    await clearWorkingCopies(disk);
    const plan = await this.planDisk(doc, disk, cold, discardDirty);
    let download: Download | undefined;
    try {
      if (plan.from === "snapshot") download = await this.download(doc, disk);
    } catch (error) {
      throw await this.bootFailed(doc, error, [], false);
    }
    let memDownload: { path: string; mem: StoredMemorySave; discard(): Promise<void> } | undefined;
    let resumeFallback: string | undefined;
    if (!cold && !discardDirty && plan.from !== "empty") {
      const check = await this.eligibleMemorySave(doc, bot);
      if (check.skipReason) {
        this.ctx.log("coordinator", check.skipReason, { computerId: doc.data.id });
        resumeFallback = check.skipReason;
      } else if (check.mem) {
        try {
          memDownload = await this.downloadMemory(doc.data.id, disk, check.mem);
        } catch (error) {
          resumeFallback = formatResumeFallbackReason(error);
          this.ctx.log("coordinator", "Could not load saved memory; booting normally instead.", { computerId: doc.data.id, reason: resumeFallback });
        }
      }
    }
    try {
      return await this.claimAndBoot(doc, bot, disk, plan, cold, discardDirty, began, download, memDownload, resumeFallback);
    } finally {
      await memDownload?.discard();
      await download?.discard();
    }
  }
  private async claimAndBoot(
    doc: ComputerDoc,
    bot: Bot,
    disk: string,
    plan: DiskPlan,
    cold: boolean,
    discardDirty: boolean,
    began: number,
    download?: Download,
    memDownload?: { path: string; mem: StoredMemorySave },
    resumeFallback?: string,
  ) {
    const id = doc.data.id;
    const generation = newId("gen", this.ctx.now());
    // The fence: this host claims the disk in the record (on its version) before it changes it. The
    // computer stays clean only while nobody leases it (a lease marks it dirty before any command runs)
    // until a powered-off save. The claim lets this host recognise its own claim if it stops between
    // writing it and the record, and names the one file it vouches for (see `Claim`). Claims of earlier
    // boots stay, unless the record names none of them: until this one commits, it may still name one.
    await dropClaims(disk, doc.data.diskWriter?.generation);
    const ino = download?.ino ?? (plan.from === "local" ? (await fileAt(disk))!.ino.toString() : undefined);
    const claim: Claim = { from: plan.from, ...(ino !== undefined ? { ino } : {}) };
    await this.marker(claimFile(disk, generation), JSON.stringify(claim));
    try {
      doc = await this.save(doc, { ...offline, provider: this.provider.name, state: "booting", hostId: this.ctx.config.hostId,
        error: undefined, memoryMiB: bot.computer.memoryMiB, distro: bot.computer.distro,
        startedAt: this.ctx.now(), lastActivityAt: this.ctx.now(), phase: "booting", phaseStartedAt: this.ctx.now(),
        diskWriter: { generation, hostId: this.ctx.config.hostId } }, "booting");
    } catch (error) {
      // Any other failure may have committed the claim, which then still names only the file it vouches for.
      if (!(error instanceof ConditionFailedError)) throw error;
      // Refused, so the record surely does not name this claim; any earlier one it may name stays.
      await rm(claimFile(disk, generation), { force: true });
      throw foreign((await this.required(id)).data);
    }
    let guest: Guest | undefined;
    const notes: string[] = plan.note ? [plan.note] : [];
    try {
      let restoredDiskStamp: string | undefined;
      if (plan.from !== "local") {
        const kept = await this.keepUnsaved(id, disk);
        // A disk wholly saved is not kept aside; its stamp and .kwsnap must not vouch for what replaces it.
        await clearDiskStamp(disk);
        await clearKwsnapSidecar(disk);
        if (download) {
          await rename(download.path, disk);
          await writeDiskStamp(disk, download.stamp);
          if (memDownload) {
            // The disk bytes were just SHA-256-verified against the atomic snapshot record that owns this memory save.
            await writeKwsnapSidecar(disk, memDownload.mem.diskUid, memDownload.mem.diskGen);
            restoredDiskStamp = await fileStampOf(disk);
          }
        } else {
          // Starts from an empty disk: a wholly saved one that was not kept aside goes.
          await rm(disk, { force: true });
        }
        if (kept) notes.push(`This server's own disk held changes that were never saved. It was kept as ${basename(kept)} beside the new disk for an admin to recover.`);
        if (plan.from === "snapshot" || (!cold && notes.length)) {
          doc = await this.save(doc, {
            unsavedSince: undefined, phase: "booting", phaseStartedAt: this.ctx.now(),
            ...(discardDirty ? { dirtyLocal: false, dirtyHostId: undefined, dirtyRunnerId: undefined, dirtyGeneration: undefined, priorDirtyGeneration: undefined } : {}),
          }, "restored", notes.join(" ") || undefined, download?.durationMs);
        }
      }
      // Before the guest can write: from here this host's disk is the one the record names. The claim
      // stays until the guest is up: an empty disk is created only by the boot, and a boot that fails
      // before that must leave a retry knowing to create it.
      await this.marker(generationFile(disk), generation);
      await rm(savedFile(disk), { force: true });
      await this.confirmHost();
      const diskMiB = wantedDiskMiB(bot);
      const restore: RestoreMemoryOptions | undefined = memDownload ? {
        path: memDownload.path,
        diskUid: memDownload.mem.diskUid,
        diskGen: memDownload.mem.diskGen,
        ...(restoredDiskStamp ? { restoredDiskStamp } : {}),
        ...(memDownload.mem.cdpSessionId ? { cdpSessionId: memDownload.mem.cdpSessionId } : {}),
        ...(memDownload.mem.cdpUserDataDir ? { cdpUserDataDir: memDownload.mem.cdpUserDataDir } : {}),
      } : undefined;
      // A Chromium upgrade copies the disk during boot; it must leave the floor and other copies' room free.
      guest = await this.provider.boot({ ...bot.computer, diskMiB }, disk, this.cancelBoots.signal, {
        keepFreeBytes: this.limits.minFreeMiB * MiB + this.reserved, computerId: id, ...(cold ? { cold } : {}),
        // Its watchdog is extended only by renewals naming the session that booted it.
        ownerSession: this.session,
        ...(restore ? { restore } : {}),
      });
      if (this.closing) throw unavailable();
      this.booting.delete(id);
      this.adopt(id, guest, bot.computer.memoryMiB);
      await dropClaims(disk);
      const kind = plan.from === "empty" ? "cold" as const : "warm" as const;
      return await this.booted(doc, bot, guest, kind, cold, discardDirty, began, {
        notes,
        ...(plan.from !== "local" ? { unsavedSince: undefined } : {}),
        ...(this.provider.remote && guest.hostId ? { runner: { id: guest.hostId } } : {}),
        ...(restore ? { attemptedResume: true } : {}),
        ...(resumeFallback ? { resumeFallback } : {}),
      });
    } catch (error) {
      await guest?.kill();
      this.forget(id);
      // The record keeps naming this host's claim: a retry here keeps the disk it vouches for, or replaces the disk again.
      throw await this.bootFailed(doc, error, notes, true);
    }
  }
  /**
   * Records a boot that failed and returns the error to throw. Before the claim the record is not this
   * boot's to change: when another process changed it meanwhile, the failure is only logged. After it,
   * restoring may have written the record since `doc` was read, and only this process writes it while
   * it hosts the computer.
   */
  private async bootFailed(doc: ComputerDoc, error: unknown, notes: string[], claimed: boolean) {
    const id = doc.data.id;
    const cause = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").trim().slice(0, 500);
    const message = cause ? `The computer failed to boot: ${cause}` : "The computer failed to boot.";
    this.ctx.log("coordinator", "computer failed to boot", { computerId: id, error: error instanceof Error ? (error.stack ?? error.message) : String(error) });
    const detail = notes.join(" ") || undefined;
    if (claimed) {
      const current = await this.required(id);
      if (current.data.hostId === this.ctx.config.hostId) await this.save(current, { ...offline, state: "failed", error: message }, "failed", detail);
    } else {
      try {
        await this.save(doc, { ...offline, state: "failed", error: message }, "failed", detail);
      } catch (recordError) {
        if (!(recordError instanceof ConditionFailedError)) throw recordError;
      }
    }
    return new CoordinatorError("boot_failed", message, { cause: error });
  }
  /**
   * The runner a remote boot goes to. A disk with changes the snapshot lacks is booted on the runner
   * that holds it, or not at all: booting the older snapshot elsewhere would lose those changes.
   */
  private async targetRunner(doc: ComputerDoc, provider: RemoteDisks, cold: boolean, discardDirty = false): Promise<{ runnerId: string; generation?: string }> {
    const { id, dirtyLocal, dirtyRunnerId, runnerId, dirtyGeneration, priorDirtyGeneration, lastSnapshot } = doc.data;
    if (!cold && discardDirty) {
      if (!lastSnapshot) throw new CoordinatorError("not_running", noSnapshotToRestore);
      // Explicitly discarding unsaved local disk changes: restore the last snapshot onto any healthy runner.
      return { runnerId: await provider.selectRunner(runnerId && runnerId !== dirtyRunnerId ? { preferredRunnerId: runnerId } : {}) };
    }
    if (!cold && dirtyLocal && !dirtyRunnerId) {
      // Changes recorded before runners were tracked: no runner can be asked for them, and the snapshot would silently drop them.
      throw new CoordinatorError("not_running",
        "This computer has unsaved local disk changes from an unknown runner. Use an explicit cold boot to discard them or restore from a backup.");
    }
    if (!cold && dirtyLocal && dirtyRunnerId) {
      let target: string;
      try { target = await provider.selectRunner({ requiredRunnerId: dirtyRunnerId }); }
      catch (error) {
        if (error instanceof CoordinatorError && error.code === "capacity") throw error;
        throw new CoordinatorError("not_running",
          `This computer's newest disk is on computer runner ${dirtyRunnerId}, which cannot take it now (${errorText(error)}). Try again once that runner is back, or restart the computer cold to start over without those changes.`,
          { cause: error });
      }
      // A runner whose volume was replaced answers to the same name with no disk: booting there would start an empty one.
      const disk = await provider.inspectDisk(id, target);
      if (!disk.exists) {
        throw new CoordinatorError("not_running",
          `This computer's newest disk was on computer runner ${dirtyRunnerId}, which no longer has it (its volume may have been replaced). Restart the computer cold to start over from nothing, or restore it from a backup.`);
      }
      // A volume restored from an older backup has a disk too, stamped by an earlier boot or as an earlier clean snapshot.
      const stamp = disk.stamp;
      const older = new CoordinatorError("not_running",
        `This computer's disk on computer runner ${dirtyRunnerId} is an older copy than the one holding its newest changes (its volume may have been restored from a backup). Restart the computer cold to start over from nothing, or restore it from a backup.`);
      if (dirtyGeneration) {
        const generation = stamp?.dirty === true ? stamp.generation : undefined;
        if (!generation || (generation !== dirtyGeneration && generation !== priorDirtyGeneration)) throw older;
        return { runnerId: target, generation };
      }
      // Changes recorded before boots were stamped: no generation to match, but a disk stamped as a clean snapshot surely lacks them.
      if (stamp && !stamp.dirty && (stamp.sha256 || stamp.key)) throw older;
      return { runnerId: target };
    }
    return { runnerId: await provider.selectRunner(runnerId ? { preferredRunnerId: runnerId } : {}) };
  }
  /**
   * Puts the disk to boot on remote runner `runnerId`: its own disk when that holds changes the
   * snapshot lacks or already is the snapshot, otherwise the snapshot streamed from the object
   * store onto the runner's volume. This process's own disk is never involved.
   */
  private async restoreRemote(
    doc: ComputerDoc,
    provider: RemoteDisks,
    runnerId: string,
    cold: boolean,
    discardDirty = false,
    incarnation?: string,
    memory?: StoredMemorySave,
  ): Promise<Restored> {
    const id = doc.data.id;
    if (cold) {
      this.ctx.log("coordinator", "cold boot: the computer starts with a fresh disk instead of its saved one", { computerId: id, runner: runnerId });
      return { doc, kind: "cold" };
    }
    if (discardDirty) {
      if (!doc.data.lastSnapshot) throw new CoordinatorError("not_running", noSnapshotToRestore);
      this.ctx.log("coordinator", "discardDirty: discarding unsaved local disk changes and restoring the last snapshot", { computerId: id, runner: runnerId, snapshot: doc.data.lastSnapshot.key });
    } else {
      const { dirtyLocal, dirtyRunnerId } = doc.data;
      // `targetRunner` refused unsaved changes it cannot boot, and checked that their runner still has the disk.
      if (dirtyLocal && dirtyRunnerId === runnerId) {
        this.ctx.log("coordinator", "booting the runner's disk, which holds changes newer than the last snapshot", { computerId: id, runner: runnerId });
        return { doc, kind: "warm" };
      }
      if (dirtyLocal) throw new Error("The computer's unsaved disk changes are not on the runner chosen to boot it.");
    }
    const disk = await provider.inspectDisk(id, runnerId);
    const snapshot = doc.data.lastSnapshot;
    if (!snapshot) return { doc, kind: disk.exists ? "warm" : "cold" };
    // The record alone cannot say this: a runner restarted on an empty volume keeps its name. A file
    // cut short (a full volume, an interrupted copy) can keep a stamp that still names the snapshot.
    if (!discardDirty && disk.exists && disk.bytes === snapshot.bytes && holdsSnapshot(disk.stamp, snapshot)) return { doc, kind: "warm", runnerSnapshotKey: snapshot.key };
    this.ctx.log("coordinator", disk.exists ? "the runner's disk is not the last snapshot; it is restored over it"
      : "the runner has no disk for this computer; the last snapshot is restored onto it", { computerId: id, runner: runnerId, snapshot: snapshot.key });
    const began = performance.now();
    doc = await this.save(doc, { phase: "restoring", phaseStartedAt: this.ctx.now() });
    const { bytes, key } = snapshot;
    const recorded = snapshot.storedSha256 ?? snapshot.sha256;
    await this.transfers.run(async () => {
      const saved = await this.ctx.objects.get(key);
      if (!saved) throw new Error("The saved disk was not found.");
      const limit = this.limits.maxDiskMiB * MiB;
      if (bytes > limit || saved.size > limit + MiB) {
        await saved.body.cancel();
        throw new Error(`The saved disk is larger than the ${this.limits.maxDiskMiB} MiB this server allows, so it was not restored.`);
      }
      const transfer = new AbortController();
      const stall = stallTimer(transferStallMs, "Restoring the saved disk timed out.");
      stall.signal.addEventListener("abort", () => transfer.abort(stall.signal.reason), { once: true });
      let confirm: ReturnType<typeof setTimeout> | undefined;
      const body = saved.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, out) { stall.touch(); out.enqueue(chunk); },
        // All of it is sent: the runner now verifies and writes it out, which the stall watch does not cover.
        flush() {
          stall.stop();
          confirm = setTimeout(() => transfer.abort(new Error("The computer runner did not confirm the restored disk in time.")), restoreConfirmMs);
        },
      }));
      // Snapshots from before the stored checksum was kept may carry one of the image in the object's metadata instead.
      const checksum = recorded ? { sha256: recorded, checksumOf: "stored" as const }
        : saved.metadata.sha256 ? { sha256: saved.metadata.sha256, checksumOf: "image" as const } : {};
      if (!recorded && !saved.metadata.sha256) this.ctx.log("coordinator", "restoring a snapshot that has no checksum", { computerId: id });
      try {
        await provider.importSnapshot(id, runnerId, {
          stream: body, bytes, key, etag: saved.etag, encoding: saved.metadata.encoding ?? "raw", ...checksum,
          ...(memory ? { diskUid: memory.diskUid, diskGen: memory.diskGen } : {}),
        }, AbortSignal.any([transfer.signal, this.cancelBoots.signal]));
      } catch (error) {
        throw transfer.signal.aborted ? transfer.signal.reason : error;
      } finally {
        stall.stop();
        clearTimeout(confirm);
      }
    });
    const durationMs = performance.now() - began;
    this.ctx.log("coordinator", "restored a computer's disk onto its runner", { computerId: id, runner: runnerId, snapshot: key, bytes, durationMs: Math.round(durationMs) });
    return {
      doc: await this.save(doc, {
        phase: "booting", phaseStartedAt: this.ctx.now(),
        ...(discardDirty ? {
          dirtyLocal: false, dirtyHostId: undefined, dirtyRunnerId: undefined,
          runnerSnapshotKey: key, dirtyGeneration: incarnation, priorDirtyGeneration: undefined,
        } : {}),
      }, "restored", undefined, durationMs),
      kind: "warm", runnerSnapshotKey: key,
    };
  }
  /** Streams a saved memory object from object storage onto remote runner `runnerId`. */
  private async restoreMemoryRemote(id: string, provider: RemoteDisks, runnerId: string, mem: StoredMemorySave): Promise<string> {
    if (!provider.importMemory) throw new Error("The computer runner does not support memory saves.");
    return this.transfers.run(async () => {
      const saved = await this.ctx.objects.get(mem.key);
      if (!saved) throw new Error("The saved memory was not found.");
      if (mem.bytes > MAX_MEMORY_SAVE_BYTES || saved.size > MAX_MEMORY_SAVE_BYTES) {
        await saved.body.cancel();
        throw new Error("The saved memory is larger than this server allows.");
      }
      const transfer = new AbortController();
      const stall = stallTimer(transferStallMs, "Restoring the saved memory timed out.");
      stall.signal.addEventListener("abort", () => transfer.abort(stall.signal.reason), { once: true });
      const body = saved.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, out) { stall.touch(); out.enqueue(chunk); },
      }));
      try {
        const { token } = await provider.importMemory!(id, runnerId, {
          stream: body,
          bytes: mem.bytes,
          encoding: mem.encoding,
          sha256: mem.storedSha256,
        }, AbortSignal.any([transfer.signal, this.cancelBoots.signal]));
        return token;
      } catch (error) {
        throw transfer.signal.aborted ? transfer.signal.reason : error;
      } finally {
        stall.stop();
      }
    });
  }
  /** The memory and disk a bot's computer asks for must be within what this server boots. */
  private withinLimits(bot: Bot) {
    if (bot.computer.memoryMiB > this.limits.maxMemoryMiB) {
      throw new CoordinatorError("boot_failed",
        `This bot's computer asks for ${bot.computer.memoryMiB} MiB of memory, but this server allows at most ${this.limits.maxMemoryMiB} MiB. Lower the bot's computer memory.`);
    }
    if (wantedDiskMiB(bot) > this.limits.maxDiskMiB) {
      throw new CoordinatorError("boot_failed",
        `This bot's computer asks for a ${wantedDiskMiB(bot)} MiB disk, but this server allows at most ${this.limits.maxDiskMiB} MiB. Lower the bot's disk size, or ask an admin to raise the limit.`);
    }
  }
  private async running(botId: string, policy: CoordinatorPolicy, mode: BootMode) {
    if (this.closing) throw unavailable();
    const cold = mode.cold === true;
    const discardDirty = !cold && mode.discardDirty === true;
    const bot = await this.bot(botId);
    if (bot.archived) throw new CoordinatorError("disabled", `${bot.name} is archived, so its computer stays off. Restore the bot to use it.`);
    if (!bot.computer.enabled) throw new CoordinatorError("disabled", "This bot's computer is disabled.");
    this.withinLimits(bot);
    let doc = await this.reconcile(await this.seed(bot));
    const id = doc.data.id;
    if (discardDirty && !doc.data.lastSnapshot) {
      throw new CoordinatorError("not_running", noSnapshotToRestore);
    }
    if (doc.data.hostId && doc.data.hostId !== this.ctx.config.hostId) throw foreign(doc.data);
    if (this.pendingReattach.has(id)) {
      await this.retryPending(id);
      if (this.pendingReattach.has(id) && (cold || discardDirty)) {
        // An explicit cold boot or discardDirty gives up the silent runner's guest and disk. Nobody renews that guest's
        // lease any more, so its runner's watchdog ends it if it still runs.
        this.pendingReattach.delete(id);
        this.ctx.log("coordinator", cold
          ? "cold boot: giving up a computer whose runner has not answered since startup"
          : "discardDirty boot: giving up a computer whose runner has not answered since startup",
          { computerId: id, runner: doc.data.runnerId });
      }
      if (this.pendingReattach.has(id)) {
        throw new CoordinatorError("not_running", "This computer's runner has not answered since the server restarted, so it is not started again elsewhere. Try again once the runner is back, or restart the computer cold to start over without its disk.");
      }
      doc = await this.reconcile(await this.required(id));
    }
    if (this.guests.has(id)) {
      this.local(doc);
      // Read within this computer's queue, so the admissions that follow start from it.
      doc = await this.expire(doc, policy);
      this.remember(doc);
      return doc;
    }
    const release = await this.reserveSpace(await this.growthCopyBytes(id, bot), "Growing this computer's disk");
    try {
      await this.room(policy, id, bot.computer.memoryMiB);
      try { return await this.boot(doc, bot, mode); }
      finally { this.booting.delete(id); }
    } finally { release(); }
  }
  /** Tracks a running guest, and records its end when it exits on its own. */
  private adopt(id: string, guest: Guest, memoryMiB: number) {
    this.guests.set(id, guest);
    this.guestMemory.set(id, memoryMiB);
    void guest.exited.then(reason => this.serial(id, async () => {
      if (this.guests.get(id) !== guest) return;
      this.forget(id);
      const record = await this.required(id);
      if (record.data.hostId === this.ctx.config.hostId) await this.save(record,
        { ...offline, state: "failed", error: reason || "The computer exited unexpectedly.", ...this.dirtied(record) }, "failed");
    })).catch(() => this.ctx.log("coordinator", "Could not record a computer exit."));
  }
  private forget(id: string) {
    this.prewarms.get(id)?.abort();
    this.prewarms.delete(id);
    const browser = this.browsers.get(id);
    this.browsers.delete(id);
    if (browser) void browser.fenceLifecycle?.("disconnect").catch(() => {});
    void this.screens.onComputerStopped(id).catch(() => {});
    this.guests.delete(id);
    this.guestMemory.delete(id);
    this.statsAt.delete(id);
    this.hosted.delete(id);
    this.botCache.delete(id);
  }
  private async boot(doc: ComputerDoc, bot: Bot, mode: BootMode = {}) {
    const id = doc.data.id;
    const cold = mode.cold === true;
    const discardDirty = !cold && mode.discardDirty === true;
    if (discardDirty && !doc.data.lastSnapshot) {
      throw new CoordinatorError("not_running", noSnapshotToRestore);
    }
    const began = performance.now();
    this.cancelBoots.signal.throwIfAborted();
    await this.confirmHost();
    const remote = this.remoteDisks;
    if (!remote) return this.bootLocal(doc, bot, cold, discardDirty, began);
    // Chosen before the record changes: a computer whose newest disk is out of reach stays as it is.
    const target = await this.targetRunner(doc, remote, cold, discardDirty);
    const runnerId = target.runnerId;
    // Made here rather than by the runner, so the record names it before the runner can stamp the disk with
    // it, and a delayed cleanup of an abandoned attempt names that attempt and never a retry.
    const incarnation = randomUUID();
    try {
      doc = await this.save(doc, { ...offline, provider: this.provider.name, state: "booting", hostId: this.ctx.config.hostId,
        error: undefined, memoryMiB: bot.computer.memoryMiB, distro: bot.computer.distro,
        startedAt: this.ctx.now(), lastActivityAt: this.ctx.now(), phase: "booting", phaseStartedAt: this.ctx.now(),
        // Recorded before the runner can start the guest, so a restart mid-boot knows where to look and whose claim to take over.
        // On discardDirty, keep dirty metadata until restore succeeds so a transient restore failure never clears dirtyLocal.
        ownerSession: this.session, runnerId, ...(runnerId !== doc.data.runnerId ? { runnerSnapshotKey: undefined } : {}),
        ...(!discardDirty ? { dirtyGeneration: incarnation, priorDirtyGeneration: target.generation } : {}) }, "booting");
    } catch (error) {
      if (!(error instanceof ConditionFailedError)) throw error;
      throw foreign((await this.required(id)).data);
    }
    let guest: Guest | undefined;
    try {
      const disk = this.path(id);
      let memToRestore: StoredMemorySave | undefined;
      let resumeFallback: string | undefined;
      if (!cold && !discardDirty) {
        const check = await this.eligibleMemorySave(doc, bot);
        if (check.skipReason) {
          this.ctx.log("coordinator", check.skipReason, { computerId: id });
          resumeFallback = check.skipReason;
        } else if (check.mem) {
          memToRestore = check.mem;
        }
      }
      const restored = await this.restoreRemote(doc, remote, runnerId, cold, discardDirty, incarnation, memToRestore);
      doc = restored.doc;
      let restore: RestoreMemoryOptions | undefined;
      if (memToRestore && remote.importMemory && restored.kind !== "cold") {
        try {
          const token = await this.restoreMemoryRemote(id, remote, runnerId, memToRestore);
          restore = {
            token,
            diskUid: memToRestore.diskUid,
            diskGen: memToRestore.diskGen,
            ...(memToRestore.cdpSessionId ? { cdpSessionId: memToRestore.cdpSessionId } : {}),
            ...(memToRestore.cdpUserDataDir ? { cdpUserDataDir: memToRestore.cdpUserDataDir } : {}),
          };
        } catch (error) {
          resumeFallback = formatResumeFallbackReason(error);
          this.ctx.log("coordinator", "Could not stage saved memory on the runner; booting normally instead.", { computerId: id, runner: runnerId, reason: resumeFallback });
        }
      }
      await this.confirmHost();
      const diskMiB = wantedDiskMiB(bot);
      guest = await this.provider.boot({ ...bot.computer, diskMiB }, disk, this.cancelBoots.signal, {
        keepFreeBytes: this.limits.minFreeMiB * MiB + this.reserved, computerId: id, ...(cold ? { cold } : {}),
        hostId: runnerId, ownerSession: this.session, incarnation,
        ...(restore ? { restore } : {}),
      });
      if (this.closing) throw unavailable();
      this.booting.delete(id);
      this.adopt(id, guest, bot.computer.memoryMiB);
      return await this.booted(doc, bot, guest, restored.kind, cold, discardDirty, began, {
        runner: { id: guest.hostId ?? runnerId, ...(restored.runnerSnapshotKey ? { snapshotKey: restored.runnerSnapshotKey } : {}) },
        ...(restore ? { attemptedResume: true } : {}),
        ...(resumeFallback ? { resumeFallback } : {}),
      });
    } catch (error) {
      await guest?.kill();
      this.forget(id);
      throw await this.bootFailed(doc, error, [], true);
    }
  }
  /** Records a guest that came up: the disk it booted, the image and how the boot went. */
  private async booted(doc: ComputerDoc, bot: Bot, guest: Guest, kind: "cold" | "warm", cold: boolean, discardDirty: boolean, began: number,
    extra: { notes?: string[]; unsavedSince?: undefined; runner?: { id: string; snapshotKey?: string }; attemptedResume?: boolean; resumeFallback?: string }) {
    const id = doc.data.id;
    const diskMiB = wantedDiskMiB(bot);
    const booted = guest.disk ? Math.round(guest.disk.bytes / MiB) : diskMiB;
    const note = guest.disk?.change === "grown" ? `Disk grown to ${booted} MiB.`
      : guest.disk?.change === "grow-failed" ? "The disk could not be made larger and keeps its size." : undefined;
    if (guest.disk?.change === "grow-failed") this.ctx.log("coordinator", "could not grow a computer's disk; it booted at its old size", { computerId: id, diskMiB: booted, wantedMiB: diskMiB });
    const bootKind = guest.resumed ? "resumed" as const : kind;
    if (guest.resumeFallbackReason) {
      this.ctx.log("coordinator", "Could not resume saved memory; booted normally instead.", { computerId: id, reason: guest.resumeFallbackReason });
    }
    const resumeNote = guest.resumed
      ? "Resumed from saved memory."
      : guest.resumeFallbackReason ?? extra.resumeFallback;
    const durationMs = performance.now() - began;
    this.ctx.log("coordinator", "computer booted", { computerId: id, bootKind, durationMs: Math.round(durationMs) });
    // A fresh disk differs from the snapshot, as does a grown, upgraded, or resumed/post-memory-save one, lease or not.
    const replaced = cold || guest.disk?.change === "grown" || guest.disk?.upgraded || guest.resumed || extra.attemptedResume || Boolean(doc.data.lastSnapshot?.memory);
    const { notes = [], runner, attemptedResume: _attempted, resumeFallback: _fallback, ...patch } = extra;
    const saved = await this.save(doc, { ...patch, state: "ready", diskMiB: booted, image: guest.image, lastActivityAt: this.ctx.now(), bootKind,
      phase: undefined, phaseStartedAt: undefined,
      ...(discardDirty ? { dirtyLocal: false, dirtyHostId: undefined, dirtyRunnerId: undefined, snapshotCurrent: !replaced } : {}),
      ...(replaced ? { snapshotCurrent: false } : {}),
      ...(runner ? { runnerId: runner.id, runnerSnapshotKey: replaced ? undefined : runner.snapshotKey, priorDirtyGeneration: undefined } : {}) },
    "booted", [...notes, resumeNote, note, guest.disk?.warning].filter(Boolean).join(" ") || undefined, durationMs);
    this.prewarmBrowser(id, bot, guest);
    return saved;
  }
  /**
   * Starts Chromium in the background as soon as a computer is ready, so its cold start (many seconds on
   * an interpreted 1-vCPU guest) overlaps with the person opening the screen rather than following it.
   * Best effort: the first real browser use starts it anyway when this fails.
   */
  private prewarmBrowser(id: string, bot: Bot, guest: Guest) {
    // Only the Alpine image ships Chromium.
    if (bot.computer.distro !== "alpine" || this.closing || this.guests.get(id) !== guest) return;
    const browser = this.browserFor(id);
    if (!browser?.prewarm) return;
    this.prewarms.get(id)?.abort();
    const abort = new AbortController();
    this.prewarms.set(id, abort);
    // Launched with the bot's saved profile when it uses one, so opening that profile needs no restart.
    const profile = bot.computer.browser?.profile === "bot" ? "bot" as const : "conversation" as const;
    const began = performance.now();
    void browser.prewarm({ profile, signal: abort.signal }).then(
      () => this.ctx.log("coordinator", "browser prewarmed", { computerId: id, durationMs: Math.round(performance.now() - began) }),
      (error: unknown) => {
        if (abort.signal.aborted) return;
        this.ctx.log("coordinator", "could not prewarm the browser; it starts on first use instead", { computerId: id, error: String(error) });
      },
    ).finally(() => {
      if (this.prewarms.get(id) === abort) this.prewarms.delete(id);
    });
  }
  private async idleFields(doc: ComputerDoc, policy: CoordinatorPolicy, since: number, botOf?: BotLookup) {
    const bot = botOf ? await botOf(doc.data.botId) : (await this.ctx.docs.get<Bot>(ws, keys.bot(doc.data.botId)))?.data;
    const timeout = bot?.computer.idleShutdownSeconds ?? policy.idleTimeoutSeconds;
    return { state: "idle" as const, idleSince: since, shutdownAt: since + timeout * 1000 };
  }
  private async idle(doc: ComputerDoc, policy: CoordinatorPolicy) {
    const now = this.ctx.now();
    return this.save(doc, { ...await this.idleFields(doc, policy, now), lastActivityAt: now }, "idle");
  }
  /** Whether `guest` is still the live guest for `id` (neither fenced, replaced, nor already exited). */
  private async guestAlive(id: string, guest: Guest) {
    if (this.closing || this.guests.get(id) !== guest) return false;
    const alive = Symbol("alive");
    return await Promise.race([guest.exited, Promise.resolve(alive)]) === alive;
  }
  // Join overlapping requests before boot. All waiters see the same boot failure,
  // and the first leases are committed before the computer becomes evictable.
  // `mode` applies when this request is the one that boots the computer.
  private admit<T>(
    botId: string,
    finish: (doc: ComputerDoc, policy: CoordinatorPolicy, guest: Guest) => Promise<T>,
    mode: BootMode = {},
    signal?: AbortSignal,
  ) {
    if (signal?.aborted) {
      return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error("The operation was aborted."));
    }
    const id = computerIdForBot(botId);
    return new Promise<T>((resolve, reject) => {
      let entry = this.admissions.get(id);
      let groupController: AbortController | undefined;
      const isNewGroup = !entry;
      if (!entry) {
        groupController = new AbortController();
        const controller = groupController;
        entry = { requests: [], started: false, cancelGroup: () => controller.abort() };
        this.admissions.set(id, entry);
      }
      const group = entry;
      let onAbort: (() => void) | undefined;
      const cleanup = () => {
        if (signal && onAbort) {
          signal.removeEventListener("abort", onAbort);
          onAbort = undefined;
        }
      };
      const request = {
        apply: async (doc: ComputerDoc, policy: CoordinatorPolicy, guest: Guest) => {
          cleanup();
          if (signal?.aborted) {
            reject(signal.reason instanceof Error ? signal.reason : new Error("The operation was aborted."));
            return;
          }
          try { resolve(await finish(doc, policy, guest)); } catch (error) { reject(error); }
        },
        reject: (error: unknown) => {
          cleanup();
          reject(error);
        },
        signal,
        cleanup,
      };
      if (signal) {
        onAbort = () => {
          onAbort = undefined;
          const idx = group.requests.indexOf(request);
          if (idx !== -1) group.requests.splice(idx, 1);
          reject(signal.reason instanceof Error ? signal.reason : new Error("The operation was aborted."));
          // If every queued waiter canceled before serial() entered boot, abandon the group
          // so a timed-out request never boots a stopped computer behind stop()'s back.
          if (!group.started && group.requests.length === 0) {
            if (this.admissions.get(id) === group) this.admissions.delete(id);
            group.cancelGroup();
          }
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }
      group.requests.push(request);
      if (!isNewGroup) return;

      void this.serial(id, async () => {
        try {
          if (!group.requests.some(w => !w.signal?.aborted)) {
            if (this.admissions.get(id) === group) this.admissions.delete(id);
            for (const waiter of [...group.requests]) {
              waiter.reject(waiter.signal?.reason instanceof Error ? waiter.signal.reason : new Error("The operation was aborted."));
            }
            group.requests.length = 0;
            return;
          }
          group.started = true;
          const policy = await this.getPolicy();
          await this.running(botId, policy, mode);
          if (this.admissions.get(id) === group) this.admissions.delete(id);
          // Keep unprocessed waiters in group.requests until required()/local()/guestAlive() succeed so
          // a store or fencing error rejects every remaining waiter and cleans up its abort listener.
          while (group.requests.length > 0) {
            const waiter = group.requests[0]!;
            if (waiter.signal?.aborted) {
              group.requests.shift();
              waiter.reject(waiter.signal.reason instanceof Error ? waiter.signal.reason : new Error("The operation was aborted."));
              continue;
            }
            // As the boot, or the waiter before, left it: they ran in this queue.
            const doc = await this.hostedRecord(id);
            // A fence or unexpected exit meanwhile ended the guest, or the host lease ran out: nothing is granted on it.
            if (!await this.holdingLease()) throw unavailable();
            const guest = this.local(doc);
            if (!await this.guestAlive(id, guest)) throw unavailable();
            const idx = group.requests.indexOf(waiter);
            if (idx === -1) continue;
            group.requests.splice(idx, 1);
            await waiter.apply(doc, policy, guest);
          }
        } catch (error) {
          if (this.admissions.get(id) === group) this.admissions.delete(id);
          const waiters = [...group.requests];
          group.requests.length = 0;
          for (const waiter of waiters) waiter.reject(error);
        }
      }, groupController!.signal).catch(() => {
        // Expected when every queued waiter aborted before serial() started.
      });
    });
  }
  // Bots that start their computer on every turn call this often: a computer that is already up costs no writes.
  start(botId: string, options: { cold?: boolean; discardDirty?: boolean } = {}) {
    return this.admit(botId, async (doc, policy, guest) => {
      if (!doc.data.leases.length && doc.data.state !== "idle") doc = await this.idle(doc, policy);
      const view = await this.view(doc.data);
      if (!await this.guestAlive(doc.data.id, guest)) throw unavailable();
      return view;
    }, { cold: options.cold === true, discardDirty: options.discardDirty === true });
  }
  /** Stops the computer if it runs, then boots it again (with a fresh disk when `cold`, or discarding dirty changes when `discardDirty`). */
  async restart(id: string, options: RestartOptions = {}) {
    const doc = await this.required(id);
    const cold = options.cold === true;
    const discardDirty = !cold && options.discardDirty === true;
    if (discardDirty && !doc.data.lastSnapshot) {
      throw new CoordinatorError("not_running", noSnapshotToRestore);
    }
    // A computer whose runner has not answered since startup has no guest here to stop; a cold start or discardDirty gives it up.
    const unreachable = (cold || discardDirty) && this.pendingReattach.has(id);
    if (doc.data.state !== "stopped" && doc.data.state !== "failed" && !unreachable) {
      await this.stop(id, {
        force: options.force,
        ...(options.snapshot !== undefined ? { snapshot: options.snapshot } : discardDirty ? { snapshot: false } : {}),
        reason: "restart",
      });
    }
    return this.start(doc.data.botId, { cold, discardDirty });
  }
  async acquire(botId: string, options: { holder: string; ttlSeconds?: number; holderLabel?: string; signal?: AbortSignal }) {
    if (options.ttlSeconds !== undefined && (!Number.isFinite(options.ttlSeconds * 1000) || options.ttlSeconds <= 0)) {
      throw new Error("Lease duration must be positive.");
    }
    const signal = options.signal;
    signal?.throwIfAborted();
    const pending = this.admit(botId, async (doc, policy, guest) => {
      signal?.throwIfAborted();
      // A holder may ask for less than the policy's lease, never more: longer work renews with heartbeats.
      const ttl = Math.min(options.ttlSeconds ?? policy.leaseTtlSeconds, policy.leaseTtlSeconds) * 1000;
      if (doc.data.leases.length >= maxLeases) {
        throw new CoordinatorError("capacity", `This computer is already in use ${maxLeases} times over. Try again when some of that work finishes.`);
      }
      const at = this.ctx.now();
      const lease: Lease = { id: newId("lease", at), holder: options.holder, ...(options.holderLabel ? { holderLabel: options.holderLabel } : {}),
        acquiredAt: at, expiresAt: at + ttl };
      // Whoever holds a lease can change the disk, so the last snapshot no longer holds all of it.
      await this.save(doc, { state: "busy", leases: [...doc.data.leases, lease], idleSince: undefined, shutdownAt: undefined,
        lastActivityAt: at, snapshotCurrent: false, dirtyLocal: true, dirtyHostId: this.ctx.config.hostId, ...this.dirtyRunner(doc) }, "leased");
      // Fenced or the guest exited on its own while the lease was written: nothing is handed out on it.
      if (!await this.guestAlive(doc.data.id, guest)) throw unavailable();
      return this.handle(doc.data.id, lease, ttl);
    }, {}, signal);
    if (!signal) return pending;
    let onAbort: (() => void) | undefined;
    try {
      const handle = await Promise.race([
        pending,
        new Promise<never>((_resolve, reject) => {
          onAbort = () => reject(signal.reason);
          if (signal.aborted) onAbort();
          else signal.addEventListener("abort", onAbort, { once: true });
        }),
      ]);
      if (signal.aborted) {
        await handle.release().catch(() => {});
        throw signal.reason;
      }
      return handle;
    } catch (error) {
      // If acquire finishes after the caller aborted, release the lease immediately so it never leaks.
      void pending.then(
        handle => handle.release().catch(releaseError => this.ctx.log("coordinator", "could not release aborted lease", { computerId: handle.computerId, error: errorText(releaseError) })),
        () => {},
      );
      throw error;
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
  }
  private handle(id: string, lease: Lease, ttl: number): ComputerHandle {
    const leaseId = lease.id;
    // When this handle last set its lease to run out. Only the hosting process changes a running
    // computer's record, and whatever ends a lease early there (a release, an expiry, a stop) is a write
    // of this process, which `hosted` holds. A takeover comes only after this host's lease ran out,
    // which `leaseLive` checks, so a command needs no store read.
    let expiresAt = lease.expiresAt;
    const leased = async () => {
      const guest = this.guests.get(id);
      if (!guest || !await this.holdingLease()) throw unavailable();
      const doc = await this.hostedRecord(id);
      if (this.guests.get(id) !== guest || doc.data.hostId !== this.ctx.config.hostId ||
        !doc.data.leases.some(l => l.id === leaseId && l.expiresAt > this.ctx.now())) throw unavailable();
      return { doc, guest };
    };
    // A held lease keeps the computer busy, so activity under it is recorded only now and then
    // (for choosing which idle computer to evict); releasing the lease records it exactly.
    const activity = async <T>(fn: (vm: Guest) => Promise<T>, signal?: AbortSignal) => {
      const guest = await this.serial(id, async () => {
        signal?.throwIfAborted();
        const { doc, guest } = await leased();
        const now = this.ctx.now();
        if (now - (doc.data.lastActivityAt ?? 0) >= activityEveryMs) await this.save(doc, { lastActivityAt: now });
        return guest;
      }, signal);
      const result = await fn(guest);
      if (this.guests.get(id) !== guest) throw unavailable();
      // The lease ran out while the command ran, so the computer may have gone idle: this activity restarts its idle time.
      if (this.ctx.now() >= expiresAt) {
        await this.serial(id, async () => {
          signal?.throwIfAborted();
          if (this.guests.get(id) !== guest) throw unavailable();
          const doc = await this.hostedRecord(id);
          if (doc.data.hostId !== this.ctx.config.hostId) throw unavailable();
          if (doc.data.state === "idle") await this.idle(doc, await this.getPolicy());
        }, signal);
      }
      return result;
    };
    // Processes spawned under this lease handle are tracked so releasing the lease tears down any stragglers,
    // including spawns that were still in flight when release() was called.
    const handleProcesses = new Set<GuestProcess>();
    let handleReleased = false;
    return {
      computerId: id, leaseId,
      exec: (command, options = {}) => activity(vm => {
        options.signal?.throwIfAborted();
        return vm.exec(command, { ...options, timeoutMs: Math.min(options.timeoutMs ?? 60_000, maxExecMs) });
      }, options.signal),
      readFile: (path, options) => activity(vm => vm.readFile(path, options), options?.signal),
      writeFile: (path, content, options) => activity(vm => vm.writeFile(path, content, options), options?.signal),
      storeFile: (path, key, options) => activity(vm => this.storeFile(id, vm, path, key, options), options.signal),
      loadFile: (key, path, options) => activity(vm => this.loadFile(id, vm, key, path, options), options.signal),
      spawn: async (command: string, args: string[], options: SpawnProcessOptions = {}) => {
        if (handleReleased) throw unavailable();
        let spawnedProc: GuestProcess | undefined;
        try {
          const proc = await activity(async (vm) => {
            options.signal?.throwIfAborted();
            if (handleReleased) throw unavailable();
            if (!vm.spawn) throw new CoordinatorError("not_running", "This computer does not support stdio processes.");
            const p = await vm.spawn(command, args, options);
            spawnedProc = p;
            if (handleReleased) {
              await p.close().catch(() => {});
              throw unavailable();
            }
            return p;
          }, options.signal);
          if (handleReleased) {
            await proc.close().catch(() => {});
            throw unavailable();
          }
          handleProcesses.add(proc);
          proc.onClose(() => {
            handleProcesses.delete(proc);
          });
          return proc;
        } catch (error) {
          if (spawnedProc) {
            handleProcesses.delete(spawnedProc);
            await spawnedProc.close().catch(() => {});
          }
          throw error;
        }
      },
      browser: {
        observe: (conversationId, options) => activity(async () => {
          const b = this.browserFor(id);
          if (!b) throw new CoordinatorError("not_running", "This computer does not support browser automation.");
          return b.observe(conversationId, options);
        }, options.signal),
        act: (conversationId, action, fence, options) => activity(async () => {
          const b = this.browserFor(id);
          if (!b) throw new CoordinatorError("not_running", "This computer does not support browser automation.");
          return b.act(conversationId, action, fence, options);
        }, options?.signal),
        info: (conversationId, options) => activity(async () => {
          const b = this.browserFor(id);
          if (!b) return {};
          return b.info(conversationId, options);
        }, options?.signal),
      },
      heartbeat: () => this.serial(id, async () => {
        const { doc } = await leased();
        const until = this.ctx.now() + ttl;
        await this.save(doc, { leases: doc.data.leases.map(l => l.id === leaseId ? { ...l, expiresAt: until } : l) });
        expiresAt = until;
      }),
      release: async () => {
        handleReleased = true;
        const lingering = [...handleProcesses];
        handleProcesses.clear();
        if (lingering.length > 0) {
          await Promise.allSettled(lingering.map((proc) => proc.close()));
        }
        return this.serial(id, async () => {
          let doc = await this.required(id);
          if (doc.data.hostId !== this.ctx.config.hostId || !doc.data.leases.some(l => l.id === leaseId)) return;
          const policy = await this.getPolicy();
          doc = await this.expire(doc, policy);
          if (!doc.data.leases.some(l => l.id === leaseId)) return;
          const leases = doc.data.leases.filter(l => l.id !== leaseId);
          const at = this.ctx.now();
          const idle = leases.length ? {} : await this.idleFields(doc, policy, at);
          await this.commit(doc, { leases, ...idle, lastActivityAt: at },
            leases.length ? [{ type: "released" }] : [{ type: "released" }, { type: "idle" }]);
        });
      },
    };
  }
  /**
   * A guest file as an object. It is copied out to a file beside the disk first: the object
   * store takes a stream of known good bytes, and a copy that fails half way stores nothing.
   * A copy left by a killed process is one of the working copies cleared at the next start.
   * The object's metadata gets the copy's `sha256`. With `signal`, a stop ends the copy and removes
   * whatever part of the object was stored.
   */
  private async storeFile(id: string, guest: Guest, path: string, key: string, options: StoreFileOptions) {
    const { maxBytes, contentType, metadata, signal } = options;
    signal?.throwIfAborted();
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error("A stored file needs a size limit.");
    // Room for what the file holds now (and a little more, should it still be growing) rather than for the
    // largest file allowed, which can be many GiB. Without a size, the limit it is.
    const size = await guestFileSize(guest, path);
    if (size !== undefined && size > maxBytes) throw new ExportError("too_large");
    const limit = size === undefined ? maxBytes : Math.min(maxBytes, size + growthAllowance);
    // The copy and, where objects share the data volume, the object itself.
    const release = await this.reserveSpace((this.objectsOnDataVolume ? 2 : 1) * limit, "Saving a file from the computer", { onThisServer: true });
    const copy = `${this.path(id)}.export-${newId("exp", this.ctx.now())}`;
    try {
      await mkdir(dirname(copy), { recursive: true, mode: 0o700 });
      try {
        await guest.exportFile(path, copy, { maxBytes: limit, timeoutMs: exportTimeoutMs(limit), ...(signal ? { signal } : {}) });
      } catch (error) {
        if (error instanceof ExportError && error.reason === "too_large" && limit < maxBytes) {
          throw new Error("The file grew while it was being copied. Wait until it is complete, then try again.");
        }
        throw error;
      }
      const file = await open(copy, "r");
      try {
        const hash = createHash("sha256");
        for await (const chunk of file.createReadStream({ autoClose: false, start: 0, ...(signal ? { signal } : {}) })) hash.update(chunk as Buffer);
        signal?.throwIfAborted();
        const body = Readable.toWeb(file.createReadStream({ autoClose: false, start: 0 })) as ReadableStream<Uint8Array>;
        try {
          return await this.ctx.objects.put(key, body, {
            ifAbsent: true, ...(contentType ? { contentType } : {}), metadata: { ...metadata, sha256: hash.digest("hex") }, ...(signal ? { signal } : {}),
          });
        } catch (error) {
          // Only after a stop: any other failure may be `ifAbsent` finding someone else's object under the key.
          if (signal?.aborted) await this.ctx.objects.delete(key).catch(() => {});
          throw error;
        }
      } finally {
        await file.close();
      }
    } finally {
      await rm(copy, { force: true });
      release();
    }
  }
  /**
   * Object `key` as a new guest file. Like `storeFile` in reverse: the object goes to a file beside
   * the disk first, checked against the object's size and version, and the guest then copies it in.
   */
  private async loadFile(id: string, guest: Guest, key: string, path: string, options: { maxBytes: number; signal?: AbortSignal }) {
    const { maxBytes, signal } = options;
    if (!guest.importFile) throw new Error("This computer cannot receive files of this size. Ask an admin to update the server.");
    const info = await this.ctx.objects.head(key);
    if (!info) throw new Error("The file is no longer in storage.");
    if (info.size > maxBytes) throw new Error("The file is larger than the limit for loading it.");
    const release = await this.reserveSpace(info.size, "Loading a file onto the computer", { onThisServer: true });
    const copy = `${this.path(id)}.import-${newId("imp", this.ctx.now())}`;
    try {
      await mkdir(dirname(copy), { recursive: true, mode: 0o700 });
      const object = await this.ctx.objects.get(key);
      if (!object || object.etag !== info.etag) {
        await object?.body.cancel();
        throw new Error("The file changed while it was being loaded. Try again.");
      }
      const out = await open(copy, "wx", 0o600);
      let bytes = 0;
      try {
        await object.body.pipeTo(new WritableStream<Uint8Array>({
          async write(chunk) {
            bytes += chunk.byteLength;
            if (bytes > info.size) throw new Error("The file changed while it was being loaded. Try again.");
            await writeAll(out, chunk);
          },
        }), signal ? { signal } : {});
      } finally {
        await out.close();
      }
      if (bytes !== info.size) throw new Error("The file changed while it was being loaded. Try again.");
      signal?.throwIfAborted();
      return await guest.importFile(copy, path, {
        timeoutMs: exportTimeoutMs(info.size), keepFreeBytes: this.limits.minFreeMiB * MiB, ...(signal ? { signal } : {}),
      });
    } finally {
      await rm(copy, { force: true });
      release();
    }
  }
  private async expire(doc: ComputerDoc, policy: CoordinatorPolicy, botOf?: BotLookup) {
    const now = this.ctx.now();
    const expired = doc.data.leases.filter(l => l.expiresAt <= now);
    const since = Math.max(doc.data.lastActivityAt ?? 0, ...expired.map(l => l.expiresAt));
    // Leave room for the state write and owner check in a 25-operation transaction.
    for (let offset = 0; offset < expired.length; offset += 20) {
      const batch = expired.slice(offset, offset + 20);
      const removed = new Set(batch.map(l => l.id));
      const leases = doc.data.leases.filter(l => !removed.has(l.id));
      const idle = leases.length ? {} : await this.idleFields(doc, policy, since, botOf);
      doc = await this.commit(doc, { leases, ...idle }, [
        ...batch.map(l => ({ type: "lease-expired" as const, detail: l.id })),
        ...(leases.length ? [] : [{ type: "idle" as const }]),
      ]);
    }
    return doc;
  }
  /**
   * Uploads the data disk. With a running guest, its disks are flushed and the
   * image copied while host block writes are paused (crash-consistent); the copy
   * first reserves room on the data volume. Without one (the guest powered off), the
   * local image is a cleanly unmounted file system, and the snapshot holds the
   * whole disk until the computer is leased again. The image is read once,
   * compressed straight into the upload, and the stored bytes are checksummed.
   * At most `maxDiskTransfers` copies and uploads run at once.
   *
   * Each snapshot is a new object, recorded with its checksum, and the one it
   * replaces is removed after the record names the new one: the record never
   * names an object its checksum does not describe.
   */
  /** Compresses a local memory save file straight into object storage. */
  private async uploadMemoryFile(memPath: string, key: string) {
    const packed = packMemoryFile(memPath);
    const stall = stallTimer(transferStallMs, "Memory upload timed out.");
    try {
      const body = packed.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, out) { stall.touch(); out.enqueue(chunk); },
      }));
      const info = await Promise.race([
        this.ctx.objects.put(key, body, { metadata: { encoding: packed.encoding }, signal: stall.signal }),
        stall.expired,
      ]);
      const { storedSha256 } = await packed.checksum;
      return { info, storedSha256 };
    } finally {
      stall.stop();
      packed.destroy();
    }
  }
  /** Streams a zstd-compressed memory save from a remote runner into object storage. */
  private async uploadMemoryStream(id: string, key: string, exported: MemoryExport, meta: { memoryMiB: number; diskMiB: number; distro: string; network: boolean; image?: string }): Promise<StoredMemorySave> {
    const stall = stallTimer(transferStallMs, "Memory upload timed out.");
    let stored: Awaited<ReturnType<AppContext["objects"]["put"]>> | undefined;
    try {
      const digest = createHash("sha256");
      let sent = 0;
      const body = exported.stream.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, out) { stall.touch(); digest.update(chunk); sent += chunk.byteLength; out.enqueue(chunk); },
      }));
      stored = await Promise.race([
        this.ctx.objects.put(key, body, { metadata: { encoding: exported.encoding }, signal: stall.signal }),
        stall.expired,
      ]);
      const storedSha256 = digest.digest("hex");
      if (stored.size !== sent) throw new Error("The saved memory arrived incomplete, so it was not kept.");
      return {
        key,
        bytes: exported.bytes,
        storedBytes: stored.size,
        storedSha256,
        encoding: memorySaveEncoding,
        memoryMiB: meta.memoryMiB,
        diskMiB: meta.diskMiB,
        cpus: exported.cpus,
        distro: meta.distro,
        network: meta.network,
        ...(meta.image ? { image: meta.image } : {}),
        diskUid: exported.diskUid,
        diskGen: exported.diskGen,
        ...(exported.cdpSessionId ? { cdpSessionId: exported.cdpSessionId } : {}),
        ...(exported.cdpUserDataDir ? { cdpUserDataDir: exported.cdpUserDataDir } : {}),
      };
    } catch (error) {
      if (stored) await this.ctx.objects.delete(key).catch(() => this.ctx.log("coordinator", "could not remove an unrecorded memory save", { computerId: id }));
      throw stall.signal.aborted ? stall.signal.reason : error;
    } finally {
      stall.stop();
      await exported.close?.().catch(() => {});
    }
  }
  private async upload(
    doc: ComputerDoc,
    guest?: Guest,
    runnerHint?: string,
    memory?: {
      snapId?: string;
      local?: { path: string; save: MemorySaveResult; network: boolean; diskMiB: number };
      remote?: StoredMemorySave;
    },
  ) {
    const remote = this.remoteDisks;
    if (remote) return this.uploadRemote(doc, remote, doc.data.runnerId ?? guest?.hostId ?? runnerHint, guest, memory?.remote, memory?.snapId);
    const disk = this.path(doc.data.id);
    const previous = doc.data.lastSnapshot?.key;
    const previousMem = doc.data.lastSnapshot?.memory?.key;
    // Powered off and the disk the record names: once saved, this generation's disk is wholly in the store.
    const savedGeneration = !guest && await this.localDiskIsLatest(doc) ? doc.data.diskWriter!.generation : undefined;
    const result = await this.transfers.run(async () => {
      const began = performance.now();
      const snapId = memory?.snapId ?? newId("snap", this.ctx.now());
      const key = `${snapshotPrefix(doc.data.id)}disk-${snapId}.img`;
      let storedMemory: StoredMemorySave | undefined;
      if (memory?.local && !guest) {
        const memKey = `${snapshotPrefix(doc.data.id)}mem-${snapId}.snap`;
        try {
          const { info: memInfo, storedSha256: memSha } = await this.uploadMemoryFile(memory.local.path, memKey);
          storedMemory = {
            key: memKey,
            bytes: memory.local.save.bytes,
            storedBytes: memInfo.size,
            storedSha256: memSha,
            encoding: memorySaveEncoding,
            memoryMiB: doc.data.memoryMiB,
            diskMiB: memory.local.diskMiB,
            cpus: memory.local.save.cpus,
            distro: doc.data.distro,
            network: memory.local.network,
            ...(doc.data.image ? { image: doc.data.image } : {}),
            diskUid: memory.local.save.diskUid,
            diskGen: memory.local.save.diskGen,
            ...(memory.local.save.cdpSessionId ? { cdpSessionId: memory.local.save.cdpSessionId } : {}),
            ...(memory.local.save.cdpUserDataDir ? { cdpUserDataDir: memory.local.save.cdpUserDataDir } : {}),
          };
        } catch (memError) {
          await this.ctx.objects.delete(memKey).catch(() => {});
          this.ctx.log("coordinator", "Could not upload saved memory; saving the disk snapshot alone instead.", {
            computerId: doc.data.id, error: errorText(memError),
          });
        }
      }
      const releaseFence = guest ? await this.browsers.get(doc.data.id)?.fenceLifecycle?.("snapshot").catch(() => undefined) : undefined;
      let packed: Awaited<ReturnType<Coordinator["pack"]>>;
      try {
        packed = await this.pack(disk, guest, this.ctx.objects, key, {});
      } catch (diskError) {
        if (storedMemory) {
          await this.ctx.objects.delete(storedMemory.key).catch(() => this.ctx.log("coordinator", "could not remove an unrecorded memory save", { computerId: doc.data.id }));
        }
        throw diskError;
      } finally {
        if (typeof releaseFence === "function") releaseFence();
      }
      const { info, bytes, storedSha256 } = packed;
      const durationMs = performance.now() - began;
      try {
        doc = await this.save(doc, {
          lastSnapshot: {
            key, bytes, storedSha256, sha256: storedSha256, storedBytes: info.size, at: this.ctx.now(),
            ...(storedMemory ? { memory: storedMemory } : {}),
          },
          snapshotCurrent: !guest, unsavedSince: undefined,
          // A running guest goes on writing after the copy.
          ...(guest ? { dirtyLocal: true, dirtyHostId: this.ctx.config.hostId } : { dirtyLocal: false, dirtyHostId: undefined }),
        }, "snapshot", storedMemory ? "Saved disk and memory." : undefined, durationMs);
      } catch (error) {
        // Only a refused write surely left the record as it was; otherwise the new object may be the one it names.
        if (error instanceof ConditionFailedError) {
          await this.ctx.objects.delete(key).catch(() => this.ctx.log("coordinator", "could not remove an unrecorded snapshot", { computerId: doc.data.id }));
          if (storedMemory) {
            await this.ctx.objects.delete(storedMemory.key).catch(() => this.ctx.log("coordinator", "could not remove an unrecorded memory save", { computerId: doc.data.id }));
          }
        }
        throw error;
      }
      // Only now: a stamp naming an object the record does not name would make the next boot
      // restore the record's older snapshot over this newer local disk.
      await writeDiskStamp(disk, { key, sha256: storedSha256, etag: info.etag });
      // Powered off, the disk this generation wrote is now wholly saved: restoring over it loses nothing.
      if (savedGeneration !== undefined) await this.marker(savedFile(disk), savedGeneration);
      this.ctx.log("coordinator", "saved a computer's disk", {
        computerId: doc.data.id, snapshot: key, bytes, storedBytes: info.size, live: !!guest,
        ...(storedMemory ? { memoryKey: storedMemory.key, memoryStoredBytes: storedMemory.storedBytes } : {}),
        durationMs: Math.round(durationMs),
      });
      return { doc, key, memKey: storedMemory?.key };
    });
    if (previous && previous !== result.key) {
      // Left behind on failure; removing the computer clears its whole prefix.
      await this.ctx.objects.delete(previous).catch(() => this.ctx.log("coordinator", "could not remove a replaced snapshot", { computerId: doc.data.id }));
    }
    if (previousMem && previousMem !== result.memKey) {
      await this.ctx.objects.delete(previousMem).catch(() => this.ctx.log("coordinator", "could not remove a replaced memory save", { computerId: doc.data.id }));
    }
    return result.doc;
  }
  /**
   * Compresses the disk image into `store` under `key`, reading it once. With a running guest, its
   * disks are flushed and a copy taken while host block writes are paused (crash-consistent), after
   * reserving room for the copy; without one, the local image is read as it is. Resolves once the
   * object is stored, with the image's size and the SHA-256 of the stored bytes.
   */
  private async pack(disk: string, guest: Guest | undefined, store: ObjectStore, key: string, metadata: Record<string, string>) {
    const copy = disk + "." + newId("snap", this.ctx.now());
    const release = guest
      ? await this.reserveSpace(((await statIfAny(disk))?.blocks ?? 0) * 512, "Saving the disk of a running computer")
      : undefined;
    try {
      if (guest) await guest.sync(copy);
      const packed = packImage(guest ? copy : disk);
      const stall = stallTimer(transferStallMs, "Disk upload timed out.");
      try {
        const body = packed.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, out) { stall.touch(); out.enqueue(chunk); },
        }));
        // The signal ends the upload in stores that support it; the race ends the wait in those that do not.
        const info = await Promise.race([
          store.put(key, body, { metadata: { ...metadata, encoding: packed.encoding }, signal: stall.signal }), stall.expired,
        ]);
        return { info, ...await packed.checksum };
      } finally {
        stall.stop();
        packed.destroy();
      }
    } finally {
      release?.();
      await rm(copy, { force: true });
    }
  }
  /**
   * `upload` for a disk on remote runner `runnerId`: the runner streams it, compressed, straight
   * into the object store through this process, which checksums it on the way. The record names
   * the new snapshot only once the upload is complete and matches what the runner sent.
   */
  private async uploadRemote(
    doc: ComputerDoc,
    provider: RemoteDisks,
    runnerId: string | undefined,
    guest: Guest | undefined,
    storedMemory?: StoredMemorySave,
    snapId?: string,
  ) {
    const id = doc.data.id;
    const live = !!guest;
    if (!runnerId) {
      if (storedMemory) await this.ctx.objects.delete(storedMemory.key).catch(() => {});
      throw new Error("The runner that holds this computer's disk is not known, so the disk could not be saved.");
    }
    const previous = doc.data.lastSnapshot?.key;
    const previousMem = doc.data.lastSnapshot?.memory?.key;
    const result = await this.transfers.run(async () => {
      const began = performance.now();
      const snap = snapId ?? newId("snap", this.ctx.now());
      const key = `${snapshotPrefix(id)}disk-${snap}.img`;
      const transfer = new AbortController();
      // A live export names the run it copies, so the runner never copies a disk a later run (or another owner) is using.
      let exported: Awaited<ReturnType<RemoteDisks["exportSnapshot"]>>;
      try {
        exported = await provider.exportSnapshot(id, runnerId, live
          ? { live, signal: transfer.signal, ownerSession: this.session, ...(guest?.incarnation ? { incarnation: guest.incarnation } : {}) }
          : { signal: transfer.signal });
      } catch (error) {
        if (storedMemory) await this.ctx.objects.delete(storedMemory.key).catch(() => this.ctx.log("coordinator", "could not remove an unrecorded memory save", { computerId: id }));
        throw error;
      }
      const stall = stallTimer(transferStallMs, "Disk upload timed out.");
      stall.signal.addEventListener("abort", () => transfer.abort(stall.signal.reason), { once: true });
      let stored: Awaited<ReturnType<AppContext["objects"]["put"]>> | undefined;
      let deleteMemoryOnFailure = Boolean(storedMemory);
      try {
        const digest = createHash("sha256");
        let sent = 0;
        const body = exported.stream.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, out) { stall.touch(); digest.update(chunk); sent += chunk.byteLength; out.enqueue(chunk); },
        }));
        // The signal ends the upload in stores that support it; the race ends the wait in those that do not.
        stored = await Promise.race([
          this.ctx.objects.put(key, body, { metadata: { encoding: exported.encoding }, signal: stall.signal }), stall.expired,
        ]);
        const sha256 = digest.digest("hex");
        if (exported.sha256 && exported.sha256 !== sha256) throw new Error("The saved disk does not match the checksum its runner sent, so it was not kept.");
        if ((exported.storedBytes !== undefined && exported.storedBytes !== sent) || stored.size !== sent) {
          throw new Error("The saved disk arrived incomplete, so it was not kept.");
        }
        const durationMs = performance.now() - began;
        try {
          doc = await this.save(doc, {
            lastSnapshot: {
              key, bytes: exported.bytes, storedSha256: sha256, sha256, storedBytes: stored.size, at: this.ctx.now(),
              ...(storedMemory && !live ? { memory: storedMemory } : {}),
            },
            snapshotCurrent: !live, runnerId, unsavedSince: undefined,
            // A running guest goes on writing after the copy.
            ...(live
              ? { dirtyLocal: true, dirtyHostId: this.ctx.config.hostId, dirtyRunnerId: runnerId, runnerSnapshotKey: undefined }
              : { dirtyLocal: false, dirtyHostId: undefined, dirtyRunnerId: undefined, runnerSnapshotKey: key, dirtyGeneration: undefined, priorDirtyGeneration: undefined }),
          }, "snapshot", storedMemory && !live ? "Saved disk and memory." : undefined, durationMs);
        } catch (error) {
          // Only a refused write surely left the record as it was; otherwise the new object may be the one it names.
          if (!(error instanceof ConditionFailedError)) {
            stored = undefined;
            deleteMemoryOnFailure = false;
          }
          throw error;
        }
        this.ctx.log("coordinator", "saved a computer's disk from its runner", {
          computerId: id, runner: runnerId, snapshot: key, bytes: exported.bytes, storedBytes: stored.size, live,
          ...(storedMemory && !live ? { memoryKey: storedMemory.key, memoryStoredBytes: storedMemory.storedBytes } : {}),
          durationMs: Math.round(durationMs),
        });
        return { doc, key, memKey: !live ? storedMemory?.key : undefined };
      } catch (error) {
        if (stored) await this.ctx.objects.delete(key).catch(() => this.ctx.log("coordinator", "could not remove an unrecorded snapshot", { computerId: id }));
        if (deleteMemoryOnFailure && storedMemory) {
          await this.ctx.objects.delete(storedMemory.key).catch(() => this.ctx.log("coordinator", "could not remove an unrecorded memory save", { computerId: id }));
        }
        throw stall.signal.aborted ? stall.signal.reason : error;
      } finally {
        stall.stop();
        await exported.close?.().catch(error => this.ctx.log("coordinator", "could not end a snapshot export on its runner", { computerId: id, runner: runnerId, error: errorText(error) }));
      }
    });
    if (previous && previous !== result.key) {
      await this.ctx.objects.delete(previous).catch(() => this.ctx.log("coordinator", "could not remove a replaced snapshot", { computerId: id }));
    }
    if (previousMem && previousMem !== result.memKey) {
      await this.ctx.objects.delete(previousMem).catch(() => this.ctx.log("coordinator", "could not remove a replaced memory save", { computerId: id }));
    }
    return result.doc;
  }
  snapshot(id: string) {
    return this.serial(id, async () => {
      const doc = await this.required(id);
      const guest = this.local(doc);
      return this.view((await this.upload(doc, guest)).data);
    });
  }
  /** Whether this host's local disk is the one the computer's last guest wrote (see `diskWriter`). */
  private async localDiskIsLatest(doc: ComputerDoc) {
    const writer = doc.data.diskWriter;
    if (!writer || this.remoteDisks) return false;
    const disk = this.path(doc.data.id);
    const present = await fileAt(disk);
    return present !== undefined && await isWritersDisk(disk, writer.generation, present);
  }
  /**
   * An explicit save of a computer that is off: after a stop without a snapshot, or a stop
   * whose save failed. Uploads the powered-off local disk when it is newer than the snapshot,
   * and fails plainly when the latest disk cannot be saved; the earlier snapshot is kept then.
   * Disks on remote runners are left as they are.
   */
  private async saveStopped(doc: ComputerDoc, reason?: string): Promise<ComputerDoc> {
    const id = doc.data.id;
    if (this.remoteDisks) return doc;
    if (this.booting.has(id) || this.guests.has(id)) throw new CoordinatorError("not_running", "The computer is starting. Try again once it is running.");
    // A failure the saved copy now covers no longer describes the computer.
    const settled = (done: ComputerDoc, detail: string) => done.data.state === "failed"
      ? this.save(done, { state: "stopped", error: undefined, unsavedSince: undefined }, "stopped", detail) : Promise.resolve(done);
    // A powered-off snapshot that nobody leased since still holds the whole disk.
    if (doc.data.snapshotCurrent && doc.data.lastSnapshot) return settled(doc, "Its saved disk is current.");
    const archived = reason === "bot-archived" ? "The bot is archived, but its computer's disk was not saved. " : "";
    if (!await this.localDiskIsLatest(doc)) {
      // Never booted: there is nothing to save.
      if (!doc.data.lastSnapshot && doc.data.diskMiB === undefined) return doc;
      // Nothing is uploaded, so neither the saved copy nor any other host's disk is touched.
      const writer = doc.data.diskWriter;
      this.ctx.log("coordinator", "refused to save a disk this host did not last write", { computerId: id, writer: writer?.hostId ?? "unknown" });
      const kept = doc.data.lastSnapshot ? " The earlier saved copy is kept." : "";
      const thenArchive = archived ? "restore the bot, start and stop its computer there, then archive it again" : "start and stop the computer there";
      throw new CoordinatorError("not_running", archived + (!writer
        ? `This server cannot confirm that its copy of the disk is the latest, so nothing was saved.${kept} To save it, ${thenArchive.replace(" there", " on the server that last ran it")}.`
        : writer.hostId === this.ctx.config.hostId
          ? `This server no longer has the disk the computer last wrote, so nothing was saved.${kept} Changes made after the last save are not in it.`
          : `Its latest disk was written on server ${writer.hostId}, and this server's copy is not that disk, so nothing was saved.${kept} To save it, ${archived ? `archive the bot again from ${writer.hostId}` : `stop it with a save on ${writer.hostId}`}.`));
    }
    try {
      doc = await this.upload(doc);
    } catch (cause) {
      this.ctx.log("coordinator", "saving a stopped computer's disk failed; the latest changes are only on the local disk", {
        computerId: id, error: errorText(cause),
      });
      // Only while nothing has started the computer since: a boot elsewhere owns the record now.
      const latest = await this.required(id);
      if ((latest.data.state === "stopped" || latest.data.state === "failed") && latest.data.diskWriter?.generation === doc.data.diskWriter?.generation) {
        await this.save(latest, { unsavedSince: latest.data.unsavedSince ?? this.ctx.now() }, "failed", "Saving the disk failed.")
          .catch((error: unknown) => this.ctx.log("coordinator", "could not record a failed save", { computerId: id, error: String(error) }));
      }
      throw new CoordinatorError("not_running", archived + "The computer is off but saving its disk failed. " + onlyLocal
        + (archived ? " Archive the bot again to retry." : ""), { cause });
    }
    return settled(doc, "Its disk is now saved.");
  }
  private local(doc: ComputerDoc) {
    if (doc.data.hostId && doc.data.hostId !== this.ctx.config.hostId) throw foreign(doc.data);
    const guest = this.guests.get(doc.data.id);
    if (!guest || doc.data.hostId !== this.ctx.config.hostId) throw unavailable();
    return guest;
  }
  /**
   * Forgets a stopped (or failed) computer: its record, its saved snapshot and
   * this host's local disk folder. Does nothing while it runs or boots.
   */
  remove(id: string) {
    return this.serial(id, async () => {
      if (this.closing) throw unavailable();
      if (this.guests.has(id) || this.booting.has(id)) return;
      const doc = await this.record(id);
      if (doc) {
        if (doc.data.state !== "stopped" && doc.data.state !== "failed") return;
        try {
          await this.ctx.docs.transact(doc.pk, [
            { type: "check", sk: sessionKey(this.session), condition: "exists" },
            { type: "delete", sk: doc.sk, condition: { version: doc.version } },
          ]);
        } catch (error) {
          if (error instanceof ConditionFailedError && (this.closing || !await this.ctx.docs.get(ws, sessionKey(this.session)))) {
            throw unavailable();
          }
          throw error;
        }
        if (doc.data.lastSnapshot) await this.ctx.objects.delete(doc.data.lastSnapshot.key);
        if (doc.data.lastSnapshot?.memory) await this.ctx.objects.delete(doc.data.lastSnapshot.memory.key);
      } else if (this.closing || !await this.ctx.docs.get(ws, sessionKey(this.session))) {
        throw unavailable();
      }
      // Snapshots an interrupted upload or replacement left behind.
      let cursor: string | undefined;
      do {
        const page = await this.ctx.objects.list(snapshotPrefix(id), { limit: 1000, ...(cursor ? { cursor } : {}) });
        for (const item of page.items) await this.ctx.objects.delete(item.key);
        cursor = page.cursor;
      } while (cursor);
      await rm(this.folder(id), { recursive: true, force: true });
      if (this.backupBucket) {
        try {
          for (const item of await listAll(this.backupBucket.store, backupPrefix(id))) await this.backupBucket.store.delete(item.key);
        } catch (error) {
          // The retention sweep deletes them once they expire.
          this.ctx.log("coordinator", "could not delete a removed computer's pre-update backups", { computerId: id, error: error instanceof Error ? error.message : String(error) });
        }
      }
    });
  }
  update(id: string, options: { force?: boolean } = {}) {
    return this.serial(id, async () => (await this.marked(id, () => this.refresh(id, options)))!);
  }
  private async marked<T>(id: string, work: () => Promise<T>) {
    this.updating.add(id);
    try { return await work(); }
    finally { this.updating.delete(id); }
  }
  /**
   * Restarts a running computer onto the image this host boots now. Its disk is first backed up to
   * the backup bucket while it still runs the old image, then snapshotted after a clean poweroff;
   * if the new image fails to boot, the local disk is dropped so the next boot restores that snapshot.
   * Automatic updates return undefined instead of interrupting a computer that is no longer idle.
   */
  private async refresh(id: string, options: { force?: boolean; automatic?: boolean }): Promise<ComputerUpdate | undefined> {
    if (this.closing) {
      if (options.automatic) return undefined;
      throw unavailable();
    }
    let doc = await this.required(id);
    if (doc.data.state === "stopped" || doc.data.state === "failed") {
      return options.automatic ? undefined : { outcome: "next-boot", computer: computerView(doc.data) };
    }
    this.local(doc);
    if (!await this.outdated(doc.data)) {
      return options.automatic ? undefined : { outcome: "current", computer: await this.view(doc.data) };
    }
    const policy = await this.getPolicy();
    // Queued automatic updates may wait a while: the policy as it is now decides.
    if (options.automatic && !await this.mayAutoUpdate(id, policy)) return undefined;
    doc = await this.expire(doc, policy);
    if (options.automatic && (doc.data.state !== "idle" || doc.data.leases.length)) return undefined;
    if (doc.data.leases.length && !options.force) {
      throw new CoordinatorError("leased", "The computer is in use, so it was not restarted onto the new image. Try again when its work is done.");
    }
    const bot = await this.bot(doc.data.botId);
    if (bot.archived || !bot.computer.enabled) {
      if (options.automatic) return undefined;
      throw new CoordinatorError("disabled", "This bot's computer is turned off, so it is not restarted. It boots the new image when it is next turned on.");
    }
    // The checks a start makes, while the computer still runs: a refusal after the poweroff would leave it off.
    this.withinLimits(bot);
    const release = await this.reserveSpace(await this.growthCopyBytes(id, bot), "Growing this computer's disk");
    try {
      let backup: ComputerBackup | undefined;
      // Taken while it still runs the old image: if the backup fails, nothing has changed.
      if (this.backupBucket) ({ doc, backup } = await this.backUp(doc, this.local(doc), this.backupBucket));
      await this.save(doc, {}, "updating", options.automatic ? "Restarting while idle onto a newer base image." : "Restarting onto a newer base image.");
      this.restarting.add(id);
      // Its slot stays taken from the poweroff to the boot, so no other computer starts into it.
      this.booting.set(id, bot.computer.memoryMiB);
      try {
        // halt() marks the computer failed and keeps its local disk if the snapshot fails.
        await this.halt(id, { force: options.force, snapshot: true, reason: "update" });
        doc = await this.rebootUpdated(id, bot);
      } finally {
        this.booting.delete(id);
        this.restarting.delete(id);
      }
      doc = await this.idle(doc, policy);
      doc = await this.save(doc, {}, "updated");
      return { outcome: "updated", computer: await this.view(doc.data), ...(backup ? { backup } : {}) };
    } finally { release(); }
  }
  /**
   * Stores the disk and then its manifest in the backup bucket. A failure to store either is
   * reported as `backup_failed` and leaves nothing behind that a later read would trust.
   */
  private async backUp(doc: ComputerDoc, guest: Guest, bucket: UpdateBackups) {
    const id = doc.data.id;
    const at = this.ctx.now();
    const backupId = newId("bak", at);
    const image = doc.data.image;
    let backup: ComputerBackup;
    try {
      const { info, bytes, storedSha256 } = await this.transfers.run(() =>
        this.pack(this.path(id), guest, bucket.store, backupKey(id, backupId), { at: String(at) }));
      const manifest: BackupManifest = { at, bytes, storedBytes: info.size, storedSha256, ...(image ? { image } : {}) };
      await bucket.store.put(manifestKey(id, backupId), new TextEncoder().encode(JSON.stringify(manifest)), { contentType: "application/json" });
      backup = toBackup(id, backupId, manifest);
    } catch (cause) {
      await this.dropBackup(bucket, id, backupId);
      // A full data volume refuses the copy before anything is sent; say that, not a bucket failure.
      if (cause instanceof CoordinatorError) throw cause;
      this.ctx.log("coordinator", "pre-update backup failed; the computer keeps its current image", { computerId: id, error: cause instanceof Error ? cause.message : String(cause) });
      throw new CoordinatorError("backup_failed", "The disk could not be backed up to the backup bucket, so the computer was not updated. It keeps running its current image.", { cause });
    }
    try {
      doc = await this.save(doc, {}, "backed-up", "Disk backed up before an update.");
    } catch (error) {
      // The update stops here, so the backup would only be a copy nobody asked for.
      await this.dropBackup(bucket, id, backupId);
      throw error;
    }
    // The backup is taken; failing to tidy older ones must not stop the update. The hourly sweep retries.
    await this.expireBackups(backupPrefix(id)).catch(error =>
      this.ctx.log("coordinator", "could not delete expired pre-update backups", { computerId: id, error: error instanceof Error ? error.message : String(error) }));
    return { doc, backup };
  }
  private async dropBackup(bucket: UpdateBackups, id: string, backupId: string) {
    // The manifest first: without it the image is never listed, and expiry deletes it.
    for (const key of [manifestKey(id, backupId), backupKey(id, backupId)]) {
      await bucket.store.delete(key).catch(error =>
        this.ctx.log("coordinator", "could not delete an unfinished pre-update backup; it expires with the others", { computerId: id, error: error instanceof Error ? error.message : String(error) }));
    }
  }
  /** Reads from the backup bucket, saying so in a sentence when it fails. */
  private async fromBucket<T>(read: () => Promise<T>): Promise<T> {
    try { return await read(); }
    catch (cause) {
      this.ctx.log("coordinator", "could not read the pre-update backup bucket", { error: cause instanceof Error ? cause.message : String(cause) });
      throw new CoordinatorError("backup_failed", "The backup bucket could not be read. Try again later.", { cause });
    }
  }
  /** Deletes the objects under `prefix` that were stored before the retention period. */
  private async expireBackups(prefix: string) {
    if (!this.backupBucket) return;
    const cutoff = this.ctx.now() - this.backupBucket.retentionMs;
    for (const item of await listAll(this.backupBucket.store, prefix)) {
      if (takenAt(item) < cutoff) await this.backupBucket.store.delete(item.key);
    }
  }
  async backups(id: string): Promise<ComputerBackups> {
    await this.required(id);
    const bucket = this.backupBucket;
    if (!bucket) return { configured: false, items: [] };
    const cutoff = this.ctx.now() - bucket.retentionMs;
    const items = (await this.fromBucket(() => listBackups(bucket.store, id)))
      .filter(b => b.at >= cutoff)
      .sort((a, b) => b.at - a.at);
    return { configured: true, retentionDays: Math.max(1, Math.round(bucket.retentionMs / DAY_MS)), items };
  }
  /**
   * Makes a pre-update backup the computer's saved disk. It is copied to a key of its own, checked
   * against its manifest's checksum on the way, and the record switched to it only if nothing changed
   * meanwhile, so a host that boots the computer at the same time sees either the old saved disk or
   * this one, whole.
   */
  restoreBackup(id: string, backupId: string) {
    return this.serial(id, async () => {
      if (!this.backupBucket) throw new CoordinatorError("not_found", "This server keeps no pre-update backups.");
      if (!backupIdPattern.test(backupId)) throw new CoordinatorError("not_found", "Backup not found.");
      const doc = await this.required(id);
      if (this.guests.has(id) || this.booting.has(id) || (doc.data.state !== "stopped" && doc.data.state !== "failed")) {
        throw new CoordinatorError("leased", "Stop the computer before restoring a backup.");
      }
      const bucket = this.backupBucket;
      const manifest = await this.fromBucket(() => readManifest(bucket.store, id, backupId));
      if (!manifest || manifest.at < this.ctx.now() - bucket.retentionMs) throw new CoordinatorError("not_found", "Backup not found.");
      const limit = this.limits.maxDiskMiB * MiB;
      if (manifest.bytes > limit || manifest.storedBytes > limit + MiB) {
        throw new CoordinatorError("backup_failed", `The backup is larger than the ${this.limits.maxDiskMiB} MiB this server allows, so it was not restored.`);
      }
      const saved = await this.fromBucket(() => bucket.store.get(backupKey(id, backupId)));
      if (!saved) throw new CoordinatorError("not_found", "Backup not found.");
      // A backup keeps the encoding it was packed with, so one taken before or after a change of BOTYARD_SNAPSHOT_ENCODING restores alike.
      const encoding = saved.metadata.encoding;
      if (saved.size !== manifest.storedBytes || encoding === undefined || !isSnapshotEncoding(encoding)) {
        await saved.body.cancel();
        throw new CoordinatorError("backup_failed", "The backup is incomplete, so it was not restored.");
      }
      const key = `${snapshotPrefix(id)}disk-${newId("snap", this.ctx.now())}.img`;
      const digest = createHash("sha256");
      const stall = stallTimer(transferStallMs, "Copying the backup timed out.");
      let info;
      try {
        const body = saved.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, out) { stall.touch(); digest.update(chunk); out.enqueue(chunk); },
        }));
        info = await Promise.race([this.ctx.objects.put(key, body, { metadata: { encoding }, signal: stall.signal }), stall.expired]);
        if (digest.digest("hex") !== manifest.storedSha256 || info.size !== manifest.storedBytes) {
          throw new CoordinatorError("backup_failed", "The backup does not match its checksum, so it was not restored.");
        }
      } catch (error) {
        await this.ctx.objects.delete(key).catch(() => this.ctx.log("coordinator", "could not remove a failed backup copy", { computerId: id }));
        if (error instanceof CoordinatorError) throw error;
        this.ctx.log("coordinator", "could not copy a pre-update backup", { computerId: id, error: error instanceof Error ? error.message : String(error) });
        throw new CoordinatorError("backup_failed", "The backup could not be copied, so it was not restored. Try again later.", { cause: error });
      } finally { stall.stop(); }
      const previous = doc.data.lastSnapshot?.key;
      const previousMem = doc.data.lastSnapshot?.memory?.key;
      let restored;
      try {
        // Nobody has leased the computer since: the copy holds its whole disk, superseding any dirty local disk.
        // No host's local disk is that disk, so the record names a generation no host's disk carries (and
        // not none, which would let a disk from before disk writers stand in by its stamp): every host restores the copy.
        restored = await this.save(doc, {
          lastSnapshot: { key, bytes: manifest.bytes, storedSha256: manifest.storedSha256, sha256: manifest.storedSha256, storedBytes: info.size, at: this.ctx.now() },
          snapshotCurrent: true, error: undefined, unsavedSince: undefined,
          ...(this.remoteDisks ? {} : { diskWriter: { generation: newId("gen", this.ctx.now()), hostId: "" } }),
          dirtyLocal: false, dirtyHostId: undefined, dirtyRunnerId: undefined,
          runnerSnapshotKey: undefined, dirtyGeneration: undefined, priorDirtyGeneration: undefined,
        }, "restored", "Disk restored from a backup taken before an update.");
      } catch (error) {
        if (!(error instanceof ConditionFailedError)) throw error;
        await this.ctx.objects.delete(key).catch(() => this.ctx.log("coordinator", "could not remove an unrecorded backup copy", { computerId: id }));
        throw new CoordinatorError("leased", "The computer changed while its backup was being restored. Try again.");
      }
      if (previous && previous !== key) {
        await this.ctx.objects.delete(previous).catch(() => this.ctx.log("coordinator", "could not remove a replaced snapshot", { computerId: id }));
      }
      if (previousMem) {
        await this.ctx.objects.delete(previousMem).catch(() => this.ctx.log("coordinator", "could not remove a replaced memory save", { computerId: id }));
      }
      // A local disk that may hold the only copy of changes is kept aside, as a boot keeps one it replaces.
      if (!this.remoteDisks) await this.keepUnsaved(id, this.path(id));
      await this.dropLocalDisk(id);
      return computerView(restored.data);
    });
  }
  /**
   * Removes this host's copy of the disk, so the next boot restores the saved one. The disk goes
   * before its stamp: a boot trusts a local disk that has no stamp, so a crash in between must not
   * leave one.
   */
  private async dropLocalDisk(id: string) {
    const disk = this.path(id);
    await rm(disk, { force: true });
    await clearDiskStamp(disk);
    await clearKwsnapSidecar(disk);
  }
  private async rebootUpdated(id: string, bot: Bot) {
    const doc = await this.required(id);
    // Another server may have started it since the poweroff; a boot here would put two guests on its disk.
    if (doc.data.state !== "stopped" || doc.data.hostId) {
      throw new CoordinatorError("not_running", "The computer was started elsewhere during its update, so this server left it alone.");
    }
    try { return await this.boot(doc, bot, {}); }
    catch (error) {
      if (!(error instanceof CoordinatorError) || error.code !== "boot_failed") throw error;
      const failed = await this.required(id);
      const saved = failed.data.lastSnapshot;
      if (saved && saved.bytes <= this.limits.maxDiskMiB * MiB) {
        // This host's copy is dropped whoever holds the record now: the new image may have changed it.
        await this.dropLocalDisk(id);
        // Another server may have started it since this boot failed: that record is not this rollback's to annotate.
        if (failed.data.state === "failed" && !failed.data.hostId) {
          await this.save(failed, { error: `${failed.data.error} Its disk goes back to the snapshot taken before the update when it next starts.` })
            .catch((note: unknown) => { if (!(note instanceof ConditionFailedError)) throw note; });
        }
        this.ctx.log("coordinator", "a computer failed to boot its new image; its next boot restores the snapshot from before", { computerId: id });
      } else {
        // That snapshot could not be restored here, so the local disk is all there is.
        this.ctx.log("coordinator", "a computer failed to boot its new image; its local disk is kept because its snapshot is over the size limit", { computerId: id });
      }
      throw error;
    }
  }
  /** Whether an idle computer may be updated automatically now: the policy allows it, a bucket takes its backup, and its disk is small enough. */
  private async mayAutoUpdate(id: string, policy: CoordinatorPolicy) {
    if (!policy.autoUpdateIdle || !this.backupBucket) return false;
    const failed = this.updateFailures.get(id);
    if (failed !== undefined && this.ctx.now() - failed < updateRetryMs) return false;
    // What the disk takes on the host, which is what a backup reads.
    const disk = await statIfAny(this.path(id));
    return !!disk && disk.blocks * 512 <= policy.autoUpdateMaxDiskMiB * MiB;
  }
  /** Queues an idle computer's move onto a newer image. They run one at a time on each host. */
  private async autoUpdate(doc: ComputerDoc, policy: CoordinatorPolicy) {
    const id = doc.data.id;
    if (this.updates.has(id) || !await this.outdated(doc.data)) return;
    if (!this.backupBucket) {
      if (!this.warnedNoBackups) this.ctx.log("coordinator", "idle computers are not updated automatically: set BOTYARD_COMPUTER_BACKUP_S3_BUCKET to back them up first");
      this.warnedNoBackups = true;
      return;
    }
    if (!await this.mayAutoUpdate(id, policy)) return;
    this.updates.add(id);
    void this.serial(this.updateLock, () => this.serial(id, () => this.marked(id, () => this.refresh(id, { automatic: true }))))
      .catch(error => {
        this.updateFailures.set(id, this.ctx.now());
        this.ctx.log("coordinator", "automatic image update failed", { computerId: id, error: error instanceof Error ? error.message : String(error) });
      })
      .finally(() => this.updates.delete(id));
  }
  stop(id: string, options?: StopOptions) { return this.serial(id, () => this.halt(id, options)); }
  private async halt(id: string, options: StopOptions = {}) {
    const began = performance.now();
    let doc = await this.required(id);
    if (doc.data.state === "stopped" || doc.data.state === "failed") {
      // Only a caller that asks for a snapshot gets one (archiving does); a plain stop stays a no-op.
      if (options.snapshot === true) doc = await this.saveStopped(doc, options.reason);
      return computerView(doc.data);
    }
    const guest = this.local(doc);
    const runnerId = doc.data.runnerId ?? guest.hostId;
    const policy = await this.getPolicy();
    doc = await this.expire(doc, policy);
    if (doc.data.leases.length && !options.force) throw new CoordinatorError("leased", "The computer is in use.");
    // The snapshot is taken after a clean poweroff, forced stops included, so it
    // holds an unmounted file system rather than a copy of a live one.
    doc = await this.commit(doc,
      { state: "stopping", leases: [], idleSince: undefined, shutdownAt: undefined, phase: "stopping", phaseStartedAt: this.ctx.now() }, [
        { type: "stopping", detail: options.reason }, ...(options.reason === "evicted" ? [{ type: "evicted" as const }] : []),
      ]);
    const wantSnapshot = options.snapshot ?? policy.snapshotOnShutdown;
    const wantMemorySave = this.memorySavesEnabled
      && wantSnapshot
      && !options.force
      && (options.reason === "idle" || options.reason === "evicted");
    let guestStopped = false;
    let localMemPath: string | undefined;
    let failedLocalMemPath: string | undefined;
    let localMemSave: MemorySaveResult | undefined;
    let releaseLocalMemSpace: (() => void) | undefined;
    let remoteStoredMemory: StoredMemorySave | undefined;
    let memorySnapId: string | undefined;
    let botMeta: { network: boolean; diskMiB: number } | undefined;

    const recordStopFailed = async (tolerateConflict: boolean) => {
      // Nothing was saved, so unless a powered-off snapshot still holds the disk, its changes are only local.
      const saved = doc.data.snapshotCurrent && doc.data.lastSnapshot;
      if (!saved) this.ctx.log("coordinator", "a computer did not power off and its disk was not saved; the latest changes are only on the local disk", { computerId: id });
      try {
        await this.save(doc, {
          ...offline,
          state: "failed",
          error: "The computer could not shut down cleanly." + (saved ? "" : " " + onlyLocal),
          ...(saved ? {} : { unsavedSince: this.ctx.now() }),
          ...this.dirtied(doc),
        }, "failed", saved ? undefined : "It did not power off and its disk was not saved.");
      } catch (saveError) {
        if (tolerateConflict && saveError instanceof ConditionFailedError) return;
        throw saveError;
      }
    };

    if (wantMemorySave && !this.remoteDisks && guest.saveMemory) {
      const memPath = `${this.path(id)}.${this.session}.memsave`;
      const saveAbort = new AbortController();
      try {
        const bot = (await this.ctx.docs.get<Bot>(ws, keys.bot(doc.data.botId)))?.data;
        botMeta = { network: bot?.computer.network ?? true, diskMiB: doc.data.diskMiB ?? (bot ? wantedDiskMiB(bot) : DEFAULT_COMPUTER_DISK_MIB) };
        this.prewarms.get(id)?.abort();
        this.prewarms.delete(id);
        await this.browsers.get(id)?.fenceLifecycle?.("suspend").catch(() => {});
        releaseLocalMemSpace = await this.reserveSpace(doc.data.memoryMiB * MiB, "Saving this computer's memory");
        const saveWork = guest.saveMemory(memPath, { signal: saveAbort.signal });
        saveWork.catch(() => {});
        localMemSave = await deadline(saveWork, poweroffMs, "Saving computer memory timed out.");
        localMemPath = memPath;
        guestStopped = true;
        this.forget(id);
      } catch (memError) {
        saveAbort.abort(memError);
        failedLocalMemPath = memPath;
        this.ctx.log("coordinator", "Could not save computer memory; shutting down normally instead.", { computerId: id, error: errorText(memError) });
      }
    } else if (wantMemorySave && this.remoteDisks?.suspendMemory && runnerId) {
      try {
        const exported = await this.remoteDisks.suspendMemory(id, runnerId, {
          ownerSession: this.session,
          ...(guest.incarnation ? { incarnation: guest.incarnation } : {}),
        });
        if (exported) {
          // The runner has already committed its memory save and stopped the VM.
          guestStopped = true;
          this.forget(id);
          const bot = (await this.ctx.docs.get<Bot>(ws, keys.bot(doc.data.botId)))?.data;
          const snapId = newId("snap", this.ctx.now());
          const memKey = `${snapshotPrefix(id)}mem-${snapId}.snap`;
          try {
            remoteStoredMemory = await this.uploadMemoryStream(id, memKey, exported, {
              memoryMiB: doc.data.memoryMiB,
              diskMiB: doc.data.diskMiB ?? (bot ? wantedDiskMiB(bot) : DEFAULT_COMPUTER_DISK_MIB),
              distro: doc.data.distro,
              network: bot?.computer.network ?? true,
              ...(doc.data.image ? { image: doc.data.image } : {}),
            });
            memorySnapId = snapId;
          } catch (uploadError) {
            this.ctx.log("coordinator", "Could not upload saved memory from the runner; saving the disk snapshot alone instead.", {
              computerId: id, runner: runnerId, error: errorText(uploadError),
            });
          }
        }
      } catch (memError) {
        if (memError instanceof CoordinatorError && memError.code === "not_running") {
          this.forget(id);
          await recordStopFailed(true);
          throw memError;
        }
        this.ctx.log("coordinator", "Could not save computer memory on the runner; shutting down normally instead.", {
          computerId: id, runner: runnerId, error: errorText(memError),
        });
      }
    }

    if (!guestStopped) {
      try {
        await deadline(guest.stop(), poweroffMs, "Guest poweroff timed out.");
        guestStopped = true;
      } catch (error) {
        await guest.kill();
        guestStopped = true;
        await recordStopFailed(false);
        throw error;
      } finally {
        if (guestStopped) this.forget(id);
        if (failedLocalMemPath) {
          // Clean up only after the child has exited or been killed so a timed-out saveMemory
          // still writing/renaming its .tmp file cannot leave an orphan behind.
          await removeMemorySaveFiles(failedLocalMemPath);
          failedLocalMemPath = undefined;
          releaseLocalMemSpace?.();
          releaseLocalMemSpace = undefined;
        }
      }
    }
    const poweredOffAfter = performance.now() - began;
    const hasMemorySave = Boolean(localMemPath && localMemSave) || Boolean(remoteStoredMemory);
    // Nobody leased the computer since its disk was last saved powered off: that snapshot still holds it
    // (unless we just took a memory save, which sealed a fresh disk generation that must be uploaded with it).
    let saved = !hasMemorySave && !!(doc.data.snapshotCurrent && doc.data.lastSnapshot);
    try {
      if (wantSnapshot && !saved) {
        try {
          doc = await this.upload(doc, undefined, runnerId, hasMemorySave ? {
            ...(memorySnapId ? { snapId: memorySnapId } : {}),
            ...(localMemPath && localMemSave ? { local: { path: localMemPath, save: localMemSave, network: botMeta?.network ?? true, diskMiB: botMeta?.diskMiB ?? doc.data.diskMiB ?? DEFAULT_COMPUTER_DISK_MIB } } : {}),
            ...(remoteStoredMemory ? { remote: remoteStoredMemory } : {}),
          } : undefined);
          saved = true;
        } catch (cause) {
          // The record still names the last good snapshot, which is kept. The local disk is newer and is
          // used again by the next boot on a data volume that still holds it; nothing else has those changes.
          const error = this.remoteDisks
            ? "The computer powered off but its snapshot failed. Its latest changes are only on its computer runner's disk; any copy saved earlier in object storage is kept."
            : "The computer powered off but saving its disk failed. " + onlyLocal;
          this.ctx.log("coordinator", "snapshot after poweroff failed; the latest changes are only on the local disk", {
            computerId: id, error: errorText(cause),
            ...(doc.data.lastSnapshot ? { keptSnapshotAt: new Date(doc.data.lastSnapshot.at).toISOString() } : {}),
          });
          await this.save(doc, { ...offline, state: "failed", error, unsavedSince: this.ctx.now(), ...this.dirtied(doc) }, "failed", "Saving the disk failed.");
          // Coded so the API returns this sentence rather than a bare server error.
          throw new CoordinatorError("not_running", error, { cause });
        }
      } else if (saved && await this.localDiskIsLatest(doc)) {
        // Powered off and nobody leased it since that snapshot, which so holds this disk: say so beside it,
        // as a save would, or a later restore over it would keep it aside as if it held unsaved changes.
        await this.marker(savedFile(this.path(id)), doc.data.diskWriter!.generation);
      }
    } finally {
      if (localMemPath) await removeMemorySaveFiles(localMemPath);
      if (failedLocalMemPath) await removeMemorySaveFiles(failedLocalMemPath);
      releaseLocalMemSpace?.();
    }
    const durationMs = performance.now() - began;
    this.ctx.log("coordinator", "computer stopped", { computerId: id, reason: options.reason, poweroffMs: Math.round(poweredOffAfter), durationMs: Math.round(durationMs), saved, memorySaved: Boolean(doc.data.lastSnapshot?.memory) });
    const stopped = await this.save(doc, { ...offline, state: "stopped", ...(saved ? {} : this.dirtied(doc)) }, "stopped", undefined, durationMs);
    return computerView(stopped.data);
  }
  /** Refreshes the recorded memory and disk use of a running guest now and then, writing only when they moved. */
  private async observe(doc: ComputerDoc, guest: Guest) {
    if (!guest.stats) return doc;
    const id = doc.data.id;
    const at = performance.now();
    if (at - (this.statsAt.get(id) ?? Number.NEGATIVE_INFINITY) < statsEveryMs) return doc;
    this.statsAt.set(id, at);
    let stats;
    try { stats = await guest.stats(); }
    catch (error) {
      this.ctx.log("coordinator", "could not read a computer's resource use", { computerId: id, error: errorText(error) });
      return doc;
    }
    const moved = (before: number | undefined, now: number | undefined) =>
      now !== undefined && (before === undefined || Math.abs(now - before) > Math.max(now, before) / 10);
    if (!moved(doc.data.rssMiB, stats.rssMiB) && !moved(doc.data.diskAllocatedBytes, stats.diskAllocatedBytes)) return doc;
    return this.save(doc, {
      ...(stats.rssMiB !== undefined ? { rssMiB: Math.round(stats.rssMiB) } : {}),
      ...(stats.diskAllocatedBytes !== undefined ? { diskAllocatedBytes: stats.diskAllocatedBytes } : {}),
    });
  }
  /**
   * Removes local folders of computers whose record is gone (a bot deleted while another
   * host held its disk), and the sessions of hosts that died. Their host records are emptied
   * rather than deleted, so a host record's version only ever rises (see `renew`).
   */
  private async collect(known: Set<string>) {
    const { ctx } = this;
    for (const id of await this.folders()) {
      if (known.has(id) || this.guests.has(id) || this.booting.has(id)) continue;
      await this.serial(id, async () => {
        if (this.guests.has(id) || this.booting.has(id) || await this.record(id)) return;
        await rm(this.folder(id), { recursive: true, force: true });
        ctx.log("coordinator", "removed the local disk of a computer that no longer exists", { computerId: id });
      });
    }
    const now = ctx.now();
    for (const host of await queryAll<Host>(ctx.docs, ws, { prefix: "host#" })) {
      if (host.sk === this.hostKey || !host.data.session || now - host.data.at < hostTimeout) continue;
      if (this.checkingHosts.has(host.sk.slice("host#".length))) continue;
      try {
        await ctx.docs.transact(ws, [
          { type: "put", sk: host.sk, data: { session: "", at: host.data.at }, condition: { version: host.version } },
          { type: "delete", sk: sessionKey(host.data.session) },
        ]);
      } catch (error) {
        // The host came back, or another process removed it first.
        if (!(error instanceof ConditionFailedError)) throw error;
      }
    }
  }
  private runPass(slot: "eventSweep" | "recoverySweep" | "maintenanceSweep", fn: () => Promise<void>) {
    this[slot] ??= fn().finally(() => { this[slot] = undefined; });
    return this[slot];
  }
  /**
   * One renewal and one full sweep (staged events, silent-host recovery over every computer record,
   * which also repairs the active index, and local maintenance), as the timer runs them. The renewal runs alongside the sweep, so a slow store answering it
   * does not hold back staged events or the recovery of silent hosts' computers; every write the
   * sweep makes is fenced by this process's session key either way. Only a fence fails it: a
   * renewal that failed otherwise is tried again next sweep.
   */
  async tick() {
    if (this.closing) return;
    // A pass the timer started does not wait for the work it hands out; this one does, after it.
    const full = async (slot: "eventSweep" | "recoverySweep" | "maintenanceSweep", fn: () => Promise<void>) => {
      await this[slot]?.catch(() => {});
      return this.runPass(slot, fn);
    };
    const [renewed, events, recovered, maintained] = await Promise.allSettled([
      this.heartbeatHost(),
      full("eventSweep", () => this.deliverEvents(true)),
      full("recoverySweep", () => this.recover(true, true)),
      full("maintenanceSweep", () => this.maintain(true)),
      ...(this.screens.hasActiveSessions()
        ? [this.screens.tick().catch(error => this.ctx.log("coordinator", "screen takeover timeout tick failed", { error: errorText(error) }))]
        : []),
    ]);
    if (renewed.status === "rejected" && this.fenced) throw renewed.reason;
    for (const part of [events, recovered, maintained]) {
      if (part.status === "rejected") throw part.reason;
    }
  }
  private async deliverEvents(wait = false) {
    if (this.closing) return;
    const staged = await stagedEvents(this.ctx);
    if (this.closing || !staged.length) return;
    const tasks: Promise<void>[] = [];
    for (const doc of staged) {
      let work = this.deliveringEvents.get(doc.data.id);
      if (!work) {
        work = deliverStagedEvent(this.ctx, doc)
          .finally(() => { this.deliveringEvents.delete(doc.data.id); });
        this.deliveringEvents.set(doc.data.id, work);
      }
      if (wait) tasks.push(work);
    }
    if (wait) await Promise.all(tasks);
  }
  private checkHost(hostId: string, fence: boolean) {
    const existing = this.checkingHosts.get(hostId);
    if (existing) return existing;
    const work = (async () => {
      const sk = "host#" + hostId;
      let owner = await this.ctx.docs.get<Host>(ws, sk);
      if (this.closing) return { alive: true, owner };
      if (owner?.data.session && this.ctx.now() - owner.data.at < hostTimeout) return { alive: true, owner };
      // When several computers share one silent host, fence the host record once before fanning out
      // so every computer's transition checks the same emptied version and succeeds in the same sweep.
      if (fence && owner?.data.session) {
        try {
          await this.ctx.docs.transact(ws, [
            { type: "check", sk: sessionKey(this.session), condition: "exists" },
            { type: "delete", sk: sessionKey(owner.data.session) },
            { type: "put", sk, data: { session: "", at: owner.data.at }, condition: { version: owner.version } },
          ]);
          owner = { ...owner, data: { session: "", at: owner.data.at }, version: owner.version + 1 };
        } catch (error) {
          if (!(error instanceof ConditionFailedError)) throw error;
          if (this.closing || !await this.ctx.docs.get(ws, sessionKey(this.session))) return { alive: true, owner: undefined };
          owner = await this.ctx.docs.get<Host>(ws, sk);
          if (owner?.data.session && this.ctx.now() - owner.data.at < hostTimeout) return { alive: true, owner };
        }
      }
      return { alive: false, owner };
    })().finally(() => { this.checkingHosts.delete(hostId); });
    this.checkingHosts.set(hostId, work);
    return work;
  }
  private recoverComputer(id: string, hostId?: string, owner?: Doc<Host> | null) {
    const existing = this.recovering.get(id);
    if (existing) return existing;
    if (this.closing || this.guests.has(id) || this.booting.has(id) || this.pendingReattach.has(id) || this.queues.has(id)) return Promise.resolve();
    const work = this.serial(id, async () => {
      if (this.closing || this.guests.has(id) || this.booting.has(id) || this.pendingReattach.has(id)) return;
      const doc = await this.record(id);
      if (doc) await this.reconcile(doc, hostId !== undefined && doc.data.hostId === hostId ? owner : undefined);
    }).finally(() => { this.recovering.delete(id); });
    this.recovering.set(id, work);
    return work;
  }
  /**
   * Makes the active index agree with the records, as read just before: an active record gets its entry,
   * and an entry of a record that is not active, or gone, goes. Each write is conditioned on the record's
   * version, so a record that changed meanwhile keeps the entry its own transaction wrote.
   */
  private async repairIndex(records: ComputerDoc[], entries: Doc<ActiveEntry>[]) {
    const indexed = new Map(entries.map(entry => [entry.sk.slice(activePrefix.length), entry]));
    const fixes: TransactOp[][] = [];
    for (const doc of records) {
      const entry = indexed.get(doc.data.id);
      indexed.delete(doc.data.id);
      const check: TransactOp = { type: "check", sk: doc.sk, condition: { version: doc.version } };
      const sk = activePrefix + doc.data.id;
      if (isActive(doc.data.state)) {
        if (!entry || entry.data.hostId !== doc.data.hostId) fixes.push([check, { type: "put", sk, data: activeEntry(doc.data) }]);
      } else if (entry) fixes.push([check, { type: "delete", sk }]);
    }
    for (const [id, entry] of indexed) fixes.push([{ type: "check", sk: keys.computer(id), condition: "absent" }, { type: "delete", sk: entry.sk }]);
    for (const ops of fixes) {
      if (this.closing) return;
      try {
        await this.ctx.docs.transact(ws, [{ type: "check", sk: sessionKey(this.session), condition: "exists" }, ...ops]);
      } catch (error) {
        // The record changed meanwhile, and its own write kept the index; or this process lost its claim.
        if (!(error instanceof ConditionFailedError)) throw error;
      }
    }
  }
  /**
   * Recovers the computers of hosts that went silent, and this host's own that have no guest. Lists the
   * active index; `full` lists every record instead, and repairs the index from them.
   */
  private async recover(wait = false, full = false) {
    if (this.closing) return;
    if (this.pendingReattach.size) {
      const discovery = await this.discover();
      if (this.closing) return;
      await Promise.allSettled([...this.pendingReattach.keys()].map(id => this.serial(id, () => this.retryPending(id, discovery))));
      if (this.closing) return;
    }
    let records: ComputerDoc[] | undefined;
    let active: { id: string; hostId?: string }[];
    if (full) {
      const [all, entries] = await Promise.all([this.records(), activeComputers(this.ctx)]);
      records = all;
      if (this.closing) return;
      try { await this.repairIndex(all, entries); }
      catch (error) { this.ctx.log("coordinator", "Repairing the index of active computers failed.", { error: errorText(error) }); }
      active = all.filter(({ data }) => isActive(data.state)).map(({ data }) => ({ id: data.id, hostId: data.hostId }));
    } else {
      active = (await activeComputers(this.ctx)).map(entry => ({ id: entry.sk.slice(activePrefix.length), hostId: entry.data.hostId }));
    }
    if (this.closing) return;
    this.activeElsewhere = active.some(({ id }) => !this.guests.has(id));
    // Skip computers running, booting, updating, pending reattach, or with local work (such as a stop upload) already
    // queued here so a slow local operation does not stall recovery.
    const stale = active.filter(({ id }) =>
      !this.updating.has(id) && !this.guests.has(id) && !this.booting.has(id)
      && !this.pendingReattach.has(id)
      && (this.recovering.has(id) ? wait : !this.queues.has(id)));
    const localOrUnowned: string[] = [];
    const byHost = new Map<string, string[]>();
    for (const data of stale) {
      if (data.hostId && data.hostId !== this.ctx.config.hostId) {
        const list = byHost.get(data.hostId) ?? [];
        list.push(data.id);
        byHost.set(data.hostId, list);
      } else {
        localOrUnowned.push(data.id);
      }
    }
    const tasks: Promise<void>[] = [];
    for (const id of localOrUnowned) {
      if (!wait && this.recovering.has(id)) continue;
      const work = this.recoverComputer(id);
      if (wait) tasks.push(work);
      else void work.catch(() => this.ctx.log("coordinator", "Computer recovery failed."));
    }
    for (const [hostId, ids] of byHost) {
      const pendingIds = wait ? ids : ids.filter(id => !this.recovering.has(id));
      if (!pendingIds.length) continue;
      if (!wait && this.checkingHosts.has(hostId)) continue;
      const hostWork = this.checkHost(hostId, pendingIds.length > 1).then(async ({ alive, owner }) => {
        if (alive || this.closing) return;
        const perComputer = pendingIds.map(id => {
          const work = this.recoverComputer(id, hostId, owner);
          if (!wait) void work.catch(() => this.ctx.log("coordinator", "Computer recovery failed."));
          return work;
        });
        if (wait) {
          const results = await Promise.allSettled(perComputer);
          const failed = results.find(r => r.status === "rejected");
          if (failed) throw failed.reason;
        }
      });
      if (wait) tasks.push(hostWork);
      else void hostWork.catch(() => this.ctx.log("coordinator", "Computer recovery failed."));
    }
    if (wait && tasks.length) {
      const results = await Promise.allSettled(tasks);
      const failed = results.find(r => r.status === "rejected");
      if (failed) throw failed.reason;
    }
    if (!this.closing && performance.now() - this.collectedAt >= collectEveryMs) {
      this.collectedAt = performance.now();
      try { await this.collect(new Set((records ?? await this.records()).map(d => d.data.id))); }
      catch (error) { this.ctx.log("coordinator", "Clearing leftover computer folders failed.", { error: errorText(error) }); }
    }
  }
  private maintainComputer(id: string, policy: CoordinatorPolicy) {
    const existing = this.maintaining.get(id);
    if (existing) return existing;
    const work = this.serial(id, async () => {
      if (this.closing || !this.guests.has(id)) return;
      // Read now and then all the same: a record that names another host means this guest is not this host's to run.
      let doc = await this.hostedRecord(id, hostedRecordMs).catch((error: unknown) => {
        if (error instanceof CoordinatorError && error.code === "not_found") return undefined;
        throw error;
      });
      if (!doc || !this.guests.has(id)) return;
      if (doc.data.hostId !== this.ctx.config.hostId) {
        await this.guests.get(id)!.kill();
        this.forget(id);
        return;
      }
      const botId = doc.data.botId;
      const botOf: BotLookup = async () => {
        const known = this.botCache.get(id);
        if (known && Math.abs(this.ctx.now() - known.at) < botCacheMs) return known.bot;
        const bot = (await this.ctx.docs.get<Bot>(ws, keys.bot(botId)))?.data;
        if (this.guests.has(id)) this.botCache.set(id, { bot, at: this.ctx.now() });
        return bot;
      };
      doc = await this.expire(doc, policy, botOf);
      // A computer that started while its bot was being archived (another process's
      // check came first) is stopped here, leases or not, with its files saved.
      if ((await botOf(doc.data.botId))?.archived) {
        await this.halt(id, { force: true, snapshot: true, reason: "bot-archived" });
        return;
      }
      const guest = this.guests.get(id);
      if (!guest) return;
      doc = await this.observe(doc, guest);
      if (doc.data.leases.length) return;
      const now = this.ctx.now();
      const schedule = await this.idleFields(doc, policy, doc.data.idleSince ?? now, botOf);
      if (doc.data.state !== "idle" || doc.data.shutdownAt !== schedule.shutdownAt) {
        doc = await this.save(doc, schedule, doc.data.state === "idle" ? undefined : "idle");
      }
      const idleDue = now >= doc.data.shutdownAt!;
      const maxLifetimeDue = Boolean(policy.maxLifetimeSeconds && now >= doc.data.startedAt! + policy.maxLifetimeSeconds * 1000);
      if (maxLifetimeDue || idleDue) {
        await this.halt(id, { reason: maxLifetimeDue ? "max-lifetime" : "idle" });
      } else if (policy.autoUpdateIdle) {
        await this.autoUpdate(doc, policy);
      }
    }).finally(() => { this.maintaining.delete(id); });
    this.maintaining.set(id, work);
    return work;
  }
  private async maintain(wait = false) {
    if (this.closing) return;
    // Runs whether or not any computer is live, so expired backups go on a quiet server too.
    if (this.backupBucket && this.ctx.now() - this.lastBackupSweep >= backupSweepMs) {
      this.lastBackupSweep = this.ctx.now();
      void this.expireBackups(allBackupsPrefix)
        .catch(error => this.ctx.log("coordinator", "could not delete expired pre-update backups", { error: error instanceof Error ? error.message : String(error) }));
    }
    // A computer being updated is left to its update, which can take minutes; the next pass sees it.
    const local = [...this.guests.keys()].filter(id => !this.updating.has(id) && (wait || !this.maintaining.has(id)));
    if (!local.length) return;
    const toStart = local.filter(id => !this.maintaining.has(id));
    const policy = toStart.length ? await this.getPolicy() : undefined;
    if (this.closing) return;
    const tasks: Promise<void>[] = [];
    for (const id of local) {
      const existing = this.maintaining.get(id);
      if (existing) {
        if (wait) tasks.push(existing);
        continue;
      }
      if (!this.guests.has(id)) continue;
      const work = this.maintainComputer(id, policy!);
      if (wait) tasks.push(work);
      else void work.catch(() => this.ctx.log("coordinator", "Computer maintenance failed."));
    }
    if (wait && tasks.length) {
      const results = await Promise.allSettled(tasks);
      const failed = results.find(r => r.status === "rejected");
      if (failed) throw failed.reason;
    }
  }
  /**
   * Records that shutdown ran out of time for this computer: its halt may still be running,
   * so this writes outside the computer's queue, on the record's version. A halt that later
   * records a snapshot or a failure is refused or refuses this, and either result is true.
   */
  private async markUnsaved(id: string) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const doc = await this.record(id);
      if (!doc || doc.data.hostId !== this.ctx.config.hostId || doc.data.state === "stopped" || doc.data.state === "failed") return;
      // A powered-off snapshot that nobody leased since still holds the whole disk; a computer
      // still booting has not changed its disk (any earlier unsaved mark stays as it is).
      const saved = (doc.data.snapshotCurrent && doc.data.lastSnapshot) || doc.data.state === "booting";
      try {
        await this.save(doc, { ...offline, state: "failed",
          ...(saved ? { error: "The server shut down before this computer finished stopping or starting. No disk changes were left unsaved." }
            : { error: unsavedError, unsavedSince: this.ctx.now(), ...this.dirtied(doc) }) },
          "failed", saved ? "Shutdown ran out of time." : "Shutdown ran out of time before the disk was saved.");
        this.ctx.log("coordinator", saved ? "shutdown ran out of time; no disk changes were left unsaved"
          : "shutdown ran out of time before the disk was saved; the latest changes are only on the local disk", { computerId: id });
        return;
      } catch (error) {
        if (!(error instanceof ConditionFailedError)) throw error;
      }
    }
  }
  /** Gives the host record up, if it still names this session. Only once `released` is set. */
  private async unregister() {
    // A renewal under way usually answers soon, and waiting for it spares the write below a
    // condition failure. One that hangs must not keep the record claimed: its write is
    // conditioned on a version the emptied record leaves behind, and it arms nothing now.
    const pulse = this.pulse;
    if (pulse) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([pulse.catch(() => {}), new Promise<void>(resolve => { timer = setTimeout(resolve, 2000); })]);
      clearTimeout(timer);
    }
    // A renewal landing between the read and the write fails the write's condition; read again.
    for (let attempt = 0; ; attempt++) {
      const marker = await this.ctx.docs.get<Host>(ws, this.hostKey);
      if (marker?.data.session !== this.session) return;
      try {
        // Emptied rather than deleted, so its version only ever rises: a renewal conditioned on
        // a version a stalled process remembers can never match a later claim's record.
        await this.ctx.docs.transact(ws, [
          { type: "put", sk: this.hostKey, data: { session: "", at: marker.data.at }, condition: { version: marker.version } },
          { type: "delete", sk: sessionKey(this.session) },
        ]);
        return;
      } catch (error) {
        if (!(error instanceof ConditionFailedError) || attempt === 2) throw error;
      }
    }
  }
  private abortPrewarms() {
    for (const abort of this.prewarms.values()) abort.abort();
    this.prewarms.clear();
  }
  shutdown(budgetMs?: number) {
    this.closing = true;
    this.cancelBoots.abort();
    this.abortPrewarms();
    this.shutdownWork ??= (async () => {
      const boundedBudget = budgetMs !== undefined && Number.isFinite(budgetMs) ? Math.max(0, budgetMs) : undefined;
      const deadlineAt = boundedBudget !== undefined ? Date.now() + boundedBudget : undefined;
      const remaining = (cap: number) => deadlineAt === undefined ? cap : Math.max(0, Math.min(cap, deadlineAt - Date.now()));
      const unregisterReserve = boundedBudget !== undefined ? Math.min(2_000, Math.floor(boundedBudget * 0.25)) : 5_000;
      const killReserve = boundedBudget !== undefined ? Math.min(2_000, Math.floor(boundedBudget * 0.25)) : 3_000;
      const ids = [...new Set([...this.guests.keys(), ...this.booting.keys(), ...this.admissions.keys(), ...this.restarting])];
      let results: PromiseSettledResult<void>[] = [];
      if (this.provider.remote) {
        // Remote guests live on runner pods that outlive API rollouts: grant the full detach grace window
        // before detaching locally, then wait briefly for any in-flight serial state transitions.
        if (this.detachGraceMs > 0) {
          try {
            this.provider.renewHostLease?.(this.detachGraceMs, this.session);
          } catch (error) {
            this.ctx.log("coordinator", "could not extend remote guest detach grace during shutdown", { error: errorText(error) });
          }
        }
        const detachBudget = deadlineAt !== undefined
          ? Math.min(5_000, Math.max(0, deadlineAt - Date.now() - unregisterReserve))
          : 5_000;
        results = await Promise.allSettled(ids.map(async id => {
          await deadline(this.serial(id, async () => {
            this.forget(id);
          }), detachBudget, "Timed out detaching remote computer.");
        }));
      } else {
        // Snapshots take turns at the disk transfers, so later ones get the time earlier ones used,
        // bounded by one absolute deadline shared across halt, fallback kill, and host unregister.
        const defaultBudget = shutdownBudgetMs * Math.max(1, Math.ceil(ids.length / this.limits.maxDiskTransfers));
        const haltBudget = deadlineAt !== undefined
          ? Math.min(defaultBudget, Math.max(0, deadlineAt - Date.now() - killReserve - unregisterReserve))
          : defaultBudget;
        // What is left for a step once the unregister's reserve is set aside, never below a short try.
        const before = (cap: number) => deadlineAt !== undefined ? Math.min(remaining(cap), Math.max(100, deadlineAt - Date.now() - unregisterReserve)) : cap;
        results = await Promise.allSettled(ids.map(async id => {
          const vm = this.guests.get(id);
          let finished = false;
          try {
            if (haltBudget > 0) {
              await deadline(this.serial(id, async () => {
                if (this.guests.has(id)) await this.halt(id, { force: true });
              }), haltBudget, "Computer shutdown timed out.");
              finished = true;
            }
          } finally {
            // Kill first: the record must not say the computer is off while its guest still runs.
            try {
              if (vm) {
                await deadline(vm.kill(), before(3_000), "The computer process did not exit.");
                if (this.guests.get(id) === vm) this.forget(id);
              }
            } finally {
              if (!finished) await deadline(this.markUnsaved(id), before(2_000), "Could not record that a computer's disk was not saved.");
            }
          }
        }));
      }
      clearInterval(this.timer);
      clearInterval(this.renewals);
      this.released = true;
      // Sweep work still under way (the timer starts no more once closing): the stores close after
      // shutdown, so wait for it, bounded alongside unregistering. Passes guard only their listing
      // reads; the work on each event, host and computer is tracked per item.
      const passes = Promise.allSettled([this.eventSweep, this.recoverySweep, this.maintenanceSweep, deliveriesSettled(this.ctx),
        ...this.deliveringEvents.values(), ...this.checkingHosts.values(), ...this.recovering.values(), ...this.maintaining.values()]);
      const finishBudget = remaining(5_000);
      let passTimer: NodeJS.Timeout | undefined;
      const passesDone = Promise.race([passes, new Promise<void>(resolve => { passTimer = setTimeout(resolve, finishBudget); })])
        .finally(() => clearTimeout(passTimer));
      try { await deadline(this.unregister(), finishBudget, "Timed out unregistering the computer host."); }
      finally {
        clearTimeout(this.watchdog);
        await passesDone;
      }
      const failed = results.find(r => r.status === "rejected");
      if (failed) throw failed.reason;
    })();
    return this.shutdownWork;
  }
}
