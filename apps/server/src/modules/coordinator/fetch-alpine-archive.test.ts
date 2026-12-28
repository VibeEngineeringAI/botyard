import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { archiveURL, fetchAlpineArchive } from "./fetch-alpine-archive.ts";

let folder: string;
let target: string;
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "botyard-alpine-fetch-"));
  target = join(folder, "packages.tar");
});
afterEach(() => rm(folder, { recursive: true, force: true }));

const answer = (body: string, status = 200) => async (url: unknown) => {
  expect(url).toBe(archiveURL);
  return new Response(body, { status });
};
const digest = createHash("sha256").update("packages").digest("hex");

it("saves the release archive when it matches the pinned digest", async () => {
  expect(await fetchAlpineArchive(target, { fetch: answer("packages"), digest })).toBe(true);
  expect(await readFile(target, "utf8")).toBe("packages");
});

it("leaves no file behind when the archive was substituted", async () => {
  await expect(fetchAlpineArchive(target, { fetch: answer("other bytes"), digest })).rejects.toThrow("pinned SHA-256");
  expect(existsSync(target)).toBe(false);
});

it("lets the build use the mirror only when no release holds the pins", async () => {
  expect(await fetchAlpineArchive(target, { fetch: answer("", 404) })).toBe(false);
  await expect(fetchAlpineArchive(target, { fetch: answer("", 503) })).rejects.toThrow("answered 503");
  expect(existsSync(target)).toBe(false);
});
