/**
 * Copies every object from the local-disk object store (BOTYARD_OBJECTS=fs) to another
 * ObjectStore (S3 by default) and then re-points the computers' local disk stamps, so the
 * next boot neither restores an old snapshot over a newer local disk nor re-downloads a
 * snapshot the disk already holds.
 *
 * Two traps this avoids:
 *
 * - Trailer: an FsObjectStore file is `payload + JSON info + 4-byte length`. Copying the
 *   files (or uploading them with `aws s3 sync`) would put that trailer inside every S3
 *   object and lose contentType and metadata (snapshots need `metadata.encoding`). Objects
 *   are read here through FsObjectStore.get(), which returns the payload alone, and written
 *   through ObjectStore.put() with the same contentType and metadata. The SHA-256 of the
 *   source payload is compared with a fresh download of the target object.
 *
 * - ETag rollback: stamps written before checksums were kept name the snapshot only by its
 *   FsObjectStore etag (a UUID). S3 gives the same bytes another etag, so the coordinator's
 *   keepLocal() would decide the disk came from some other snapshot and restore over it.
 *   For each computer whose local disk provably came from its recorded snapshot, the stamp
 *   is rewritten as { key, sha256, etag: <target etag> }. Disks that may hold writes the
 *   snapshot lacks (record says dirtyLocal, the disk changed after its stamp, the stamp
 *   names another snapshot, or there is no stamp) keep every byte. Their record gets
 *   dirtyLocal + dirtyHostId and their stamp becomes `{ dirty: true, hostId }` (a stamp naming
 *   no snapshot, which keepLocal() boots as it is), so the first boot against the new store
 *   keeps them. The host id must be the BOTYARD_HOST_ID the server runs with: it comes from
 *   --host-id, $BOTYARD_HOST_ID, or the one host id the database already names. When none is
 *   verified, such a disk fails the run instead of being marked for a guessed host.
 *
 * Stop the server (and its runners) first: a snapshot taken during the copy would be missed.
 *
 *   BOTYARD_S3_BUCKET=... AWS_REGION=... \
 *     node scripts/migrate-objects-to-s3.ts --data-dir /data [--dry-run | --verify-only] [--skip-existing]
 *
 * Exit status: 0 done, 1 an object or record failed verification, 2 bad usage.
 */
import { createHash } from "node:crypto";
import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ConditionFailedError, keys,
  type Computer, type Doc, type DocumentStore, type ObjectInfo, type ObjectStore,
} from "../packages/core/src/index.ts";
import { readFsObjectTrailer, type FsObjectTrailer } from "../packages/storage-local/src/index.ts";
import {
  readDiskStamp, writeDiskStamp, type DiskStamp as SharedDiskStamp,
} from "../apps/server/src/modules/coordinator/disk-stamp.ts";

export { readFsObjectTrailer, type FsObjectTrailer };

type Log = (line: string) => void;

export interface MigrateOptions {
  source: ObjectStore;
  target: ObjectStore;
  /** The document store holding the computer records. Without it, records and stamps are left alone. */
  docs?: DocumentStore;
  /** BOTYARD_DATA_DIR. Local disks are at `<dataDir>/computers/<id>/data.img`. */
  dataDir?: string;
  /** Read and compare only: no object, record or file is written. */
  dryRun?: boolean;
  /** Compare every source object with the target object of the same key; write nothing. */
  verifyOnly?: boolean;
  /** Keep a target object that already exists (after checking it matches) instead of uploading it again. */
  skipExisting?: boolean;
  /** Only keys starting with this. */
  prefix?: string;
  /** Uploads running at once. */
  concurrency?: number;
  /**
   * The BOTYARD_HOST_ID the server runs with, recorded in `dirtyHostId` when marking a dirty
   * local disk. The CLI passes --host-id or $BOTYARD_HOST_ID. Without it, the one host id the
   * database names (`host#*` markers and recorded `dirtyHostId`s) is used; when there is none
   * or several, every dirty local disk is an error.
   */
  hostId?: string;
  log?: Log;
}

export type ObjectStatus =
  | "copied" | "would-copy" | "skipped-existing" | "verified" | "missing-in-target" | "mismatch" | "failed";

export interface ObjectResult {
  key: string;
  status: ObjectStatus;
  size?: number;
  sha256?: string;
  sourceEtag?: string;
  targetEtag?: string;
  detail?: string;
}

export type ComputerStatus =
  | "stamp-updated" | "would-update-stamp" | "stamp-current"
  | "dirty-preserved" | "foreign-stamp-preserved" | "unstamped-preserved"
  | "no-local-disk" | "no-snapshot" | "error";

export interface ComputerResult {
  id: string;
  status: ComputerStatus;
  snapshotKey?: string;
  /** Checksum of the snapshot payload, as recorded and as read from the source. */
  recordedSha256?: string;
  payloadSha256?: string;
  stampBefore?: DiskStamp;
  stampAfter?: DiskStamp;
  recordUpdated?: boolean;
  detail: string;
}

export interface MigrateReport {
  mode: "migrate" | "dry-run" | "verify-only";
  /** The host id dirty local disks were checked or marked against, and where it came from. */
  hostId?: string;
  hostIdSource: "given" | "inferred" | "unresolved";
  objects: ObjectResult[];
  computers: ComputerResult[];
  /** False when any object or record failed; preserved dirty disks are warnings, not failures. */
  ok: boolean;
}

/**
 * Same file as the coordinator's stamp beside each local disk image. `dirty` + `hostId` mark a
 * disk this script found newer than its snapshot; the coordinator reads that as a stamp naming
 * no snapshot and boots the disk as it is.
 */
export interface DiskStamp extends SharedDiskStamp {
  hostId?: string;
}

/** Reads the canonical FsObjectStore trailer from every `.obj` file in `objectsDir`. */
export async function inspectFsObjectDir(objectsDir: string): Promise<FsObjectTrailer[]> {
  const entries = await readdir(objectsDir);
  const trailers: FsObjectTrailer[] = [];
  for (const name of entries) {
    if (!name.endsWith(".obj")) continue;
    trailers.push(await readFsObjectTrailer(join(objectsDir, name)));
  }
  return trailers;
}

/** As stored by the coordinator: the snapshot carries the stored checksum too. */
type StoredComputer = Computer & {
  lastSnapshot?: NonNullable<Computer["lastSnapshot"]> & { storedSha256?: string };
  dirtyHostId?: string;
};

/** A disk modified this long after its stamp was written holds writes the stamp does not describe. */
const STAMP_SLACK_MS = 2000;

async function listAll(store: ObjectStore, prefix: string): Promise<string[]> {
  const found: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await store.list(prefix, { limit: 1000, ...(cursor ? { cursor } : {}) });
    for (const item of page.items) found.push(item.key);
    cursor = page.cursor;
  } while (cursor);
  return found;
}

/** A pass-through stream that counts and hashes what flows through it. */
function hashing() {
  const hash = createHash("sha256");
  let size = 0;
  const stream = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, out) {
      hash.update(chunk);
      size += chunk.byteLength;
      out.enqueue(chunk);
    },
  });
  return { stream, digest: () => ({ sha256: hash.digest("hex"), size }) };
}

async function hashBody(body: ReadableStream<Uint8Array>): Promise<{ sha256: string; size: number }> {
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of body) {
    hash.update(chunk);
    size += chunk.byteLength;
  }
  return { sha256: hash.digest("hex"), size };
}

async function hashObject(store: ObjectStore, key: string): Promise<(ObjectInfo & { sha256: string }) | null> {
  const object = await store.get(key);
  if (!object) return null;
  const { body, bytes: _bytes, ...info } = object;
  const { sha256, size } = await hashBody(body);
  if (size !== info.size) throw new Error(`read ${size} bytes of an object that reports ${info.size}`);
  return { ...info, sha256 };
}

// S3 answers every object with a content type; FsObjectStore keeps one only when it was given.
const sameType = (source?: string, target?: string) => (source ?? "application/octet-stream") === (target ?? "application/octet-stream");

function sameMetadata(a: Record<string, string>, b: Record<string, string>) {
  const names = Object.keys(a);
  return names.length === Object.keys(b).length && names.every(name => b[name] === a[name]);
}

/** Why the target object differs from the source, or undefined when it holds the same payload, type and metadata. */
function difference(source: ObjectInfo & { sha256: string }, target: ObjectInfo & { sha256: string }): string | undefined {
  if (target.size !== source.size) return `size ${target.size} in the target, ${source.size} in the source`;
  if (target.sha256 !== source.sha256) return `SHA-256 ${target.sha256} in the target, ${source.sha256} in the source`;
  if (!sameType(source.contentType, target.contentType)) return `content type ${target.contentType} in the target, ${source.contentType} in the source`;
  if (!sameMetadata(source.metadata, target.metadata)) {
    return `metadata ${JSON.stringify(target.metadata)} in the target, ${JSON.stringify(source.metadata)} in the source`;
  }
  return undefined;
}

async function migrateObject(key: string, options: Required<Pick<MigrateOptions, "source" | "target">> & MigrateOptions): Promise<ObjectResult> {
  const { source, target, dryRun, verifyOnly, skipExisting } = options;
  if (dryRun || verifyOnly || skipExisting) {
    const original = await hashObject(source, key);
    if (!original) return { key, status: "failed", detail: "removed from the source during the migration" };
    const base = { key, size: original.size, sha256: original.sha256, sourceEtag: original.etag };
    if (verifyOnly || skipExisting) {
      const existing = await hashObject(target, key);
      if (existing) {
        const why = difference(original, existing);
        if (why) return { ...base, targetEtag: existing.etag, status: "mismatch", detail: verifyOnly ? why : `${why}; kept, not replaced` };
        return { ...base, targetEtag: existing.etag, status: verifyOnly ? "verified" : "skipped-existing" };
      }
      if (verifyOnly) return { ...base, status: "missing-in-target" };
    }
    if (dryRun) {
      const existing = await target.head(key);
      return { ...base, status: "would-copy", ...(existing ? { detail: "the target already has this key; it would be replaced" } : {}) };
    }
  }

  const object = await source.get(key);
  if (!object) return { key, status: "failed", detail: "removed from the source during the migration" };
  const counted = hashing();
  // FsObjectStore.get() streams the payload alone; its trailer never reaches the target.
  const put = await target.put(key, object.body.pipeThrough(counted.stream), {
    metadata: object.metadata,
    ...(object.contentType !== undefined ? { contentType: object.contentType } : {}),
  });
  const sent = counted.digest();
  const base = { key, size: sent.size, sha256: sent.sha256, sourceEtag: object.etag, targetEtag: put.etag };
  if (sent.size !== object.size) return { ...base, status: "failed", detail: `read ${sent.size} bytes of an object that reports ${object.size}` };
  // Read it back rather than trusting the upload's report.
  const stored = await hashObject(target, key);
  if (!stored) return { ...base, status: "failed", detail: "the uploaded object cannot be read back" };
  const why = difference({ ...object, sha256: sent.sha256 }, stored);
  if (why) return { ...base, status: "mismatch", detail: why };
  return { ...base, targetEtag: stored.etag, status: "copied" };
}

async function pool<T, R>(items: T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const run = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await work(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, run));
  return results;
}

// ----- Local disk stamps (delegates to apps/server/src/modules/coordinator/disk-stamp.ts) -----

async function statIfAny(path: string) {
  try { return await stat(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** The stamp and when it was written, or undefined when the disk has none. */
export async function readStamp(image: string): Promise<{ stamp: DiskStamp; writtenAt: number } | undefined> {
  const stamp = await readDiskStamp(image);
  if (!stamp) return undefined;
  const stampPath = image + ".stamp";
  const info = (await statIfAny(stampPath)) ?? (await statIfAny(image + ".etag"));
  if (!info) return undefined;
  let hostId: string | undefined;
  if (stamp.dirty) {
    try {
      const parsed: unknown = JSON.parse(await readFile(stampPath, "utf8"));
      if (parsed && typeof parsed === "object" && typeof (parsed as Record<string, unknown>).hostId === "string") {
        hostId = (parsed as { hostId: string }).hostId;
      }
    } catch {
      // Ignore parse/ENOENT errors; canonical fields already came from readDiskStamp().
    }
  }
  return {
    stamp: hostId !== undefined ? { ...stamp, hostId } : stamp,
    writtenAt: info.mtimeMs,
  };
}

async function computers(docs: DocumentStore): Promise<Doc<StoredComputer>[]> {
  const found: Doc<StoredComputer>[] = [];
  let cursor: string | undefined;
  do {
    const page = await docs.query<StoredComputer>(keys.workspace, { prefix: keys.computer(""), limit: 1000, ...(cursor ? { cursor } : {}) });
    found.push(...page.items);
    cursor = page.cursor;
  } while (cursor);
  return found;
}

/**
 * The host id the database already names: `host#<id>` markers (left by a server that did not
 * shut down cleanly) and the `dirtyHostId` of computer records. Used only when it is the one.
 */
async function recordedHostIds(docs: DocumentStore, records: Doc<StoredComputer>[]): Promise<string[]> {
  const found = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await docs.query(keys.workspace, { prefix: "host#", limit: 1000, ...(cursor ? { cursor } : {}) });
    for (const item of page.items) if (item.sk.length > "host#".length) found.add(item.sk.slice("host#".length));
    cursor = page.cursor;
  } while (cursor);
  for (const { data } of records) if (data.dirtyHostId) found.add(data.dirtyHostId);
  return [...found].sort();
}

const hostIdAdvice = "re-run with --host-id <the BOTYARD_HOST_ID the server runs with> (or set BOTYARD_HOST_ID)";

async function reconcileComputer(
  doc: Doc<StoredComputer>, objects: Map<string, ObjectResult>,
  options: MigrateOptions & { docs: DocumentStore; hostId: string | undefined; hostIdProblem: string },
): Promise<ComputerResult> {
  const { data } = doc;
  const id = data.id;
  const snapshot = data.lastSnapshot;
  const writes = !options.dryRun && !options.verifyOnly;
  if (!snapshot) return { id, status: "no-snapshot", detail: "no saved snapshot; nothing in the object store to re-point" };
  const recorded = snapshot.storedSha256 ?? snapshot.sha256;
  const base = { id, snapshotKey: snapshot.key, ...(recorded ? { recordedSha256: recorded } : {}) };
  const object = objects.get(snapshot.key);
  if (!object?.sha256) {
    return { ...base, status: "error", detail: `snapshot ${snapshot.key} was not migrated${object?.detail ? `: ${object.detail}` : ""}; record and disk left alone` };
  }
  const payload = object.sha256;
  // A dry run plans against objects not copied yet; every other run needs the copy verified.
  const good = object.status === "copied" || object.status === "skipped-existing" || object.status === "verified" ||
    (options.dryRun === true && object.status === "would-copy");
  if (!good) {
    return { ...base, payloadSha256: payload, status: "error", detail: `snapshot ${snapshot.key} did not verify (${object.status}); record and disk left alone` };
  }
  if (recorded && recorded !== payload) {
    return { ...base, payloadSha256: payload, status: "error",
      detail: `the record's checksum ${recorded} does not match the stored snapshot ${payload}; it would not restore either way. Left alone.` };
  }

  // Records from before checksums were kept: record the payload checksum, which keepLocal()
  // and restore() prefer to the etag. When a local disk holds unsaved changes, also persist
  // dirtyLocal + dirtyHostId via the same conditional write so Coordinator.keepLocal() keeps
  // the local disk on first boot against a target store with different etags.
  const needsChecksum = !recorded || snapshot.sha256 !== payload;
  const recordNote = !recorded ? (writes ? "; recorded the snapshot checksum" : "; would record the snapshot checksum") : "";
  const conflict = (): ComputerResult => ({
    ...base, payloadSha256: payload, status: "error",
    detail: "the record changed during the migration (is the server running?); run again",
  });
  const persistRecord = async (dirtyHostId?: string): Promise<boolean | "conflict"> => {
    const patchDirty = dirtyHostId !== undefined && (!data.dirtyLocal || data.dirtyHostId !== dirtyHostId);
    if (!writes || (!needsChecksum && !patchDirty)) return false;
    const next: StoredComputer = {
      ...data,
      ...(needsChecksum ? { lastSnapshot: { ...snapshot, sha256: payload, storedSha256: payload } } : {}),
      ...(patchDirty ? { dirtyLocal: true, dirtyHostId } : {}),
    };
    try {
      await options.docs.put<StoredComputer>(keys.workspace, keys.computer(id), next, { condition: { version: doc.version } });
      return true;
    } catch (error) {
      if (!(error instanceof ConditionFailedError)) throw error;
      return "conflict";
    }
  };
  if (!options.dataDir) {
    const recordUpdated = await persistRecord();
    if (recordUpdated === "conflict") return conflict();
    return { ...base, payloadSha256: payload, recordUpdated, status: "no-local-disk", detail: `no --data-dir given; stamps not checked${recordNote}` };
  }
  const image = join(options.dataDir, "computers", id, "data.img");
  const disk = await statIfAny(image);
  if (!disk) {
    const recordUpdated = await persistRecord();
    if (recordUpdated === "conflict") return conflict();
    return { ...base, payloadSha256: payload, recordUpdated, status: "no-local-disk", detail: `no local disk; the next boot restores ${snapshot.key} from the new store${recordNote}` };
  }

  /**
   * The disk may hold writes the snapshot lacks. Its bytes are never touched; the record and
   * the stamp are made to say so for one verified host, so the first boot against the new
   * store (whose etags differ) keeps it instead of restoring over it.
   */
  const preserveDirty = async (
    status: "dirty-preserved" | "unstamped-preserved" | "foreign-stamp-preserved",
    reason: string,
    stampBefore?: DiskStamp,
  ): Promise<ComputerResult> => {
    const fail = (detail: string): ComputerResult => ({
      ...base, payloadSha256: payload, ...(stampBefore ? { stampBefore } : {}), status: "error", detail,
    });
    const owner = options.hostId;
    if (!owner) {
      return fail(`${reason}, but ${options.hostIdProblem}, so it is not known which host's first boot must keep this disk; ` +
        `cutover is not safe. Nothing was changed for this computer: ${hostIdAdvice}`);
    }
    if (data.dirtyHostId && data.dirtyHostId !== owner) {
      return fail(`${reason}, but the record says host ${data.dirtyHostId} holds its unsaved changes, not ${owner}; ` +
        `a server running as ${owner} could restore the snapshot over this disk. Nothing was changed for this computer: ` +
        `if ${data.dirtyHostId} is the BOTYARD_HOST_ID the server runs with, re-run with --host-id ${data.dirtyHostId}; ` +
        `otherwise start and stop this computer on ${data.dirtyHostId} before cutover`);
    }
    const marker: DiskStamp = { dirty: true, hostId: owner };
    const needsDirty = !data.dirtyLocal || data.dirtyHostId !== owner;
    const needsMarker = !(stampBefore?.dirty && stampBefore.hostId === owner && !stampBefore.key && !stampBefore.sha256 && stampBefore.etag === undefined);
    if (options.verifyOnly && needsDirty) {
      return fail(`${reason}, but the record does not persist dirtyLocal and dirtyHostId; cutover is not safe until migrated without --verify-only`);
    }
    const updated = await persistRecord(owner);
    if (updated === "conflict") return conflict();
    // Only after the record says so, as the coordinator orders a stamp after its record.
    if (writes && needsMarker) await writeDiskStamp(image, marker);
    const notes = [
      needsDirty ? (writes ? `marked dirtyLocal for host ${owner}` : `would mark dirtyLocal for host ${owner}`) : "",
      needsMarker ? (writes ? `stamp set to ${JSON.stringify(marker)}` : `would set stamp to ${JSON.stringify(marker)}`) : "",
    ].filter(Boolean).map(note => `; ${note}`).join("");
    return {
      ...base, payloadSha256: payload, recordUpdated: updated, ...(stampBefore ? { stampBefore } : {}),
      ...(needsMarker && writes ? { stampAfter: marker } : {}),
      status, detail: `${reason}${notes}${recordNote}`,
    };
  };

  const found = await readStamp(image);
  if (data.dirtyLocal) {
    return preserveDirty(
      "dirty-preserved",
      `the record marks the local disk newer than its snapshot (host ${data.dirtyHostId ?? "not recorded"}); disk bytes left alone. ` +
        `Start and stop this computer so its changes are snapshotted to the new store before retiring this volume`,
      found?.stamp,
    );
  }
  if (!found) {
    return preserveDirty(
      "unstamped-preserved",
      `the local disk has no stamp, so nothing shows it came from ${snapshot.key}; disk bytes left alone`,
    );
  }
  const { stamp, writtenAt } = found;
  if (disk.mtimeMs > writtenAt + STAMP_SLACK_MS) {
    return preserveDirty(
      "dirty-preserved",
      `the disk was modified ${Math.round((disk.mtimeMs - writtenAt) / 1000)}s after its stamp was written, so it may hold writes ${snapshot.key} lacks; disk bytes left alone`,
      stamp,
    );
  }

  // The same decision as the coordinator's keepLocal(), made against the source store.
  let match: boolean;
  let how: string;
  if (stamp.sha256) { match = stamp.sha256 === payload; how = "checksum"; }
  else if (stamp.key) { match = stamp.key === snapshot.key; how = "key"; }
  else if (stamp.etag !== undefined) { match = stamp.etag === object.sourceEtag; how = "source etag"; }
  else {
    return preserveDirty("unstamped-preserved", "the stamp names no snapshot; disk bytes left alone", stamp);
  }
  if (!match) {
    return preserveDirty(
      "foreign-stamp-preserved",
      `the stamp's ${how} names another snapshot than ${snapshot.key}; disk bytes left alone for review`,
      stamp,
    );
  }

  const recordUpdated = await persistRecord();
  if (recordUpdated === "conflict") return conflict();
  const withRecord = { ...base, payloadSha256: payload, recordUpdated };

  const next: DiskStamp = { key: snapshot.key, sha256: payload, ...(object.targetEtag ? { etag: object.targetEtag } : {}) };
  if (stamp.key === next.key && stamp.sha256 === next.sha256 && stamp.etag === next.etag) {
    return { ...withRecord, stampBefore: stamp, status: "stamp-current", detail: `stamp already names ${snapshot.key} in the new store${recordNote}` };
  }
  if (!writes || !object.targetEtag) {
    return { ...withRecord, stampBefore: stamp, stampAfter: next, status: "would-update-stamp",
      detail: `the disk matches ${snapshot.key} by ${how}; its stamp would be re-pointed to the new store${recordNote}` };
  }
  await writeDiskStamp(image, next);
  return { ...withRecord, stampBefore: stamp, stampAfter: next, status: "stamp-updated",
    detail: `the disk matches ${snapshot.key} by ${how}; stamp re-pointed to the new store${recordNote}` };
}

/**
 * When `--no-records` (no DocumentStore) is used alongside `--data-dir`, inspect local disks so
 * operators cannot silently cut over with a dirty or legacy-stamped disk lacking persisted
 * `dirtyLocal` + `dirtyHostId`.
 */
async function inspectDisksWithoutRecords(dataDir: string, objects: Map<string, ObjectResult>): Promise<ComputerResult[]> {
  const computersDir = join(dataDir, "computers");
  const entries = await readdir(computersDir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const results: ComputerResult[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const id = entry.name;
    const image = join(computersDir, id, "data.img");
    const disk = await statIfAny(image);
    if (!disk) continue;
    const found = await readStamp(image);
    const guidance = "re-run without --no-records (and set --host-id / BOTYARD_HOST_ID) so dirtyLocal and dirtyHostId or disk stamps can be persisted before cutover";
    if (!found) {
      results.push({
        id, status: "error",
        detail: `local disk has no stamp and records were skipped (--no-records), so dirtyLocal and dirtyHostId could not be verified or persisted; cutover is not safe — ${guidance}`,
      });
      continue;
    }
    const { stamp, writtenAt } = found;
    if (disk.mtimeMs > writtenAt + STAMP_SLACK_MS) {
      results.push({
        id, status: "error", stampBefore: stamp,
        detail: `local disk was modified ${Math.round((disk.mtimeMs - writtenAt) / 1000)}s after its stamp was written, and records were skipped (--no-records), so dirtyLocal and dirtyHostId could not be persisted; first boot against the new store could roll back this disk — ${guidance}`,
      });
      continue;
    }
    if (!stamp.sha256 && !stamp.key && stamp.etag === undefined) {
      results.push({
        id, status: "error", stampBefore: stamp,
        detail: `local disk stamp names no snapshot and records were skipped (--no-records), so dirtyLocal and dirtyHostId could not be verified or persisted; cutover is not safe — ${guidance}`,
      });
      continue;
    }
    if (!stamp.sha256 && !stamp.key && stamp.etag !== undefined) {
      results.push({
        id, status: "error", stampBefore: stamp,
        detail: `local disk uses a legacy etag-only stamp (${stamp.etag}) that will not match the new store's etags, and records were skipped (--no-records); first boot could roll back this disk — ${guidance}`,
      });
      continue;
    }
    if (stamp.key && stamp.sha256) {
      const migrated = objects.get(stamp.key);
      if (migrated?.sha256 && migrated.sha256 !== stamp.sha256) {
        results.push({
          id, status: "error", stampBefore: stamp,
          detail: `local disk stamp checksum ${stamp.sha256} does not match migrated object ${stamp.key} (${migrated.sha256}) and records were skipped (--no-records); cutover is not safe — ${guidance}`,
        });
      }
    }
  }
  return results;
}

export async function migrateObjects(options: MigrateOptions): Promise<MigrateReport> {
  const log: Log = options.log ?? (() => {});
  const mode = options.verifyOnly ? "verify-only" : options.dryRun ? "dry-run" : "migrate";
  const all = await listAll(options.source, options.prefix ?? "");
  log(`${mode}: ${all.length} object(s) in the source`);
  const objects = await pool(all, options.concurrency ?? 4, async (key) => {
    let result: ObjectResult;
    try {
      result = await migrateObject(key, options);
    } catch (error) {
      result = { key, status: "failed", detail: error instanceof Error ? error.message : String(error) };
    }
    log(`  ${result.status.padEnd(18)} ${key}${result.sha256 ? ` sha256=${result.sha256.slice(0, 16)}…` : ""}${result.detail ? ` (${result.detail})` : ""}`);
    return result;
  });

  const results: ComputerResult[] = [];
  const byKey = new Map(objects.map(result => [result.key, result]));
  let hostId = options.hostId?.trim() || undefined;
  let hostIdSource: MigrateReport["hostIdSource"] = hostId ? "given" : "unresolved";
  if (options.docs) {
    const docs = options.docs;
    const records = await computers(docs);
    let hostIdProblem = "";
    if (!hostId) {
      const recorded = await recordedHostIds(docs, records);
      if (recorded.length === 1) {
        hostId = recorded[0]!;
        hostIdSource = "inferred";
      } else {
        hostIdProblem = recorded.length
          ? `no --host-id or BOTYARD_HOST_ID was given and the database names several hosts (${recorded.join(", ")})`
          : "no --host-id or BOTYARD_HOST_ID was given and the database names no host";
      }
    }
    log(hostId ? `host id: ${hostId} (${hostIdSource === "given" ? "given" : "the only host the database names"})` : `host id: unresolved (${hostIdProblem})`);
    for (const doc of records) {
      let result: ComputerResult;
      try {
        result = await reconcileComputer(doc, byKey, { ...options, docs, hostId, hostIdProblem });
      } catch (error) {
        result = { id: doc.data.id, status: "error", detail: error instanceof Error ? error.message : String(error) };
      }
      results.push(result);
    }
    log(`computers: ${results.length}`);
    for (const r of results) {
      log(`  ${r.status.padEnd(23)} ${r.id}${r.snapshotKey ? ` ← ${r.snapshotKey}` : ""}`);
      log(`      ${r.detail}`);
      if (r.stampBefore) log(`      stamp before: ${JSON.stringify(r.stampBefore)}`);
      if (r.stampAfter) log(`      stamp after:  ${JSON.stringify(r.stampAfter)}`);
    }
  } else if (options.dataDir) {
    const unsafe = await inspectDisksWithoutRecords(options.dataDir, byKey);
    results.push(...unsafe);
    if (unsafe.length) {
      log(`computers: ${unsafe.length} unsafe local disk(s) found while records were skipped (--no-records)`);
      for (const r of unsafe) {
        log(`  ${r.status.padEnd(23)} ${r.id}`);
        log(`      ${r.detail}`);
        if (r.stampBefore) log(`      stamp before: ${JSON.stringify(r.stampBefore)}`);
      }
    } else {
      log("computers: skipped (no document store); no dirty or legacy-stamped local disks found");
    }
  } else {
    log("computers: skipped (no document store); stamps and records were not checked");
  }

  const bad = new Set<ObjectStatus>(["failed", "mismatch", "missing-in-target"]);
  const ok = !objects.some(o => bad.has(o.status)) && !results.some(c => c.status === "error");
  return { mode, ...(hostId ? { hostId } : {}), hostIdSource, objects, computers: results, ok };
}

// ----- Command line -----

const usage = `Usage: node scripts/migrate-objects-to-s3.ts --data-dir <dir> [options]

Copies <dir>/objects (BOTYARD_OBJECTS=fs) into the S3 bucket named by BOTYARD_S3_BUCKET
(with AWS_REGION, BOTYARD_S3_PREFIX, BOTYARD_S3_ENDPOINT, BOTYARD_S3_FORCE_PATH_STYLE,
BOTYARD_S3_CREATE_BUCKET as for the server), verifies every payload by SHA-256, and
re-points the stamps of local disks that came from their recorded snapshot.
Stop the server first.

  --data-dir <dir>     BOTYARD_DATA_DIR (default: $BOTYARD_DATA_DIR or .data)
  --host-id <id>       the BOTYARD_HOST_ID the server runs with, recorded as the owner of dirty local disks
                       (default: $BOTYARD_HOST_ID, else the one host id the database names; with neither,
                       any dirty local disk fails the run rather than being marked for a guessed host)
  --dry-run            read and compare only; write nothing anywhere
  --verify-only        check that every object is in the target with the same payload; write nothing
  --skip-existing      keep target objects that already match instead of uploading them again
  --prefix <prefix>    only object keys starting with this
  --concurrency <n>    uploads at once (default 4)
  --report <file>      also write the full report as JSON
  --no-records         do not open <dir>/botyard.sqlite (fails if dirty or legacy-stamped local disks exist)
`;

function parseArgs(argv: string[]) {
  const args = { dataDir: process.env.BOTYARD_DATA_DIR ?? ".data", hostId: process.env.BOTYARD_HOST_ID || undefined as string | undefined,
    dryRun: false, verifyOnly: false, skipExisting: false,
    prefix: "", concurrency: 4, report: undefined as string | undefined, records: true };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const value = () => {
      const next = argv[++i];
      if (next === undefined) throw new Error(`${arg} needs a value.`);
      return next;
    };
    switch (arg) {
      case "--data-dir": args.dataDir = value(); break;
      case "--host-id": args.hostId = value(); break;
      case "--dry-run": args.dryRun = true; break;
      case "--verify-only": args.verifyOnly = true; break;
      case "--skip-existing": args.skipExisting = true; break;
      case "--prefix": args.prefix = value(); break;
      case "--concurrency": args.concurrency = Number(value()); break;
      case "--report": args.report = value(); break;
      case "--no-records": args.records = false; break;
      case "-h": case "--help": process.stdout.write(usage); process.exit(0); break;
      default: throw new Error(`Unknown option ${arg}.`);
    }
  }
  if (args.hostId !== undefined && !args.hostId.trim()) throw new Error("--host-id must not be empty.");
  if (args.dryRun && args.verifyOnly) throw new Error("Use --dry-run or --verify-only, not both.");
  if (!Number.isInteger(args.concurrency) || args.concurrency < 1 || args.concurrency > 64) throw new Error("--concurrency takes 1 to 64.");
  return args;
}

async function main() {
  let args: ReturnType<typeof parseArgs>;
  try { args = parseArgs(process.argv.slice(2)); }
  catch (error) {
    process.stderr.write(`${(error as Error).message}\n\n${usage}`);
    process.exit(2);
  }
  const dataDir = resolve(args.dataDir);
  const objectsDir = join(dataDir, "objects");
  if (!await statIfAny(objectsDir)) {
    process.stderr.write(`There is no object folder at ${objectsDir}.\n`);
    process.exit(2);
  }
  const readOnly = args.dryRun || args.verifyOnly;
  const { FsObjectStore, SqliteDocumentStore } = await import("../packages/storage-local/src/index.ts");
  const { openS3 } = await import("../packages/storage-aws/src/s3.ts");
  const source = new FsObjectStore({ root: objectsDir, readOnly: true });
  const target = openS3(process.env, { readOnly, skipBucketEnsure: readOnly });
  const database = join(dataDir, "botyard.sqlite");
  const docs = args.records && await statIfAny(database) ? new SqliteDocumentStore({ path: database, readOnly }) : undefined;
  if (args.records && !docs) process.stderr.write(`No database at ${database}: computer records and stamps will not be checked.\n`);
  try {
    const report = await migrateObjects({
      source, target, dataDir, ...(args.hostId ? { hostId: args.hostId } : {}), dryRun: args.dryRun, verifyOnly: args.verifyOnly, skipExisting: args.skipExisting,
      prefix: args.prefix, concurrency: args.concurrency, log: line => process.stdout.write(line + "\n"),
      ...(docs ? { docs } : {}),
    });
    if (args.report) await writeFile(args.report, JSON.stringify(report, null, 2) + "\n");
    const count = (status: string) => report.objects.filter(o => o.status === status).length;
    const preserved = report.computers.filter(c => c.status.endsWith("-preserved"));
    process.stdout.write(`\n${report.mode}: ${report.objects.length} object(s): ` +
      ["copied", "would-copy", "skipped-existing", "verified", "missing-in-target", "mismatch", "failed"]
        .map(s => [s, count(s)] as const).filter(([, n]) => n).map(([s, n]) => `${n} ${s}`).join(", ") + "\n");
    if (preserved.length) {
      process.stdout.write(`${preserved.length} local disk(s) were left untouched because they may hold writes their snapshot lacks: ` +
        `${preserved.map(c => c.id).join(", ")}. Do not delete this data folder until each has been snapshotted to the new store.\n`);
    }
    process.stdout.write(report.ok ? "Result: OK\n" : "Result: FAILED (see the lines above)\n");
    process.exitCode = report.ok ? 0 : 1;
  } finally {
    await source.close();
    await target.close();
    await docs?.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
