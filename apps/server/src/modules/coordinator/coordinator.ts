import { createHash, randomUUID } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, readlink, rename, rm, stat, statfs, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { Readable } from "node:stream";
import {
  ConditionFailedError, CoordinatorError, CoordinatorPolicy, DEFAULT_COMPUTER_DISK_MIB, computerIdForBot, keys, newId,
  type Bot, type Computer, type ComputerBackup, type ComputerBackups, type ComputerCoordinator, type ComputerEvent, type ComputerHandle, type ComputerUpdate,
  type Doc, type Lease, type ObjectStore, type StoreFileOptions, type TransactOp,
} from "@botyard/core";
import type { AppContext } from "../../context.ts";
import { queryAll, update } from "../../lib/http.ts";
import {
  allBackupsPrefix, backupIdPattern, backupKey, backupPrefix, DAY_MS, listAll, listBackups, manifestKey, readManifest, takenAt, toBackup,
  type BackupManifest, type UpdateBackups,
} from "./backups.ts";
import { deliverEvent, retryEvents, sessionKey, stagedEvents, transition } from "./records.ts";
import { MiB } from "./disk.ts";
import { deadline, type ComputerProvider, type Guest } from "./provider.ts";
import { packImage, snapshotEncoding, stallTimer, transferStallMs, unpackImage } from "./snapshot.ts";

/**
 * The record as stored. Beyond the API's shape it keeps the disk's checksum with
 * the snapshot that holds it, and whether that snapshot still holds the disk.
 */
type StoredComputer = Computer & {
  lastSnapshot?: NonNullable<Computer["lastSnapshot"]> & { storedSha256?: string };
  /** True from a snapshot of the powered-off disk until the computer is next leased. */
  snapshotCurrent?: boolean;
  /**
   * Set when saving the disk failed or was cut short after the computer powered off: the
   * latest changes then exist only in the local disk on the data volume. Cleared by the next
   * successful save, and by a restore that had to do without them.
   */
  unsavedSince?: number;
  /**
   * Set by each boot and written beside the local disk before the guest starts, so only the
   * host whose guest last wrote the disk holds a local copy carrying this value. A snapshot
   * ETag stamp cannot show that: every host that restored a snapshot carries its stamp. A backup
   * restore sets a generation of no host (`hostId` empty): the restored copy is on no local disk.
   */
  diskWriter?: { generation: string; hostId: string };
};
type ComputerDoc = Doc<StoredComputer>;
type Admission = (doc: ComputerDoc, policy: CoordinatorPolicy, guest: Guest) => Promise<void>;
type StopOptions = Parameters<ComputerCoordinator["stop"]>[1];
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
/** Most disks one computer keeps aside with unsaved changes (`unsaved-*` in its folder) before the oldest is removed. */
const maxKeptDisks = 3;
/** Longest a single command may run. Longer work runs in the background inside the guest. */
export const maxExecMs = 10 * 60_000;
/** How long copying a file of up to `maxBytes` out of a guest may take: a minute, plus the time at 1 MiB a second. */
export const exportTimeoutMs = (maxBytes: number) => 60_000 + Math.ceil(maxBytes / MiB) * 1000;
/**
 * How long a guest gets to power off before it is killed. Unmounting writes out what the
 * guest still holds in memory, which with disks of gigabytes can be hundreds of megabytes
 * and takes more than a few seconds on a busy host.
 */
const poweroffMs = 20_000;
/**
 * How long shutdown gives each computer to power off and save its disk. The server process
 * exits 30 seconds after SIGTERM (apps/server/src/index.ts), so this leaves time to kill the
 * guest (3 s), record that its disk was not saved (2 s) and unregister the host (5 s) first.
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

/** The record as the API returns it. */
export function computerView(data: StoredComputer): Computer {
  const { snapshotCurrent: _current, unsavedSince: _unsaved, diskWriter: _writer, lastSnapshot, ...rest } = data;
  if (!lastSnapshot) return rest;
  const { storedSha256: _checksum, ...snapshot } = lastSnapshot;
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
}

function wholeNumber(env: Record<string, string | undefined>, name: string, fallback: number, least: 0 | 1) {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < least) throw new Error(`${name} must be ${least ? "a positive whole number" : "a whole number, 0 or more"}.`);
  return value;
}
const positiveInt = (env: Record<string, string | undefined>, name: string, fallback: number) => wholeNumber(env, name, fallback, 1);

export function coordinatorLimits(env: Record<string, string | undefined>): CoordinatorLimits {
  return {
    maxMemoryMiB: positiveInt(env, "BOTYARD_COMPUTER_MAX_MEMORY_MIB", 1024),
    maxDiskMiB: positiveInt(env, "BOTYARD_COMPUTER_MAX_DISK_MIB", 5120),
    minFreeMiB: wholeNumber(env, "BOTYARD_COMPUTER_MIN_FREE_MIB", 1024, 0),
    maxRecords: positiveInt(env, "BOTYARD_COMPUTER_MAX_RECORDS", 50),
    execPerPerson: positiveInt(env, "BOTYARD_COMPUTER_EXEC_PER_PERSON", 2),
    execPerComputer: positiveInt(env, "BOTYARD_COMPUTER_EXEC_PER_COMPUTER", 4),
  };
}

/** The disk size a bot asks for. Bots saved before the setting existed get the default. */
export function wantedDiskMiB(bot: Bot) { return bot.computer.diskMiB ?? DEFAULT_COMPUTER_DISK_MIB; }
const offline = { hostId: undefined, startedAt: undefined, idleSince: undefined, shutdownAt: undefined, leases: [] };
const unavailable = () => new CoordinatorError("not_running", "The computer is not running on this server.");
const foreign = (c: Computer) => new CoordinatorError("not_running", `The computer is hosted elsewhere (${c.hostId}).`);
/**
 * `token` is new with each write of the record, so a read can tell whether one particular write
 * landed. `at` cannot: a wall clock that steps back can repeat it.
 */
interface Host { session: string; at: number; pid?: number; namespace?: string; token?: string }

/**
 * A local disk's stamp names the snapshot it matches: its key and the object's etag. The key
 * matters because an etag can repeat (S3's is the MD5 of the bytes, and restoring one backup
 * twice stores the same bytes under two keys). Stamps from before held only the etag.
 */
const stampOf = (key: string, etag: string) => `${key}\n${etag}`;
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
    if (name.startsWith(prefix) && !["etag", "generation", "saved"].includes(rest) && !/^claim-\w+$/.test(rest)) {
      const full = join(dirname(image), name);
      if (spare && await spare(rest, full)) continue;
      if (stop?.()) return;
      await rm(full, { force: true });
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
const claimFile = (image: string, generation: string) => `${image}.claim-${generation}`;
/** A snapshot fetched and checked beside the disk, not yet in its place. */
type Download = { path: string; stamp: string; ino: string; discard(): Promise<void> };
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

export class Coordinator implements ComputerCoordinator {
  private readonly ctx: AppContext;
  private readonly provider: ComputerProvider;
  private readonly limits: CoordinatorLimits;
  private readonly guests = new Map<string, Guest>();
  private readonly session: string;
  private namespace?: string;
  private readonly queues = new Map<string | symbol, Promise<void>>();
  private readonly cancelBoots = new AbortController();
  private readonly capacityLock = Symbol("capacity");
  private readonly booting = new Set<string>();
  /** Bytes of the data volume promised to disk copies in progress. */
  private reserved = 0;
  private readonly admissions = new Map<string, { apply: Admission; reject(error: unknown): void }[]>();
  private closing = false;
  /** Runs the sweep passes. */
  private timer?: NodeJS.Timeout;
  /** Renews the host lease, from the claim on: startup's own work can take longer than the lease. */
  private renewals?: NodeJS.Timeout;
  private watchdog?: NodeJS.Timeout;
  private fenced = false;
  /** The host record as this process last wrote it, so a renewal needs no read. */
  private host?: { data: Host; version: number };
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
  constructor(ctx: AppContext, provider: ComputerProvider, limits: CoordinatorLimits = coordinatorLimits(ctx.config.env), backups?: UpdateBackups) {
    this.ctx = ctx;
    this.provider = provider;
    this.limits = limits;
    this.backupBucket = backups;
    this.session = newId("host", ctx.now());
  }
  // Serialize each computer's state changes. Guest I/O runs outside its queue.
  private serial<T>(key: string | symbol, fn: () => Promise<T>) {
    const work = (this.queues.get(key) ?? Promise.resolve()).then(fn);
    const clean = () => {
      if (this.queues.get(key) === tail) this.queues.delete(key);
    };
    const tail: Promise<void> = work.then(clean, clean);
    this.queues.set(key, tail);
    return work;
  }
  private get hostKey() { return "host#" + this.ctx.config.hostId; }
  private async fence() {
    this.fenced = true;
    this.closing = true;
    this.cancelBoots.abort();
    clearInterval(this.timer);
    clearInterval(this.renewals);
    clearTimeout(this.watchdog);
    await Promise.all([...this.guests.values()].map(vm => vm.kill()));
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
        await this.fence();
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
    await this.armLease(sent);
    return ctx.now() - at - (performance.now() - sent) > wallStepMs;
  }
  /**
   * Arms this process's watchdog, and its guests', for the lease of a write of the host record sent
   * at `sent` on the monotonic clock. A lease already run out (the answer came after a stall of the
   * event loop) fences this process instead: its watchdog was due, and another host may take over.
   */
  private async armLease(sent: number) {
    const remainingMs = hostTimeout - 5000 - (performance.now() - sent);
    if (remainingMs <= 0) {
      await this.fence();
      throw unavailable();
    }
    clearTimeout(this.watchdog);
    this.watchdog = setTimeout(() => {
      void this.fence().catch(() => this.ctx.log("coordinator", "Could not terminate an unowned guest."));
    }, remainingMs).unref();
    this.provider.renewHostLease?.(remainingMs);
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
      await this.armLease(sent);
      // Renewals start with the claim: the work below reads and reconciles every computer record and
      // may take longer than the lease on a slow store.
      this.renewals = setInterval(() => {
        void this.heartbeatHost().catch(() => ctx.log("coordinator", "Host heartbeat failed."));
      }, renewEveryMs).unref();
      await retryEvents(ctx);
      if (this.fenced) throw unavailable();
      for (const doc of await this.records()) {
        // Fenced, another host may be recovering these records now.
        if (this.fenced) throw unavailable();
        await this.reconcile(doc);
      }
      // Copies left by a process killed mid-copy would otherwise stay until their computer next boots here.
      const root = join(ctx.config.dataDir, "computers");
      const folders = await readdir(root, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return [];
        throw error;
      });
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
        if (!folder.isDirectory() || !/^[\w.:-]+$/.test(folder.name)) continue;
        const readAt = Date.now();
        const current = await this.record(folder.name);
        if (current?.data.hostId && current.data.hostId !== ctx.config.hostId) continue;
        await clearWorkingCopies(this.path(folder.name), async (suffix, path) => {
          if (/^host_\w+$/.test(suffix)) return suffix === this.session || await registered(suffix);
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
        if (!this.recoverySweep) {
          void this.runPass("recoverySweep", () => this.recover())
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
  private folder(id: string) {
    if (!/^[\w.:-]+$/.test(id)) throw new Error("Invalid computer id.");
    return join(this.ctx.config.dataDir, "computers", id);
  }
  // Each provider keeps its own local disk file, so switching BOTYARD_COMPUTERS
  // on one data folder never hands one provider the other's image.
  private path(id: string) {
    return join(this.folder(id), this.provider.name === "unkernel" ? "data.img" : `${this.provider.name}-disk.json`);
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
    return this.guests.has(c.id) ? { ...shown, updateAvailable: await this.outdated(c, images) } : shown;
  }
  getForBot(id: string) { return this.get(computerIdForBot(id)); }
  async getPolicy() {
    const doc = await this.ctx.docs.get(ws, keys.coordinatorPolicy);
    return CoordinatorPolicy.parse(doc?.data ?? {});
  }
  async setPolicy(input: CoordinatorPolicy) {
    const policy = CoordinatorPolicy.parse(input);
    await update(this.ctx.docs, ws, keys.coordinatorPolicy, () => policy);
    return policy;
  }
  async events({ limit = 100, computerId }: { limit?: number; computerId?: string } = {}) {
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
  private save(doc: ComputerDoc, patch: Partial<StoredComputer>, type?: ComputerEvent["type"], detail?: string) {
    return transition(this.ctx, this.session, doc, patch, type ? [{ type, detail }] : []);
  }
  private async reconcile(doc: ComputerDoc, knownOwner?: Doc<Host> | null) {
    const { ctx } = this;
    let current = doc;
    for (let attempt = 0; attempt < 3; attempt++) {
      const c = current.data;
      if (["stopped", "failed"].includes(c.state) || this.guests.has(c.id)) return current;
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
      try {
        return await transition(ctx, this.session, current, { ...offline, state: "stopped" },
          [{ type: "stopped", detail: "Recovered an abandoned computer." }], checks);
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
  private async room(policy: CoordinatorPolicy) {
    // An updating computer is in both sets between its poweroff and its boot: it takes one slot.
    const occupied = () => new Set([...this.guests.keys(), ...this.booting]).size;
    while (occupied() >= policy.maxConcurrent) {
      const local = (await this.records()).filter(d => this.guests.has(d.data.id) && !this.queues.has(d.data.id));
      if (occupied() < policy.maxConcurrent) return;
      const idle = local.filter(d => d.data.leases.every(l => l.expiresAt <= this.ctx.now()))
        .sort((a, b) => (a.data.lastActivityAt ?? 0) - (b.data.lastActivityAt ?? 0));
      const victim = idle[0];
      if (!policy.evictLruWhenFull || !victim || idle.length <= occupied() - policy.maxConcurrent) {
        const reason = idle.length ? "All available slots are in use." : "All are in use.";
        throw new CoordinatorError("capacity", `${occupied()} computers are running. ${reason}`);
      }
      await this.stop(victim.data.id, { reason: "evicted", snapshot: policy.snapshotOnShutdown });
    }
  }
  /**
   * Holds `bytes` of the data volume for a disk copy about to be written, or refuses
   * when the copy would leave less than the floor. Copies running at the same time
   * count against each other. Only a floor: a guest that is already running can
   * still write its disk full. See docs/RUNNING.md.
   */
  private async reserveSpace(bytes: number, action: string): Promise<() => void> {
    if (this.provider.name !== "unkernel") return () => {};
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
    const disk = await stat(this.path(id), { throwIfNoEntry: false });
    return disk && disk.size < wantedDiskMiB(bot) * MiB ? disk.blocks * 512 : 0;
  }
  /** Writes a marker beside a disk, durably when the disk is a real one. */
  private marker(path: string, content: string) {
    return writeMarkerFile(path, content, this.provider.name === "unkernel");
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
    if (!await stat(disk, { throwIfNoEntry: false })) return undefined;
    const generation = await readMarker(generationFile(disk));
    if (generation !== undefined && await readMarker(savedFile(disk)) === generation) return undefined;
    const kind = basename(disk).slice(basename(disk).indexOf("."));
    const tag = generation ?? newId("disk", this.ctx.now());
    let kept = join(dirname(disk), `unsaved-${tag}${kind}`);
    // Never over a disk kept earlier: it may hold other changes nobody saved.
    if (await stat(kept, { throwIfNoEntry: false })) kept = join(dirname(disk), `unsaved-${tag}-${newId("disk", this.ctx.now())}${kind}`);
    await rename(disk, kept);
    // Its stamp named the snapshot it came from; kept with it as evidence, and so it cannot vouch for the restored disk.
    await rename(disk + ".etag", kept + ".etag").catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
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
      await rm(join(folder, name + ".etag"), { force: true });
      this.ctx.log("coordinator", `removed the oldest disk kept aside with unsaved changes, so at most ${maxKeptDisks} are kept`, { computerId: id, removed: name });
    }
  }
  /** Computers whose unsaved latest disk an admin chose to give up (BOTYARD_COMPUTER_ABANDON_DISK=<id>:<generation or legacy>,...). */
  private abandoned(id: string, generation: string) {
    return (this.ctx.config.env.BOTYARD_COMPUTER_ABANDON_DISK ?? "").split(",").map(item => item.trim()).includes(`${id}:${generation}`);
  }
  /**
   * Decides, before anything is changed, which disk a boot on this host starts from. The computer
   * is clean when a powered-off snapshot holds everything its last guest wrote; otherwise the
   * record's writer generation names the only disk that does. A host without that disk does not
   * start the computer from an older copy unless an admin gave that disk up for this generation.
   */
  private async planDisk(doc: ComputerDoc, disk: string): Promise<{ from: "local" | "snapshot" | "empty"; note?: string }> {
    const { id, diskWriter: writer, lastSnapshot } = doc.data;
    const present = await fileAt(disk);
    const clean = Boolean(doc.data.snapshotCurrent && lastSnapshot);
    // Never booted to the end (each successful boot sets `diskMiB`) and never saved: no guest has written anything to lose.
    if (!lastSnapshot && doc.data.diskMiB === undefined) return { from: present ? "local" : "empty" };
    if (writer) {
      if (present && await isWritersDisk(disk, writer.generation, present)) return { from: "local" };
      // A boot here claimed the disk and stopped before its new disk was in place (the file there, if
      // any, is not the one it claimed for): replace it again, from the same source.
      const claim = await readClaim(disk, writer.generation);
      if (claim && claim.from !== "local") return { from: claim.from };
    }
    // The rule from before disk writers applies only to a disk this version never wrote beside.
    const legacy = !writer && present && !await hasMarkers(disk);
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
  /** Whether a local disk from before writers were recorded may stand for the record's snapshot: the rule this server used before. */
  private async stampCurrent(doc: ComputerDoc, disk: string) {
    if (!doc.data.lastSnapshot) return true;
    const stamp = await readMarker(disk + ".etag");
    // A disk from before stamps existed is kept, unless the record says the snapshot holds the
    // whole disk: saved powered off, or restored from a backup, since this host last had it.
    if (stamp === undefined) return !doc.data.snapshotCurrent;
    const info = await this.ctx.objects.head(doc.data.lastSnapshot.key);
    // Gone from the store: the local disk is all there is, unless the record says the snapshot held all
    // of it, when the restore then says plainly that it is missing.
    if (!info) return !doc.data.snapshotCurrent;
    return stampMatches(stamp, doc.data.lastSnapshot.key, info.etag);
  }
  /**
   * Fetches the record's snapshot into a working copy beside the disk and checks its size and
   * checksum. Neither the record nor the local disk changes here, so a download that fails costs
   * only the attempt. The caller moves the copy into place, and discards it either way.
   */
  private async download(doc: ComputerDoc, disk: string): Promise<Download> {
    const snapshot = doc.data.lastSnapshot!;
    const { bytes } = snapshot;
    const saved = await this.ctx.objects.get(snapshot.key);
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
      // Written sparse, but nothing says how much of it is data until it is written.
      release = await this.reserveSpace(bytes, "Restoring this computer's disk").catch(async (error: unknown) => {
        await saved.body.cancel();
        throw error;
      });
      const recorded = snapshot.storedSha256;
      const { sha256 } = await unpackImage(saved.body, tmp, {
        encoding: saved.metadata.encoding, imageBytes: bytes, onProgress: stall.touch, checksumOf: recorded ? "stored" : "image",
        signal: AbortSignal.any([this.cancelBoots.signal, stall.signal]),
      });
      const expected = recorded ?? saved.metadata.sha256;
      // Snapshots from before checksums were recorded have none; their size was checked above.
      if (expected === undefined) this.ctx.log("coordinator", "restoring a snapshot that has no checksum", { computerId: doc.data.id });
      else if (sha256 !== expected) throw new Error("The saved disk does not match its checksum, so it was not restored.");
      const ino = (await fileAt(tmp))!.ino.toString();
      // Its room stays reserved until the copy is in place or gone.
      return { path: tmp, stamp: stampOf(snapshot.key, saved.etag), ino, discard: async () => { release?.(); await rm(tmp, { force: true }); } };
    } catch (error) {
      release?.();
      await rm(tmp, { force: true });
      // An abort surfaces as the pipeline's own error; say which deadline it was.
      throw stall.signal.aborted ? stall.signal.reason : error;
    } finally {
      stall.stop();
    }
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
  private async running(botId: string, policy: CoordinatorPolicy) {
    if (this.closing) throw unavailable();
    const bot = await this.bot(botId);
    if (bot.archived) throw new CoordinatorError("disabled", `${bot.name} is archived, so its computer stays off. Restore the bot to use it.`);
    if (!bot.computer.enabled) throw new CoordinatorError("disabled", "This bot's computer is disabled.");
    this.withinLimits(bot);
    const doc = await this.reconcile(await this.seed(bot));
    const id = doc.data.id;
    if (doc.data.hostId && doc.data.hostId !== this.ctx.config.hostId) throw foreign(doc.data);
    if (this.guests.has(id)) {
      this.local(doc);
      return this.expire(doc, policy);
    }
    const release = await this.reserveSpace(await this.growthCopyBytes(id, bot), "Growing this computer's disk");
    try {
      await this.serial(this.capacityLock, async () => {
        await this.room(policy);
        this.booting.add(id);
      });
      try { return await this.boot(doc, bot); }
      finally { this.booting.delete(id); }
    } finally { release(); }
  }
  private async boot(doc: ComputerDoc, bot: Bot) {
    const id = doc.data.id;
    this.cancelBoots.signal.throwIfAborted();
    await this.heartbeatHost();
    const disk = this.path(id);
    await mkdir(dirname(disk), { recursive: true, mode: 0o700 });
    // Nothing else touches this computer's folder while it boots.
    await clearWorkingCopies(disk);
    // Decided before anything changes; refuses without the latest disk.
    const plan = await this.planDisk(doc, disk);
    // Fetched and checked before anything is claimed: a download that fails leaves the record (its
    // writer and its snapshot) and the local disk as they were, so nothing can later take the older
    // local disk for the restored one, and another host's latest disk stays the one the record names.
    let download: Download | undefined;
    try {
      if (plan.from === "snapshot") download = await this.download(doc, disk);
    } catch (error) {
      throw await this.bootFailed(doc, error, [], false);
    }
    try {
      return await this.claimAndBoot(doc, bot, disk, plan, download);
    } finally {
      await download?.discard();
    }
  }
  private async claimAndBoot(doc: ComputerDoc, bot: Bot, disk: string, plan: Awaited<ReturnType<Coordinator["planDisk"]>>, download?: Download) {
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
        startedAt: this.ctx.now(), lastActivityAt: this.ctx.now(),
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
      if (plan.from !== "local") {
        const kept = await this.keepUnsaved(id, disk);
        if (download) {
          await rename(download.path, disk);
          await writeFile(disk + ".etag", download.stamp, { mode: 0o600 });
        }
        if (kept) notes.push(`This server's own disk held changes that were never saved. It was kept as ${basename(kept)} beside the new disk for an admin to recover.`);
        if (plan.from === "snapshot" || kept || notes.length) doc = await this.save(doc, { unsavedSince: undefined }, "restored", notes.join(" ") || undefined);
      }
      // Before the guest can write: from here this host's disk is the one the record names. The claim
      // stays until the guest is up: an empty disk is created only by the boot, and a boot that fails
      // before that must leave a retry knowing to create it.
      await this.marker(generationFile(disk), generation);
      await rm(savedFile(disk), { force: true });
      await this.heartbeatHost();
      const diskMiB = wantedDiskMiB(bot);
      // A Chromium upgrade copies the disk during boot; it must leave the floor and other copies' room free.
      guest = await this.provider.boot({ ...bot.computer, diskMiB }, disk, this.cancelBoots.signal,
        { keepFreeBytes: this.limits.minFreeMiB * MiB + this.reserved });
      if (this.closing) throw unavailable();
      this.booting.delete(id);
      this.guests.set(id, guest);
      await dropClaims(disk);
      const instance = guest;
      void guest.exited.then(reason => this.serial(id, async () => {
        if (this.guests.get(id) !== instance) return;
        this.guests.delete(id);
        const record = await this.required(id);
        if (record.data.hostId === this.ctx.config.hostId) await this.save(record,
          { ...offline, state: "failed", error: reason || "The computer exited unexpectedly." }, "failed");
      })).catch(() => this.ctx.log("coordinator", "Could not record a computer exit."));
      const booted = guest.disk ? Math.round(guest.disk.bytes / MiB) : diskMiB;
      const note = guest.disk?.change === "grown" ? `Disk grown to ${booted} MiB.`
        : guest.disk?.change === "grow-failed" ? "The disk could not be made larger and keeps its size." : undefined;
      if (guest.disk?.change === "grow-failed") this.ctx.log("coordinator", "could not grow a computer's disk; it booted at its old size", { computerId: id, diskMiB: booted, wantedMiB: diskMiB });
      return await this.save(doc, { state: "ready", diskMiB: booted, image: guest.image, lastActivityAt: this.ctx.now(),
        // A grown or upgraded disk differs from any snapshot, lease or not.
        ...(guest.disk?.change === "grown" || guest.disk?.upgraded ? { snapshotCurrent: false } : {}) }, "booted",
        [...notes, note, guest.disk?.warning].filter(Boolean).join(" ") || undefined);
    } catch (error) {
      await guest?.kill();
      this.guests.delete(id);
      // The record keeps naming this host's claim: a retry here keeps the disk it vouches for, or replaces the disk again.
      throw await this.bootFailed(doc, error, notes, true);
    }
  }
  /**
   * Records a boot that failed and returns the error to throw. Before the claim the record is not this
   * boot's to change: when another process changed it meanwhile, the failure is only logged.
   */
  private async bootFailed(doc: ComputerDoc, error: unknown, notes: string[], claimed: boolean) {
    const cause = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").trim().slice(0, 500);
    const message = cause ? `The computer failed to boot: ${cause}` : "The computer failed to boot.";
    this.ctx.log("coordinator", "computer failed to boot", { computerId: doc.data.id, error: error instanceof Error ? (error.stack ?? error.message) : String(error) });
    try {
      await this.save(doc, { ...offline, state: "failed", error: message }, "failed", notes.join(" ") || undefined);
    } catch (recordError) {
      if (claimed || !(recordError instanceof ConditionFailedError)) throw recordError;
    }
    return new CoordinatorError("boot_failed", message, { cause: error });
  }
  private async idleFields(doc: ComputerDoc, policy: CoordinatorPolicy, since: number, bot?: Bot | null) {
    if (bot === undefined) bot = (await this.ctx.docs.get<Bot>(ws, keys.bot(doc.data.botId)))?.data ?? null;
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
  private admit<T>(botId: string, finish: (doc: ComputerDoc, policy: CoordinatorPolicy, guest: Guest) => Promise<T>) {
    const id = computerIdForBot(botId);
    return new Promise<T>((resolve, reject) => {
      const request = {
        apply: async (doc: ComputerDoc, policy: CoordinatorPolicy, guest: Guest) => {
          try { resolve(await finish(doc, policy, guest)); } catch (error) { reject(error); }
        },
        reject,
      };
      const group = this.admissions.get(id);
      if (group) { group.push(request); return; }
      const requests = [request];
      this.admissions.set(id, requests);
      void this.serial(id, async () => {
        try {
          const policy = await this.getPolicy();
          await this.running(botId, policy);
          this.admissions.delete(id);
          for (const waiter of requests) {
            const doc = await this.required(id);
            // A fence or unexpected exit meanwhile ended the guest: nothing is granted on it.
            if (this.closing) throw unavailable();
            const guest = this.local(doc);
            if (!await this.guestAlive(id, guest)) throw unavailable();
            await waiter.apply(doc, policy, guest);
          }
        } catch (error) {
          if (this.admissions.get(id) === requests) this.admissions.delete(id);
          for (const waiter of requests) waiter.reject(error);
        }
      });
    });
  }
  // Bots that start their computer on every turn call this often: a computer that is already up costs no writes.
  start(botId: string) {
    return this.admit(botId, async (doc, policy, guest) => {
      if (!doc.data.leases.length && doc.data.state !== "idle") doc = await this.idle(doc, policy);
      const view = await this.view(doc.data);
      if (!await this.guestAlive(doc.data.id, guest)) throw unavailable();
      return view;
    });
  }
  async acquire(botId: string, options: { holder: string; ttlSeconds?: number }) {
    if (options.ttlSeconds !== undefined && (!Number.isFinite(options.ttlSeconds * 1000) || options.ttlSeconds <= 0)) {
      throw new Error("Lease duration must be positive.");
    }
    return this.admit(botId, async (doc, policy, guest) => {
      // A holder may ask for less than the policy's lease, never more: longer work renews with heartbeats.
      const ttl = Math.min(options.ttlSeconds ?? policy.leaseTtlSeconds, policy.leaseTtlSeconds) * 1000;
      if (doc.data.leases.length >= maxLeases) {
        throw new CoordinatorError("capacity", `This computer is already in use ${maxLeases} times over. Try again when some of that work finishes.`);
      }
      const at = this.ctx.now();
      const lease: Lease = { id: newId("lease", at), holder: options.holder, acquiredAt: at, expiresAt: at + ttl };
      // Whoever holds a lease can change the disk, so the last snapshot no longer holds all of it.
      await this.save(doc, { state: "busy", leases: [...doc.data.leases, lease], idleSince: undefined, shutdownAt: undefined,
        lastActivityAt: at, snapshotCurrent: false }, "leased");
      // Fenced or the guest exited on its own while the lease was written: nothing is handed out on it.
      if (!await this.guestAlive(doc.data.id, guest)) throw unavailable();
      return this.handle(doc.data.id, lease, ttl);
    });
  }
  private handle(id: string, lease: Lease, ttl: number): ComputerHandle {
    const leaseId = lease.id;
    // When this handle last set its lease to run out. Only the hosting process changes a running
    // computer's record, and whatever ends a lease early there (a stop, a takeover) ends the guest too.
    let expiresAt = lease.expiresAt;
    const leased = async () => {
      const doc = await this.required(id);
      const guest = this.guests.get(id);
      if (this.closing || !guest || doc.data.hostId !== this.ctx.config.hostId ||
        !doc.data.leases.some(l => l.id === leaseId && l.expiresAt > this.ctx.now())) throw unavailable();
      return { doc, guest };
    };
    // A held lease keeps the computer busy, so activity under it is recorded only now and then
    // (for choosing which idle computer to evict); releasing the lease records it exactly.
    const activity = async <T>(fn: (vm: Guest) => Promise<T>) => {
      const guest = await this.serial(id, async () => {
        const { doc, guest } = await leased();
        const now = this.ctx.now();
        if (now - (doc.data.lastActivityAt ?? 0) >= activityEveryMs) await this.save(doc, { lastActivityAt: now });
        return guest;
      });
      const result = await fn(guest);
      if (this.guests.get(id) !== guest) throw unavailable();
      // The lease ran out while the command ran, so the computer may have gone idle: this activity restarts its idle time.
      if (this.ctx.now() >= expiresAt) {
        await this.serial(id, async () => {
          if (this.guests.get(id) !== guest) throw unavailable();
          const doc = await this.required(id);
          if (doc.data.hostId !== this.ctx.config.hostId) throw unavailable();
          if (doc.data.state === "idle") await this.idle(doc, await this.getPolicy());
        });
      }
      return result;
    };
    return {
      computerId: id, leaseId,
      exec: (command, options = {}) => activity(vm => vm.exec(command, { ...options, timeoutMs: Math.min(options.timeoutMs ?? 60_000, maxExecMs) })),
      readFile: path => activity(vm => vm.readFile(path)),
      writeFile: (path, content) => activity(vm => vm.writeFile(path, content)),
      storeFile: (path, key, options) => activity(vm => this.storeFile(id, vm, path, key, options)),
      heartbeat: () => this.serial(id, async () => {
        const { doc } = await leased();
        const until = this.ctx.now() + ttl;
        await this.save(doc, { leases: doc.data.leases.map(l => l.id === leaseId ? { ...l, expiresAt: until } : l) });
        expiresAt = until;
      }),
      release: () => this.serial(id, async () => {
        let doc = await this.required(id);
        if (doc.data.hostId !== this.ctx.config.hostId || !doc.data.leases.some(l => l.id === leaseId)) return;
        const policy = await this.getPolicy();
        doc = await this.expire(doc, policy);
        if (!doc.data.leases.some(l => l.id === leaseId)) return;
        const leases = doc.data.leases.filter(l => l.id !== leaseId);
        const at = this.ctx.now();
        const idle = leases.length ? {} : await this.idleFields(doc, policy, at);
        await transition(this.ctx, this.session, doc, { leases, ...idle, lastActivityAt: at },
          leases.length ? [{ type: "released" }] : [{ type: "released" }, { type: "idle" }]);
      }),
    };
  }
  /**
   * A guest file as an object. It is copied out to a file beside the disk first: the object
   * store takes a stream of known good bytes, and a copy that fails half way stores nothing.
   * A copy left by a killed process is one of the working copies cleared at the next start.
   */
  private async storeFile(id: string, guest: Guest, path: string, key: string, options: StoreFileOptions) {
    const { maxBytes, contentType, metadata } = options;
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error("A stored file needs a size limit.");
    // The copy and, where objects share the data volume, the object itself.
    const release = await this.reserveSpace(2 * maxBytes, "Sharing a file");
    const copy = `${this.path(id)}.export-${newId("exp", this.ctx.now())}`;
    try {
      await guest.exportFile(path, copy, { maxBytes, timeoutMs: exportTimeoutMs(maxBytes) });
      const file = await open(copy, "r");
      try {
        const body = Readable.toWeb(file.createReadStream({ autoClose: false })) as ReadableStream<Uint8Array>;
        return await this.ctx.objects.put(key, body, { ifAbsent: true, ...(contentType ? { contentType } : {}), ...(metadata ? { metadata } : {}) });
      } finally {
        await file.close();
      }
    } finally {
      await rm(copy, { force: true });
      release();
    }
  }
  private async expire(doc: ComputerDoc, policy: CoordinatorPolicy) {
    const now = this.ctx.now();
    const expired = doc.data.leases.filter(l => l.expiresAt <= now);
    const since = Math.max(doc.data.lastActivityAt ?? 0, ...expired.map(l => l.expiresAt));
    // Leave room for the state write and owner check in a 25-operation transaction.
    for (let offset = 0; offset < expired.length; offset += 20) {
      const batch = expired.slice(offset, offset + 20);
      const removed = new Set(batch.map(l => l.id));
      const leases = doc.data.leases.filter(l => !removed.has(l.id));
      const idle = leases.length ? {} : await this.idleFields(doc, policy, since);
      doc = await transition(this.ctx, this.session, doc, { leases, ...idle }, [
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
   *
   * Each snapshot is a new object, recorded with its checksum, and the one it
   * replaces is removed after the record names the new one: the record never
   * names an object its checksum does not describe.
   */
  private async upload(doc: ComputerDoc, guest?: Guest) {
    const disk = this.path(doc.data.id);
    const key = `${snapshotPrefix(doc.data.id)}disk-${newId("snap", this.ctx.now())}.img`;
    const previous = doc.data.lastSnapshot?.key;
    // Powered off and the disk the record names: once saved, this generation's disk is wholly in the store.
    const savedGeneration = !guest && await this.localDiskIsLatest(doc) ? doc.data.diskWriter!.generation : undefined;
    const { info, bytes, storedSha256 } = await this.pack(disk, guest, this.ctx.objects, key, {});
    try {
      doc = await this.save(doc, { lastSnapshot: { key, bytes, storedSha256, storedBytes: info.size, at: this.ctx.now() }, snapshotCurrent: !guest,
        unsavedSince: undefined }, "snapshot");
    } catch (error) {
      // Only a refused write surely left the record as it was; otherwise the new object may be the one it names.
      if (error instanceof ConditionFailedError) {
        await this.ctx.objects.delete(key).catch(() => this.ctx.log("coordinator", "could not remove an unrecorded snapshot", { computerId: doc.data.id }));
      }
      throw error;
    }
    // Only now: a stamp naming an object the record does not name would make the next boot
    // restore the record's older snapshot over this newer local disk.
    await writeFile(disk + ".etag", stampOf(key, info.etag), { mode: 0o600 });
    // Powered off, the disk this generation wrote is now wholly saved: restoring over it loses nothing.
    if (savedGeneration !== undefined) await this.marker(savedFile(disk), savedGeneration);
    if (previous && previous !== key) {
      // Left behind on failure; removing the computer clears its whole prefix.
      await this.ctx.objects.delete(previous).catch(() => this.ctx.log("coordinator", "could not remove a replaced snapshot", { computerId: doc.data.id }));
    }
    return doc;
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
      ? await this.reserveSpace(((await stat(disk, { throwIfNoEntry: false }))?.blocks ?? 0) * 512, "Saving the disk of a running computer")
      : undefined;
    try {
      if (guest) await guest.sync(copy);
      const packed = packImage(guest ? copy : disk);
      const stall = stallTimer(transferStallMs, "Disk upload timed out.");
      try {
        const body = packed.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, out) { stall.touch(); out.enqueue(chunk); },
        }));
        const info = await Promise.race([
          store.put(key, body, { metadata: { ...metadata, encoding: snapshotEncoding } }), stall.expired,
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
    if (!writer) return false;
    const disk = this.path(doc.data.id);
    const present = await fileAt(disk);
    return present !== undefined && await isWritersDisk(disk, writer.generation, present);
  }
  /**
   * An explicit save of a computer that is off: after a stop without a snapshot, or a stop
   * whose save failed. Uploads the powered-off local disk when it is newer than the snapshot,
   * and fails plainly when the latest disk cannot be saved; the earlier snapshot is kept then.
   */
  private async saveStopped(doc: ComputerDoc, reason?: string): Promise<ComputerDoc> {
    const id = doc.data.id;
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
        computerId: id, error: cause instanceof Error ? cause.message : String(cause),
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
      this.booting.add(id);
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
      const { info, bytes, storedSha256 } = await this.pack(this.path(id), guest, bucket.store, backupKey(id, backupId), { at: String(at) });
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
      if (saved.size !== manifest.storedBytes || saved.metadata.encoding !== snapshotEncoding) {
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
        info = await Promise.race([this.ctx.objects.put(key, body, { metadata: { encoding: snapshotEncoding } }), stall.expired]);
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
      let restored;
      try {
        // Nobody has leased the computer since: the copy holds its whole disk. No host's local disk is
        // that disk, so the record names a generation no host's disk carries (and not none, which would
        // let a disk from before disk writers stand in by its stamp): every host restores the copy.
        restored = await this.save(doc, {
          lastSnapshot: { key, bytes: manifest.bytes, storedSha256: manifest.storedSha256, storedBytes: info.size, at: this.ctx.now() },
          snapshotCurrent: true, error: undefined, unsavedSince: undefined, diskWriter: { generation: newId("gen", this.ctx.now()), hostId: "" },
        }, "restored", "Disk restored from a backup taken before an update.");
      } catch (error) {
        if (!(error instanceof ConditionFailedError)) throw error;
        await this.ctx.objects.delete(key).catch(() => this.ctx.log("coordinator", "could not remove an unrecorded backup copy", { computerId: id }));
        throw new CoordinatorError("leased", "The computer changed while its backup was being restored. Try again.");
      }
      if (previous && previous !== key) {
        await this.ctx.objects.delete(previous).catch(() => this.ctx.log("coordinator", "could not remove a replaced snapshot", { computerId: id }));
      }
      // A local disk that may hold the only copy of changes is kept aside, as a boot keeps one it replaces.
      await this.keepUnsaved(id, this.path(id));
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
    await rm(disk + ".etag", { force: true });
  }
  private async rebootUpdated(id: string, bot: Bot) {
    const doc = await this.required(id);
    // Another server may have started it since the poweroff; a boot here would put two guests on its disk.
    if (doc.data.state !== "stopped" || doc.data.hostId) {
      throw new CoordinatorError("not_running", "The computer was started elsewhere during its update, so this server left it alone.");
    }
    try { return await this.boot(doc, bot); }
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
    const disk = await stat(this.path(id), { throwIfNoEntry: false });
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
    let doc = await this.required(id);
    if (doc.data.state === "stopped" || doc.data.state === "failed") {
      // Only a caller that asks for a snapshot gets one (archiving does); a plain stop stays a no-op.
      if (options.snapshot === true) doc = await this.saveStopped(doc, options.reason);
      return computerView(doc.data);
    }
    const guest = this.local(doc);
    const policy = await this.getPolicy();
    doc = await this.expire(doc, policy);
    if (doc.data.leases.length && !options.force) throw new CoordinatorError("leased", "The computer has active leases.");
    // The snapshot is taken after a clean poweroff, forced stops included, so it
    // holds an unmounted file system rather than a copy of a live one.
    doc = await transition(this.ctx, this.session, doc, { state: "stopping", leases: [], idleSince: undefined, shutdownAt: undefined }, [
      { type: "stopping", detail: options.reason }, ...(options.reason === "evicted" ? [{ type: "evicted" as const }] : []),
    ]);
    try {
      await deadline(guest.stop(), poweroffMs, "Guest poweroff timed out.");
    } catch (error) {
      await guest.kill();
      // Nothing was saved, so unless a powered-off snapshot still holds the disk, its changes are only local.
      const saved = doc.data.snapshotCurrent && doc.data.lastSnapshot;
      if (!saved) this.ctx.log("coordinator", "a computer did not power off and its disk was not saved; the latest changes are only on the local disk", { computerId: id });
      await this.save(doc, { ...offline, state: "failed", error: "The computer could not shut down cleanly." + (saved ? "" : " " + onlyLocal),
        ...(saved ? {} : { unsavedSince: this.ctx.now() }) }, "failed", saved ? undefined : "It did not power off and its disk was not saved.");
      throw error;
    } finally { this.guests.delete(id); }
    // Nobody leased the computer since its disk was last saved powered off: that snapshot still holds it.
    if ((options.snapshot ?? policy.snapshotOnShutdown) && !(doc.data.snapshotCurrent && doc.data.lastSnapshot)) {
      try { doc = await this.upload(doc); }
      catch (cause) {
        // The record still names the last good snapshot, which is kept. The local disk is newer and is
        // used again by the next boot on a data volume that still holds it; nothing else has those changes.
        const error = "The computer powered off but saving its disk failed. " + onlyLocal;
        this.ctx.log("coordinator", "snapshot after poweroff failed; the latest changes are only on the local disk", {
          computerId: id, error: cause instanceof Error ? cause.message : String(cause),
          ...(doc.data.lastSnapshot ? { keptSnapshotAt: new Date(doc.data.lastSnapshot.at).toISOString() } : {}),
        });
        await this.save(doc, { ...offline, state: "failed", error, unsavedSince: this.ctx.now() }, "failed", "Saving the disk failed.");
        // Coded so the API returns this sentence rather than a bare server error.
        throw new CoordinatorError("not_running", error, { cause });
      }
    } else if (doc.data.snapshotCurrent && doc.data.lastSnapshot && await this.localDiskIsLatest(doc)) {
      // Powered off and nobody leased it since that snapshot, which so holds this disk: say so beside it,
      // as a save would, or a later restore over it would keep it aside as if it held unsaved changes.
      await this.marker(savedFile(this.path(id)), doc.data.diskWriter!.generation);
    }
    return computerView((await this.save(doc, { ...offline, state: "stopped" }, "stopped")).data);
  }
  private runPass(slot: "eventSweep" | "recoverySweep" | "maintenanceSweep", fn: () => Promise<void>) {
    this[slot] ??= fn().finally(() => { this[slot] = undefined; });
    return this[slot];
  }
  /**
   * One renewal and one full sweep (staged events, silent-host recovery and local maintenance),
   * as the timer runs them. The renewal runs alongside the sweep, so a slow store answering it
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
      full("recoverySweep", () => this.recover(true)),
      full("maintenanceSweep", () => this.maintain(true)),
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
    for (const { data: event } of staged) {
      let work = this.deliveringEvents.get(event.id);
      if (!work) {
        work = deliverEvent(this.ctx, event)
          .catch(() => this.ctx.log("coordinator", "Computer event delivery will be retried."))
          .finally(() => { this.deliveringEvents.delete(event.id); });
        this.deliveringEvents.set(event.id, work);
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
    if (this.closing || this.guests.has(id) || this.booting.has(id) || this.queues.has(id)) return Promise.resolve();
    const work = this.serial(id, async () => {
      if (this.closing || this.guests.has(id) || this.booting.has(id)) return;
      const doc = await this.record(id);
      if (doc) await this.reconcile(doc, hostId !== undefined && doc.data.hostId === hostId ? owner : undefined);
    }).finally(() => { this.recovering.delete(id); });
    this.recovering.set(id, work);
    return work;
  }
  private async recover(wait = false) {
    if (this.closing) return;
    // Skip computers running, booting, updating, or with local work (such as a stop upload) already
    // queued here so a slow local operation does not stall recovery.
    const stale = (await this.records()).filter(({ data }) =>
      data.state !== "stopped" && data.state !== "failed"
      && !this.updating.has(data.id) && !this.guests.has(data.id) && !this.booting.has(data.id)
      && (this.recovering.has(data.id) ? wait : !this.queues.has(data.id)));
    if (this.closing || !stale.length) return;
    const localOrUnowned: string[] = [];
    const byHost = new Map<string, string[]>();
    for (const { data } of stale) {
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
  }
  private maintainComputer(id: string, policy: CoordinatorPolicy) {
    const existing = this.maintaining.get(id);
    if (existing) return existing;
    const work = this.serial(id, async () => {
      if (this.closing) return;
      let doc = await this.record(id);
      if (!doc || !this.guests.has(id)) return;
      if (doc.data.hostId !== this.ctx.config.hostId) {
        await this.guests.get(id)!.kill();
        this.guests.delete(id);
        return;
      }
      doc = await this.expire(doc, policy);
      // A computer that started while its bot was being archived (another process's
      // check came first) is stopped here, leases or not, with its files saved.
      const bot = (await this.ctx.docs.get<Bot>(ws, keys.bot(doc.data.botId)))?.data ?? null;
      if (bot?.archived) {
        await this.halt(id, { force: true, snapshot: true, reason: "bot-archived" });
        return;
      }
      if (doc.data.leases.length) return;
      const now = this.ctx.now();
      const schedule = await this.idleFields(doc, policy, doc.data.idleSince ?? now, bot);
      if (doc.data.state !== "idle" || doc.data.shutdownAt !== schedule.shutdownAt) {
        doc = await this.save(doc, schedule, doc.data.state === "idle" ? undefined : "idle");
      }
      if (now >= doc.data.shutdownAt! || (policy.maxLifetimeSeconds && now >= doc.data.startedAt! + policy.maxLifetimeSeconds * 1000)) {
        await this.halt(id);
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
            : { error: unsavedError, unsavedSince: this.ctx.now() }) },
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
  shutdown() {
    this.closing = true;
    this.cancelBoots.abort();
    this.shutdownWork ??= (async () => {
      const results = await Promise.allSettled([...new Set([...this.guests.keys(), ...this.booting, ...this.admissions.keys(), ...this.restarting])].map(async id => {
        const vm = this.guests.get(id);
        let finished = false;
        try {
          await deadline(this.serial(id, async () => {
            if (this.guests.has(id)) await this.halt(id, { force: true });
          }), shutdownBudgetMs, "Computer shutdown timed out.");
          finished = true;
        } finally {
          // Kill first: the record must not say the computer is off while its guest still runs.
          try { if (vm) await deadline(vm.kill(), 3000, "The computer process did not exit."); }
          finally { if (!finished) await deadline(this.markUnsaved(id), 2000, "Could not record that a computer's disk was not saved."); }
        }
      }));
      clearInterval(this.timer);
      clearInterval(this.renewals);
      this.released = true;
      // Sweep work still under way (the timer starts no more once closing): the stores close after
      // shutdown, so wait for it, bounded alongside unregistering. Passes guard only their listing
      // reads; the work on each event, host and computer is tracked per item.
      const passes = Promise.allSettled([this.eventSweep, this.recoverySweep, this.maintenanceSweep,
        ...this.deliveringEvents.values(), ...this.checkingHosts.values(), ...this.recovering.values(), ...this.maintaining.values()]);
      let passTimer: NodeJS.Timeout | undefined;
      const passesDone = Promise.race([passes, new Promise<void>(resolve => { passTimer = setTimeout(resolve, 5000); })])
        .finally(() => clearTimeout(passTimer));
      try { await deadline(this.unregister(), 5000, "Timed out unregistering the computer host."); }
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
