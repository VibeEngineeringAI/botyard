/**
 * What keeps uploads from wearing the server down: how many may run at once, per person and in this
 * process, how long one may stay silent, and how much disk the local object store must keep free.
 */
import { HttpError } from "../../context.ts";

const MiB = 1024 * 1024;

export interface UploadLimits {
  /** Uploads one person may run at once in this process. */
  perPerson: number;
  /** Uploads this process runs at once. */
  perProcess: number;
  /** An upload that sends nothing for this long is cancelled. */
  stallMs: number;
}

export const DEFAULT_UPLOAD_LIMITS: UploadLimits = { perPerson: 4, perProcess: 32, stallMs: 60_000 };

/** Counts running uploads and refuses one more past either limit. */
export class UploadSlots {
  private readonly limits: UploadLimits;
  private readonly running = new Map<string, number>();
  private total = 0;

  constructor(limits: UploadLimits) {
    this.limits = limits;
  }

  /** Takes a slot for `ownerId`; call the result once the upload has ended. */
  take(ownerId: string): () => void {
    const mine = this.running.get(ownerId) ?? 0;
    if (mine >= this.limits.perPerson) {
      throw new HttpError(429, "too_many_uploads", `You can upload at most ${this.limits.perPerson} files at once. Wait for one to finish, then try again.`);
    }
    if (this.total >= this.limits.perProcess) {
      throw new HttpError(503, "busy", "The server is taking too many uploads right now. Try again in a minute.");
    }
    this.running.set(ownerId, mine + 1);
    this.total++;
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      this.total--;
      const left = (this.running.get(ownerId) ?? 1) - 1;
      if (left > 0) this.running.set(ownerId, left);
      else this.running.delete(ownerId);
    };
  }
}

/** Disk space held for one upload. */
export interface DiskHold {
  /** Records how much has arrived; for an upload of unknown size, checks the volume again every so often. */
  wrote(bytes: number): Promise<void>;
  release(): void;
}

/** How often an upload of unknown size looks at the volume again. */
const RECHECK_BYTES = 64 * MiB;

/**
 * Keeps the volume the local object store writes to above its floor (BOTYARD_COMPUTER_MIN_FREE_MIB, the
 * one computers keep too). An upload of known size holds that much before it starts, and uploads running
 * at once count against each other; one of unknown size is checked as it arrives. Without `free` (object
 * stores that do not use this server's disk) nothing is held.
 */
export class DiskRoom {
  private readonly free: (() => Promise<number>) | undefined;
  private readonly floorBytes: number;
  private readonly holds = new Set<{ bytes: number; written: number }>();

  constructor(free: (() => Promise<number>) | undefined, floorBytes: number) {
    this.free = free;
    this.floorBytes = floorBytes;
  }

  /** Bytes held for uploads that have not arrived yet. */
  private outstanding(): number {
    let sum = 0;
    for (const hold of this.holds) sum += Math.max(0, hold.bytes - hold.written);
    return sum;
  }

  private async check(needed: number): Promise<void> {
    const left = (await this.free!()) - this.outstanding();
    if (left - needed >= this.floorBytes) return;
    const mib = (n: number) => Math.max(0, Math.floor(n / MiB));
    throw new HttpError(507, "server_full",
      `The server is running out of disk space (${mib(left)} MiB left, and it keeps ${mib(this.floorBytes)} MiB free), so it cannot take this file. An admin needs to free space.`);
  }

  async hold(bytes: number | undefined): Promise<DiskHold> {
    if (!this.free) return { wrote: async () => {}, release: () => {} };
    await this.check(bytes ?? 0);
    const hold = { bytes: bytes ?? 0, written: 0 };
    this.holds.add(hold);
    let checkedAt = 0;
    return {
      wrote: async (written) => {
        hold.written = written;
        if (bytes !== undefined || written - checkedAt < RECHECK_BYTES) return;
        checkedAt = written;
        // What has arrived is on the volume already, and this hold has nothing outstanding.
        await this.check(0);
      },
      release: () => {
        this.holds.delete(hold);
      },
    };
  }
}
