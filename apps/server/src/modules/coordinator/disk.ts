// A computer's data disk on the host: one sparse ext4 image file, labelled kwdata.
import { execFile, execFileSync, type ChildProcess } from "node:child_process";
import { chmodSync, closeSync, constants, copyFileSync, fstatSync, ftruncateSync, openSync, readSync, rmSync, writeSync } from "node:fs";
import { chmod, copyFile, open, rename, rm, stat, type FileHandle } from "node:fs/promises";

export const MiB = 1024 ** 2;
/**
 * Longest one file system tool may run. A check or resize of a few gigabytes takes
 * seconds; one that hangs is killed rather than left holding the disk image.
 */
export const toolTimeoutMs = 150_000;
const tools = new Set<ChildProcess>();

/** Kills the file system tools still running, for a process that is about to exit. */
export function killTools() {
  for (const tool of tools) tool.kill("SIGKILL");
}

function runTool(tool: string, args: string[], env: NodeJS.ProcessEnv | undefined, timeoutMs: number) {
  return new Promise<void>((resolve, reject) => {
    const child = execFile(tool, args, { env, timeout: timeoutMs, killSignal: "SIGKILL" }, error => {
      tools.delete(child);
      if (error) reject(error);
      else resolve();
    });
    tools.add(child);
  });
}
const chunkBytes = MiB;
const pieceBytes = 64 * 1024;
/** Shared immutable 1 MiB zero buffer for fast memcmp hole detection and zero-chunk emission. */
export const zeroChunk = Buffer.alloc(chunkBytes);

/** A refusal whose message is a plain sentence made only of sizes, so it is safe to show to people. */
export class DiskError extends Error {}

export function isZero(chunk: Uint8Array) {
  const len = chunk.length;
  if (len === 0) return true;
  if (len <= chunkBytes) return zeroChunk.compare(chunk, 0, len, 0, len) === 0;
  for (let offset = 0; offset < len; offset += chunkBytes) {
    const end = Math.min(len, offset + chunkBytes);
    if (zeroChunk.compare(chunk, offset, end, 0, end - offset) !== 0) return false;
  }
  return true;
}

/**
 * The stretches of `chunk` that hold data, as [start, end) offsets into it.
 * `position` is where the chunk sits in the image: stretches are cut on 64 KiB
 * borders of the image, so a little data in a large chunk does not make all of it count.
 */
export function* dataRuns(chunk: Uint8Array, position: number): Generator<[number, number]> {
  // One pass over the chunk: each piece is compared once, in place, and a zero chunk costs no more
  // than a whole-chunk isZero would. Callers need not check the chunk for zeros first.
  let start = -1;
  for (let offset = 0; offset < chunk.length;) {
    const end = Math.min(chunk.length, offset + pieceBytes - (position + offset) % pieceBytes);
    if (zeroChunk.compare(chunk, offset, end, 0, end - offset) === 0) {
      if (start >= 0) yield [start, offset];
      start = -1;
    } else if (start < 0) start = offset;
    offset = end;
  }
  if (start >= 0) yield [start, chunk.length];
}

/**
 * Writes an image at the positions its bytes belong to and skips runs of zeros,
 * so the empty parts of a disk take no space on the host. `end` sets the length.
 */
export class SparseWriter {
  position = 0;
  private readonly file: FileHandle;
  constructor(file: FileHandle) { this.file = file; }
  async write(chunk: Uint8Array) {
    for (const [start, end] of dataRuns(chunk, this.position)) {
      for (let done = start; done < end;) {
        done += (await this.file.write(chunk, done, end - done, this.position + done)).bytesWritten;
      }
    }
    this.position += chunk.length;
  }
  end() { return this.file.truncate(this.position); }
}

/** A copy that shares the source's blocks where the file system can, and otherwise copies only what is not zeros. */
export async function copyImage(source: string, target: string) {
  try {
    await copyFile(source, target, constants.COPYFILE_FICLONE_FORCE);
    return;
  } catch {
    // No copy-on-write here (ext4, for one): try kernel hole-skipping cp on Linux, or copy by hand below.
    await rm(target, { force: true });
  }
  if (process.platform === "linux") {
    try {
      await runTool("cp", ["--sparse=always", "--reflink=auto", "--", source, target], undefined, toolTimeoutMs);
      await chmod(target, 0o600);
      return;
    } catch {
      await rm(target, { force: true });
    }
  }
  const input = await open(source, "r");
  try {
    const info = await input.stat();
    const output = await open(target, "w", 0o600);
    try {
      if (info.blocks === 0) {
        await output.truncate(info.size);
        return;
      }
      const writer = new SparseWriter(output);
      const buffer = Buffer.allocUnsafe(chunkBytes);
      for (;;) {
        const { bytesRead } = await input.read(buffer, 0, chunkBytes, writer.position);
        if (!bytesRead) break;
        await writer.write(buffer.subarray(0, bytesRead));
      }
      await writer.end();
    } finally { await output.close(); }
  } finally { await input.close(); }
}

/**
 * The same copy without yielding. The calling thread services the guest block device.
 * Holding that thread through the copy keeps the on-disk bytes stable even with multiple guest CPUs.
 */
export function copyImageSync(source: string, target: string) {
  try {
    copyFileSync(source, target, constants.COPYFILE_FICLONE_FORCE);
    return;
  } catch {
    rmSync(target, { force: true });
  }
  if (process.platform === "linux") {
    // cp skips holes with SEEK_DATA instead of reading and comparing every byte (2 GiB holding
    // 55 MiB: 0.2 s rather than 2.4 s), which matters while the guest's block I/O waits on this
    // thread. execFileSync blocks the thread just as the copy below does. The target exists
    // (0600) before cp opens it, so cp keeps that mode rather than taking the source's.
    try {
      closeSync(openSync(target, "wx", 0o600));
      execFileSync("cp", ["--sparse=always", "--reflink=auto", "--", source, target], { stdio: "ignore", timeout: toolTimeoutMs, killSignal: "SIGKILL" });
      chmodSync(target, 0o600);
      return;
    } catch {
      rmSync(target, { force: true });
    }
  }
  const input = openSync(source, "r");
  try {
    const info = fstatSync(input);
    const output = openSync(target, "w", 0o600);
    try {
      if (info.blocks === 0) {
        ftruncateSync(output, info.size);
        return;
      }
      const buffer = Buffer.allocUnsafe(chunkBytes);
      let position = 0;
      for (;;) {
        const count = readSync(input, buffer, 0, chunkBytes, position);
        if (!count) break;
        for (const [start, end] of dataRuns(buffer.subarray(0, count), position)) {
          for (let done = start; done < end;) done += writeSync(output, buffer, done, end - done, position + done);
        }
        position += count;
      }
      ftruncateSync(output, position);
    } finally { closeSync(output); }
  } finally { closeSync(input); }
}

async function setLength(path: string, bytes: number) {
  const file = await open(path, "r+");
  try { await file.truncate(bytes); } finally { await file.close(); }
}

async function syncFile(path: string) {
  const file = await open(path, "r+");
  try { await file.sync(); } finally { await file.close(); }
}

export interface PreparedDisk {
  warning?: string;
  /** The boot replaced the disk with a copy that had software installed (see chromium-upgrade.ts). */
  upgraded?: boolean;
  bytes: number;
  change: "created" | "grown" | "unchanged" | "grow-failed";
}

/**
 * Makes the image at `disk` ready to boot at `sizeMiB`: creates it, or grows a
 * smaller one with its files intact. A larger one is refused: ext4 cannot be
 * shrunk safely under a file system that may be full.
 *
 * Growing works on a copy that replaces the image only when every step
 * succeeded, so a crash or a damaged file system leaves the original as it was.
 * If the file system cannot be checked or resized, the computer still boots at
 * its old size (`grow-failed`) and the next boot tries again.
 */
export async function prepareDisk(disk: string, sizeMiB: number, env?: NodeJS.ProcessEnv, timeoutMs = toolTimeoutMs): Promise<PreparedDisk> {
  const run = (tool: string, args: string[]) => runTool(tool, args, env, timeoutMs);
  const wanted = sizeMiB * MiB;
  const tmp = `${disk}.new-${process.pid}`;
  const current = await stat(disk).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (current && current.size === wanted) return { bytes: wanted, change: "unchanged" };
  if (current && current.size > wanted) {
    const have = Math.ceil(current.size / MiB);
    throw new DiskError(`Its disk is ${have} MiB and a disk cannot be made smaller. Set the bot's disk size to ${have} MiB or more.`);
  }
  try {
    if (!current) {
      const file = await open(tmp, "wx", 0o600);
      try { await file.truncate(wanted); } finally { await file.close(); }
      // mkfs would write the journal out as zeros (64 MiB on a 2 GiB disk). The new file reads
      // as zeros already, so leaving that out is safe and a disk starts at under 2 MiB on the host.
      await run("mkfs.ext4", ["-q", "-L", "kwdata", "-E", "lazy_journal_init=1", tmp]);
      await syncFile(tmp);
      await rename(tmp, disk);
      return { bytes: wanted, change: "created" };
    }
    await copyImage(disk, tmp);
    try {
      // resize2fs wants a file system that was just checked. -p replays the journal of an
      // image copied from a running guest and repairs only what is safe; exit code 1 means it did.
      await run("e2fsck", ["-f", "-p", tmp]).catch(error => {
        if ((error as { code?: unknown }).code !== 1) throw error;
      });
      await setLength(tmp, wanted);
      await run("resize2fs", [tmp]);
    } catch {
      return { bytes: current.size, change: "grow-failed" };
    }
    await syncFile(tmp);
    await rename(tmp, disk);
    return { bytes: wanted, change: "grown" };
  } finally { await rm(tmp, { force: true }); }
}
