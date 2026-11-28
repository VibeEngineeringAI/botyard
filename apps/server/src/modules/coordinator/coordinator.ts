import { mkdir, readdir, readFile, readlink, rename, rm, stat, statfs, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  ConditionFailedError, CoordinatorError, CoordinatorPolicy, DEFAULT_COMPUTER_DISK_MIB, computerIdForBot, keys, newId,
  type Bot, type Computer, type ComputerCoordinator, type ComputerEvent, type ComputerHandle,
  type Doc, type Lease, type TransactOp,
} from "@botyard/core";
import type { AppContext } from "../../context.ts";
import { queryAll, update } from "../../lib/http.ts";
import { retryEvents, sessionKey, transition } from "./records.ts";
import { MiB } from "./disk.ts";
import { deadline, type ComputerProvider, type Guest } from "./provider.ts";
import { imageChecksum, packImage, snapshotEncoding, stallTimer, transferStallMs, unpackImage } from "./snapshot.ts";

type ComputerDoc = Doc<Computer>;
type Admission = (doc: ComputerDoc, policy: CoordinatorPolicy) => Promise<void>;
type StopOptions = Parameters<ComputerCoordinator["stop"]>[1];
const ws = keys.workspace;
const hostTimeout = 30_000;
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
  };
}

/** The disk size a bot asks for. Bots saved before the setting existed get the default. */
export function wantedDiskMiB(bot: Bot) { return bot.computer.diskMiB ?? DEFAULT_COMPUTER_DISK_MIB; }
const offline = { hostId: undefined, startedAt: undefined, idleSince: undefined, shutdownAt: undefined, leases: [] };
const unavailable = () => new CoordinatorError("not_running", "The computer is not running on this server.");
const foreign = (c: Computer) => new CoordinatorError("not_running", `The computer is hosted elsewhere (${c.hostId}).`);
interface Host { session: string; at: number; pid?: number; namespace?: string }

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
  private readonly admissions = new Map<string, { apply: Admission; reject(error: unknown): void }[]>();
  private closing = false;
  private timer?: NodeJS.Timeout;
  private watchdog?: NodeJS.Timeout;
  private fenced = false;
  private cycling = false;
  private pulse?: Promise<void>;
  private shutdownWork?: Promise<void>;
  constructor(ctx: AppContext, provider: ComputerProvider, limits: CoordinatorLimits = coordinatorLimits(ctx.config.env)) {
    this.ctx = ctx;
    this.provider = provider;
    this.limits = limits;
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
    await Promise.all([...this.guests.values()].map(vm => vm.kill()));
  }
  private async renew() {
    const { ctx } = this;
    const record = await ctx.docs.get<Host>(ws, this.hostKey);
    if (record?.data.session !== this.session) {
      await this.fence();
      throw unavailable();
    }
    const at = ctx.now();
    await ctx.docs.put(ws, this.hostKey, { ...record.data, at }, { condition: { version: record.version } });
    if (this.fenced) throw unavailable();
    const remainingMs = Math.max(1, at + hostTimeout - 5000 - ctx.now());
    clearTimeout(this.watchdog);
    this.watchdog = setTimeout(() => {
      void this.fence().catch(() => ctx.log("coordinator", "Could not terminate an unowned guest."));
    }, remainingMs).unref();
    this.provider.renewHostLease?.(remainingMs);
  }
  private heartbeatHost() {
    this.pulse ??= this.renew().finally(() => { this.pulse = undefined; });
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
    const claim: TransactOp[] = [
      { type: "put", sk: this.hostKey, data: { session: this.session, at: ctx.now(), pid: process.pid, namespace: this.namespace }, condition: prior ? { version: prior.version } : "absent" },
      { type: "put", sk: sessionKey(this.session), data: {}, condition: "absent" },
    ];
    if (prior?.data.session) claim.push({ type: "delete", sk: sessionKey(prior.data.session) });
    await ctx.docs.transact(ws, claim);
    await retryEvents(ctx);
    for (const doc of await this.records()) await this.reconcile(doc);
    this.timer = setInterval(() => {
      void this.heartbeatHost().catch(() => ctx.log("coordinator", "Host heartbeat failed."));
      if (!this.closing && !this.cycling) {
        this.cycling = true;
        void this.tick().catch(() => ctx.log("coordinator", "Computer maintenance failed."))
          .finally(() => { this.cycling = false; });
      }
    }, 5000).unref();
  }
  private records() { return queryAll<Computer>(this.ctx.docs, ws, { prefix: "computer#" }); }
  private record(id: string) { return this.ctx.docs.get<Computer>(ws, keys.computer(id)); }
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
  async list() { return (await this.records()).map(d => d.data); }
  async get(id: string) { return (await this.record(id))?.data ?? null; }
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
    const result: ComputerEvent[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.ctx.docs.query<ComputerEvent>(keys.computerEvents, { reverse: true, cursor, limit: Math.min(1000, limit) });
      for (const { data } of page.items) {
        if (!computerId || data.computerId === computerId) result.push(data);
        if (result.length >= limit) return result;
      }
      cursor = page.cursor;
    } while (cursor);
    return result;
  }
  private save(doc: ComputerDoc, patch: Partial<Computer>, type?: ComputerEvent["type"], detail?: string) {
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
      if (owner && ctx.now() - owner.data.at < hostTimeout) return doc;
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
    const occupied = () => this.guests.size + this.booting.size;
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
  // Only a floor: a guest that is already running can still write its disk full. See docs/RUNNING.md.
  private async requireFreeSpace() {
    if (this.provider.name !== "unkernel" || !this.limits.minFreeMiB) return;
    await mkdir(this.ctx.config.dataDir, { recursive: true });
    const volume = await statfs(this.ctx.config.dataDir);
    const free = Math.floor(volume.bavail * volume.bsize / MiB);
    if (free < this.limits.minFreeMiB) {
      throw new CoordinatorError("capacity",
        `The server has ${free} MiB of disk space left and starts no computer below ${this.limits.minFreeMiB} MiB. An admin needs to free space or enlarge the data volume.`);
    }
  }
  private async restore(doc: ComputerDoc, disk: string) {
    await mkdir(dirname(disk), { recursive: true, mode: 0o700 });
    // A process killed during a snapshot, a restore or a disk resize leaves its working
    // copy behind. Nothing else touches this computer's folder while it boots.
    const prefix = basename(disk) + ".";
    for (const name of await readdir(dirname(disk))) {
      if (name.startsWith(prefix) && name !== prefix + "etag") await rm(join(dirname(disk), name), { force: true });
    }
    if (!doc.data.lastSnapshot) return doc;
    if (await stat(disk, { throwIfNoEntry: false })) {
      // A previous host can receive the computer again with an older local image.
      const stamp = disk + ".etag";
      if (!await stat(stamp, { throwIfNoEntry: false })) return doc;
      const info = await this.ctx.objects.head(doc.data.lastSnapshot.key);
      if (!info || await readFile(stamp, "utf8") === info.etag) return doc;
    }
    const { bytes } = doc.data.lastSnapshot;
    const saved = await this.ctx.objects.get(doc.data.lastSnapshot.key);
    if (!saved) throw new Error("The saved disk was not found.");
    const tmp = disk + "." + this.session;
    const stall = stallTimer(transferStallMs, "Restoring the saved disk timed out.");
    try {
      const limit = this.limits.maxDiskMiB * MiB;
      // A compressed image is never much larger than the image; a megabyte covers the framing.
      if (bytes > limit || saved.size > limit + MiB) {
        await saved.body.cancel();
        throw new Error(`The saved disk is larger than the ${this.limits.maxDiskMiB} MiB this server allows, so it was not restored.`);
      }
      const { sha256 } = await unpackImage(saved.body, tmp, {
        encoding: saved.metadata.encoding, imageBytes: bytes, onProgress: stall.touch,
        signal: AbortSignal.any([this.cancelBoots.signal, stall.signal]),
      });
      const expected = saved.metadata.sha256;
      // Snapshots from before checksums were recorded have none; their size was checked above.
      if (expected === undefined) this.ctx.log("coordinator", "restoring a snapshot that has no checksum", { computerId: doc.data.id });
      else if (sha256 !== expected) throw new Error("The saved disk does not match its checksum, so it was not restored.");
      await rename(tmp, disk);
      await writeFile(disk + ".etag", saved.etag, { mode: 0o600 });
    } catch (error) {
      // An abort surfaces as the pipeline's own error; say which deadline it was.
      throw stall.signal.aborted ? stall.signal.reason : error;
    } finally {
      stall.stop();
      await rm(tmp, { force: true });
    }
    return this.save(doc, {}, "restored");
  }
  private async running(botId: string, policy: CoordinatorPolicy) {
    if (this.closing) throw unavailable();
    const bot = await this.bot(botId);
    if (bot.archived) throw new CoordinatorError("disabled", `${bot.name} is archived, so its computer stays off. Restore the bot to use it.`);
    if (!bot.computer.enabled) throw new CoordinatorError("disabled", "This bot's computer is disabled.");
    if (bot.computer.memoryMiB > this.limits.maxMemoryMiB) {
      throw new CoordinatorError("boot_failed",
        `This bot's computer asks for ${bot.computer.memoryMiB} MiB of memory, but this server allows at most ${this.limits.maxMemoryMiB} MiB. Lower the bot's computer memory.`);
    }
    if (wantedDiskMiB(bot) > this.limits.maxDiskMiB) {
      throw new CoordinatorError("boot_failed",
        `This bot's computer asks for a ${wantedDiskMiB(bot)} MiB disk, but this server allows at most ${this.limits.maxDiskMiB} MiB. Lower the bot's disk size, or ask an admin to raise the limit.`);
    }
    const doc = await this.reconcile(await this.seed(bot));
    const id = doc.data.id;
    if (doc.data.hostId && doc.data.hostId !== this.ctx.config.hostId) throw foreign(doc.data);
    if (this.guests.has(id)) {
      this.local(doc);
      return this.expire(doc, policy);
    }
    await this.requireFreeSpace();
    await this.serial(this.capacityLock, async () => {
      await this.room(policy);
      this.booting.add(id);
    });
    try { return await this.boot(doc, bot); }
    finally { this.booting.delete(id); }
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
      guest = await this.provider.boot({ ...bot.computer, diskMiB }, disk, this.cancelBoots.signal);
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
      return await this.save(doc, { state: "ready", diskMiB: booted, lastActivityAt: this.ctx.now() }, "booted", [note, guest.disk?.warning].filter(Boolean).join(" ") || undefined);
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
  private async idleFields(doc: ComputerDoc, policy: CoordinatorPolicy, since: number) {
    const bot = await this.ctx.docs.get<Bot>(ws, keys.bot(doc.data.botId));
    const timeout = bot?.data.computer.idleShutdownSeconds ?? policy.idleTimeoutSeconds;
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
  start(botId: string) {
    return this.admit(botId, async (doc, policy) => {
      if (!doc.data.leases.length) doc = await this.idle(doc, policy);
      return doc.data;
    });
  }
  async acquire(botId: string, options: { holder: string; ttlSeconds?: number }) {
    if (options.ttlSeconds !== undefined && (!Number.isFinite(options.ttlSeconds * 1000) || options.ttlSeconds <= 0)) {
      throw new Error("Lease duration must be positive.");
    }
    return this.admit(botId, async (doc, policy) => {
      // A holder may ask for less than the policy's lease, never more: longer work renews with heartbeats.
      const ttl = Math.min(options.ttlSeconds ?? policy.leaseTtlSeconds, policy.leaseTtlSeconds) * 1000;
      const at = this.ctx.now();
      const lease: Lease = { id: newId("lease", at), holder: options.holder, acquiredAt: at, expiresAt: at + ttl };
      await this.save(doc, { state: "busy", leases: [...doc.data.leases, lease], idleSince: undefined, shutdownAt: undefined, lastActivityAt: at }, "leased");
      return this.handle(doc.data.id, lease.id, ttl);
    });
  }
  private handle(id: string, leaseId: string, ttl: number): ComputerHandle {
    const leased = async () => {
      const doc = await this.required(id);
      const guest = this.guests.get(id);
      if (this.closing || !guest || doc.data.hostId !== this.ctx.config.hostId ||
        !doc.data.leases.some(l => l.id === leaseId && l.expiresAt > this.ctx.now())) throw unavailable();
      return { doc, guest };
    };
    const activity = async <T>(fn: (vm: Guest) => Promise<T>) => {
      const guest = await this.serial(id, async () => {
        const { doc, guest } = await leased();
        await this.save(doc, { lastActivityAt: this.ctx.now() });
        return guest;
      });
      const result = await fn(guest);
      await this.serial(id, async () => {
        if (this.guests.get(id) !== guest) throw unavailable();
        const doc = await this.required(id);
        if (doc.data.hostId !== this.ctx.config.hostId) throw unavailable();
        if (doc.data.state === "idle") await this.idle(doc, await this.getPolicy());
        else await this.save(doc, { lastActivityAt: this.ctx.now() });
      });
      return result;
    };
    return {
      computerId: id, leaseId,
      exec: (command, options = {}) => activity(vm => vm.exec(command, { ...options, timeoutMs: Math.min(options.timeoutMs ?? 60_000, maxExecMs) })),
      readFile: path => activity(vm => vm.readFile(path)),
      writeFile: (path, content) => activity(vm => vm.writeFile(path, content)),
      heartbeat: () => this.serial(id, async () => {
        const { doc } = await leased();
        await this.save(doc, { leases: doc.data.leases.map(l => l.id === leaseId ? { ...l, expiresAt: this.ctx.now() + ttl } : l) });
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
   * image copied while host block writes are paused (crash-consistent). Without one (the
   * guest powered off), the local image is a cleanly unmounted file system.
   * The image is read twice: once for its checksum, which the store wants up
   * front, and once compressed straight into the upload, so a snapshot writes
   * nothing to the host but the stored object.
   */
  private async upload(doc: ComputerDoc, guest?: Guest) {
    const disk = this.path(doc.data.id);
    const copy = disk + "." + newId("snap", this.ctx.now());
    const key = `computers/${doc.data.id}/disk.img`;
    try {
      if (guest) await guest.sync(copy);
      const image = guest ? copy : disk;
      const { bytes, sha256 } = await imageChecksum(image);
      const packed = packImage(image);
      const stall = stallTimer(transferStallMs, "Disk upload timed out.");
      try {
        const body = packed.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, out) { stall.touch(); out.enqueue(chunk); },
        }));
        const info = await Promise.race([
          this.ctx.objects.put(key, body, { metadata: { sha256, encoding: snapshotEncoding } }), stall.expired,
        ]);
        await writeFile(disk + ".etag", info.etag, { mode: 0o600 });
        return await this.save(doc, { lastSnapshot: { key, bytes, storedBytes: info.size, at: this.ctx.now() } }, "snapshot");
      } finally {
        stall.stop();
        packed.destroy();
      }
    } finally { await rm(copy, { force: true }); }
  }
  snapshot(id: string) {
    return this.serial(id, async () => {
      const doc = await this.required(id);
      const guest = this.local(doc);
      return (await this.upload(doc, guest)).data;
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
      await rm(this.folder(id), { recursive: true, force: true });
    });
  }
  stop(id: string, options?: StopOptions) { return this.serial(id, () => this.halt(id, options)); }
  private async halt(id: string, options: StopOptions = {}) {
    let doc = await this.required(id);
    if (doc.data.state === "stopped" || doc.data.state === "failed") return doc.data;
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
    if (options.snapshot ?? policy.snapshotOnShutdown) {
      try { doc = await this.upload(doc); }
      catch (cause) {
        // The local disk is kept and is used again by the next boot on this host.
        const error = "The computer powered off but its snapshot failed.";
        this.ctx.log("coordinator", "snapshot after poweroff failed", { computerId: id, error: cause instanceof Error ? cause.message : String(cause) });
        await this.save(doc, { ...offline, state: "failed", error }, "failed");
        throw new Error(error, { cause });
      }
    }
    return (await this.save(doc, { ...offline, state: "stopped" }, "stopped")).data;
  }
  async tick() {
    if (this.closing) return;
    await this.heartbeatHost();
    await retryEvents(this.ctx);
    const policy = await this.getPolicy();
    const results = await Promise.allSettled((await this.records()).filter(({ data }) =>
      data.state !== "stopped" && data.state !== "failed"
    ).map(({ data: { id } }) => this.serial(id, async () => {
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
      if ((await this.ctx.docs.get<Bot>(ws, keys.bot(doc.data.botId)))?.data.archived) {
        await this.halt(id, { force: true, snapshot: true, reason: "bot-archived" });
        return;
      }
      if (doc.data.leases.length) return;
      const now = this.ctx.now();
      const schedule = await this.idleFields(doc, policy, doc.data.idleSince ?? now);
      if (doc.data.state !== "idle" || doc.data.shutdownAt !== schedule.shutdownAt) {
        doc = await this.save(doc, schedule, doc.data.state === "idle" ? undefined : "idle");
      }
      if (now >= doc.data.shutdownAt! || (policy.maxLifetimeSeconds && now >= doc.data.startedAt! + policy.maxLifetimeSeconds * 1000)) {
        await this.halt(id);
      }
    })));
    const failed = results.find(r => r.status === "rejected");
    if (failed) throw failed.reason;
  }
  shutdown() {
    this.closing = true;
    this.cancelBoots.abort();
    this.shutdownWork ??= (async () => {
      const results = await Promise.allSettled([...new Set([...this.guests.keys(), ...this.booting, ...this.admissions.keys()])].map(async id => {
        const vm = this.guests.get(id);
        try { await deadline(this.serial(id, async () => {
          if (this.guests.has(id)) await this.halt(id, { force: true });
        }), 40_000, "Computer shutdown timed out."); }
        finally { if (vm) await deadline(vm.kill(), 3000, "The computer process did not exit."); }
      }));
      clearInterval(this.timer);
      const unregister = async () => {
        await this.pulse;
        const marker = await this.ctx.docs.get<Host>(ws, this.hostKey);
        if (marker?.data.session === this.session) await this.ctx.docs.transact(ws, [
          { type: "delete", sk: this.hostKey, condition: { version: marker.version } },
          { type: "delete", sk: sessionKey(this.session) },
        ]);
      };
      try { await deadline(unregister(), 5000, "Timed out unregistering the computer host."); }
      finally { clearTimeout(this.watchdog); }
      const failed = results.find(r => r.status === "rejected");
      if (failed) throw failed.reason;
    })();
    return this.shutdownWork;
  }
}
