/**
 * Downloads the archive of pinned Alpine packages that build-alpine-chromium.ts installs from.
 * Alpine's mirror deletes a package when a newer revision replaces it, so the pins in
 * alpine-chromium.packages stop resolving there within weeks. Each set of pins is kept as a release.
 *
 * This is not part of build-alpine-chromium.ts because that file's content is part of every image's
 * identity (alpine-image.ts), and where the bytes come from does not change the image.
 */
import { createWriteStream } from "node:fs";
import { rm } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { chromiumArchiveSha256 } from "./alpine-build-inputs.ts";
import { sha256 } from "./alpine-repository-archive.ts";

export const archiveURL =
  `https://github.com/VibeEngineeringAI/botyard/releases/download/alpine-chromium-inputs-${chromiumArchiveSha256.slice(0, 12)}/alpine-chromium-apks.tar`;

/** Writes the archive to `target`. False when these pins have no release yet, as while they are being refreshed. */
export async function fetchAlpineArchive(target: string, { fetch: get = fetch, digest = chromiumArchiveSha256 }: { fetch?: typeof fetch; digest?: string } = {}): Promise<boolean> {
  const signal = AbortSignal.timeout(30 * 60_000);
  const response = await get(archiveURL, { signal });
  if (response.status === 404) return false;
  if (!response.ok || !response.body) throw new Error(`Could not download the Alpine packages: ${archiveURL} answered ${response.status}.`);
  try {
    await pipeline(response.body, createWriteStream(target, { flags: "wx" }), { signal });
    if (await sha256(target) !== digest) throw new Error("The downloaded Alpine packages do not match the pinned SHA-256 digest.");
  } catch (error) {
    await rm(target, { force: true });
    throw error;
  }
  return true;
}

if (import.meta.main) {
  const target = process.argv[2];
  if (!target) throw new Error("Usage: node fetch-alpine-archive.ts <file to write>");
  console.log(`Downloading the pinned Alpine packages (about 430 MB) from ${archiveURL}`);
  console.log(await fetchAlpineArchive(target) ? "The packages match the pinned digest." : "No release holds these pins yet, so the build uses the Alpine mirror.");
}
