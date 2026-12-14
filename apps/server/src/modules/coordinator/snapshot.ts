// How a disk image travels to and from the object store: compressed, so the
// empty part of a disk costs nothing to store or send. The SHA-256 of the stored
// (compressed) bytes is recorded on the computer record: hashing those instead
// of the image costs a few megabytes of hashing rather than gigabytes of
// mostly zeros, on the way out and on the way back. Older snapshots carry the
// image's SHA-256 in the object's metadata instead.
import { createHash } from "node:crypto";
import { open, type FileHandle } from "node:fs/promises";
import { Readable, Transform, Writable, pipeline } from "node:stream";
import { pipeline as piped } from "node:stream/promises";
import { constants, createZstdCompress, createZstdDecompress } from "node:zlib";
import { dataRuns, isZero, MiB, SparseWriter, zeroChunk } from "./disk.ts";

/** The whole image, zeros included, compressed with zstd. Objects without an encoding are plain images from before compression. */
export const legacySnapshotEncoding = "zstd";
/**
 * Only the image's data, compressed with zstd: the stretches that hold data with their offsets,
 * then the image's size (see `SparseFormat`). Packing and unpacking skip the empty part of the
 * disk instead of compressing and decompressing its zeros. Servers from before it refuse it.
 */
export const sparseSnapshotEncoding = "zstd-sparse";

function writtenEncoding(setting: string | undefined) {
  if (setting === undefined || setting === "" || setting === "zstd") return legacySnapshotEncoding;
  if (setting === "sparse") return sparseSnapshotEncoding;
  throw new Error(`BOTYARD_SNAPSHOT_ENCODING must be "sparse" or "zstd", not "${setting}".`);
}

/**
 * What this server writes, recorded in the object's metadata. `BOTYARD_SNAPSHOT_ENCODING=sparse`
 * selects the sparse encoding; every server that may read the snapshots must accept it first.
 */
export const snapshotEncoding = writtenEncoding(process.env.BOTYARD_SNAPSHOT_ENCODING);

/** Whether `unpackImage` reads objects stored with this encoding (undefined: a plain image). */
export function isSnapshotEncoding(encoding: string | undefined) {
  return encoding === undefined || encoding === legacySnapshotEncoding || encoding === sparseSnapshotEncoding;
}

/**
 * The bytes the sparse encoding compresses: `magic`, then for each stretch of data a 16-byte
 * header (offset, then length, both u64 little-endian, length > 0) followed by its bytes, in
 * ascending offsets that do not overlap, and last a header with length 0 whose offset is the size
 * of the image. Nothing may follow it.
 */
const SparseFormat = { magic: Buffer.from("BYSPARS1"), headerBytes: 16 } as const;

function sparseHeader(target: Buffer, at: number, offset: number, length: number) {
  target.writeBigUInt64LE(BigInt(offset), at);
  target.writeBigUInt64LE(BigInt(length), at + 8);
}
/** A transfer is given up when nothing has moved for this long, however large it is. */
export const transferStallMs = 30_000;

export interface PackedImage {
  body: ReadableStream<Uint8Array>;
  /** Size of the image and SHA-256 of the stored bytes, settled once `body` has been read to its end. */
  checksum: Promise<{ bytes: number; storedSha256: string }>;
  /** How `body` is encoded, for the object's metadata. */
  encoding: string;
  destroy(): void;
}

/**
 * Streams a sparse image while reusing a single scratch buffer for holes:
 * all-zero chunks push a slice of the shared immutable `zeroChunk` without allocating,
 * and completely unallocated sparse files emit zeros without extra read syscalls.
 */
function createSparseReadStream(image: string, encoding: string) {
  const sparse = encoding === sparseSnapshotEncoding;
  let file: FileHandle | undefined;
  let totalSize = 0;
  let zeroOnly = false;
  let position = 0;
  let bytesRead = 0;
  let reading = false;
  const scratch = Buffer.allocUnsafe(MiB);

  const stream = new Readable({
    highWaterMark: MiB,
    async read() {
      if (reading) return;
      reading = true;
      try {
        if (!file) {
          file = await open(image, "r");
          const info = await file.stat();
          totalSize = info.size;
          zeroOnly = info.blocks === 0;
          if (sparse && !stream.push(SparseFormat.magic)) return;
        }
        while (!stream.destroyed) {
          if (sparse) {
            const count = zeroOnly ? 0 : (await file.read(scratch, 0, MiB, position)).bytesRead;
            if (count === 0) {
              // With no blocks allocated the whole image is a hole: only its size is stored.
              if (zeroOnly) bytesRead = position = totalSize;
              const end = Buffer.alloc(SparseFormat.headerBytes);
              sparseHeader(end, 0, position, 0);
              stream.push(end);
              stream.push(null);
              return;
            }
            const view = scratch.subarray(0, count);
            const runs = [...dataRuns(view, position)];
            let out: Buffer | undefined;
            if (runs.length) {
              out = Buffer.allocUnsafe(runs.reduce((sum, [start, end]) => sum + SparseFormat.headerBytes + end - start, 0));
              let at = 0;
              for (const [start, end] of runs) {
                sparseHeader(out, at, position + start, end - start);
                at += SparseFormat.headerBytes;
                at += view.copy(out, at, start, end);
              }
            }
            position += count;
            bytesRead += count;
            if (out && !stream.push(out)) return;
            continue;
          }
          if (zeroOnly) {
            const remaining = totalSize - position;
            if (remaining <= 0) {
              stream.push(null);
              return;
            }
            const count = Math.min(MiB, remaining);
            position += count;
            bytesRead += count;
            if (!stream.push(zeroChunk.subarray(0, count))) return;
            continue;
          }
          const result = await file.read(scratch, 0, MiB, position);
          if (result.bytesRead === 0) {
            stream.push(null);
            return;
          }
          position += result.bytesRead;
          bytesRead += result.bytesRead;
          const view = scratch.subarray(0, result.bytesRead);
          const out = isZero(view) ? zeroChunk.subarray(0, result.bytesRead) : Buffer.from(view);
          if (!stream.push(out)) return;
        }
      } catch (error) {
        stream.destroy(error instanceof Error ? error : new Error(String(error)));
      } finally {
        reading = false;
      }
    },
    destroy(error, callback) {
      const handle = file;
      file = undefined;
      if (!handle) {
        callback(error);
        return;
      }
      handle.close().then(() => callback(error), closeError => callback(error ?? closeError));
    },
  });

  return { stream, getBytesRead: () => bytesRead };
}

/**
 * The image at `image`, compressed as it is read: nothing is written to the host
 * on the way to the store, and the disk is read once. An empty gigabyte takes
 * well under a second and packs to a few kilobytes. `destroy` stops reading,
 * which fails whoever consumes `body`.
 */
export function packImage(image: string, encoding: string = snapshotEncoding): PackedImage {
  if (encoding !== legacySnapshotEncoding && encoding !== sparseSnapshotEncoding) throw new Error(`Unknown snapshot encoding "${encoding}".`);
  const { stream: source, getBytesRead } = createSparseReadStream(image, encoding);
  // Level 1: on a disk of installed software the default level (3) stores a tenth less and takes half as long again.
  const packer = createZstdCompress({ chunkSize: MiB, params: { [constants.ZSTD_c_compressionLevel]: 1 } });
  const digest = createHash("sha256");
  let settle!: (value: { bytes: number; storedSha256: string }) => void;
  const checksum = new Promise<{ bytes: number; storedSha256: string }>(resolve => { settle = resolve; });
  const hasher = new Transform({
    readableHighWaterMark: MiB, writableHighWaterMark: MiB,
    transform(chunk: Buffer, _encoding, done) {
      digest.update(chunk);
      done(null, chunk);
    },
    flush(done) {
      settle({ bytes: getBytesRead(), storedSha256: digest.digest("hex") });
      done();
    },
  });
  // The callback form hands an error of any stage to the others; the consumer of `body` sees it.
  pipeline(source, packer, hasher, () => {});
  const body = Readable.toWeb(hasher, { strategy: { highWaterMark: MiB, size: chunk => chunk.byteLength } }) as ReadableStream<Uint8Array>;
  return { body, checksum, encoding, destroy: () => { source.destroy(); packer.destroy(); hasher.destroy(); } };
}

export interface UnpackOptions {
  /** The object's `encoding` metadata. */
  encoding: string | undefined;
  /** The image must come out at exactly this size. */
  imageBytes: number;
  /** Which bytes the returned SHA-256 is of: the stored object's, or (for older snapshots) the image's. */
  checksumOf: "stored" | "image";
  signal: AbortSignal;
  /** Called as bytes arrive. */
  onProgress(): void;
}

const largerThanRecorded = "The saved disk is larger than recorded, so it was not restored.";
const cannotUnpack = "The saved disk could not be unpacked, so it was not restored.";
const incomplete = "The saved disk is incomplete.";

/** Where an image comes out: written sparsely, refused once it would pass `imageBytes`. */
interface ImageSink {
  stage: Writable;
  /** Checks the image came out whole and sets the file's length. */
  finish(): Promise<void>;
}

/** The image's own bytes, as a plain image or the legacy encoding decompresses to. */
function wholeImageSink(file: FileHandle, imageBytes: number, hash: ((chunk: Uint8Array) => void) | undefined): ImageSink {
  const writer = new SparseWriter(file);
  return {
    stage: new Writable({
      highWaterMark: MiB,
      write(chunk: Buffer, _encoding, done) {
        if (writer.position + chunk.length > imageBytes) {
          done(new Error(largerThanRecorded));
          return;
        }
        hash?.(chunk);
        writer.write(chunk).then(() => done(), done);
      },
    }),
    async finish() {
      if (writer.position !== imageBytes) throw new Error(incomplete);
      await writer.end();
    },
  };
}

/** The stretches of data and the size that the sparse encoding decompresses to (see `SparseFormat`). */
function sparseImageSink(file: FileHandle, imageBytes: number, hash: ((chunk: Uint8Array) => void) | undefined): ImageSink {
  const header = Buffer.alloc(SparseFormat.headerBytes);
  let headerFill = 0;
  let magicSeen = false;
  /** Where the current stretch's next byte goes, and how many of its bytes are still to come. */
  let at = 0;
  let left = 0;
  /** End of the last stretch: the next one may not start before it. */
  let dataEnd = 0;
  let size: number | undefined;
  // An image checksum covers the zeros between stretches as well.
  const hashZerosTo = (offset: number) => {
    for (let from = dataEnd; from < offset; from += MiB) hash!(zeroChunk.subarray(0, Math.min(MiB, offset - from)));
  };
  const readHeader = () => {
    const offset = header.readBigUInt64LE(0);
    const length = header.readBigUInt64LE(8);
    if (offset > BigInt(Number.MAX_SAFE_INTEGER) || length > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(cannotUnpack);
    const start = Number(offset);
    const count = Number(length);
    if (start < dataEnd) throw new Error(cannotUnpack);
    if (start + count > imageBytes) throw new Error(largerThanRecorded);
    if (hash) hashZerosTo(start);
    if (count === 0) size = start;
    else {
      at = start;
      left = count;
    }
  };
  const consume = async (chunk: Buffer) => {
    let offset = 0;
    while (offset < chunk.length) {
      if (size !== undefined) throw new Error(cannotUnpack);
      if (left > 0) {
        const count = Math.min(left, chunk.length - offset);
        const piece = chunk.subarray(offset, offset + count);
        hash?.(piece);
        for (let done = 0; done < count;) done += (await file.write(piece, done, count - done, at + done)).bytesWritten;
        at += count;
        left -= count;
        offset += count;
        if (left === 0) dataEnd = at;
        continue;
      }
      const wanted = magicSeen ? SparseFormat.headerBytes : SparseFormat.magic.length;
      const count = Math.min(wanted - headerFill, chunk.length - offset);
      chunk.copy(header, headerFill, offset, offset + count);
      headerFill += count;
      offset += count;
      if (headerFill < wanted) continue;
      headerFill = 0;
      if (!magicSeen) {
        if (!header.subarray(0, wanted).equals(SparseFormat.magic)) throw new Error(cannotUnpack);
        magicSeen = true;
      } else readHeader();
    }
  };
  return {
    stage: new Writable({
      highWaterMark: MiB,
      write(chunk: Buffer, _encoding, done) {
        consume(chunk).then(() => done(), done);
      },
    }),
    async finish() {
      // No end header (the stream stopped early) or an image smaller than recorded.
      if (size !== imageBytes) throw new Error(incomplete);
      await file.truncate(imageBytes);
    },
  };
}

/**
 * Writes the image held by a stored object to a new file at `target`, sparsely,
 * and resolves with the SHA-256 that `checksumOf` names. Refuses an image that turns out larger
 * or smaller than `imageBytes` without writing past it.
 */
export async function unpackImage(body: ReadableStream<Uint8Array>, target: string, options: UnpackOptions): Promise<{ sha256: string }> {
  if (!isSnapshotEncoding(options.encoding)) {
    await body.cancel();
    throw new Error("The saved disk is stored in a way this server does not know, so it was not restored.");
  }
  const digest = createHash("sha256");
  const file = await open(target, "wx", 0o600);
  try {
    const hashImage = options.checksumOf === "image" ? (chunk: Uint8Array) => { digest.update(chunk); } : undefined;
    const sink = options.encoding === sparseSnapshotEncoding
      ? sparseImageSink(file, options.imageBytes, hashImage)
      : wholeImageSink(file, options.imageBytes, hashImage);
    const stages: (Readable | Transform | Writable)[] = [
      Readable.fromWeb(body as never),
      new Transform({
        transform(chunk: Buffer, _encoding, done) {
          options.onProgress();
          if (options.checksumOf === "stored") digest.update(chunk);
          done(null, chunk);
        },
      }),
    ];
    if (options.encoding !== undefined) {
      // The default 16 KiB of output at a time makes 130,000 small writes of a 2 GiB image.
      stages.push(createZstdDecompress({ chunkSize: MiB }));
    }
    stages.push(sink.stage);
    await piped(stages as never, { signal: options.signal }).catch(error => {
      // zlib's own messages name its internals; say what it means for the computer instead.
      if (/^(ZSTD_|Z_)/.test(String((error as { code?: unknown }).code))) throw new Error(cannotUnpack);
      throw error;
    });
    await sink.finish();
  } finally { await file.close(); }
  return { sha256: digest.digest("hex") };
}

/** Watches a transfer: `expired` rejects (and `signal` aborts) once `touch` has not been called for `ms`. */
export function stallTimer(ms: number, message: string) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let fail!: (error: Error) => void;
  const expired = new Promise<never>((_, reject) => { fail = reject; });
  // Nobody may be waiting on `expired` when the transfer has already ended another way.
  expired.catch(() => {});
  const touch = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      const error = new Error(message);
      controller.abort(error);
      fail(error);
    }, ms);
  };
  touch();
  return { signal: controller.signal, expired, touch, stop: () => clearTimeout(timer) };
}
