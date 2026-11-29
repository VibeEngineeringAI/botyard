/**
 * A person's Library: file records and a usage total in the partition `library#<ownerId>`, bytes in
 * the object store, and an expiry index in `library#sweep`.
 *
 * Every change to the files a person holds goes through one single-partition transaction that writes
 * the file record and the usage total together, each under a condition, so server processes sharing
 * the store never lose an update and never let the total pass the quota.
 *
 * The expiry index is a set of hints, written before the thing it points at: before an upload starts
 * (so the object of an upload that dies half way is found and removed), before a delete (so an object
 * whose record is gone is removed even when deleting the object fails), and before a file is unpinned.
 * The sweep trusts the file record, never the index: an entry whose file is pinned or not yet due is
 * dropped, and one whose record is gone takes the object with it.
 *
 * An upload also writes a `pending#<fileId>` record in the owner's partition and an index entry due a day
 * later, both before its bytes arrive. Committing the file deletes the pending record in the same
 * transaction (on condition it is still there), so an upload that never committed is reaped after a day
 * rather than after the whole retention period. The sweep deletes the pending record first, also on
 * condition: an upload still running then can no longer commit, and nothing commits a file whose bytes
 * the sweep removed.
 */
import { createHash } from "node:crypto";
import {
  ConditionFailedError, keys, newId,
  type ComputerHandle, type FileDestination, type Library, type LibraryFile, type LibraryFileSource, type LibrarySendResult,
  type LibraryUsage, type PublicDestination, type Viewer,
} from "@botyard/core";
import { HttpError, notFound, type AppContext } from "../../context.ts";
import { queryAll, update } from "../../lib/http.ts";
import { sharedMediaType } from "../chat/computer-file.ts";
import type { ToolServerGuard } from "../marketplace/toolservers.ts";
import { mayUse, publicDestination, retentionMs, type LibraryLimits } from "./config.ts";
import { DEFAULT_HTTP_TIMEOUTS, sendToFolder, sendToHttp, type HttpTimeouts, type Outgoing } from "./destinations.ts";
import { checkFolder, checkName, folderSegments, nameFromPath } from "./names.ts";
import { DEFAULT_UPLOAD_LIMITS, DiskRoom, type UploadLimits } from "./uploads.ts";

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;
const FILE_ID = /^lib_[0-9a-hjkmnp-tv-z]{26}$/;
/** Entries for files that turned out not to be due are dropped only after this long, so one written just before a delete or an unpin is not lost. */
const STALE_ENTRY_MS = 60 * 60 * 1000;
const COMMIT_ATTEMPTS = 12;
/** How long an upload may take before the sweep treats it as abandoned and removes its bytes. */
export const ORPHAN_MS = 24 * 60 * 60 * 1000;
/** The record of an upload in progress, in the owner's partition. */
const pendingKey = keys.libraryPending;
/** Where the zero-padded time ends in an index key (`due#<15 digits>#…`). */
const DUE_TIME_END = "due#".length + 15;

interface Usage {
  bytes: number;
  files: number;
}

interface DueEntry {
  ownerId: string;
  fileId: string;
}

interface Pending {
  startedAt: number;
}

/** What `add` hands the function that writes a new file's bytes. */
interface WriteSlot {
  key: string;
  /** Bytes the file may take: the smaller of the largest file and what is left of the quota. */
  room: number;
  used: number;
}

export const formatBytes = (bytes: number) =>
  bytes >= GiB ? `${(bytes / GiB).toFixed(bytes >= 10 * GiB ? 0 : 1)} GiB` : bytes >= MiB ? `${(bytes / MiB).toFixed(bytes >= 10 * MiB ? 0 : 1)} MiB` : `${bytes} bytes`;

const pause = (attempt: number) => new Promise((resolve) => setTimeout(resolve, Math.min(200, 5 * 2 ** attempt) * Math.random()));

export class LibraryStore implements Library {
  private readonly ctx: AppContext;
  readonly limits: LibraryLimits;
  private readonly configured: FileDestination[];
  private readonly guard: () => ToolServerGuard;
  private readonly disk: DiskRoom;
  private readonly stallMs: number;
  private readonly httpTimeouts: HttpTimeouts;

  constructor(ctx: AppContext, limits: LibraryLimits, destinations: FileDestination[], guard: () => ToolServerGuard,
    uploads: { disk?: DiskRoom; limits?: UploadLimits; httpTimeouts?: HttpTimeouts } = {}) {
    this.ctx = ctx;
    this.limits = limits;
    this.configured = destinations;
    this.guard = guard;
    this.disk = uploads.disk ?? new DiskRoom(undefined, 0);
    this.stallMs = (uploads.limits ?? DEFAULT_UPLOAD_LIMITS).stallMs;
    this.httpTimeouts = uploads.httpTimeouts ?? DEFAULT_HTTP_TIMEOUTS;
  }

  private changed(ownerId: string, fileId: string) {
    this.ctx.events.publish({ type: "library.changed", ownerId, fileId });
  }

  private tooLarge() {
    return new HttpError(413, "too_large", `A file in the Library can be at most ${formatBytes(this.limits.maxFileBytes)}.`);
  }

  private full(used: number) {
    return new HttpError(507, "quota_exceeded",
      `There is not enough room in the Library: it holds ${formatBytes(used)} of ${formatBytes(this.limits.quotaBytes)}. Delete files that are no longer needed, then try again.`);
  }

  async usage(ownerId: string): Promise<LibraryUsage> {
    const usage = (await this.ctx.docs.get<Usage>(keys.library(ownerId), keys.libraryUsage))?.data ?? { bytes: 0, files: 0 };
    return { ...usage, quotaBytes: this.limits.quotaBytes, maxFileBytes: this.limits.maxFileBytes, retentionDays: this.limits.retentionDays };
  }

  async get(ownerId: string, fileId: string): Promise<LibraryFile | null> {
    if (!FILE_ID.test(fileId)) return null;
    return (await this.ctx.docs.get<LibraryFile>(keys.library(ownerId), keys.libraryFile(fileId)))?.data ?? null;
  }

  async required(ownerId: string, fileId: string): Promise<LibraryFile> {
    const file = await this.get(ownerId, fileId);
    if (!file) throw notFound("File");
    return file;
  }

  /** Newest first. With `q`, only names containing it (any case); a page may then hold more or fewer than `limit`. */
  async page(ownerId: string, options: { q?: string; limit?: number; cursor?: string } = {}): Promise<{ items: LibraryFile[]; cursor?: string }> {
    const limit = Math.min(Math.max(options.limit ?? 100, 1), 500);
    const q = options.q?.trim().toLowerCase();
    const items: LibraryFile[] = [];
    let cursor = options.cursor;
    do {
      const page = await this.ctx.docs.query<LibraryFile>(keys.library(ownerId), {
        prefix: keys.libraryFile(""), reverse: true, limit, ...(cursor ? { cursor } : {}),
      });
      items.push(...page.items.map((doc) => doc.data).filter((file) => !q || file.name.toLowerCase().includes(q)));
      cursor = page.cursor;
    } while (cursor && items.length < limit);
    return { items, ...(cursor ? { cursor } : {}) };
  }

  async list(ownerId: string, options: { q?: string; limit?: number } = {}): Promise<LibraryFile[]> {
    return (await this.page(ownerId, options)).items.slice(0, options.limit ?? 100);
  }

  async find(ownerId: string, ref: string): Promise<LibraryFile | null> {
    if (FILE_ID.test(ref)) return this.get(ownerId, ref);
    const named = (await queryAll<LibraryFile>(this.ctx.docs, keys.library(ownerId), { prefix: keys.libraryFile("") }))
      .map((doc) => doc.data).filter((file) => file.name === ref);
    return named.length === 1 ? named[0]! : null;
  }

  // --- Adding files ---------------------------------------------------------------

  /**
   * Adds a file whose bytes `write` puts under `key`, accepting at most `room` bytes. The file counts
   * against the quota only once its record is written, in the same transaction as the usage total; a
   * file that no longer fits by then (other uploads finished first) is refused and its bytes deleted.
   */
  private async add(
    ownerId: string,
    input: { name: string; contentType: string; source: LibraryFileSource },
    write: (slot: WriteSlot) => Promise<{ bytes: number; sha256: string }>,
  ): Promise<LibraryFile> {
    const { ctx } = this;
    const used = (await this.usage(ownerId)).bytes;
    const room = Math.min(this.limits.maxFileBytes, this.limits.quotaBytes - used);
    if (room <= 0) throw this.full(used);
    const now = ctx.now();
    const id = newId("lib", now);
    const key = keys.libraryObject(ownerId, id);
    const expiresAt = now + retentionMs(this.limits);
    const due = keys.libraryDue(expiresAt, ownerId, id);
    const orphan = keys.libraryDue(now + ORPHAN_MS, ownerId, id);
    await ctx.docs.put<DueEntry>(keys.librarySweep, due, { ownerId, fileId: id });
    await ctx.docs.put<DueEntry>(keys.librarySweep, orphan, { ownerId, fileId: id });
    await ctx.docs.put<Pending>(keys.library(ownerId), pendingKey(id), { startedAt: now }, { condition: "absent" });
    const discard = async () => {
      await ctx.docs.delete(keys.library(ownerId), pendingKey(id)).catch(() => {});
      // The index entries stay when the object cannot be deleted now: the sweep removes it later.
      if (await ctx.objects.delete(key).then(() => true, () => false)) {
        await ctx.docs.delete(keys.librarySweep, due).catch(() => {});
        if (orphan !== due) await ctx.docs.delete(keys.librarySweep, orphan).catch(() => {});
      }
    };
    let file: LibraryFile;
    try {
      const { bytes, sha256 } = await write({ key, room, used });
      file = { id, ownerId, name: input.name, contentType: input.contentType, bytes, sha256, source: input.source, pinned: false, expiresAt, createdAt: now, updatedAt: ctx.now() };
      await this.commitNew(file);
    } catch (error) {
      await discard();
      throw error;
    }
    // Only a hint now. With a retention of one day it is the file's own expiry entry, which stays.
    if (orphan !== due) await ctx.docs.delete(keys.librarySweep, orphan).catch(() => {});
    this.changed(ownerId, id);
    return file;
  }

  private async commitNew(file: LibraryFile): Promise<void> {
    const pk = keys.library(file.ownerId);
    for (let attempt = 0; attempt < COMMIT_ATTEMPTS; attempt++) {
      const usage = await this.ctx.docs.get<Usage>(pk, keys.libraryUsage);
      const current = usage?.data ?? { bytes: 0, files: 0 };
      if (current.bytes + file.bytes > this.limits.quotaBytes) throw this.full(current.bytes);
      try {
        await this.ctx.docs.transact(pk, [
          { type: "put", sk: keys.libraryUsage, data: { bytes: current.bytes + file.bytes, files: current.files + 1 }, condition: usage ? { version: usage.version } : "absent" },
          { type: "put", sk: keys.libraryFile(file.id), data: file, condition: "absent" },
          { type: "delete", sk: pendingKey(file.id), condition: "exists" },
        ]);
        return;
      } catch (error) {
        if (!(error instanceof ConditionFailedError)) throw error;
        if (!(await this.ctx.docs.get(pk, pendingKey(file.id)))) {
          throw new HttpError(408, "upload_abandoned", "The file took more than a day to arrive, so it was treated as abandoned and not kept. Try again.");
        }
        await pause(attempt);
      }
    }
    throw new HttpError(503, "busy", "The Library is busy with other changes. Try again.");
  }

  /**
   * Stores an upload's body, counting and hashing it on the way and stopping as soon as it passes a limit,
   * when it sends nothing for the stall time, or when the disk under the object store runs low.
   */
  upload(ownerId: string, input: { name: string; contentType: string; declaredBytes?: number }, body: ReadableStream<Uint8Array>, signal?: AbortSignal): Promise<LibraryFile> {
    return this.add(ownerId, { name: input.name, contentType: input.contentType, source: { type: "upload" } }, async ({ key, room, used }) => {
      const limitError = (bytes: number) => (bytes > this.limits.maxFileBytes ? this.tooLarge() : this.full(used));
      if (input.declaredBytes !== undefined && input.declaredBytes > room) {
        await body.cancel().catch(() => {});
        throw limitError(input.declaredBytes);
      }
      let held;
      try {
        held = await this.disk.hold(input.declaredBytes);
      } catch (error) {
        await body.cancel().catch(() => {});
        throw error;
      }
      const disk = held;
      const stall = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const touch = () => {
        clearTimeout(timer);
        timer = setTimeout(() => stall.abort(new Error("stalled")), this.stallMs);
      };
      touch();
      const stop = signal ? AbortSignal.any([signal, stall.signal]) : stall.signal;
      const hash = createHash("sha256");
      let bytes = 0;
      let stopped: HttpError | undefined;
      const counted = body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        async transform(chunk, controller) {
          touch();
          bytes += chunk.byteLength;
          if (bytes > room) {
            stopped = limitError(bytes);
            controller.error(stopped);
            return;
          }
          try {
            await disk.wrote(bytes);
          } catch (error) {
            stopped = error as HttpError;
            controller.error(stopped);
            return;
          }
          hash.update(chunk);
          controller.enqueue(chunk);
        },
      }), { signal: stop });
      try {
        await this.ctx.objects.put(key, counted, { contentType: input.contentType, ifAbsent: true, signal: stop });
      } catch (error) {
        if (stopped) throw stopped;
        if (stall.signal.aborted && !signal?.aborted) {
          throw new HttpError(408, "upload_stalled", `The upload sent nothing for ${Math.round(this.stallMs / 1000)} seconds, so it was cancelled. Try again.`);
        }
        if (signal?.aborted) throw new HttpError(400, "aborted", "The upload was cancelled.");
        throw error;
      } finally {
        clearTimeout(timer);
        disk.release();
      }
      if (stopped) throw stopped;
      return { bytes, sha256: hash.digest("hex") };
    });
  }

  saveFromComputer(computer: ComputerHandle, ownerId: string, input: { botId: string; path: string; name?: string; signal?: AbortSignal }): Promise<LibraryFile> {
    const name = input.name === undefined ? nameFromPath(input.path) : checkName(input.name);
    const contentType = sharedMediaType(name);
    return this.add(ownerId, { name, contentType, source: { type: "computer", botId: input.botId, path: input.path } }, async ({ key, room, used }) => {
      input.signal?.throwIfAborted();
      let info;
      try {
        info = await computer.storeFile(input.path, key, { maxBytes: room, contentType, ...(input.signal ? { signal: input.signal } : {}) });
      } catch (error) {
        // The computer's own sentence speaks of a limit for one shared file; say which limit it was.
        if ((error as { name?: string; reason?: string })?.name === "ExportError" && (error as { reason?: string }).reason === "too_large") {
          throw room < this.limits.maxFileBytes ? this.full(used) : this.tooLarge();
        }
        throw error;
      }
      input.signal?.throwIfAborted();
      return { bytes: info.size, sha256: info.metadata.sha256 ?? await this.hashObject(key) };
    });
  }

  private async hashObject(key: string): Promise<string> {
    const object = await this.ctx.objects.get(key);
    if (!object) throw new Error("The saved file is missing from storage.");
    const hash = createHash("sha256");
    for await (const chunk of object.body) hash.update(chunk);
    return hash.digest("hex");
  }

  async loadToComputer(computer: ComputerHandle, ownerId: string, fileId: string, path: string, signal?: AbortSignal): Promise<{ path: string; bytes: number }> {
    const file = await this.required(ownerId, fileId);
    if (!computer.loadFile) throw new Error("This computer cannot receive files from the Library.");
    const { bytes } = await computer.loadFile(keys.libraryObject(ownerId, file.id), path, { maxBytes: file.bytes, ...(signal ? { signal } : {}) });
    return { path, bytes };
  }

  // --- Changing and removing --------------------------------------------------------

  async patch(ownerId: string, fileId: string, patch: { name?: string | undefined; pinned?: boolean | undefined }): Promise<LibraryFile> {
    const { ctx } = this;
    if (patch.name !== undefined) checkName(patch.name);
    const before = await this.required(ownerId, fileId);
    const now = ctx.now();
    // Unpinning starts a fresh retention period, whose index entry goes in first.
    const expiresAt = patch.pinned === false ? now + retentionMs(this.limits) : undefined;
    if (expiresAt !== undefined) await ctx.docs.put<DueEntry>(keys.librarySweep, keys.libraryDue(expiresAt, ownerId, fileId), { ownerId, fileId });
    let previous: LibraryFile | undefined;
    const next = await update<LibraryFile>(ctx.docs, keys.library(ownerId), keys.libraryFile(fileId), (current) => {
      if (!current) return null;
      previous = current;
      const changed: LibraryFile = { ...current, updatedAt: now };
      if (patch.name !== undefined) changed.name = patch.name;
      if (patch.pinned === true) {
        changed.pinned = true;
        delete changed.expiresAt;
      } else if (expiresAt !== undefined) {
        changed.pinned = false;
        changed.expiresAt = expiresAt;
      }
      return changed;
    });
    if (!next || !previous) throw notFound("File");
    const old = previous.expiresAt ?? before.expiresAt;
    if (old !== undefined && old !== next.expiresAt) await ctx.docs.delete(keys.librarySweep, keys.libraryDue(old, ownerId, fileId)).catch(() => {});
    this.changed(ownerId, fileId);
    return next;
  }

  /** Deletes the file. `onlyIf` is checked against the record inside the retry loop (the sweep passes "still due"). */
  async remove(ownerId: string, fileId: string, onlyIf?: (file: LibraryFile) => boolean): Promise<boolean> {
    const { ctx } = this;
    const pk = keys.library(ownerId);
    if (!FILE_ID.test(fileId)) return false;
    const marker = keys.libraryDue(ctx.now(), ownerId, fileId);
    let markerWritten = false;
    let removed: LibraryFile | undefined;
    let gone = false;
    for (let attempt = 0; attempt < COMMIT_ATTEMPTS && !removed && !gone; attempt++) {
      const [fileDoc, usage] = await Promise.all([ctx.docs.get<LibraryFile>(pk, keys.libraryFile(fileId)), ctx.docs.get<Usage>(pk, keys.libraryUsage)]);
      if (!fileDoc || (onlyIf && !onlyIf(fileDoc.data))) {
        gone = true;
        break;
      }
      if (!markerWritten) {
        await ctx.docs.put<DueEntry>(keys.librarySweep, marker, { ownerId, fileId });
        markerWritten = true;
      }
      const file = fileDoc.data;
      try {
        await ctx.docs.transact(pk, [
          { type: "delete", sk: keys.libraryFile(fileId), condition: { version: fileDoc.version } },
          ...(usage ? [{
            type: "put" as const, sk: keys.libraryUsage,
            data: { bytes: Math.max(0, usage.data.bytes - file.bytes), files: Math.max(0, usage.data.files - 1) }, condition: { version: usage.version },
          }] : []),
        ]);
        removed = file;
      } catch (error) {
        if (!(error instanceof ConditionFailedError)) throw error;
        await pause(attempt);
      }
    }
    if (!removed) {
      // Gone meanwhile (whoever deleted it has a marker of their own), or no longer what `onlyIf` wants.
      if (markerWritten) await ctx.docs.delete(keys.librarySweep, marker).catch(() => {});
      if (gone) return false;
      throw new HttpError(503, "busy", "The Library is busy with other changes. Try again.");
    }
    if (removed.expiresAt !== undefined) await ctx.docs.delete(keys.librarySweep, keys.libraryDue(removed.expiresAt, ownerId, fileId)).catch(() => {});
    try {
      await ctx.objects.delete(keys.libraryObject(ownerId, fileId));
      await ctx.docs.delete(keys.librarySweep, marker);
    } catch (error) {
      // The file is gone from the Library either way; the marker brings the sweep back for its bytes.
      ctx.log("library", "A deleted file's bytes could not be removed yet; the sweep will retry.", { ownerId, fileId, error: String(error) });
    }
    this.changed(ownerId, fileId);
    return true;
  }

  /**
   * Deletes files whose time is up, and objects whose record is gone. Returns how many files and
   * leftover objects it removed. Safe to run in several processes at once. An entry that cannot be
   * handled now is logged and left for the next sweep; the others still are.
   */
  async sweep(maxEntries = 1000): Promise<number> {
    const { ctx } = this;
    const now = ctx.now();
    let removed = 0;
    let seen = 0;
    let cursor: string | undefined;
    do {
      const page = await ctx.docs.query<DueEntry>(keys.librarySweep, {
        // Every entry due at or before now: `to` is exclusive and the time is the entry's first part.
        prefix: "due#", to: keys.libraryDue(now + 1, "", "").slice(0, DUE_TIME_END), limit: 100, ...(cursor ? { cursor } : {}),
      });
      for (const entry of page.items) {
        seen++;
        try {
          if (await this.sweepEntry(entry.sk, entry.data, now)) removed++;
        } catch (error) {
          ctx.log("library", "A Library file could not be expired; the next sweep tries again.", { ownerId: entry.data.ownerId, fileId: entry.data.fileId, error: String(error) });
        }
      }
      cursor = page.cursor;
    } while (cursor && seen < maxEntries);
    return removed;
  }

  /** Handles one index entry; true when it removed a file or leftover bytes. */
  private async sweepEntry(sk: string, { ownerId, fileId }: DueEntry, now: number): Promise<boolean> {
    const { ctx } = this;
    const pk = keys.library(ownerId);
    const entryAt = Number(sk.slice("due#".length, DUE_TIME_END));
    // The pending record is read before the file: a commit writes the one and deletes the other together,
    // so when neither is there the file is gone for good (deleted, or an upload that never finished).
    const pending = await ctx.docs.get<Pending>(pk, pendingKey(fileId));
    const file = pending ? null : await this.get(ownerId, fileId);
    if (!file) {
      if (pending) {
        if (now < pending.data.startedAt + ORPHAN_MS) return false;
        // Abandoned. Once its pending record is gone the upload, should it still be running, cannot commit.
        try {
          await ctx.docs.delete(pk, pendingKey(fileId), { condition: { version: pending.version } });
        } catch (error) {
          if (error instanceof ConditionFailedError) return false;
          throw error;
        }
      }
      await ctx.objects.delete(keys.libraryObject(ownerId, fileId));
      await ctx.docs.delete(keys.librarySweep, sk);
      return true;
    }
    const due = (f: LibraryFile) => !f.pinned && f.expiresAt !== undefined && f.expiresAt <= now;
    if (due(file)) {
      const gone = await this.remove(ownerId, fileId, due);
      await ctx.docs.delete(keys.librarySweep, sk);
      return gone;
    }
    if (entryAt < now - STALE_ENTRY_MS) await ctx.docs.delete(keys.librarySweep, sk);
    return false;
  }

  // --- Destinations -----------------------------------------------------------------

  destinations(viewer: Viewer): PublicDestination[] {
    return this.configured.filter((d) => mayUse(viewer, d)).map(publicDestination);
  }

  /** The destination `id` as `viewer` may use it: 404 when there is none, 403 when it is not theirs to use. */
  destination(viewer: Viewer, id: string): FileDestination {
    const destination = this.configured.find((d) => d.id === id);
    if (!destination) throw new HttpError(404, "not_found", `There is no destination called "${id}".`);
    if (!mayUse(viewer, destination)) throw new HttpError(403, "forbidden", `Only an admin can send files to ${destination.name}.`);
    return destination;
  }

  /** Checks a send without making it, and says where the file would go. */
  async plan(viewer: Viewer, fileId: string, input: { destination: string; folder?: string | undefined; name?: string | undefined }) {
    const destination = this.destination(viewer, input.destination);
    const file = await this.required(viewer.userId, fileId);
    if (file.bytes > destination.maxFileMiB * MiB) {
      throw new HttpError(413, "too_large", `${destination.name} takes files of at most ${formatBytes(destination.maxFileMiB * MiB)}.`);
    }
    const name = checkName(input.name ?? file.name);
    const segments = folderSegments(input.folder);
    checkFolder(destination, segments);
    return { destination, file, name, segments, path: [...segments, name].join("/") };
  }

  async send(viewer: Viewer, fileId: string, input: { destination: string; folder?: string; name?: string; signal?: AbortSignal }): Promise<LibrarySendResult> {
    const { destination, file, name, segments, path } = await this.plan(viewer, fileId, input);
    const object = await this.ctx.objects.get(keys.libraryObject(file.ownerId, file.id));
    if (!object) throw new HttpError(404, "not_found", "The file's contents are missing from storage.");
    if (object.size !== file.bytes) {
      await object.body.cancel().catch(() => {});
      throw new HttpError(500, "damaged", "The stored file is not the size its record says, so it was not sent.");
    }
    const outgoing: Outgoing = { body: object.body, bytes: file.bytes, sha256: file.sha256, contentType: file.contentType };
    try {
      if (destination.kind === "folder") await sendToFolder(destination, segments, name, outgoing, input.signal, (message, extra) => this.ctx.log("library", message, extra));
      else await sendToHttp(this.ctx, this.guard(), destination, segments, name, outgoing, input.signal, this.httpTimeouts);
    } finally {
      // Unread when the send stopped before the copy; cancelling a finished stream does nothing.
      await object.body.cancel().catch(() => {});
    }
    this.ctx.log("library", "A file was sent to a destination.", { ownerId: file.ownerId, fileId: file.id, destination: destination.id, bytes: file.bytes });
    return { destination: destination.id, destinationName: destination.name, path, bytes: file.bytes, ...(destination.afterSend ? { next: destination.afterSend } : {}) };
  }
}
