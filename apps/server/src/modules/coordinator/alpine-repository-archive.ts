import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { chromiumArchiveSha256 } from "./alpine-build-inputs.ts";

export async function sha256(path: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

// Hash and extract the same private copy even when the supplied archive changes during the build.
export async function unpackChromiumArchive(archive: string, scratch: string, repository: string) {
  const privateArchive = join(scratch, "packages.tar");
  await copyFile(archive, privateArchive);
  if (await sha256(privateArchive) !== chromiumArchiveSha256) {
    throw new Error("The Alpine repository archive does not match the pinned SHA-256 digest.");
  }
  await mkdir(repository, { recursive: true });
  execFileSync("tar", ["--extract", "--file", privateArchive, "--directory", repository, "--no-same-owner"], { timeout: 90_000 });
  await rm(privateArchive);
}
