import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, open, readdir, readFile, readlink, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { defaultCacheDir } from "unkernel/node";
import unkernel from "unkernel/package.json" with { type: "json" };
import { z } from "zod";
import { alpineBaseSha256, chromiumPackagesURL } from "./alpine-build-inputs.ts";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const manifestSchema = z.object({
  version: z.literal(2),
  builderSha256: digest,
  unkernelVersion: z.literal(unkernel.version),
  baseSha256: z.literal(alpineBaseSha256),
  packagesSha256: digest,
  imageSha256: digest,
  size: z.number().int().positive(),
});
const buildCommand = "node apps/server/src/modules/coordinator/build-alpine-chromium.ts";
const manifestName = "alpine-chromium.json";

/** The unkernel release cache this server boots from. Its name is part of every image identity. */
export function releaseDirectory() {
  // fetchDistro uses the normalized mirror URL as its cache key when configured.
  const mirror = process.env.UNKERNEL_RELEASE_URL;
  const tag = mirror ? "url-" + createHash("sha256").update(mirror.replace(/\/*$/, "/")).digest("hex").slice(0, 12)
    : "v" + unkernel.version;
  return join(defaultCacheDir(), tag);
}

const imagePath = (directory: string, sha256: string) => join(directory, `alpine-chromium-${sha256}.ext4`);
const imageName = /^alpine-chromium-([a-f0-9]{64})\.ext4$/;

/** How a computer record names the Chromium image at `path`: its content digest. */
export function chromiumImageId(path: string) {
  const sha256 = imageName.exec(basename(path))?.[1];
  if (!sha256) throw new Error("The Chromium image path is not content-addressed.");
  return "alpine-chromium:" + sha256;
}

/** How a computer record names a stock unkernel distro: its name and the release it comes from. */
export function stockImageId(distro: string) { return `${distro}:${basename(releaseDirectory())}`; }
const packagesDigest = async () => createHash("sha256").update(await readFile(chromiumPackagesURL)).digest("hex");

// Builder and installer changes can change the filesystem even with the same packages.
async function builderDigest() {
  const hash = createHash("sha256");
  for (const name of ["alpine-build-inputs.ts", "alpine-repository-archive.ts", "build-alpine-chromium.ts", "install-alpine-chromium.ts"]) {
    hash.update(await readFile(new URL(name, import.meta.url))).update("\0");
  }
  return hash.digest("hex");
}

async function inspectImage(path: string, expectedSize?: number) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || (expectedSize !== undefined && info.size !== expectedSize)) {
      throw new Error("The image has the wrong file type or size.");
    }
    const magic = Buffer.alloc(2);
    await file.read(magic, 0, 2, 1080);
    if (magic.readUInt16LE() !== 0xef53) throw new Error("The image has no ext4 superblock.");
    const hash = createHash("sha256");
    for await (const chunk of file.createReadStream({ start: 0, autoClose: false })) hash.update(chunk);
    return { size: info.size, imageSha256: hash.digest("hex") };
  } finally { await file.close(); }
}

export async function publishChromiumImage(base: string, image: string, packagesSha256: string) {
  const directory = dirname(base);
  if (packagesSha256 !== await packagesDigest()) throw new Error("The installed Alpine package list differs from the lock.");
  const identity = await inspectImage(image);
  const target = imagePath(directory, identity.imageSha256);
  // Never replace an inode in use by a booting VM. Readers of either manifest keep a valid path.
  try { await link(image, target); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const existing = await inspectImage(target, identity.size);
    if (existing.imageSha256 !== identity.imageSha256) throw new Error(`The existing image is corrupt. Remove ${target} and rebuild.`);
  }
  const manifest = { version: 2, builderSha256: await builderDigest(), unkernelVersion: unkernel.version, baseSha256: alpineBaseSha256, packagesSha256, ...identity };
  const temporary = join(directory, `.${manifestName}-${randomUUID()}`);
  try {
    await writeFile(temporary, JSON.stringify(manifest) + "\n", { flag: "wx" });
    await rename(temporary, join(directory, manifestName));
  } finally { await rm(temporary, { force: true }); }
  return target;
}

// Share the expensive full-file read across concurrent and subsequent boots. A manifest change
// still gets checked on every boot, and replacing or modifying an image changes its stamp.
let verified: { stamp: string; path: string; result: Promise<void> } | undefined;
async function verifyImage(path: string, size: number, sha256: string) {
  const info = await lstat(path, { bigint: true });
  if (!info.isFile() || info.size !== BigInt(size)) throw new Error("The image has the wrong file type or size.");
  const stamp = [info.dev, info.ino, info.size, info.ctimeNs].join("/");
  if (verified?.path === path && verified.stamp === stamp) return verified.result;
  const result = inspectImage(path, size).then(identity => {
    if (identity.imageSha256 !== sha256) throw new Error("The image checksum differs.");
  });
  verified = { stamp, path, result };
  try { await result; }
  catch (error) {
    if (verified?.result === result) verified = undefined;
    throw error;
  }
}

async function optionalStat(path: string) {
  try { return await lstat(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export async function preparedChromiumImage() {
  const directory = releaseDirectory();
  const path = join(directory, manifestName);
  const info = await optionalStat(path);
  if (!info) {
    if (await optionalStat(join(directory, "alpine-chromium.ext4"))) {
      throw new Error(`The cached Chromium image lacks a build manifest. Run ${buildCommand} from the repository root.`);
    }
    return undefined;
  }
  try {
    if (!info.isFile()) throw new Error("The manifest must be a regular file.");
    const manifest = manifestSchema.parse(JSON.parse(await readFile(path, "utf8")));
    if (manifest.builderSha256 !== await builderDigest()) throw new Error("The image build instructions have changed.");
    if (manifest.packagesSha256 !== await packagesDigest()) throw new Error("The package lock has changed.");
    const image = imagePath(directory, manifest.imageSha256);
    await verifyImage(image, manifest.size, manifest.imageSha256);
    return image;
  } catch (cause) {
    throw new Error(`The cached Chromium image is invalid or stale. Run ${buildCommand} from the repository root.`, { cause });
  }
}

export async function requireChromiumImage() {
  const image = await preparedChromiumImage();
  if (!image) throw new Error(`The Alpine Chromium image is missing. Run ${buildCommand} from the repository root.`);
  return image;
}

/** Every file any process on this host has open, as far as this user may see. */
async function openFiles() {
  const paths = new Set<string>();
  // Processes and descriptors can disappear during the walk, and other users' are hidden.
  const gone = (error: unknown) => {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "EACCES" && code !== "EPERM" && code !== "ESRCH") throw error;
    return undefined;
  };
  for (const pid of await readdir("/proc")) {
    if (!/^\d+$/.test(pid)) continue;
    const entries = await readdir(`/proc/${pid}/fd`).catch(gone) ?? [];
    for (const entry of entries) {
      const target = await readlink(`/proc/${pid}/fd/${entry}`).catch(gone);
      if (target) paths.add(target);
    }
  }
  return paths;
}

async function readCurrentImage(directory: string) {
  try {
    const manifest = z.object({ imageSha256: digest }).parse(JSON.parse(await readFile(join(directory, manifestName), "utf8")));
    return imagePath(directory, manifest.imageSha256);
  } catch (cause) {
    throw new Error(`There is no readable image manifest in ${directory}, so no image is known to be current. Run ${buildCommand} first.`, { cause });
  }
}

export interface PruneResult { current: string; removed: string[]; inUse: string[] }

/**
 * Deletes the Chromium images in this release's cache that its manifest no longer names
 * and that no process has open: images of earlier builds that running computers have let go.
 * Skips files modified at or after prune started and re-reads the manifest before each delete
 * so a concurrent publish cannot lose its new image. Linux only (it reads /proc).
 */
export async function pruneChromiumImages({
  dryRun = false,
  beforeDelete,
}: { dryRun?: boolean; beforeDelete?: (path: string) => Promise<void> | void } = {}): Promise<PruneResult> {
  if (process.platform !== "linux") throw new Error("Pruning images needs /proc, so it runs on Linux only.");
  const directory = releaseDirectory();
  // Sub-millisecond, like file times: Date.now() would count a file written earlier in the same millisecond as newer.
  const startedAt = performance.timeOrigin + performance.now();
  const initialCurrent = await readCurrentImage(directory);
  let current = initialCurrent;
  const open = await openFiles();
  const result: PruneResult = { current, removed: [], inUse: [] };
  for (const name of (await readdir(directory)).sort()) {
    // The unversioned name is what builds before content addressing wrote.
    if (!imageName.test(name) && name !== "alpine-chromium.ext4") continue;
    const path = join(directory, name);
    if (path === initialCurrent || path === current) continue;
    if (open.has(path)) { result.inUse.push(path); continue; }
    await beforeDelete?.(path);
    const info = await optionalStat(path);
    if (!info || info.mtimeMs >= startedAt || info.ctimeMs >= startedAt) continue;
    current = await readCurrentImage(directory);
    result.current = current;
    if (path === current) continue;
    if (!dryRun) await rm(path, { force: true });
    result.removed.push(path);
  }
  return result;
}
