import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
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

function releaseDirectory() {
  // fetchDistro uses the normalized mirror URL as its cache key when configured.
  const mirror = process.env.UNKERNEL_RELEASE_URL;
  const tag = mirror ? "url-" + createHash("sha256").update(mirror.replace(/\/*$/, "/")).digest("hex").slice(0, 12)
    : "v" + unkernel.version;
  return join(defaultCacheDir(), tag);
}

const imagePath = (directory: string, sha256: string) => join(directory, `alpine-chromium-${sha256}.ext4`);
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
