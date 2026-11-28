import { createHash } from "node:crypto";
import { mkdir, mkdtemp, open, readdir, readFile, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import unkernel from "unkernel/package.json" with { type: "json" };
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { chromiumImageId, preparedChromiumImage, pruneChromiumImages, publishChromiumImage, requireChromiumImage, stockImageId } from "./alpine-image.ts";
import { chromiumPackagesURL } from "./alpine-build-inputs.ts";

let cache: string;
let directory: string;
beforeEach(async () => {
  cache = await mkdtemp(join(tmpdir(), "botyard-images-"));
  vi.stubEnv("UNKERNEL_CACHE_DIR", cache);
  vi.stubEnv("UNKERNEL_RELEASE_URL", "");
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
  directory = join(cache, "v" + unkernel.version);
  await mkdir(directory);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(cache, { recursive: true, force: true });
});

async function publish(seed: number) {
  const bytes = Buffer.alloc(4096, seed);
  bytes.writeUInt16LE(0xef53, 1080);
  const file = join(directory, `scratch-${seed}`);
  await writeFile(file, bytes);
  const lock = createHash("sha256").update(await readFile(chromiumPackagesURL)).digest("hex");
  return publishChromiumImage(join(directory, "alpine.erofs"), file, lock);
}

it("retains both verified immutable images across simultaneous publications", async () => {
  const targets = await Promise.all([publish(1), publish(2)]);
  expect(targets).toContain(await preparedChromiumImage());
  for (const target of targets) expect(await readFile(target)).toHaveLength(4096);
  expect(fetch).not.toHaveBeenCalled();
});

it("uses unkernel's mirror-specific cache directory without requesting the index", async () => {
  vi.stubEnv("UNKERNEL_RELEASE_URL", "https://mirror.invalid/releases///");
  directory = join(cache, "url-" + createHash("sha256").update("https://mirror.invalid/releases/").digest("hex").slice(0, 12));
  await mkdir(directory);
  expect(await publish(1)).toBe(await requireChromiumImage());
  expect(fetch).not.toHaveBeenCalled();
});

it("requires an image for preflight and lets a fresh native install select stock Alpine", async () => {
  await expect(requireChromiumImage()).rejects.toThrow(/missing.*build-alpine-chromium/);
  expect(fetch).not.toHaveBeenCalled();
  expect(await preparedChromiumImage()).toBeUndefined();
  expect(fetch).not.toHaveBeenCalled();
});

it("rejects a same-size corrupted image and a legacy unverified image", async () => {
  const target = await publish(1);
  expect(await requireChromiumImage()).toBe(target);
  const corrupted = await readFile(target);
  corrupted[2000] = 25;
  await writeFile(target, corrupted);
  await expect(preparedChromiumImage()).rejects.toThrow(/invalid or stale/);
  await rm(join(directory, "alpine-chromium.json"));
  await writeFile(join(directory, "alpine-chromium.ext4"), "legacy");
  await expect(preparedChromiumImage()).rejects.toThrow(/lacks a build manifest/);
  expect(fetch).not.toHaveBeenCalled();
});

it.each(["builderSha256", "baseSha256", "packagesSha256", "unkernelVersion", "imageSha256"])("rejects a changed %s", async field => {
  await publish(1);
  const path = join(directory, "alpine-chromium.json");
  const manifest = JSON.parse(await readFile(path, "utf8"));
  manifest[field] = "0".repeat(64);
  await writeFile(path, JSON.stringify(manifest));
  await expect(preparedChromiumImage()).rejects.toThrow(/invalid or stale/);
  expect(fetch).not.toHaveBeenCalled();
});

it("revalidates an atomically replaced image even with the original size and mtime", async () => {
  const target = await publish(1);
  expect(await requireChromiumImage()).toBe(target);
  const { atime, mtime } = await stat(target);
  const replacement = join(directory, "replacement");
  const bytes = await readFile(target);
  bytes[2001] = 42;
  await writeFile(replacement, bytes);
  await utimes(replacement, atime, mtime);
  await rename(replacement, target);
  await expect(requireChromiumImage()).rejects.toThrow(/invalid or stale/);
});

it("rejects symlink and directory candidates", async () => {
  const target = await publish(1);
  await rename(target, join(directory, "blob"));
  await symlink(join(directory, "blob"), target);
  await expect(requireChromiumImage()).rejects.toThrow(/invalid or stale/);
  await rm(target);
  await mkdir(target);
  await expect(requireChromiumImage()).rejects.toThrow(/invalid or stale/);
});

it("names images by content and release, so a computer can tell it booted an older one", async () => {
  const image = await publish(1);
  expect(chromiumImageId(image)).toMatch(/^alpine-chromium:[a-f0-9]{64}$/);
  expect(chromiumImageId(image)).not.toBe(chromiumImageId(await publish(2)));
  expect(() => chromiumImageId(join(directory, "alpine-chromium.ext4"))).toThrow("content-addressed");
  expect(stockImageId("debian")).toBe("debian:v" + unkernel.version);
});

it.skipIf(process.platform !== "linux")("prunes earlier images except the current one and any still open", async () => {
  await expect(pruneChromiumImages()).rejects.toThrow("no readable image manifest");
  const [first, second] = [await publish(1), await publish(2)];
  const current = await publish(3);
  const legacy = join(directory, "alpine-chromium.ext4");
  await writeFile(legacy, "old");
  const held = await open(first, "r");
  try {
    expect(await pruneChromiumImages({ dryRun: true })).toEqual({ current, removed: [legacy, second].sort(), inUse: [first] });
    expect(await stat(second)).toBeTruthy();
    expect(await pruneChromiumImages()).toEqual({ current, removed: [legacy, second].sort(), inUse: [first] });
  } finally { await held.close(); }
  expect((await pruneChromiumImages()).removed).toEqual([first]);
  expect((await readdir(directory)).filter(name => name.endsWith(".ext4"))).toEqual([current.slice(directory.length + 1)]);
  expect(await preparedChromiumImage()).toBe(current);
});

it.skipIf(process.platform !== "linux")("skips an image that becomes current mid-prune", async () => {
  const manifestPath = join(directory, "alpine-chromium.json");
  const first = await publish(1);
  const firstManifest = await readFile(manifestPath, "utf8");
  const second = await publish(2);
  const result = await pruneChromiumImages({
    beforeDelete: async (path) => {
      if (path === first) await writeFile(manifestPath, firstManifest);
    },
  });
  expect(result).toEqual({ current: first, removed: [], inUse: [] });
  expect(await stat(first)).toBeTruthy();
  expect(await stat(second)).toBeTruthy();
});

it.skipIf(process.platform !== "linux")("skips an image whose mtime or ctime is at or after prune started", async () => {
  const newerMtime = await publish(1);
  const newerCtime = await publish(2);
  const current = await publish(3);
  const future = new Date(Date.now() + 60_000);
  await utimes(newerMtime, future, future);
  const result = await pruneChromiumImages({
    beforeDelete: async (path) => {
      // Backdating mtime still updates ctime to now (after prune started), like hard-linking a freshly built image.
      if (path === newerCtime) await utimes(newerCtime, new Date(0), new Date(0));
    },
  });
  expect(result).toEqual({ current, removed: [], inUse: [] });
  expect(await stat(newerMtime)).toBeTruthy();
  expect(await stat(newerCtime)).toBeTruthy();
});
