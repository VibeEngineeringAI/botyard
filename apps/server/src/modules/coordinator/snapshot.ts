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
import { isZero, MiB, SparseWriter, zeroChunk } from "./disk.ts";

/** Recorded in the object's metadata. Objects without it are plain images from before compression. */
export const snapshotEncoding = "zstd";
/** A transfer is given up when nothing has moved for this long, however large it is. */
export const transferStallMs = 30_000;

export interface PackedImage {
  body: ReadableStream<Uint8Array>;
  /** Size of the image and SHA-256 of the stored bytes, settled once `body` has been read to its end. */
  checksum: Promise<{ bytes: number; storedSha256: string }>;
  destroy(): void;
}

/**
 * Streams a sparse image while reusing a single scratch buffer for holes:
 * all-zero chunks push a slice of the shared immutable `zeroChunk` without allocating,
 * and completely unallocated sparse files emit zeros without extra read syscalls.
 */
function createSparseReadStream(image: string) {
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
        }
        while (!stream.destroyed) {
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
export function packImage(image: string): PackedImage {
  const { stream: source, getBytesRead } = createSparseReadStream(image);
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
  return { body, checksum, destroy: () => { source.destroy(); packer.destroy(); hasher.destroy(); } };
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

/**
 * Writes the image held by a stored object to a new file at `target`, sparsely,
 * and resolves with the SHA-256 that `checksumOf` names. Refuses an image that turns out larger
 * or smaller than `imageBytes` without writing past it.
 */
export async function unpackImage(body: ReadableStream<Uint8Array>, target: string, options: UnpackOptions): Promise<{ sha256: string }> {
  if (options.encoding !== undefined && options.encoding !== snapshotEncoding) {
    await body.cancel();
    throw new Error("The saved disk is stored in a way this server does not know, so it was not restored.");
  }
  const digest = createHash("sha256");
  const file = await open(target, "wx", 0o600);
  try {
    const writer = new SparseWriter(file);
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
    if (options.encoding === snapshotEncoding) {
      // The default 16 KiB of output at a time makes 130,000 small writes of a 2 GiB image.
      stages.push(createZstdDecompress({ chunkSize: MiB }));
    }
    stages.push(new Writable({
      highWaterMark: MiB,
      write(chunk: Buffer, _encoding, done) {
        if (writer.position + chunk.length > options.imageBytes) {
          done(new Error("The saved disk is larger than recorded, so it was not restored."));
          return;
        }
        if (options.checksumOf === "image") digest.update(chunk);
        writer.write(chunk).then(() => done(), done);
      },
    }));
    await piped(stages as never, { signal: options.signal }).catch(error => {
      // zlib's own messages name its internals; say what it means for the computer instead.
      if (/^(ZSTD_|Z_)/.test(String((error as { code?: unknown }).code))) throw new Error("The saved disk could not be unpacked, so it was not restored.");
      throw error;
    });
    if (writer.position !== options.imageBytes) throw new Error("The saved disk is incomplete.");
    await writer.end();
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
