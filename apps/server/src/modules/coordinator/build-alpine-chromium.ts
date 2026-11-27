// Build on the host. The VM installs signed Alpine packages with no network device.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { copyFile, mkdir, mkdtemp, open, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { fetchDistro } from "unkernel/node";
import { alpineBaseSha256, chromiumPackagesURL } from "./alpine-build-inputs.ts";
import { sha256, unpackChromiumArchive } from "./alpine-repository-archive.ts";
import { publishChromiumImage } from "./alpine-image.ts";

const mirror = "https://dl-cdn.alpinelinux.org/alpine/v3.24/";
const archive = process.env.BOTYARD_ALPINE_ARCHIVE;
const offlineRepository = process.env.BOTYARD_ALPINE_REPOSITORY;
if (archive && offlineRepository) throw new Error("Select one Alpine archive or repository directory.");
const deadline = AbortSignal.timeout(12 * 60_000);
const packages = await readFile(chromiumPackagesURL, "utf8");
const files = packages.trimEnd().split("\n").map((line) => {
  const match = /^([0-9a-f]{64})  ((?:main|community)\/aarch64\/[a-zA-Z0-9+_.-]+\.apk)$/.exec(line);
  if (!match) throw new Error("Invalid Alpine Chromium package lock.");
  return { path: match[2]!, digest: match[1]! };
});
if (!files.length) throw new Error("Empty Alpine Chromium package lock.");

const base = await fetchDistro("alpine", { signal: deadline });
if (await sha256(base) !== alpineBaseSha256) throw new Error("The Alpine base image does not match the pinned digest.");
const scratch = await mkdtemp(join(dirname(base), ".chromium-"));
const image = join(scratch, "root.ext4");
const seed = join(scratch, "seed");
const repository = join(seed, "usr/lib/botyard/chromium-apks");

async function download(path: string, digest?: string) {
  const target = join(repository, path);
  if (offlineRepository) {
    await copyFile(join(offlineRepository, path), target);
  } else if (!archive) {
    const response = await fetch(new URL(path, mirror), { signal: deadline, redirect: "error" });
    if (!response.ok || !response.body) throw new Error(`Alpine mirror returned ${response.status} for ${path}.`);
    await pipeline(response.body, createWriteStream(target, { flags: "wx" }), { signal: deadline });
  }
  if (digest && await sha256(target) !== digest) throw new Error(`Alpine package checksum mismatch for ${path}.`);
}

try {
  if (archive) {
    await unpackChromiumArchive(archive, scratch, repository);
  }
  for (const repo of ["main", "community"]) {
    await mkdir(join(repository, repo, "aarch64"), { recursive: true });
    await download(`${repo}/aarch64/APKINDEX.tar.gz`);
  }
  for (let start = 0; start < files.length; start += 8) {
    const batch = files.slice(start, start + 8);
    const results = await Promise.allSettled(batch.map(({ path, digest }) => download(path, digest)));
    for (const result of results) if (result.status === "rejected") throw result.reason;
  }

  const file = await open(image, "wx");
  try {
    await file.truncate(2 * 1024 ** 3);
  } finally {
    await file.close();
  }
  execFileSync("mkfs.ext4", ["-q", "-m", "0", "-L", "kwroot", "-O", "^has_journal", "-d", seed, image], { timeout: 90_000 });
  const installer = fileURLToPath(new URL("./install-alpine-chromium.ts", import.meta.url));
  execFileSync(process.execPath, [installer, base, image], {
    stdio: "inherit", env: { PATH: process.env.PATH }, timeout: 10 * 60_000, killSignal: "SIGKILL",
  });
  execFileSync("e2fsck", ["-fn", image], { stdio: "inherit", timeout: 90_000 });
  const lockDigest = createHash("sha256").update(packages).digest("hex");
  console.log(await publishChromiumImage(base, image, lockDigest));
} finally {
  await rm(scratch, { recursive: true, force: true });
}
