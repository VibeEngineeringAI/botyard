import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, open, readdir, readFile, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import unkernel from "unkernel/package.json" with { type: "json" };
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { chromiumImageId, preparedChromiumImage, pruneChromiumImages, publishChromiumImage, requireChromiumImage, stockImageId, withPublishLock } from "./alpine-image.ts";
import { chromiumPackagesURL } from "./alpine-build-inputs.ts";

const execFileAsync = promisify(execFile);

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

async function publish(seed: number, options?: { gc?: boolean }) {
  const bytes = Buffer.alloc(4096, seed);
  bytes.writeUInt16LE(0xef53, 1080);
  const file = join(directory, `scratch-${seed}`);
  await writeFile(file, bytes);
  const lock = createHash("sha256").update(await readFile(chromiumPackagesURL)).digest("hex");
  return publishChromiumImage(join(directory, "alpine.erofs"), file, lock, options);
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

it("supports explicit digest pinning via BOTYARD_ALPINE_IMAGE_SHA256 even if builderSha256 changes", async () => {
  const target = await publish(1);
  const manifestPath = join(directory, "alpine-chromium.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.builderSha256 = "0".repeat(64);
  await writeFile(manifestPath, JSON.stringify(manifest));

  // Without pinning, changed builderSha256 invalidates the image.
  await expect(preparedChromiumImage()).rejects.toThrow(/invalid or stale/);

  // With explicit digest pinning, the prebuilt immutable artifact is accepted and verified.
  vi.stubEnv("BOTYARD_ALPINE_IMAGE_SHA256", manifest.imageSha256);
  expect(await preparedChromiumImage()).toBe(target);

  // Mismatched or malformed pinned digest is rejected.
  vi.stubEnv("BOTYARD_ALPINE_IMAGE_SHA256", "a".repeat(64));
  await expect(preparedChromiumImage()).rejects.toThrow(/invalid or stale/);
  vi.stubEnv("BOTYARD_ALPINE_IMAGE_SHA256", "not-a-sha256");
  await expect(preparedChromiumImage()).rejects.toThrow(/64-character/);
});

it("supports artifactVersion pinning via BOTYARD_ALPINE_ARTIFACT_VERSION", async () => {
  const bytes = Buffer.alloc(4096, 7);
  bytes.writeUInt16LE(0xef53, 1080);
  const file = join(directory, "scratch-v1");
  await writeFile(file, bytes);
  const lock = createHash("sha256").update(await readFile(chromiumPackagesURL)).digest("hex");
  const target = await publishChromiumImage(join(directory, "alpine.erofs"), file, lock, { artifactVersion: "chromium-131-r1" });

  const manifestPath = join(directory, "alpine-chromium.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.builderSha256 = "f".repeat(64);
  await writeFile(manifestPath, JSON.stringify(manifest));

  vi.stubEnv("BOTYARD_ALPINE_ARTIFACT_VERSION", "chromium-131-r1");
  expect(await preparedChromiumImage()).toBe(target);

  vi.stubEnv("BOTYARD_ALPINE_ARTIFACT_VERSION", "chromium-132-r0");
  await expect(preparedChromiumImage()).rejects.toThrow(/invalid or stale/);
});

it("garbage collects older alpine-chromium-*.ext4 images on sequential rebuilds", async () => {
  const first = await publish(1);
  const second = await publish(2);
  const third = await publish(3);

  const images = (await readdir(directory)).filter(name => /^alpine-chromium-[a-f0-9]{64}\.ext4$/.test(name));
  expect(images).toHaveLength(2);
  await expect(stat(first)).rejects.toThrow();
  expect((await stat(second)).isFile()).toBe(true);
  expect((await stat(third)).isFile()).toBe(true);
  expect(await preparedChromiumImage()).toBe(third);
});

it("serializes concurrent cross-process publishes via lockfile so neither deletes the other's active image", async () => {
  // Seed an initial published image so GC will actively delete older images during the race.
  const initial = await publish(10);
  const lock = createHash("sha256").update(await readFile(chromiumPackagesURL)).digest("hex");

  const writeScratch = async (seed: number) => {
    const bytes = Buffer.alloc(4096, seed);
    bytes.writeUInt16LE(0xef53, 1080);
    const file = join(directory, `cross-proc-scratch-${seed}`);
    await writeFile(file, bytes);
    return file;
  };
  const [fileA, fileB] = await Promise.all([writeScratch(11), writeScratch(12)]);
  const moduleUrl = new URL("./alpine-image.ts", import.meta.url).href;
  const script = `
    import { publishChromiumImage } from ${JSON.stringify(moduleUrl)};
    const [base, image, packagesSha] = process.argv.slice(1);
    const target = await publishChromiumImage(base, image, packagesSha);
    process.stdout.write(target);
  `;

  const runPublisher = (file: string) => execFileAsync(
    process.execPath,
    ["--input-type=module", "-e", script, join(directory, "alpine.erofs"), file, lock],
    { env: { ...process.env, UNKERNEL_CACHE_DIR: cache, UNKERNEL_RELEASE_URL: "" } },
  ).then(({ stdout }) => stdout.trim());

  const [targetA, targetB] = await Promise.all([runPublisher(fileA), runPublisher(fileB)]);

  // Both concurrent publishers' images must survive, the manifest must verify cleanly,
  // the older initial image must be GC'd, and the SQLite lock DB must be clean (no rollback journal).
  expect([targetA, targetB]).toContain(await preparedChromiumImage());
  expect((await stat(targetA)).isFile()).toBe(true);
  expect((await stat(targetB)).isFile()).toBe(true);
  await expect(stat(initial)).rejects.toThrow();
  expect((await stat(join(directory, ".alpine-publish.lock.db"))).isFile()).toBe(true);
  await expect(stat(join(directory, ".alpine-publish.lock.db-journal"))).rejects.toThrow();
}, 30_000);

it("times out cleanly when the publish lock is held in-process or by another live OS process", async () => {
  // 1. In-process contention respects timeoutMs without deadlocking the event loop.
  let releaseHolder!: () => void;
  const holderReady = new Promise<void>((resolve) => {
    void withPublishLock(directory, () => new Promise<void>((done) => {
      releaseHolder = done;
      resolve();
    }));
  });
  await holderReady;

  let entered = false;
  try {
    await expect(
      withPublishLock(directory, async () => { entered = true; }, { timeoutMs: 120 }),
    ).rejects.toThrow(/Timed out waiting for Alpine image publish lock/);
    expect(entered).toBe(false);
  } finally {
    releaseHolder();
  }

  // 2. Cross-process contention: a live child process holding the SQLite EXCLUSIVE lock blocks another process until timeout.
  const moduleUrl = new URL("./alpine-image.ts", import.meta.url).href;
  const holderScript = `
    import { withPublishLock } from ${JSON.stringify(moduleUrl)};
    const [dir] = process.argv.slice(1);
    await withPublishLock(dir, async () => {
      process.stdout.write("LOCKED\\n");
      await new Promise((resolve) => setTimeout(resolve, 60_000));
    });
  `;
  const holder = spawn(process.execPath, ["--input-type=module", "-e", holderScript, directory], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    await new Promise<void>((resolve, reject) => {
      let out = "";
      let err = "";
      holder.stdout.on("data", (chunk: Buffer) => {
        out += chunk.toString("utf8");
        if (out.includes("LOCKED")) resolve();
      });
      holder.stderr.on("data", (chunk: Buffer) => { err += chunk.toString("utf8"); });
      holder.once("exit", (code) => reject(new Error(`Holder exited early (${code}): ${err}`)));
    });

    await expect(
      withPublishLock(directory, async () => { entered = true; }, { timeoutMs: 150 }),
    ).rejects.toThrow(/Timed out waiting for Alpine image publish lock/);
    expect(entered).toBe(false);
  } finally {
    holder.kill("SIGKILL");
    await new Promise<void>((resolve) => holder.once("exit", () => resolve()));
  }
}, 30_000);

it("serializes 8 in-process callers and 3 real spawned child processes strictly (maxConcurrent === 1) and recovers instantaneously after SIGKILL", async () => {
  // 1. High-concurrency in-process serialization.
  let inFlight = 0;
  let maxInFlight = 0;
  let completed = 0;
  await Promise.all(
    Array.from({ length: 8 }, () => withPublishLock(directory, async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 15));
      inFlight--;
      completed++;
    })),
  );
  expect(maxInFlight).toBe(1);
  expect(inFlight).toBe(0);
  expect(completed).toBe(8);

  // 2. 3 real spawned Node child processes contending concurrently serialize with maxConcurrent === 1.
  const tracePath = join(directory, "cross-proc-trace.log");
  const moduleUrl = new URL("./alpine-image.ts", import.meta.url).href;
  const workerScript = `
    import { appendFile } from "node:fs/promises";
    import { withPublishLock } from ${JSON.stringify(moduleUrl)};
    const [dir, trace, id] = process.argv.slice(1);
    await withPublishLock(dir, async () => {
      await appendFile(trace, "ENTER:" + id + "\\n");
      await new Promise((resolve) => setTimeout(resolve, 60));
      await appendFile(trace, "EXIT:" + id + "\\n");
    });
  `;

  await Promise.all(["w1", "w2", "w3"].map((id) => execFileAsync(
    process.execPath,
    ["--input-type=module", "-e", workerScript, directory, tracePath, id],
  )));

  const events = (await readFile(tracePath, "utf8")).trim().split("\n");
  expect(events).toHaveLength(6);
  let active = 0;
  let maxConcurrent = 0;
  const enteredIds = new Set<string>();
  for (const line of events) {
    const [kind, id] = line.split(":");
    if (kind === "ENTER") {
      active++;
      maxConcurrent = Math.max(maxConcurrent, active);
      enteredIds.add(id!);
    } else if (kind === "EXIT") {
      active--;
    }
  }
  expect(maxConcurrent).toBe(1);
  expect(active).toBe(0);
  expect(enteredIds).toEqual(new Set(["w1", "w2", "w3"]));

  // 3. SIGKILL recovery: Child A holds the kernel SQLite lock and is SIGKILLed;
  //    Child B immediately acquires the lock and finishes cleanly without hanging or leaking!
  const killTrace = join(directory, "sigkill-trace.log");
  const childAScript = `
    import { appendFile } from "node:fs/promises";
    import { withPublishLock } from ${JSON.stringify(moduleUrl)};
    const [dir, trace] = process.argv.slice(1);
    await withPublishLock(dir, async () => {
      await appendFile(trace, "A_LOCKED\\n");
      process.stdout.write("A_LOCKED\\n");
      await new Promise((resolve) => setTimeout(resolve, 60_000));
    });
  `;
  const childBScript = `
    import { appendFile } from "node:fs/promises";
    import { withPublishLock } from ${JSON.stringify(moduleUrl)};
    const [dir, trace] = process.argv.slice(1);
    await withPublishLock(dir, async () => {
      await appendFile(trace, "B_LOCKED\\n");
      await new Promise((resolve) => setTimeout(resolve, 25));
      await appendFile(trace, "B_DONE\\n");
    }, { timeoutMs: 5000 });
  `;

  const childA = spawn(process.execPath, ["--input-type=module", "-e", childAScript, directory, killTrace], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    await new Promise<void>((resolve, reject) => {
      let out = "";
      let err = "";
      childA.stdout.on("data", (chunk: Buffer) => {
        out += chunk.toString("utf8");
        if (out.includes("A_LOCKED")) resolve();
      });
      childA.stderr.on("data", (chunk: Buffer) => { err += chunk.toString("utf8"); });
      childA.once("exit", (code) => reject(new Error(`Child A exited early (${code}): ${err}`)));
    });

    // Launch Child B while Child A holds the lock.
    const childBPromise = execFileAsync(
      process.execPath,
      ["--input-type=module", "-e", childBScript, directory, killTrace],
    );

    // Give Child B time to start contending and confirm it cannot enter while Child A is alive.
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect((await readFile(killTrace, "utf8")).trim().split("\n")).toEqual(["A_LOCKED"]);

    // SIGKILL Child A: OS kernel must release the SQLite POSIX exclusive lock immediately.
    const killAt = Date.now();
    process.kill(childA.pid!, "SIGKILL");
    await new Promise<void>((resolve) => childA.once("exit", () => resolve()));

    await childBPromise;
    expect(Date.now() - killAt).toBeLessThan(10_000);
    expect((await readFile(killTrace, "utf8")).trim().split("\n")).toEqual(["A_LOCKED", "B_LOCKED", "B_DONE"]);
    await expect(stat(join(directory, ".alpine-publish.lock.db-journal"))).rejects.toThrow();
  } finally {
    if (childA.exitCode === null && childA.signalCode === null) {
      childA.kill("SIGKILL");
      await new Promise<void>((resolve) => childA.once("exit", () => resolve()));
    }
  }
}, 30_000);

it("names images by content and release, so a computer can tell it booted an older one", async () => {
  const image = await publish(1);
  expect(chromiumImageId(image)).toMatch(/^alpine-chromium:[a-f0-9]{64}$/);
  expect(chromiumImageId(image)).not.toBe(chromiumImageId(await publish(2)));
  expect(() => chromiumImageId(join(directory, "alpine-chromium.ext4"))).toThrow("content-addressed");
  expect(stockImageId("debian")).toBe("debian:v" + unkernel.version);
});

it.skipIf(process.platform !== "linux")("prunes earlier images except the current one and any still open", async () => {
  await expect(pruneChromiumImages()).rejects.toThrow("no readable image manifest");
  const [first, second] = [await publish(1, { gc: false }), await publish(2, { gc: false })];
  const current = await publish(3, { gc: false });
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
  const newerMtime = await publish(1, { gc: false });
  const newerCtime = await publish(2, { gc: false });
  const current = await publish(3, { gc: false });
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
