// Helpers for saving and restoring unkernel VM memory alongside sealed disk snapshots.
// Memory saves are encoded with unkernel's `encodeSnapshot`, compressed with zstd level 1
// on the wire and in object storage, and bound to a single disk snapshot generation.
import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, readFile, rename, rm, stat } from "node:fs/promises";
import { basename } from "node:path";
import { Readable, Transform, Writable, pipeline } from "node:stream";
import { pipeline as piped } from "node:stream/promises";
import { constants, createZstdCompress, createZstdDecompress } from "node:zlib";
import { decodeSnapshot, encodeSnapshot, type DiskSnapshotState, type FileDiskSpec, type KernelSnapshot } from "unkernel/node";
import { MiB } from "./disk.ts";
import type { MemorySaveResult, RestoreMemoryOptions } from "./provider.ts";

export const memorySaveEncoding = "zstd";
/** Upper bound for an uncompressed encoded memory save (4 GiB max guest RAM + snapshot framing). */
export const MAX_MEMORY_SAVE_BYTES = 4 * 1024 * MiB + 64 * MiB;
/** Chunk size for reading and writing snapshot files so saves above Node's 2 GiB readFile/write limit work. */
const SNAPSHOT_IO_CHUNK_BYTES = 16 * MiB;

const sha256Pattern = /^[0-9a-f]{64}$/;
const diskUidPattern = /^[0-9a-zA-Z_-]{1,128}$/;
const chromiumImagePattern = /^alpine-chromium-([0-9a-f]{64})\.ext4$/;
const fileIdentityPattern = /^file uid=([^\s]+) size=(\d+)$/;
const stampSizePattern = /^size=(\d+) mtime=(\d+)$/;

/** Parses BOTYARD_MEMORY_SAVES (default on; "off"/"0"/"false" disables; "on"/"1"/"true"/blank enables). */
export function parseMemorySavesEnabled(env: Record<string, string | undefined>): boolean {
  const raw = env.BOTYARD_MEMORY_SAVES?.trim().toLowerCase();
  if (!raw || raw === "on" || raw === "1" || raw === "true") return true;
  if (raw === "off" || raw === "0" || raw === "false") return false;
  throw new Error(`BOTYARD_MEMORY_SAVES must be "on" or "off", not "${env.BOTYARD_MEMORY_SAVES}".`);
}

export interface PackedMemory {
  body: ReadableStream<Uint8Array>;
  checksum: Promise<{ bytes: number; storedBytes: number; storedSha256: string }>;
  encoding: "zstd";
  destroy(): void;
}

/** Streams an uncompressed memory save file through zstd level 1 compression and SHA-256 hashing. */
export function packMemoryFile(sourcePath: string): PackedMemory {
  const source = createReadStream(sourcePath, { highWaterMark: MiB });
  let bytes = 0;
  let storedBytes = 0;
  const counter = new Transform({
    readableHighWaterMark: MiB,
    writableHighWaterMark: MiB,
    transform(chunk: Buffer, _encoding, done) {
      bytes += chunk.byteLength;
      done(null, chunk);
    },
  });
  const packer = createZstdCompress({ chunkSize: MiB, params: { [constants.ZSTD_c_compressionLevel]: 1 } });
  const digest = createHash("sha256");
  let settle!: (value: { bytes: number; storedBytes: number; storedSha256: string }) => void;
  let fail!: (error: unknown) => void;
  const checksum = new Promise<{ bytes: number; storedBytes: number; storedSha256: string }>((resolve, reject) => {
    settle = resolve;
    fail = reject;
  });
  checksum.catch(() => {});
  const hasher = new Transform({
    readableHighWaterMark: MiB,
    writableHighWaterMark: MiB,
    transform(chunk: Buffer, _encoding, done) {
      storedBytes += chunk.byteLength;
      digest.update(chunk);
      done(null, chunk);
    },
    flush(done) {
      settle({ bytes, storedBytes, storedSha256: digest.digest("hex") });
      done();
    },
  });
  pipeline(source, counter, packer, hasher, (error) => {
    if (error) fail(error);
  });
  const body = Readable.toWeb(hasher, { strategy: { highWaterMark: MiB, size: (chunk) => chunk.byteLength } }) as ReadableStream<Uint8Array>;
  return {
    body,
    checksum,
    encoding: memorySaveEncoding,
    destroy: () => {
      source.destroy();
      counter.destroy();
      packer.destroy();
      hasher.destroy();
    },
  };
}

export interface UnpackMemoryOptions {
  encoding: string | undefined;
  expectedBytes: number;
  expectedSha256?: string;
  signal: AbortSignal;
  onProgress(): void;
}

/** Decompresses a stored memory save stream to a new file at `targetPath`, verifying size and SHA-256. */
export async function unpackMemoryStream(
  body: ReadableStream<Uint8Array>,
  targetPath: string,
  options: UnpackMemoryOptions,
): Promise<{ bytes: number; storedSha256: string }> {
  if (options.encoding !== memorySaveEncoding && options.encoding !== undefined) {
    await body.cancel().catch(() => {});
    throw new Error("The saved memory uses an encoding this server does not know.");
  }
  if (!Number.isSafeInteger(options.expectedBytes) || options.expectedBytes <= 0 || options.expectedBytes > MAX_MEMORY_SAVE_BYTES) {
    await body.cancel().catch(() => {});
    throw new Error("The saved memory size is out of range.");
  }
  const digest = createHash("sha256");
  const file = await open(targetPath, "wx", 0o600);
  let written = 0;
  try {
    const stages: (Readable | Transform | Writable)[] = [
      Readable.fromWeb(body as never),
      new Transform({
        transform(chunk: Buffer, _encoding, done) {
          options.onProgress();
          digest.update(chunk);
          done(null, chunk);
        },
      }),
    ];
    if (options.encoding === memorySaveEncoding) {
      stages.push(createZstdDecompress({ chunkSize: MiB }));
    }
    stages.push(new Writable({
      highWaterMark: MiB,
      write(chunk: Buffer, _encoding, done) {
        if (written + chunk.byteLength > options.expectedBytes) {
          done(new Error("The saved memory is larger than recorded."));
          return;
        }
        (async () => {
          for (let offset = 0; offset < chunk.byteLength;) {
            offset += (await file.write(chunk, offset, chunk.byteLength - offset, written + offset)).bytesWritten;
          }
          written += chunk.byteLength;
        })().then(() => done(), done);
      },
    }));
    await piped(stages as never, { signal: options.signal }).catch((error) => {
      if (/^(ZSTD_|Z_)/.test(String((error as { code?: unknown }).code))) {
        throw new Error("The saved memory could not be unpacked.");
      }
      throw error;
    });
    if (written !== options.expectedBytes) {
      throw new Error("The saved memory is incomplete.");
    }
    const storedSha256 = digest.digest("hex");
    if (options.expectedSha256 && storedSha256 !== options.expectedSha256.toLowerCase()) {
      throw new Error("The saved memory does not match its checksum.");
    }
    return { bytes: written, storedSha256 };
  } catch (error) {
    await file.close().catch(() => {});
    await rm(targetPath, { force: true }).catch(() => {});
    throw error;
  } finally {
    await file.close().catch(() => {});
  }
}

export const kwsnapSidecar = (diskPath: string) => `${diskPath}.kwsnap`;

/** Reads unkernel's `<disk>.kwsnap` sidecar, or undefined when absent or unreadable. */
export async function readKwsnapSidecar(diskPath: string): Promise<{ uid: string; gen: number } | undefined> {
  try {
    const parsed = JSON.parse(await readFile(kwsnapSidecar(diskPath), "utf8")) as { uid?: unknown; gen?: unknown };
    if (typeof parsed?.uid === "string" && diskUidPattern.test(parsed.uid) && typeof parsed.gen === "number" && Number.isSafeInteger(parsed.gen) && parsed.gen >= 0) {
      return { uid: parsed.uid, gen: parsed.gen };
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/** Writes unkernel's `<disk>.kwsnap` sidecar atomically after verifying a restored disk image. */
export async function writeKwsnapSidecar(diskPath: string, uid: string, gen: number): Promise<void> {
  if (!diskUidPattern.test(uid) || !Number.isSafeInteger(gen) || gen < 0) {
    throw new Error("Invalid disk snapshot seal.");
  }
  const target = kwsnapSidecar(diskPath);
  const tmp = `${target}.${randomBytes(6).toString("hex")}.tmp`;
  const handle = await open(tmp, "w", 0o600);
  try {
    await handle.writeFile(JSON.stringify({ uid, gen }) + "\n");
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await rename(tmp, target);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

export async function clearKwsnapSidecar(diskPath: string): Promise<void> {
  await rm(kwsnapSidecar(diskPath), { force: true });
}

/** Formats unkernel's exact FileDisk stamp (`size=<bytes> mtime=<mtimeNs>`) for a disk image. */
export async function fileStampOf(diskPath: string): Promise<string> {
  const st = await stat(diskPath, { bigint: true });
  return `size=${st.size} mtime=${st.mtimeNs}`;
}

/** Extracts the writable data disk's `{ diskUid, diskGen }` from a sealed unkernel snapshot. */
export function parseDataDiskSeal(disks: readonly DiskSnapshotState[]): { diskUid: string; diskGen: number } {
  const dataDisk = disks.at(-1);
  if (!dataDisk) throw new Error("The memory snapshot did not record a data disk.");
  const match = fileIdentityPattern.exec(dataDisk.identity);
  if (!match || !match[1] || match[1] === "-" || !diskUidPattern.test(match[1])) {
    throw new Error("The memory snapshot did not seal the data disk identity.");
  }
  if (!Number.isSafeInteger(dataDisk.gen) || dataDisk.gen < 0) {
    throw new Error("The memory snapshot recorded an invalid disk generation.");
  }
  return { diskUid: match[1], diskGen: dataDisk.gen };
}

/**
 * Reads a memory save file up to `maxBytes` into a single `Uint8Array` using chunked `FileHandle.read`
 * calls, avoiding Node's 2 GiB `ERR_FS_FILE_TOO_LARGE` limit in `readFile`.
 */
export async function readMemorySaveFile(
  path: string,
  options: { maxBytes?: number; chunkBytes?: number } = {},
): Promise<Uint8Array> {
  const maxBytes = options.maxBytes ?? MAX_MEMORY_SAVE_BYTES;
  const chunkBytes = Math.min(options.chunkBytes ?? SNAPSHOT_IO_CHUNK_BYTES, 0x7fff_f000);
  if (!Number.isSafeInteger(chunkBytes) || chunkBytes <= 0) {
    throw new Error("Invalid memory save read chunk size.");
  }
  const handle = await open(path, "r");
  try {
    const st = await handle.stat();
    if (!st.isFile()) throw new Error("The saved memory path is not a regular file.");
    const size = st.size;
    if (!Number.isSafeInteger(size) || size <= 0 || size > maxBytes) {
      throw new Error("The saved memory size is out of range.");
    }
    const out = new Uint8Array(size);
    const bufLen = Math.min(chunkBytes, size);
    const scratch = Buffer.allocUnsafe(bufLen);
    const zeros = Buffer.alloc(bufLen);
    let offset = 0;
    while (offset < size) {
      const toRead = Math.min(bufLen, size - offset);
      const { bytesRead } = await handle.read(scratch, 0, toRead, offset);
      if (bytesRead === 0) throw new Error("The saved memory file ended unexpectedly.");
      // Skip writing all-zero chunks into the freshly allocated Uint8Array so demand-zero virtual pages stay unbacked.
      if (Buffer.compare(scratch.subarray(0, bytesRead), zeros.subarray(0, bytesRead)) !== 0) {
        out.set(scratch.subarray(0, bytesRead), offset);
      }
      offset += bytesRead;
    }
    return out;
  } finally {
    await handle.close();
  }
}

/** Encodes an unkernel snapshot and writes it atomically to `targetPath`. */
export async function saveSnapshotToFile(
  snap: KernelSnapshot,
  targetPath: string,
  signal?: AbortSignal,
): Promise<MemorySaveResult> {
  signal?.throwIfAborted();
  const { diskUid, diskGen } = parseDataDiskSeal(snap.disks ?? []);
  const encoded = encodeSnapshot(snap);
  signal?.throwIfAborted();
  const tmp = `${targetPath}.${randomBytes(6).toString("hex")}.tmp`;
  const handle = await open(tmp, "w", 0o600);
  let closed = false;
  let renamed = false;
  try {
    for (let offset = 0; offset < encoded.byteLength;) {
      signal?.throwIfAborted();
      const toWrite = Math.min(SNAPSHOT_IO_CHUNK_BYTES, encoded.byteLength - offset);
      const { bytesWritten } = await handle.write(encoded.subarray(offset, offset + toWrite), 0, toWrite, offset);
      if (bytesWritten <= 0) throw new Error("Writing the memory snapshot made no progress.");
      offset += bytesWritten;
    }
    signal?.throwIfAborted();
    await handle.sync();
    await handle.close();
    closed = true;
    signal?.throwIfAborted();
    await rename(tmp, targetPath);
    renamed = true;
    if (signal?.aborted) {
      await rm(targetPath, { force: true }).catch(() => {});
      signal.throwIfAborted();
    }
  } finally {
    if (!closed) await handle.close().catch(() => {});
    if (!renamed) await rm(tmp, { force: true }).catch(() => {});
  }
  return {
    bytes: encoded.byteLength,
    cpus: Number.isInteger(snap.cpus) && (snap.cpus ?? 1) > 1 ? snap.cpus! : 1,
    diskUid,
    diskGen,
  };
}

const distroShaCache = new Map<string, string>();

/**
 * Returns a `FileDiskSpec` carrying the distro image's SHA-256 so unkernel stamps the read-only
 * distro disk by content hash rather than host file mtime, allowing restores across Kubernetes pods.
 */
export async function distroSourceWithSha256(imagePath: string): Promise<FileDiskSpec> {
  const base = basename(imagePath);
  const embedded = chromiumImagePattern.exec(base)?.[1];
  if (embedded) {
    return { kind: "file", path: imagePath, readOnly: true, sha256: embedded };
  }
  const st = await stat(imagePath, { bigint: true });
  const cacheKey = `${imagePath}:${st.size}:${st.mtimeNs}`;
  const cached = distroShaCache.get(cacheKey);
  if (cached) {
    return { kind: "file", path: imagePath, readOnly: true, sha256: cached };
  }
  // fetchDistro records the verified SHA-256 alongside cached distro images.
  try {
    const rec = JSON.parse(await readFile(`${imagePath}.verified`, "utf8")) as { size?: unknown; mtimeNs?: unknown; sha256?: unknown };
    if (
      rec
      && rec.size === Number(st.size)
      && rec.mtimeNs === String(st.mtimeNs)
      && typeof rec.sha256 === "string"
      && sha256Pattern.test(rec.sha256)
    ) {
      distroShaCache.set(cacheKey, rec.sha256);
      return { kind: "file", path: imagePath, readOnly: true, sha256: rec.sha256 };
    }
  } catch {
    // Fall through to computing the SHA-256 directly.
  }
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(imagePath, { highWaterMark: MiB })) {
    hash.update(chunk as Buffer);
  }
  const sha256 = hash.digest("hex");
  distroShaCache.set(cacheKey, sha256);
  return { kind: "file", path: imagePath, readOnly: true, sha256 };
}

export interface LoadRestoreCheck {
  expectedMemoryMiB: number;
  expectedCpus: number;
  hasDistro: boolean;
}

export type LoadRestoreResult =
  | { ok: true; snapshot: KernelSnapshot }
  | { ok: false; reason: string };

/**
 * Reads and decodes a staged memory save, verifying spec compatibility and applying the verified
 * unpacked disk stamp when the disk was freshly restored from object storage on another host.
 */
export async function loadMemorySnapshotForRestore(
  options: RestoreMemoryOptions,
  check: LoadRestoreCheck,
): Promise<LoadRestoreResult> {
  if (!options.path) {
    return { ok: false, reason: "The saved memory file was not available, so the computer booted from its disk." };
  }
  let raw: Uint8Array;
  try {
    raw = await readMemorySaveFile(options.path);
  } catch {
    return { ok: false, reason: "The saved memory file could not be read, so the computer booted from its disk." };
  }
  let snapshot: KernelSnapshot;
  try {
    snapshot = decodeSnapshot(raw);
  } catch {
    return { ok: false, reason: "The saved memory was unreadable, so the computer booted from its disk." };
  }
  // unkernel uses snapshot.memory.byteLength directly on restore; reject any memory size change here.
  if (snapshot.memory.byteLength !== check.expectedMemoryMiB * MiB) {
    return { ok: false, reason: "The computer's memory size changed since it was saved, so it booted fresh from its disk." };
  }
  const snapCpus = Number.isInteger(snapshot.cpus) && (snapshot.cpus ?? 1) > 1 ? snapshot.cpus! : 1;
  if (snapCpus !== check.expectedCpus) {
    return { ok: false, reason: "The computer's CPU count changed since it was saved, so it booted fresh from its disk." };
  }
  const expectedDisks = check.hasDistro ? 2 : 1;
  const disks = snapshot.disks ?? [];
  if (disks.length !== expectedDisks) {
    return { ok: false, reason: "The computer's disk layout changed since it was saved, so it booted fresh from its disk." };
  }
  const dataDisk = disks[expectedDisks - 1]!;
  const match = fileIdentityPattern.exec(dataDisk.identity);
  if (!match || match[1] !== options.diskUid || dataDisk.gen !== options.diskGen) {
    return { ok: false, reason: "The saved memory does not match the computer's disk generation, so it booted fresh from its disk." };
  }
  // When the disk was just unpacked and SHA-256-verified from object storage on another host,
  // its host mtime differs from the saving host's; substitute only that freshly-verified stamp so
  // unkernel still detects any write occurring between unpack and boot, and still checks .kwsnap.
  if (options.restoredDiskStamp) {
    const stampMatch = stampSizePattern.exec(options.restoredDiskStamp);
    if (!stampMatch || stampMatch[1] !== match[2]) {
      return { ok: false, reason: "The restored disk size does not match the saved memory, so the computer booted fresh from its disk." };
    }
    dataDisk.stamp = options.restoredDiskStamp;
  }
  return { ok: true, snapshot };
}

/** Maps an unkernel restore error to a plain, secret-free sentence for logs and computer events. */
export function formatResumeFallbackReason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (/was written after the snapshot|is not the disk of the snapshot|was changed by another program/i.test(message)) {
    return "The computer's disk changed after its memory was saved, so it booted fresh from its disk.";
  }
  if (/SHA-256|distro/i.test(message)) {
    return "The computer's base image changed since its memory was saved, so it booted fresh from its disk.";
  }
  if (/CPU/i.test(message)) {
    return "The computer's CPU count changed since its memory was saved, so it booted fresh from its disk.";
  }
  if (/address randomisation/i.test(message)) {
    return "The computer's memory was saved with address randomisation turned off, so it booted fresh from its disk.";
  }
  if (/kernel build|fingerprint|unsupported version|kw_resume/i.test(message)) {
    return "The server's VM kernel changed since memory was saved, so the computer booted fresh from its disk.";
  }
  if (/device|network|MAC/i.test(message)) {
    return "The computer's device configuration changed since its memory was saved, so it booted fresh from its disk.";
  }
  return "Saved memory could not be resumed, so the computer booted fresh from its disk.";
}
