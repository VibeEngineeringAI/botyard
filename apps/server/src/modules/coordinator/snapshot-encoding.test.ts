import { createHash } from "node:crypto";
import { mkdtemp, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { forEachSeed, pickInt, pickOne, simulationParams } from "../../lib/seeded.ts";
import { MiB } from "./disk.ts";
import { isSnapshotEncoding, legacySnapshotEncoding, packImage, snapshotEncoding, sparseSnapshotEncoding, unpackImage } from "./snapshot.ts";

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "botyard-snapshot-")); });
afterEach(() => rm(dir, { recursive: true, force: true }));

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const KiB = 1024;

async function pack(image: string, encoding: string) {
  const packed = packImage(image, encoding);
  const stored = Buffer.from(await new Response(packed.body).arrayBuffer());
  return { stored, checksum: await packed.checksum, encoding: packed.encoding };
}

function unpack(stored: Uint8Array, target: string, encoding: string | undefined, imageBytes: number, checksumOf: "stored" | "image" = "stored") {
  return unpackImage(new Blob([stored as BlobPart]).stream(), join(dir, target),
    { encoding, imageBytes, checksumOf, signal: new AbortController().signal, onProgress() {} });
}

/** The bytes the sparse encoding compresses, written by hand: `[offset, length, data?]` records. */
function sparseStream(records: [number, number, Uint8Array?][], magic = "BYSPARS1") {
  const parts: Buffer[] = [Buffer.from(magic)];
  for (const [offset, length, data] of records) {
    const header = Buffer.alloc(16);
    header.writeBigUInt64LE(BigInt(offset), 0);
    header.writeBigUInt64LE(BigInt(length), 8);
    parts.push(header);
    if (data) parts.push(Buffer.from(data));
  }
  return zstdCompressSync(Buffer.concat(parts));
}

it("names the encodings it reads and writes the legacy one unless told otherwise", () => {
  expect(snapshotEncoding).toBe(legacySnapshotEncoding);
  for (const known of [undefined, "zstd", "zstd-sparse"]) expect(isSnapshotEncoding(known)).toBe(true);
  for (const unknown of ["gzip", "raw", "", "ZSTD"]) expect(isSnapshotEncoding(unknown)).toBe(false);
  expect(() => packImage(join(dir, "any.img"), "gzip")).toThrow("Unknown snapshot encoding");
});

it("writes the sparse encoding only when BOTYARD_SNAPSHOT_ENCODING=sparse, and refuses a setting it does not know", async () => {
  try {
    vi.resetModules();
    vi.stubEnv("BOTYARD_SNAPSHOT_ENCODING", "sparse");
    expect((await import("./snapshot.ts")).snapshotEncoding).toBe(sparseSnapshotEncoding);
    vi.resetModules();
    vi.stubEnv("BOTYARD_SNAPSHOT_ENCODING", "zstd");
    expect((await import("./snapshot.ts")).snapshotEncoding).toBe(legacySnapshotEncoding);
    vi.resetModules();
    vi.stubEnv("BOTYARD_SNAPSHOT_ENCODING", "lz4");
    await expect(import("./snapshot.ts")).rejects.toThrow('BOTYARD_SNAPSHOT_ENCODING must be "sparse" or "zstd"');
  } finally {
    vi.unstubAllEnvs();
    vi.resetModules();
  }
});

it("stores only the data of a sparse image and its size, and restores it sparse and identical", async () => {
  const image = join(dir, "data.img");
  const file = await open(image, "w");
  const data = Buffer.alloc(MiB, 7);
  await file.write(data, 0, MiB, 3 * MiB);
  await file.write(data, 0, 5, 30 * MiB + 17);
  await file.truncate(40 * MiB);
  await file.close();
  const bytes = await readFile(image);

  const legacy = await pack(image, legacySnapshotEncoding);
  const sparse = await pack(image, sparseSnapshotEncoding);
  expect(sparse.encoding).toBe(sparseSnapshotEncoding);
  expect(sparse.checksum).toEqual({ bytes: 40 * MiB, storedSha256: sha256(sparse.stored) });
  expect(sparse.stored.length).toBeLessThan(legacy.stored.length);

  expect((await unpack(sparse.stored, "back.img", sparseSnapshotEncoding, 40 * MiB)).sha256).toBe(sparse.checksum.storedSha256);
  expect(sha256(await readFile(join(dir, "back.img")))).toBe(sha256(bytes));
  if (process.platform === "linux") expect((await stat(join(dir, "back.img"))).blocks * 512).toBeLessThanOrEqual(MiB + 64 * KiB);
  // An image checksum counts the holes too.
  expect((await unpack(sparse.stored, "image-sum.img", sparseSnapshotEncoding, 40 * MiB, "image")).sha256).toBe(sha256(bytes));

  await expect(unpack(sparse.stored, "short.img", sparseSnapshotEncoding, 40 * MiB + 1)).rejects.toThrow("incomplete");
  await expect(unpack(sparse.stored, "long.img", sparseSnapshotEncoding, 31 * MiB)).rejects.toThrow("larger than recorded");
  // The stretch past the recorded size was refused before anything of it was written.
  expect((await stat(join(dir, "long.img"))).size).toBeLessThanOrEqual(31 * MiB);
});

it("packs an image with no blocks to its size alone in the sparse encoding", async () => {
  const image = join(dir, "empty.img");
  const file = await open(image, "w");
  await file.truncate(64 * MiB);
  await file.close();
  const sparse = await pack(image, sparseSnapshotEncoding);
  expect(sparse.checksum.bytes).toBe(64 * MiB);
  expect(sparse.stored.length).toBeLessThan(100);
  await unpack(sparse.stored, "back.img", sparseSnapshotEncoding, 64 * MiB);
  expect((await stat(join(dir, "back.img"))).size).toBe(64 * MiB);
  expect((await stat(join(dir, "back.img"))).blocks).toBe(0);
});

it("refuses a sparse stream that is malformed, overlapping, cut short or followed by more bytes", async () => {
  const data = Buffer.alloc(4, 1);
  const cases: [string, Uint8Array, string][] = [
    ["magic", sparseStream([[0, 4, data], [8, 0]], "NOTMAGIC"), "could not be unpacked"],
    ["overlap", sparseStream([[0, 4, data], [2, 4, data], [16, 0]]), "could not be unpacked"],
    ["backwards", sparseStream([[8, 4, data], [0, 4, data], [16, 0]]), "could not be unpacked"],
    ["end-before-data", sparseStream([[8, 4, data], [4, 0]]), "could not be unpacked"],
    ["beyond", sparseStream([[14, 4, data], [16, 0]]), "larger than recorded"],
    ["size-larger", sparseStream([[0, 4, data], [17, 0]]), "larger than recorded"],
    ["size-smaller", sparseStream([[0, 4, data], [15, 0]]), "incomplete"],
    ["no-end", sparseStream([[0, 4, data]]), "incomplete"],
    ["data-cut", sparseStream([[0, 4, data.subarray(0, 2)]]), "incomplete"],
    ["trailing", sparseStream([[0, 4, data], [16, 0], [0, 4, data]]), "could not be unpacked"],
    ["huge", sparseStream([[2 ** 60, 4, data], [16, 0]]), "could not be unpacked"],
    ["not-zstd", Buffer.from("plainly not zstd at all"), "could not be unpacked"],
  ];
  for (const [name, stored, message] of cases) {
    await expect(unpack(stored, `${name}.img`, sparseSnapshotEncoding, 16), name).rejects.toThrow(message);
    expect((await stat(join(dir, `${name}.img`))).size, name).toBeLessThanOrEqual(16);
  }
  // A well-formed one of the same shape is accepted.
  await unpack(sparseStream([[0, 4, data], [12, 4, data], [16, 0]]), "good.img", sparseSnapshotEncoding, 16);
  expect([...await readFile(join(dir, "good.img"))]).toEqual([1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1]);
});

/**
 * A random image: random extents of random fills (random bytes, a repeated byte, a lone byte, or
 * zeros written out) placed anywhere, often straddling 64 KiB and 1 MiB borders, in an image of
 * random size including empty, odd tails and all data.
 */
async function randomImage(path: string, random: () => number) {
  const shape = pickOne(random, ["empty", "holes", "extents", "extents", "extents", "full"] as const);
  const size = shape === "empty" ? pickOne(random, [0, 1, 4 * MiB + 3]) : pickInt(random, 6 * MiB) + pickOne(random, [0, 1, 4095, 65_537]);
  const image = Buffer.alloc(size);
  const file = await open(path, "w");
  try {
    const fill = (length: number) => {
      const kind = pickOne(random, ["random", "byte", "lone", "zeros"] as const);
      const bytes = Buffer.alloc(length);
      if (kind === "random") {
        // A local xorshift seeded from the run's generator: per-byte calls to it would be slow.
        let x = (pickInt(random, 2 ** 31) | 1) >>> 0;
        for (let i = 0; i < length; i++) {
          x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0;
          bytes[i] = x & 0xff;
        }
      }
      if (kind === "byte") bytes.fill(1 + pickInt(random, 255));
      if (kind === "lone" && length) bytes[pickInt(random, length)] = 1 + pickInt(random, 255);
      return bytes;
    };
    const place = async (offset: number, bytes: Buffer) => {
      bytes = bytes.subarray(0, Math.max(0, size - offset));
      if (!bytes.length) return;
      bytes.copy(image, offset);
      await file.write(bytes, 0, bytes.length, offset);
    };
    if (shape === "full") await place(0, fill(size));
    if (shape === "extents") {
      for (let n = pickInt(random, 12); n > 0; n--) {
        const border = pickOne(random, [64 * KiB, MiB]) * pickInt(random, Math.max(1, Math.floor(size / (64 * KiB))));
        const offset = random() < 0.5 ? Math.max(0, border - pickInt(random, 3000)) : pickInt(random, Math.max(1, size));
        await place(offset, fill(1 + pickInt(random, pickOne(random, [10, 5000, 200 * KiB, 1.5 * MiB]))));
      }
    }
    await file.truncate(size);
  } finally { await file.close(); }
  return image;
}

/** How many bytes a sparse copy may take on the host: every 64 KiB piece that holds data. */
const zeroPiece = Buffer.alloc(64 * KiB);
function dataPieceBytes(image: Buffer) {
  let bytes = 0;
  for (let at = 0; at < image.length; at += 64 * KiB) {
    const end = Math.min(image.length, at + 64 * KiB);
    if (zeroPiece.compare(image, at, end, 0, end - at) !== 0) bytes += 64 * KiB;
  }
  return bytes;
}

// Random sparse images round-trip byte for byte through both encodings, come back no less sparse
// than their data, read old-encoding output written independently of the packer, and are refused
// (never written past their size) when the stored bytes are cut short or the size is wrong.
// BOTYARD_VMGUEST_SNAPSHOT_SEED, _RUNS and _STEPS replay or widen it.
it("round-trips random sparse images byte for byte in both encodings and refuses damaged ones", async () => {
  const params = simulationParams("BOTYARD_VMGUEST_SNAPSHOT", { runs: 6, steps: 5 });
  await forEachSeed("BOTYARD_VMGUEST_SNAPSHOT", params, async (seed, random) => {
    for (let step = 0; step < params.steps; step++) {
      const tag = `${seed}-${step}`;
      const path = join(dir, `${tag}.img`);
      const image = await randomImage(path, random);
      const imageSha = sha256(image);
      const stores: [string, Uint8Array][] = [];
      for (const encoding of [legacySnapshotEncoding, sparseSnapshotEncoding]) {
        const { stored, checksum } = await pack(path, encoding);
        expect(checksum, `${tag} ${encoding}`).toEqual({ bytes: image.length, storedSha256: sha256(stored) });
        stores.push([encoding, stored]);
      }
      // The old encoding is the whole image through zstd; a reader of both reads it.
      stores.push([legacySnapshotEncoding, zstdCompressSync(image)]);
      for (const [index, [encoding, stored]] of stores.entries()) {
        const target = `${tag}-${index}.img`;
        const checksumOf = pickOne(random, ["stored", "image"] as const);
        const { sha256: got } = await unpack(stored, target, encoding, image.length, checksumOf);
        expect(got, `${tag} ${encoding}`).toBe(checksumOf === "stored" ? sha256(stored) : imageSha);
        const back = join(dir, target);
        expect(sha256(await readFile(back)), `${tag} ${encoding}`).toBe(imageSha);
        if (process.platform === "linux") expect((await stat(back)).blocks * 512, `${tag} ${encoding}`).toBeLessThanOrEqual(dataPieceBytes(image) + 64 * KiB);
        await rm(back);

        const fault = pickOne(random, ["cut", "larger", "smaller"] as const);
        const damaged = fault === "cut" ? stored.subarray(0, pickInt(random, stored.length)) : stored;
        const recorded = fault === "larger" ? image.length + 1 + pickInt(random, MiB) : fault === "smaller" ? image.length - 1 - pickInt(random, image.length) : image.length;
        if (recorded < 0) continue;
        const outcome = await unpack(damaged, `bad-${target}`, encoding, recorded).then(() => "accepted", (error: Error) => error.message);
        // Cutting at a zstd frame border can leave a stream that is still whole; nothing else is accepted.
        if (outcome === "accepted") expect(sha256(await readFile(join(dir, `bad-${target}`))), `${tag} ${encoding} ${fault}`).toBe(imageSha);
        else expect(outcome, `${tag} ${encoding} ${fault}`).toMatch(/incomplete|larger than recorded|could not be unpacked/);
        expect((await stat(join(dir, `bad-${target}`))).size, `${tag} ${encoding} ${fault}`).toBeLessThanOrEqual(Math.max(recorded, 0));
        await rm(join(dir, `bad-${target}`));
      }
      await rm(path);
    }
  });
}, 120_000);

it("packs an image that is all data in the sparse encoding without losing a byte", async () => {
  const image = join(dir, "full.img");
  const bytes = Buffer.alloc(3 * MiB + 11);
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31 + 7) & 0xff || 1;
  await writeFile(image, bytes);
  const { stored } = await pack(image, sparseSnapshotEncoding);
  await unpack(stored, "back.img", sparseSnapshotEncoding, bytes.length);
  expect(sha256(await readFile(join(dir, "back.img")))).toBe(sha256(bytes));
});
