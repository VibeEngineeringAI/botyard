// The stamp next to a local disk image (`<image>.stamp`) records which snapshot it holds,
// or that a boot has mutated it since (`dirty` with the booting incarnation as `generation`).
// Images written before stamps existed carry only a `<image>.etag` file, still honoured on read.
import { randomBytes } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";

export interface DiskStamp {
  key?: string;
  sha256?: string;
  etag?: string;
  dirty?: boolean;
  generation?: string;
}

/** Undefined when the image has no stamp at all. A corrupt stamp reads as `{}` (matches nothing). Other I/O errors throw. */
export async function readDiskStamp(image: string): Promise<DiskStamp | undefined> {
  try {
    const value: unknown = JSON.parse(await readFile(image + ".stamp", "utf8"));
    if (value && typeof value === "object") {
      const { key, sha256, etag, dirty, generation } = value as Record<string, unknown>;
      return {
        ...(typeof key === "string" ? { key } : {}),
        ...(typeof sha256 === "string" ? { sha256 } : {}),
        ...(typeof etag === "string" ? { etag } : {}),
        ...(typeof dirty === "boolean" ? { dirty } : {}),
        ...(typeof generation === "string" ? { generation } : {}),
      };
    }
    return {};
  } catch (error) {
    if (error instanceof SyntaxError) return {};
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  try {
    return { etag: await readFile(image + ".etag", "utf8") };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Replaces the stamp atomically (a reader sees the old or the new one, never a torn write) and drops any legacy `.etag`. */
export async function writeDiskStamp(image: string, value: DiskStamp): Promise<void> {
  const working = `${image}.stamp-${randomBytes(6).toString("hex")}`;
  try {
    await writeFile(working, JSON.stringify(value), { mode: 0o600 });
    await rename(working, image + ".stamp");
    await rm(image + ".etag", { force: true });
  } catch (error) {
    await rm(working, { force: true });
    throw error;
  }
}

export async function clearDiskStamp(image: string): Promise<void> {
  await Promise.all([
    rm(image + ".stamp", { force: true }),
    rm(image + ".etag", { force: true }),
  ]);
}
