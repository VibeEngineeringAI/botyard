import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ComputerSpec, MemoryObjectStore, keys } from "@botyard/core";
import { fetchDistro } from "unkernel/node";
import { expect, it } from "vitest";
import { createTestApp } from "../../app.ts";
import { chromiumPackagesURL } from "./alpine-build-inputs.ts";
import { chromiumImageId, publishChromiumImage, requireChromiumImage } from "./alpine-image.ts";
import { listAll } from "./backups.ts";
import { coordinatorModule } from "./index.ts";

// Rewrites alpine-chromium.json in place; require an isolated UNKERNEL_CACHE_DIR so a killed run cannot break the shared cache.
it.skipIf(process.env.BOTYARD_TEST_CHROMIUM !== "1" || !process.env.UNKERNEL_CACHE_DIR?.trim())("moves a running Alpine computer onto a newly published image and keeps its files", async () => {
  const original = await requireChromiumImage();
  const manifest = join(dirname(original), "alpine-chromium.json");
  const savedManifest = await readFile(manifest);
  const dataDir = await mkdtemp(join(tmpdir(), "botyard-image-update-"));
  let published: string | undefined;
  try {
    const bucket = new MemoryObjectStore();
    const server = await createTestApp({ modules: [coordinatorModule(undefined, { store: bucket, retentionMs: 86_400_000 })],
      config: { dataDir, env: { BOTYARD_COMPUTERS: "unkernel" } } });
    try {
      const service = server.ctx.services.coordinator!;
      await server.ctx.docs.put(keys.workspace, keys.bot("old"), { id: "old", name: "Old",
        computer: ComputerSpec.parse({ distro: "alpine", memoryMiB: 512, diskMiB: 256, network: false }) });
      let lease = await service.acquire("old", { holder: "test" });
      expect((await lease.exec("echo kept > /home/user/note")).exitCode).toBe(0);
      await lease.release();
      expect(await service.get(lease.computerId)).toMatchObject({ image: chromiumImageId(original), updateAvailable: false });

      // A different image: the same build with one more file, published like a rebuild would be.
      const scratch = join(dirname(original), ".update-test.ext4");
      const marker = join(dataDir, "marker");
      await writeFile(marker, "new image\n");
      await copyFile(original, scratch, constants.COPYFILE_FICLONE);
      try {
        execFileSync("debugfs", ["-w", "-R", `write ${marker} /usr/lib/botyard-update-test`, scratch], { stdio: "ignore" });
        const lock = createHash("sha256").update(await readFile(chromiumPackagesURL)).digest("hex");
        published = await publishChromiumImage(await fetchDistro("alpine"), scratch, lock);
      } finally { await rm(scratch, { force: true }); }
      expect(published).not.toBe(original);
      expect((await service.get(lease.computerId))?.updateAvailable).toBe(true);

      const started = performance.now();
      const result = await service.update!(lease.computerId);
      console.info(`Update onto a new Alpine image, snapshot and boot included: ${Math.round(performance.now() - started)} ms`);
      expect(result).toMatchObject({ outcome: "updated", computer: { state: "idle", image: chromiumImageId(published), updateAvailable: false },
        backup: { image: chromiumImageId(original), bytes: 256 * 1024 * 1024 } });
      // The image and its manifest.
      expect((await listAll(bucket, "update-backups/")).map(o => o.key)).toEqual([
        `update-backups/${lease.computerId}/${result.backup!.id}.img`, `update-backups/${lease.computerId}/${result.backup!.id}.json`,
      ]);
      lease = await service.acquire("old", { holder: "test" });
      const check = await lease.exec("cat /usr/lib/botyard-update-test /home/user/note");
      expect(check.stdout, check.stderr).toBe("new image\nkept\n");
      await lease.release();
      // The backup holds the disk from before the update and restores into a working computer.
      lease = await service.acquire("old", { holder: "test" });
      expect((await lease.exec("echo changed > /home/user/note")).exitCode).toBe(0);
      await lease.release();
      await service.stop(lease.computerId);
      await service.restoreBackup!(lease.computerId, result.backup!.id);
      lease = await service.acquire("old", { holder: "test" });
      expect((await lease.exec("cat /home/user/note")).stdout).toBe("kept\n");
      await lease.release();
    } finally { await server.close(); }
  } finally {
    await writeFile(manifest, savedManifest);
    if (published) await rm(published, { force: true });
    await rm(dataDir, { recursive: true, force: true });
  }
}, 300_000);
