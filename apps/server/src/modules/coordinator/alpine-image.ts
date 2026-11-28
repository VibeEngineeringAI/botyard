import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, open, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { defaultCacheDir } from "unkernel/node";
import unkernel from "unkernel/package.json" with { type: "json" };
import { z } from "zod";
import { alpineBaseSha256, chromiumPackagesURL } from "./alpine-build-inputs.ts";

const digestPattern = /^[a-f0-9]{64}$/;
const digest = z.string().regex(digestPattern);
const manifestSchema = z.object({
  version: z.literal(2),
  builderSha256: digest,
  unkernelVersion: z.literal(unkernel.version),
  baseSha256: z.literal(alpineBaseSha256),
  packagesSha256: digest,
  imageSha256: digest,
  size: z.number().int().positive(),
  artifactVersion: z.string().min(1).optional(),
});
const buildCommand = "node apps/server/src/modules/coordinator/build-alpine-chromium.ts";
const manifestName = "alpine-chromium.json";
const imageFilePattern = /^alpine-chromium-[a-f0-9]{64}\.ext4$/;

function releaseDirectory() {
  // fetchDistro uses the normalized mirror URL as its cache key when configured.
  const mirror = process.env.UNKERNEL_RELEASE_URL;
  const tag = mirror ? "url-" + createHash("sha256").update(mirror.replace(/\/*$/, "/")).digest("hex").slice(0, 12)
    : "v" + unkernel.version;
  return join(defaultCacheDir(), tag);
}

const imagePath = (directory: string, sha256: string) => join(directory, `alpine-chromium-${sha256}.ext4`);

// Cache builder and package lock digests per process instead of re-reading and hashing 5 files on every boot.
let cachedPackagesDigest: Promise<string> | undefined;
function packagesDigest() {
  cachedPackagesDigest ??= readFile(chromiumPackagesURL)
    .then(data => createHash("sha256").update(data).digest("hex"))
    .catch(error => { cachedPackagesDigest = undefined; throw error; });
  return cachedPackagesDigest;
}

// Builder and installer changes can change the filesystem even with the same packages.
let cachedBuilderDigest: Promise<string> | undefined;
function builderDigest() {
  cachedBuilderDigest ??= (async () => {
    const hash = createHash("sha256");
    for (const name of ["alpine-build-inputs.ts", "alpine-repository-archive.ts", "build-alpine-chromium.ts", "install-alpine-chromium.ts"]) {
      hash.update(await readFile(new URL(name, import.meta.url))).update("\0");
    }
    return hash.digest("hex");
  })().catch(error => { cachedBuilderDigest = undefined; throw error; });
  return cachedBuilderDigest;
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

const publishLockDbName = ".alpine-publish.lock.db";
const PUBLISH_LOCK_TIMEOUT_MS = 60_000;
const inProcessPublishLocks = new Set<string>();

function isSqliteBusyError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { errcode?: unknown; message?: unknown };
  if (typeof err.errcode === "number") {
    const base = err.errcode & 0xff;
    if (base === 5 || base === 6) return true;
  }
  return typeof err.message === "string" && /database (?:is|table is) locked/i.test(err.message);
}

/**
 * Serializes Alpine image publication and GC across both in-process callers and OS processes
 * using a kernel-enforced SQLite rollback-journal `BEGIN EXCLUSIVE` lock.
 * Because the OS kernel owns the underlying POSIX `fcntl` lock on the open file descriptor,
 * a crashed or SIGKILLed process releases the lock instantaneously with no stale lockfiles
 * or pathname reclamation races.
 */
export async function withPublishLock<T>(
  directory: string,
  fn: () => Promise<T>,
  options: { timeoutMs?: number } = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? PUBLISH_LOCK_TIMEOUT_MS;
  const lockPath = resolve(join(directory, publishLockDbName));
  const deadline = Date.now() + timeoutMs;
  let attempt = 0;

  while (true) {
    if (inProcessPublishLocks.has(lockPath)) {
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for Alpine image publish lock: ${lockPath}`);
      }
      attempt++;
      const delay = Math.min(50, 10 * attempt) + Math.floor(Math.random() * 10);
      await new Promise((r) => setTimeout(r, delay));
      continue;
    }

    inProcessPublishLocks.add(lockPath);
    let db: DatabaseSync | undefined;
    let acquired = false;
    try {
      db = new DatabaseSync(lockPath);
      db.exec("PRAGMA busy_timeout = 0");
      db.exec("PRAGMA journal_mode = DELETE");
      db.exec("BEGIN EXCLUSIVE");
      acquired = true;
      db.exec("CREATE TABLE IF NOT EXISTS lock (id INTEGER PRIMARY KEY)");
    } catch (error) {
      if (db) {
        if (acquired) {
          try { db.exec("ROLLBACK"); } catch { /* ignore */ }
        }
        try { db.close(); } catch { /* ignore */ }
      }
      inProcessPublishLocks.delete(lockPath);
      if (isSqliteBusyError(error)) {
        if (Date.now() >= deadline) {
          throw new Error(`Timed out waiting for Alpine image publish lock: ${lockPath}`);
        }
        attempt++;
        const delay = Math.min(50, 10 * attempt) + Math.floor(Math.random() * 10);
        await new Promise((r) => setTimeout(r, delay));
        continue;
      }
      throw error;
    }

    let succeeded = false;
    try {
      const result = await fn();
      succeeded = true;
      return result;
    } finally {
      try {
        db.exec(succeeded ? "COMMIT" : "ROLLBACK");
      } catch {
        try { db.exec("ROLLBACK"); } catch { /* ignore */ }
      } finally {
        try { db.close(); } catch { /* ignore */ }
        inProcessPublishLocks.delete(lockPath);
      }
    }
  }
}

async function readManifestImageName(manifestPath: string): Promise<string | undefined> {
  try {
    const raw = JSON.parse(await readFile(manifestPath, "utf8")) as { imageSha256?: unknown };
    if (typeof raw.imageSha256 === "string" && digestPattern.test(raw.imageSha256)) {
      return `alpine-chromium-${raw.imageSha256}.ext4`;
    }
  } catch {
    // Missing or unreadable prior manifest.
  }
  return undefined;
}

async function gcOlderImages(directory: string, currentName: string, previousName: string | undefined) {
  const keep = new Set<string>([currentName]);
  if (previousName) keep.add(previousName);

  const entries = await readdir(directory).catch(() => [] as string[]);
  for (const name of entries) {
    if (!imageFilePattern.test(name) || keep.has(name)) continue;
    await rm(join(directory, name), { force: true }).catch(() => {});
  }
}

export async function publishChromiumImage(
  base: string,
  image: string,
  packagesSha256: string,
  options: { artifactVersion?: string } = {},
) {
  const directory = dirname(base);
  if (packagesSha256 !== await packagesDigest()) throw new Error("The installed Alpine package list differs from the lock.");
  const identity = await inspectImage(image);
  const target = imagePath(directory, identity.imageSha256);
  const targetName = basename(target);
  const artifactVersion = options.artifactVersion ?? process.env.BOTYARD_ALPINE_ARTIFACT_VERSION?.trim() ?? undefined;
  const manifest = {
    version: 2,
    builderSha256: await builderDigest(),
    unkernelVersion: unkernel.version,
    baseSha256: alpineBaseSha256,
    packagesSha256,
    ...identity,
    ...(artifactVersion ? { artifactVersion } : {}),
  };

  // Serialize linking, manifest read/replace, and old-image GC across processes sharing `directory`.
  return withPublishLock(directory, async () => {
    // Never replace an inode in use by a booting VM. Readers of either manifest keep a valid path.
    try { await link(image, target); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const existing = await inspectImage(target, identity.size);
      if (existing.imageSha256 !== identity.imageSha256) throw new Error(`The existing image is corrupt. Remove ${target} and rebuild.`);
    }
    const manifestPath = join(directory, manifestName);
    const temporary = join(directory, `.${manifestName}-${randomUUID()}`);
    let previousName: string | undefined;
    try {
      await writeFile(temporary, JSON.stringify(manifest) + "\n", { flag: "wx" });
      previousName = await readManifestImageName(manifestPath);
      await rename(temporary, manifestPath);
    } finally { await rm(temporary, { force: true }); }
    await gcOlderImages(directory, targetName, previousName);
    return target;
  });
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
  const pinnedSha256 = process.env.BOTYARD_ALPINE_IMAGE_SHA256?.trim().toLowerCase() || undefined;
  if (pinnedSha256 && !digestPattern.test(pinnedSha256)) {
    throw new Error("BOTYARD_ALPINE_IMAGE_SHA256 must be a 64-character hex SHA-256 digest.");
  }

  const path = join(directory, manifestName);
  const info = await optionalStat(path);
  if (!info) {
    if (pinnedSha256) {
      const pinnedImage = imagePath(directory, pinnedSha256);
      const imageInfo = await optionalStat(pinnedImage);
      if (!imageInfo) return undefined;
      try {
        if (!imageInfo.isFile()) throw new Error("The pinned image must be a regular file.");
        await verifyImage(pinnedImage, imageInfo.size, pinnedSha256);
        return pinnedImage;
      } catch (cause) {
        throw new Error(`The cached Chromium image is invalid or stale. Run ${buildCommand} from the repository root.`, { cause });
      }
    }
    if (await optionalStat(join(directory, "alpine-chromium.ext4"))) {
      throw new Error(`The cached Chromium image lacks a build manifest. Run ${buildCommand} from the repository root.`);
    }
    return undefined;
  }
  try {
    if (!info.isFile()) throw new Error("The manifest must be a regular file.");
    const manifest = manifestSchema.parse(JSON.parse(await readFile(path, "utf8")));
    if (pinnedSha256) {
      if (manifest.imageSha256 !== pinnedSha256) {
        throw new Error("The cached Chromium image digest does not match BOTYARD_ALPINE_IMAGE_SHA256.");
      }
      const image = imagePath(directory, pinnedSha256);
      await verifyImage(image, manifest.size, pinnedSha256);
      return image;
    }
    const pinnedVersion = process.env.BOTYARD_ALPINE_ARTIFACT_VERSION?.trim() || undefined;
    if (pinnedVersion) {
      if (manifest.artifactVersion !== pinnedVersion) {
        throw new Error("The cached Chromium image artifactVersion does not match BOTYARD_ALPINE_ARTIFACT_VERSION.");
      }
    } else if (manifest.builderSha256 !== await builderDigest()) {
      throw new Error("The image build instructions have changed.");
    }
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
