// How a disk image travels to and from the object store: compressed, so the
// empty part of a disk costs nothing to store or send, with the SHA-256 of the
// image beside it.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { open } from "node:fs/promises";
import { Readable, Transform, Writable } from "node:stream";
import { pipeline } from "node:stream";
import { pipeline as piped } from "node:stream/promises";
import { constants, createZstdCompress, createZstdDecompress } from "node:zlib";
import { MiB, SparseWriter } from "./disk.ts";

/** Recorded in the object's metadata. Objects without it are plain images from before compression. */
export const snapshotEncoding = "zstd";
/** A transfer is given up when nothing has moved for this long, however large it is. */
export const transferStallMs = 30_000;

/** Size and SHA-256 of an image file. Hashing runs at a gigabyte or more a second, holes included. */
export async function imageChecksum(image: string): Promise<{ bytes: number; sha256: string }> {
  const digest = createHash("sha256");
  let bytes = 0;
  for await (const chunk of createReadStream(image, { highWaterMark: MiB })) {
    bytes += (chunk as Buffer).length;
    digest.update(chunk as Buffer);
  }
  return { bytes, sha256: digest.digest("hex") };
}

/**
 * The image at `image`, compressed as it is read: nothing is written to the host
 * on the way to the store. An empty gigabyte takes well under a second and packs
 * to a few kilobytes. `destroy` stops reading, which fails whoever consumes `body`.
 */
export function packImage(image: string): { body: ReadableStream<Uint8Array>; destroy(): void } {
  const source = createReadStream(image, { highWaterMark: MiB });
  // Level 1: on a disk of installed software the default level (3) stores a tenth less and takes half as long again.
  const packer = createZstdCompress({ chunkSize: MiB, params: { [constants.ZSTD_c_compressionLevel]: 1 } });
  // The callback form hands an error of either stream to the other; the consumer of `body` sees it.
  pipeline(source, packer, () => {});
  const body = Readable.toWeb(packer, { strategy: { highWaterMark: MiB, size: chunk => chunk.byteLength } }) as ReadableStream<Uint8Array>;
  return { body, destroy: () => { source.destroy(); packer.destroy(); } };
}

export interface UnpackOptions {
  /** The object's `encoding` metadata. */
  encoding: string | undefined;
  /** The image must come out at exactly this size. */
  imageBytes: number;
  signal: AbortSignal;
  /** Called as bytes arrive. */
  onProgress(): void;
}

/**
 * Writes the image held by a stored object to a new file at `target`, sparsely,
 * and resolves with the image's SHA-256. Refuses an image that turns out larger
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
      new Transform({ transform(chunk: Buffer, _encoding, done) { options.onProgress(); done(null, chunk); } }),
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
        digest.update(chunk);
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
