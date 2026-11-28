import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, readlink, rename, rm, stat, statfs, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  ConditionFailedError, CoordinatorError, CoordinatorPolicy, DEFAULT_COMPUTER_DISK_MIB, computerIdForBot, keys, newId,
  type Bot, type Computer, type ComputerBackup, type ComputerBackups, type ComputerCoordinator, type ComputerEvent, type ComputerHandle, type ComputerUpdate,
  type Doc, type Lease, type ObjectStore, type TransactOp,
} from "@botyard/core";
import type { AppContext } from "../../context.ts";
import { queryAll, update } from "../../lib/http.ts";
import {
  allBackupsPrefix, backupIdPattern, backupKey, backupPrefix, DAY_MS, listAll, listBackups, manifestKey, readManifest, takenAt, toBackup,
  type BackupManifest, type UpdateBackups,
} from "./backups.ts";
import { retryEvents, sessionKey, transition } from "./records.ts";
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
};
type ComputerDoc = Doc<StoredComputer>;
type Admission = (doc: ComputerDoc, policy: CoordinatorPolicy) => Promise<void>;
type StopOptions = Parameters<ComputerCoordinator["stop"]>[1];
const ws = keys.workspace;
const hostTimeout = 30_000;
/**
 * How often a process sweeps: retries staged events, recovers computers of hosts silent for
 * `hostTimeout`, expires leases and stops idle computers. Recovery deadlines follow from it.
 */
const sweepEveryMs = 5000;
/**
 * A sweep renews the host record once this much has passed since the last acknowledged renewal,
 * so a healthy host writes it every second sweep (10 s) and a failed renewal is retried on the next
 * sweep: three attempts fit before the local watchdog fences at `hostTimeout` - 5 s. Booting a
 * computer always renews first.
 */
const renewAfterMs = 7500;
/** Longest a single command may run. Longer work runs in the background inside the guest. */
export const maxExecMs = 10 * 60_000;
/**
 * How long a guest gets to power off before it is killed. Unmounting writes out what the
 * guest still holds in memory, which with disks of gigabytes can be hundreds of megabytes
 * and takes more than a few seconds on a busy host.
 */
const poweroffMs = 20_000;
/** Bumped by each new computer record, so the record cap holds when several processes create at once. */
const recordsRevision = "meta#computers-revision";
const snapshotPrefix = (id: string) => `computers/${id}/`;
/** Most leases one computer holds at once, so its record stays small. */
export const maxLeases = 32;
/** While a lease is held, a command records activity at most this often. */
const activityEveryMs = 30_000;

/** The record as the API returns it. */
export function computerView(data: StoredComputer): Computer {
  const { snapshotCurrent: _current, lastSnapshot, ...rest } = data;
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
interface Host { session: string; at: number; pid?: number; namespace?: string }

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

/** Removes the working copies a process killed during a snapshot, a restore or a disk resize left beside `image`. */
async function clearWorkingCopies(image: string) {
  const prefix = basename(image) + ".";
  for (const name of await readdir(dirname(image))) {
    if (name.startsWith(prefix) && name !== prefix + "etag") await rm(join(dirname(image), name), { force: true });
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
  /** This process's registration as the host. Replaced only by `recover()`, once the fenced one's work has drained. */
  private session: string;
  private namespace?: string;
  private readonly queues = new Map<string | symbol, Promise<void>>();
  private cancelBoots = new AbortController();
  private readonly capacityLock = Symbol("capacity");
  private readonly booting = new Set<string>();
  /** Bytes of the data volume promised to disk copies in progress. */
  private reserved = 0;
  private readonly admissions = new Map<string, { apply: Admission; reject(error: unknown): void }[]>();
  private closing = false;
  private timer?: NodeJS.Timeout;
  private watchdog?: NodeJS.Timeout;
  private fenced = false;
  /** The host record as this process last wrote it, so a renewal needs no read. */
  private host?: { data: Host; version: number };
  /**
   * When the last renewal the sweep made (or the claim) was acknowledged, by `ctx.now()` and by the
   * monotonic clock. Renewals a boot forces do not move it, so they never push the sweep's renewal
   * past every second sweep.
   */
  private renewedAt = -Infinity;
  private renewedTick = -Infinity;
  private cycling = false;
  private pulse?: Promise<void>;
  private shutdownWork?: Promise<void>;
  private stopping = false;
  /** Set once `initialize()` has finished; before that a fence fails startup instead of recovering. */
  private initialized = false;
  /** A session `recover()` tried to claim whose answer was lost: if the record names it, it is ours. */
  private claiming?: string;
  /** When the renewal now under way started, by `ctx.now()` and by the monotonic clock. */
  private pulseStarted = { at: -Infinity, tick: -Infinity };
  private recoveryTimer?: NodeJS.Timeout;
  private recovery?: Promise<void>;
  /** Whether the last recovery attempt found another live process holding this host id, so it is logged once. */
  private heldElsewhere = false;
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
    clearTimeout(this.watchdog);
    if (this.initialized && !this.stopping && !this.recoveryTimer) {
      this.ctx.log("coordinator", "This server lost its computer host lease; its computers were stopped and it will register again.");
      this.recoveryTimer = setInterval(() => {
        this.recovery ??= this.recover()
          .catch(() => this.ctx.log("coordinator", "Registering this server again as a computer host failed; it will retry."))
          .finally(() => { this.recovery = undefined; });
      }, sweepEveryMs).unref();
    }
    await Promise.all([...this.guests.values()].map(vm => vm.kill()));
  }
  /**
   * Registers this process again under a new session after it was fenced (its host record taken
   * over, or not renewed in time, as during a storage outage). The old session stays fenced: the
   * same transaction that claims the host record deletes its session key, so any write still made
   * under it fails. It waits until nothing started under the old session is still running, and
   * until the host record is free (its own old session, emptied, or silent for `hostTimeout`).
   */
  private async recover() {
    const { ctx } = this;
    if (!this.fenced || this.stopping) return;
    if (this.queues.size || this.booting.size || this.admissions.size || this.guests.size || this.updating.size || this.restarting.size
      || this.cycling || this.pulse) return;
    const prior = await ctx.docs.get<Host>(ws, this.hostKey);
    const old = this.session;
    if (prior && this.claiming && prior.data.session === this.claiming) {
      // The last attempt committed but its answer was lost: the old session key went with it.
      this.registered(prior.data, prior.version);
      return;
    }
    if (prior?.data.session && prior.data.session !== old && ctx.now() - prior.data.at < hostTimeout) {
      if (!this.heldElsewhere) ctx.log("coordinator", "Another coordinator is using this host id, so this server runs no computers.");
      this.heldElsewhere = true;
      return;
    }
    if (this.stopping) return;
    const session = newId("host", ctx.now());
    const host: Host = { session, at: ctx.now(), pid: process.pid, namespace: this.namespace };
    const claim: TransactOp[] = [
      { type: "put", sk: this.hostKey, data: host, condition: prior ? { version: prior.version } : "absent" },
      { type: "put", sk: sessionKey(session), data: {}, condition: "absent" },
      { type: "delete", sk: sessionKey(old) },
    ];
    if (prior?.data.session && prior.data.session !== old) claim.push({ type: "delete", sk: sessionKey(prior.data.session) });
    this.claiming = session;
    await ctx.docs.transact(ws, claim);
    this.registered(JSON.parse(JSON.stringify(host)) as Host, (prior?.version ?? 0) + 1);
  }
  /** Takes up the registration `recover()` claimed, and starts working again unless shutting down. */
  private registered(host: Host, version: number) {
    const { ctx } = this;
    this.session = host.session;
    this.claiming = undefined;
    this.host = { data: host, version };
    this.renewedAt = host.at;
    this.renewedTick = performance.now();
    this.heldElsewhere = false;
    this.armWatchdog(host.at);
    // Shutting down meanwhile: leave the new registration for `shutdown()` to empty.
    if (this.stopping) return;
    clearInterval(this.recoveryTimer);
    this.recoveryTimer = undefined;
    this.cancelBoots = new AbortController();
    this.fenced = false;
    this.closing = false;
    ctx.log("coordinator", "This server registered again as a computer host.");
    this.sweep();
  }
  // Writes on the version this process last wrote, so a takeover (or any other write) fails the
  // condition. Only then is the record read: a write of ours that landed but reported an error
  // leaves the session ours at a newer version, and anything else fences this process.
  private async renew() {
    const { ctx } = this;
    if (this.fenced) throw unavailable();
    let at = ctx.now();
    let stored: Doc<Host> | undefined;
    if (this.host) {
      try {
        stored = await ctx.docs.put(ws, this.hostKey, { ...this.host.data, at }, { condition: { version: this.host.version } });
      } catch (error) {
        if (!(error instanceof ConditionFailedError)) throw error;
      }
    }
    if (!stored) {
      const record = await ctx.docs.get<Host>(ws, this.hostKey);
      if (record?.data.session !== this.session) {
        await this.fence();
        throw unavailable();
      }
      at = ctx.now();
      stored = await ctx.docs.put(ws, this.hostKey, { ...record.data, at }, { condition: { version: record.version } });
    }
    this.host = { data: stored.data, version: stored.version };
    if (this.fenced) throw unavailable();
    this.armWatchdog(at);
  }
  /** Fences this process `hostTimeout` - 5 s after the host record it wrote at `at`, unless renewed. */
  private armWatchdog(at: number) {
    // Clamped: a wall clock stepped back while the write was under way must not lengthen the lease.
    const remainingMs = Math.min(hostTimeout - 5000, Math.max(1, at + hostTimeout - 5000 - this.ctx.now()));
    clearTimeout(this.watchdog);
    this.watchdog = setTimeout(() => {
      void this.fence().catch(() => this.ctx.log("coordinator", "Could not terminate an unowned guest."));
    }, remainingMs).unref();
    this.provider.renewHostLease?.(remainingMs);
  }
  private heartbeatHost() {
    if (!this.pulse) {
      this.pulseStarted = { at: this.ctx.now(), tick: performance.now() };
      this.pulse = this.renew().finally(() => { this.pulse = undefined; });
    }
    return this.pulse;
  }
  /**
   * Renews the host record when it is due, by either clock: the watchdogs run on real timers, so
   * a wall clock stepped back must not hold renewals off, and `ctx.now()` is what other processes
   * judge the record by. A due sweep may join a renewal already under way (a boot's) and dates its
   * schedule from when that one started; one that is not due waits for it without moving the schedule.
   */
  private dueHeartbeat() {
    const due = this.ctx.now() - this.renewedAt >= renewAfterMs || this.ctx.now() < this.renewedAt
      || performance.now() - this.renewedTick >= renewAfterMs;
    if (!due) return this.pulse;
    const pulse = this.heartbeatHost();
    const started = this.pulseStarted;
    return pulse.then(() => {
      this.renewedAt = started.at;
      this.renewedTick = started.tick;
    });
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
    await ctx.docs.transact(ws, claim);
    // A put raises the version by one. Should the store disagree, the first renewal's condition fails and it reads the record.
    this.host = { data: JSON.parse(JSON.stringify(host)) as Host, version: (prior?.version ?? 0) + 1 };
    this.renewedAt = host.at;
    this.renewedTick = performance.now();
    this.armWatchdog(host.at);
    try { await this.prepare(); }
    catch (error) {
      await this.abandon();
      throw error;
    }
    this.initialized = true;
    this.sweep();
  }
  /** Startup after the claim: recovers computers and clears what killed processes left behind. */
  private async prepare() {
    const { ctx } = this;
    await retryEvents(ctx);
    const records: ComputerDoc[] = [];
    for (const doc of await this.records()) records.push(await this.reconcile(doc));
    // Copies left by a process killed mid-copy would otherwise stay until their computer next boots here.
    const elsewhere = new Set(records.filter(d => d.data.hostId && d.data.hostId !== ctx.config.hostId).map(d => d.data.id));
    const root = join(ctx.config.dataDir, "computers");
    const folders = await readdir(root, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    for (const folder of folders) {
      if (folder.isDirectory() && /^[\w.:-]+$/.test(folder.name) && !elsewhere.has(folder.name)) await clearWorkingCopies(this.path(folder.name));
    }
    // Startup took so long that the lease ran out: another process may already have taken over.
    if (this.fenced) throw unavailable();
  }
  /** After a failed startup: nothing keeps running, and the claimed registration is given up if the store allows. */
  private async abandon() {
    this.stopping = true;
    this.closing = true;
    clearTimeout(this.watchdog);
    clearInterval(this.recoveryTimer);
    await deadline(this.unregister(), 5000, "Timed out unregistering the computer host.")
      .catch(() => this.ctx.log("coordinator", "Could not give up the computer host registration after a failed start."));
  }
  private async unregister() {
    await this.pulse?.catch(() => {});
    const marker = await this.ctx.docs.get<Host>(ws, this.hostKey);
    const session = [this.session, this.claiming].find(s => s && marker?.data.session === s);
    // Emptied rather than deleted, so its version only ever rises: a renewal conditioned on
    // a version a stalled process remembers can never match a later claim's record.
    if (marker && session) await this.ctx.docs.transact(ws, [
      { type: "put", sk: this.hostKey, data: { session: "", at: marker.data.at }, condition: { version: marker.version } },
      { type: "delete", sk: sessionKey(session) },
    ]);
  }
  private sweep() {
    const { ctx } = this;
    clearInterval(this.timer);
    this.timer = setInterval(() => {
      void this.dueHeartbeat()?.catch(() => ctx.log("coordinator", "Host heartbeat failed."));
      if (!this.closing && !this.cycling) {
        this.cycling = true;
        void this.tick().catch(() => ctx.log("coordinator", "Computer maintenance failed."))
          .finally(() => { this.cycling = false; });
      }
    }, sweepEveryMs).unref();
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
  private async reconcile(doc: ComputerDoc) {
    const { ctx } = this;
    const c = doc.data;
    if (["stopped", "failed"].includes(c.state) || this.guests.has(c.id)) return doc;
    const checks: TransactOp[] = [];
    if (c.hostId && c.hostId !== ctx.config.hostId) {
      const sk = "host#" + c.hostId;
      const owner = await ctx.docs.get<Host>(ws, sk);
      // A host that shut down cleanly empties its session and hosts nothing any more.
      if (owner?.data.session && ctx.now() - owner.data.at < hostTimeout) return doc;
      if (owner?.data.session) checks.push({ type: "delete", sk: sessionKey(owner.data.session) });
      checks.push(owner
        ? { type: "put", sk, data: { session: "", at: owner.data.at }, condition: { version: owner.version } }
        : { type: "check", sk, condition: "absent" });
    }
    try {
      return await transition(ctx, this.session, doc, { ...offline, state: "stopped" },
        [{ type: "stopped", detail: "Recovered an abandoned computer." }], checks);
    } catch (error) {
      if (!(error instanceof ConditionFailedError)) throw error;
      return this.required(c.id);
    }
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
          { type: "put", sk: recordsRevision, data: {}, condition: revision ? { version: revision.version } : "absent" },
          { type: "put", sk: keys.computer(id), data, condition: "absent" },
        ]);
        return this.required(id);
      } catch (error) {
        if (!(error instanceof ConditionFailedError) || attempt >= 9) throw error;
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
  private async restore(doc: ComputerDoc, disk: string) {
    await mkdir(dirname(disk), { recursive: true, mode: 0o700 });
    // Nothing else touches this computer's folder while it boots.
    await clearWorkingCopies(disk);
    if (!doc.data.lastSnapshot) return doc;
    if (await stat(disk, { throwIfNoEntry: false })) {
      // A previous host can receive the computer again with an older local image.
      const stamp = disk + ".etag";
      if (!await stat(stamp, { throwIfNoEntry: false })) {
        // A disk from before stamps existed is kept, unless the record says the snapshot holds the
        // whole disk: saved powered off, or restored from a backup, since this host last had it.
        if (!doc.data.snapshotCurrent) return doc;
      } else {
        const info = await this.ctx.objects.head(doc.data.lastSnapshot.key);
        if (!info || stampMatches(await readFile(stamp, "utf8"), doc.data.lastSnapshot.key, info.etag)) return doc;
      }
    }
    const { bytes } = doc.data.lastSnapshot;
    const saved = await this.ctx.objects.get(doc.data.lastSnapshot.key);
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
      const recorded = doc.data.lastSnapshot.storedSha256;
      const { sha256 } = await unpackImage(saved.body, tmp, {
        encoding: saved.metadata.encoding, imageBytes: bytes, onProgress: stall.touch, checksumOf: recorded ? "stored" : "image",
        signal: AbortSignal.any([this.cancelBoots.signal, stall.signal]),
      });
      const expected = recorded ?? saved.metadata.sha256;
      // Snapshots from before checksums were recorded have none; their size was checked above.
      if (expected === undefined) this.ctx.log("coordinator", "restoring a snapshot that has no checksum", { computerId: doc.data.id });
      else if (sha256 !== expected) throw new Error("The saved disk does not match its checksum, so it was not restored.");
      await rename(tmp, disk);
      await writeFile(disk + ".etag", stampOf(doc.data.lastSnapshot.key, saved.etag), { mode: 0o600 });
    } catch (error) {
      // An abort surfaces as the pipeline's own error; say which deadline it was.
      throw stall.signal.aborted ? stall.signal.reason : error;
    } finally {
      release?.();
      stall.stop();
      await rm(tmp, { force: true });
    }
    return this.save(doc, {}, "restored");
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
    if (this.closing && this.fenced && !this.stopping) {
      throw new CoordinatorError("not_running", this.heldElsewhere
        ? "Another server is using this server's host id, so it runs no computers until that one stops."
        : "This server lost its connection to storage and is registering again. Try again in a few seconds.");
    }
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
    try {
      doc = await this.save(doc, { ...offline, provider: this.provider.name, state: "booting", hostId: this.ctx.config.hostId,
        error: undefined, memoryMiB: bot.computer.memoryMiB, distro: bot.computer.distro,
        startedAt: this.ctx.now(), lastActivityAt: this.ctx.now() }, "booting");
    } catch (error) {
      if (!(error instanceof ConditionFailedError)) throw error;
      throw foreign((await this.required(id)).data);
    }
    let guest: Guest | undefined;
    try {
      const disk = this.path(id);
      doc = await this.restore(doc, disk);
      await this.heartbeatHost();
      const diskMiB = wantedDiskMiB(bot);
      // A Chromium upgrade copies the disk during boot; it must leave the floor and other copies' room free.
      guest = await this.provider.boot({ ...bot.computer, diskMiB }, disk, this.cancelBoots.signal,
        { keepFreeBytes: this.limits.minFreeMiB * MiB + this.reserved });
      if (this.closing) throw unavailable();
      this.booting.delete(id);
      this.guests.set(id, guest);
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
        ...(guest.disk?.change === "grown" || guest.disk?.upgraded ? { snapshotCurrent: false } : {}) }, "booted", [note, guest.disk?.warning].filter(Boolean).join(" ") || undefined);
    } catch (error) {
      await guest?.kill();
      this.guests.delete(id);
      const cause = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").trim().slice(0, 500);
      const message = cause ? `The computer failed to boot: ${cause}` : "The computer failed to boot.";
      this.ctx.log("coordinator", "computer failed to boot", { computerId: id, error: error instanceof Error ? (error.stack ?? error.message) : String(error) });
      await this.save(doc, { ...offline, state: "failed", error: message }, "failed");
      throw new CoordinatorError("boot_failed", message, { cause: error });
    }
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
  // Join overlapping requests before boot. All waiters see the same boot failure,
  // and the first leases are committed before the computer becomes evictable.
  private admit<T>(botId: string, finish: (doc: ComputerDoc, policy: CoordinatorPolicy) => Promise<T>) {
    const id = computerIdForBot(botId);
    return new Promise<T>((resolve, reject) => {
      const request = {
        apply: async (doc: ComputerDoc, policy: CoordinatorPolicy) => {
          try { resolve(await finish(doc, policy)); } catch (error) { reject(error); }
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
            // A fence meanwhile killed the guest: no lease or start is granted under that session.
            if (this.closing) throw unavailable();
            const doc = await this.required(id);
            this.local(doc);
            await waiter.apply(doc, policy);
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
    return this.admit(botId, async (doc, policy) => {
      if (!doc.data.leases.length && doc.data.state !== "idle") doc = await this.idle(doc, policy);
      return this.view(doc.data);
    });
  }
  async acquire(botId: string, options: { holder: string; ttlSeconds?: number }) {
    if (options.ttlSeconds !== undefined && (!Number.isFinite(options.ttlSeconds * 1000) || options.ttlSeconds <= 0)) {
      throw new Error("Lease duration must be positive.");
    }
    return this.admit(botId, async (doc, policy) => {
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
      return this.handle(doc.data.id, lease, ttl);
    });
  }
  private handle(id: string, lease: Lease, ttl: number): ComputerHandle {
    const leaseId = lease.id;
    // When this handle last set its lease to run out. Only the hosting process changes a running
    // computer's record, and whatever ends a lease early there (a stop, a takeover) ends the guest too.
    let expiresAt = lease.expiresAt;
    // A lease belongs to the session that granted it: once this process registers again, it is gone.
    const session = this.session;
    const leased = async () => {
      const doc = await this.required(id);
      const guest = this.guests.get(id);
      if (this.closing || this.session !== session || !guest || doc.data.hostId !== this.ctx.config.hostId ||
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
      heartbeat: () => this.serial(id, async () => {
        const { doc } = await leased();
        const until = this.ctx.now() + ttl;
        await this.save(doc, { leases: doc.data.leases.map(l => l.id === leaseId ? { ...l, expiresAt: until } : l) });
        expiresAt = until;
      }),
      // Fenced, the guest is gone and the computer is recovered rather than released: a release must
      // not write under the fenced session (its key may outlive an outage) or under a later one.
      release: () => this.serial(id, async () => {
        if (this.fenced || this.session !== session) return;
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
    const { info, bytes, storedSha256 } = await this.pack(disk, guest, this.ctx.objects, key, {});
    try {
      doc = await this.save(doc, { lastSnapshot: { key, bytes, storedSha256, storedBytes: info.size, at: this.ctx.now() }, snapshotCurrent: !guest }, "snapshot");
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
      if (this.guests.has(id) || this.booting.has(id)) return;
      const doc = await this.record(id);
      if (doc) {
        if (doc.data.state !== "stopped" && doc.data.state !== "failed") return;
        await this.ctx.docs.delete(doc.pk, doc.sk, { condition: { version: doc.version } });
        if (doc.data.lastSnapshot) await this.ctx.objects.delete(doc.data.lastSnapshot.key);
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
        // Nobody has leased the computer since: the copy holds its whole disk.
        restored = await this.save(doc, {
          lastSnapshot: { key, bytes: manifest.bytes, storedSha256: manifest.storedSha256, storedBytes: info.size, at: this.ctx.now() },
          snapshotCurrent: true, error: undefined,
        }, "restored", "Disk restored from a backup taken before an update.");
      } catch (error) {
        if (!(error instanceof ConditionFailedError)) throw error;
        await this.ctx.objects.delete(key).catch(() => this.ctx.log("coordinator", "could not remove an unrecorded backup copy", { computerId: id }));
        throw new CoordinatorError("leased", "The computer changed while its backup was being restored. Try again.");
      }
      if (previous && previous !== key) {
        await this.ctx.objects.delete(previous).catch(() => this.ctx.log("coordinator", "could not remove a replaced snapshot", { computerId: id }));
      }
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
    if (doc.data.state === "stopped" || doc.data.state === "failed") return computerView(doc.data);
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
      await this.save(doc, { ...offline, state: "failed", error: "The computer could not shut down cleanly." }, "failed");
      throw error;
    } finally { this.guests.delete(id); }
    // Nobody leased the computer since its disk was last saved powered off: that snapshot still holds it.
    if ((options.snapshot ?? policy.snapshotOnShutdown) && !(doc.data.snapshotCurrent && doc.data.lastSnapshot)) {
      try { doc = await this.upload(doc); }
      catch (cause) {
        // The local disk is kept and is used again by the next boot on this host.
        const error = "The computer powered off but its snapshot failed.";
        this.ctx.log("coordinator", "snapshot after poweroff failed", { computerId: id, error: cause instanceof Error ? cause.message : String(cause) });
        await this.save(doc, { ...offline, state: "failed", error }, "failed");
        throw new Error(error, { cause });
      }
    }
    return computerView((await this.save(doc, { ...offline, state: "stopped" }, "stopped")).data);
  }
  async tick() {
    if (this.closing) return;
    // Only a fence stops the sweep; a renewal that failed otherwise is logged by the timer and retried next sweep.
    await this.dueHeartbeat()?.catch((error: unknown) => { if (this.fenced) throw error; });
    if (this.closing) return;
    await retryEvents(this.ctx);
    // A computer being updated is left to its update, which can take minutes; the next pass sees it.
    const live = (await this.records()).filter(({ data }) => data.state !== "stopped" && data.state !== "failed" && !this.updating.has(data.id));
    // The policy is read only when there is a computer to apply it to.
    const policy = live.length ? await this.getPolicy() : undefined;
    const results = await Promise.allSettled(live.map(({ data: { id } }) => this.serial(id, async () => {
      if (!policy) return; // Only for the type: the list is empty without a policy.
      if (this.closing) return;
      let doc = await this.required(id);
      if (!this.guests.has(id)) { await this.reconcile(doc); return; }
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
    })));
    if (this.backupBucket && this.ctx.now() - this.lastBackupSweep >= backupSweepMs) {
      this.lastBackupSweep = this.ctx.now();
      void this.expireBackups(allBackupsPrefix)
        .catch(error => this.ctx.log("coordinator", "could not delete expired pre-update backups", { error: error instanceof Error ? error.message : String(error) }));
    }
    const failed = results.find(r => r.status === "rejected");
    if (failed) throw failed.reason;
  }
  shutdown() {
    this.closing = true;
    this.stopping = true;
    this.cancelBoots.abort();
    clearInterval(this.recoveryTimer);
    this.shutdownWork ??= (async () => {
      await deadline(this.recovery?.catch(() => {}) ?? Promise.resolve(), 5000, "Recovery did not finish.")
        .catch(() => this.ctx.log("coordinator", "Shutting down while a host registration was still under way."));
      const results = await Promise.allSettled([...new Set([...this.guests.keys(), ...this.booting, ...this.admissions.keys(), ...this.restarting])].map(async id => {
        const vm = this.guests.get(id);
        try { await deadline(this.serial(id, async () => {
          // A fenced process's guests are already being killed; their computers are recovered elsewhere.
          if (this.guests.has(id) && !this.fenced) await this.halt(id, { force: true });
        }), 40_000, "Computer shutdown timed out."); }
        finally { if (vm) await deadline(vm.kill(), 3000, "The computer process did not exit."); }
      }));
      clearInterval(this.timer);
      try { await deadline(this.unregister(), 5000, "Timed out unregistering the computer host."); }
      finally { clearTimeout(this.watchdog); }
      const failed = results.find(r => r.status === "rejected");
      if (failed) throw failed.reason;
    })();
    return this.shutdownWork;
  }
}
