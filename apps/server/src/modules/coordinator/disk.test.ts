import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, open, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { copyImage, copyImageSync, dataRuns, DiskError, isZero, MiB, prepareDisk } from "./disk.ts";
import { packImage, stallTimer, unpackImage } from "./snapshot.ts";

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "botyard-disk-")); });
afterEach(() => rm(dir, { recursive: true, force: true }));

const sha256 = async (path: string) => createHash("sha256").update(await readFile(path)).digest("hex");
const allocated = async (path: string) => (await stat(path)).blocks * 512;
// Linux ext4/btrfs/xfs keeps 40 MiB sparse files with 2 MiB of data under 4 MiB on disk.
// macOS APFS uses coarser sparse block allocation granularity (~14 MiB on a 40 MiB file even with
// zero-block skipping), so enforce strictly sparse allocation (< 20 MiB, under half the image) there.
const sparse40MiBLimit = process.platform === "linux" ? 4 * MiB : 20 * MiB;
const hasE2fsprogs = (() => {
  try { execFileSync("mkfs.ext4", ["-V"], { stdio: "ignore" }); execFileSync("resize2fs", [], { stdio: "ignore" }); }
  catch (error) { return (error as { code?: unknown }).code !== "ENOENT"; }
  return true;
})();

/** A 40 MiB file: two megabytes of data, far apart, and holes around them. */
async function sparseImage(path: string) {
  const file = await open(path, "w");
  await file.write(randomBytes(MiB), 0, MiB, 3 * MiB);
  await file.write(randomBytes(MiB), 0, MiB, 30 * MiB + 17);
  await file.truncate(40 * MiB);
  await file.close();
}

it("tells zeros from data across chunk borders", () => {
  expect(isZero(new Uint8Array(0))).toBe(true);
  expect(isZero(new Uint8Array(3 * MiB + 5))).toBe(true);
  const late = new Uint8Array(3 * MiB + 5);
  late[late.length - 1] = 1;
  expect(isZero(late)).toBe(false);
});

it("finds the data in a chunk on 64 KiB borders of the image", () => {
  const chunk = new Uint8Array(300 * 1024);
  chunk[70 * 1024] = 1;
  chunk[299 * 1024] = 1;
  // The chunk starts 4 KiB before a border, so its first piece is 4 KiB long.
  expect([...dataRuns(chunk, 60 * 1024)]).toEqual([[68 * 1024, 132 * 1024], [260 * 1024, 300 * 1024]]);
  expect([...dataRuns(new Uint8Array(1000), 5)]).toEqual([]);
  chunk.fill(1);
  expect([...dataRuns(chunk, 0)]).toEqual([[0, 300 * 1024]]);
});

it("copies an image byte for byte without filling in its holes", async () => {
  const source = join(dir, "data.img");
  await sparseImage(source);
  await copyImage(source, join(dir, "async.img"));
  copyImageSync(source, join(dir, "sync.img"));
  for (const copy of ["async.img", "sync.img"]) {
    expect(await sha256(join(dir, copy))).toBe(await sha256(source));
    expect((await stat(join(dir, copy))).size).toBe(40 * MiB);
    // Shared blocks on a copy-on-write file system, two megabytes written on Linux, under half the image on APFS.
    expect(await allocated(join(dir, copy))).toBeLessThan(sparse40MiBLimit);
  }
}, 15_000);

it("packs an image to a fraction of its size in one read, checksums what it stores, and unpacks it sparse and identical", async () => {
  const image = join(dir, "data.img");
  await sparseImage(image);
  const imageSha = await sha256(image);
  const packed = packImage(image);
  const stored = Buffer.from(await new Response(packed.body).arrayBuffer());
  const checksum = await packed.checksum;
  expect(checksum).toEqual({ bytes: 40 * MiB, storedSha256: createHash("sha256").update(stored).digest("hex") });
  expect(stored.length).toBeLessThan(2.1 * MiB);
  // Nothing was written next to the image on the way.
  expect(await readdir(dir)).toEqual(["data.img"]);

  const unpack = (target: string, bytes: number, encoding: string | undefined, source: Uint8Array = stored) =>
    unpackImage(new Blob([source as BlobPart]).stream(), join(dir, target),
      { encoding, imageBytes: bytes, checksumOf: encoding ? "stored" : "image", signal: new AbortController().signal, onProgress() {} });
  expect((await unpack("back.img", 40 * MiB, "zstd")).sha256).toBe(checksum.storedSha256);
  expect(await sha256(join(dir, "back.img"))).toBe(imageSha);
  expect(await allocated(join(dir, "back.img"))).toBeLessThan(sparse40MiBLimit);

  // A plain image, as stored before snapshots were compressed, comes back sparse too.
  const plain = await readFile(image);
  expect((await unpack("plain.img", 40 * MiB, undefined, plain)).sha256).toBe(imageSha);
  expect(await sha256(join(dir, "plain.img"))).toBe(await sha256(image));
  expect(await allocated(join(dir, "plain.img"))).toBeLessThan(sparse40MiBLimit);

  await expect(unpack("short.img", 40 * MiB + 1, "zstd")).rejects.toThrow("incomplete");
  await expect(unpack("long.img", 40 * MiB - 1, "zstd")).rejects.toThrow("larger than recorded");
  // Stopped at the recorded size: the megabyte that would cross it is never written.
  expect((await stat(join(dir, "long.img"))).size).toBeLessThan(40 * MiB);
  await expect(unpack("odd.img", 40 * MiB, "gzip")).rejects.toThrow("does not know");
}, 15_000);

it("gives up a transfer only when it stops moving", async () => {
  const stall = stallTimer(40, "It stalled.");
  const moving = setInterval(stall.touch, 10);
  await new Promise(resolve => setTimeout(resolve, 120));
  expect(stall.signal.aborted).toBe(false);
  clearInterval(moving);
  await expect(stall.expired).rejects.toThrow("It stalled.");
  expect(stall.signal.aborted).toBe(true);
  expect((stall.signal.reason as Error).message).toBe("It stalled.");
  // Stopping a timer that was never hit leaves nothing behind to reject.
  const quiet = stallTimer(20, "Never.");
  quiet.stop();
  await new Promise(resolve => setTimeout(resolve, 40));
  expect(quiet.signal.aborted).toBe(false);
});

it("refuses to make a disk smaller, in a sentence, and leaves it alone", async () => {
  const disk = join(dir, "data.img");
  await writeFile(disk, "");
  const file = await open(disk, "r+");
  await file.truncate(128 * MiB);
  await file.close();
  const refusal = await prepareDisk(disk, 64).catch(error => error);
  expect(refusal).toBeInstanceOf(DiskError);
  expect(refusal.message).toBe("Its disk is 128 MiB and a disk cannot be made smaller. Set the bot's disk size to 128 MiB or more.");
  expect((await stat(disk)).size).toBe(128 * MiB);
  expect(await prepareDisk(disk, 128)).toEqual({ bytes: 128 * MiB, change: "unchanged" });
  expect(await readdir(dir)).toEqual(["data.img"]);
});

it("boots a disk at its old size when it cannot be grown, without touching it", async () => {
  // Not a file system at all, so the check before the resize fails (or the tools are missing).
  const disk = join(dir, "data.img");
  await writeFile(disk, randomBytes(MiB));
  const before = await sha256(disk);
  expect(await prepareDisk(disk, 8)).toEqual({ bytes: MiB, change: "grow-failed" });
  expect(await sha256(disk)).toBe(before);
  expect(await readdir(dir)).toEqual(["data.img"]);
});

it.skipIf(!hasE2fsprogs)("creates a sparse ext4 disk and grows it in place with its files intact", async () => {
  const disk = join(dir, "data.img");
  expect(await prepareDisk(disk, 64)).toEqual({ bytes: 64 * MiB, change: "created" });
  expect(await allocated(disk)).toBeLessThan(4 * MiB);
  const label = () => execFileSync("e2label", [disk]).toString().trim();
  expect(label()).toBe("kwdata");
  // debugfs writes a file into the image without mounting it.
  const payload = join(dir, "payload");
  await writeFile(payload, randomBytes(3 * MiB));
  execFileSync("debugfs", ["-w", "-R", `write ${payload} payload`, disk], { stdio: "ignore" });

  expect(await prepareDisk(disk, 512)).toEqual({ bytes: 512 * MiB, change: "grown" });
  expect((await stat(disk)).size).toBe(512 * MiB);
  expect(await allocated(disk)).toBeLessThan(64 * MiB);
  const blocks = execFileSync("dumpe2fs", ["-h", disk], { stdio: ["ignore", "pipe", "ignore"] }).toString();
  const count = Number(/^Block count:\s+(\d+)/m.exec(blocks)![1]) * Number(/^Block size:\s+(\d+)/m.exec(blocks)![1]);
  expect(count).toBe(512 * MiB);
  expect(label()).toBe("kwdata");
  const out = join(dir, "out");
  execFileSync("debugfs", ["-R", `dump payload ${out}`, disk], { stdio: "ignore" });
  expect(await sha256(out)).toBe(await sha256(payload));
  // The grown file system is clean.
  execFileSync("e2fsck", ["-f", "-n", disk], { stdio: "ignore" });
  expect((await readdir(dir)).sort()).toEqual(["data.img", "out", "payload"]);
});

it("fails the reader of a packed image when the image cannot be read or the transfer is given up", async () => {
  await expect(new Response(packImage(join(dir, "missing.img")).body).arrayBuffer()).rejects.toThrow();
  const image = join(dir, "data.img");
  await writeFile(image, randomBytes(8 * MiB));
  const packed = packImage(image);
  const reader = packed.body.getReader();
  await reader.read();
  packed.destroy();
  await expect((async () => { for (;;) if ((await reader.read()).done) return "ended"; })()).rejects.toThrow();
});

/** A stand-in for a file system tool that hangs, writing its pid to `pidFile` first. */
async function hangingTool(bin: string, name: string, pidFile: string) {
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, name), `#!/bin/sh\necho $$ > "${pidFile}"\nexec sleep 60\n`);
  await chmod(join(bin, name), 0o755);
}

function alive(pid: number) {
  try { process.kill(pid, 0); return true; }
  catch { return false; }
}

it("kills a file system tool that hangs, and boots the disk at its old size", async () => {
  const bin = join(dir, "bin");
  const pidFile = join(dir, "e2fsck.pid");
  await hangingTool(bin, "e2fsck", pidFile);
  const disk = join(dir, "data.img");
  await writeFile(disk, randomBytes(MiB));
  const started = Date.now();
  expect(await prepareDisk(disk, 8, { PATH: `${bin}:${process.env.PATH}` }, 1000)).toEqual({ bytes: MiB, change: "grow-failed" });
  expect(Date.now() - started).toBeLessThan(10_000);
  const pid = Number((await readFile(pidFile, "utf8")).trim());
  expect(pid).toBeGreaterThan(0);
  expect(alive(pid)).toBe(false);
  expect((await readdir(dir)).sort()).toEqual(["bin", "data.img", "e2fsck.pid"]);
});

it("fast-paths completely unallocated sparse images in copyImage, copyImageSync, and packImage", async () => {
  const source = join(dir, "empty.img");
  const fh = await open(source, "w");
  await fh.truncate(8 * MiB);
  await fh.close();

  const sourceSha = await sha256(source);
  await copyImage(source, join(dir, "empty-async.img"));
  copyImageSync(source, join(dir, "empty-sync.img"));
  for (const name of ["empty-async.img", "empty-sync.img"]) {
    expect((await stat(join(dir, name))).size).toBe(8 * MiB);
    expect(await sha256(join(dir, name))).toBe(sourceSha);
  }

  const packed = packImage(source);
  const stored = Buffer.from(await new Response(packed.body).arrayBuffer());
  const checksum = await packed.checksum;
  expect(checksum).toEqual({ bytes: 8 * MiB, storedSha256: createHash("sha256").update(stored).digest("hex") });
  expect(stored.length).toBeLessThan(64 * 1024);

  const unpacked = await unpackImage(
    new Blob([stored as BlobPart]).stream(),
    join(dir, "empty-back.img"),
    { encoding: "zstd", imageBytes: 8 * MiB, checksumOf: "stored", signal: new AbortController().signal, onProgress() {} },
  );
  expect(unpacked.sha256).toBe(checksum.storedSha256);
  expect(await sha256(join(dir, "empty-back.img"))).toBe(sourceSha);
});

it("fsyncs and atomically installs a newly created disk in prepareDisk", async () => {
  const bin = join(dir, "bin");
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, "mkfs.ext4"), "#!/bin/sh\nexit 0\n");
  await chmod(join(bin, "mkfs.ext4"), 0o755);

  const disk = join(dir, "created.img");
  expect(await prepareDisk(disk, 4, { PATH: `${bin}:${process.env.PATH}` })).toEqual({ bytes: 4 * MiB, change: "created" });
  expect((await stat(disk)).size).toBe(4 * MiB);
  expect((await readdir(dir)).sort()).toEqual(["bin", "created.img"]);
});
