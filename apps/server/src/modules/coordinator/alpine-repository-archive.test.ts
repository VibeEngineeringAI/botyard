import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { unpackChromiumArchive } from "./alpine-repository-archive.ts";

it("rejects a substituted Alpine archive before creating the extraction directory", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "botyard-alpine-archive-"));
  try {
    const archive = join(scratch, "substituted.tar");
    const target = join(scratch, "repository");
    await writeFile(archive, "untrusted bytes");
    await expect(unpackChromiumArchive(archive, scratch, target)).rejects.toThrow("pinned SHA-256");
    expect(existsSync(target)).toBe(false);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});
