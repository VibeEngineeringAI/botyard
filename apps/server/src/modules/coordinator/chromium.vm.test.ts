import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ComputerSpec, keys } from "@botyard/core";
import { PNG } from "pngjs";
import { expect, it } from "vitest";
import { createTestApp } from "../../app.ts";
import { requireChromiumImage } from "./alpine-image.ts";
import coordinator from "./index.ts";

it.skipIf(process.env.BOTYARD_TEST_CHROMIUM !== "1")("captures the same offline page with one and two guest CPUs", async () => {
  await requireChromiumImage();
  const page = "data:text/html,<style>body{background:rgb(18,52,86);color:white}</style><h1>Recipe</h1>";
  // Reverse the second pair. Each sample gets a fresh VM, browser profile and private data disk.
  for (const cpus of [1, 2, 2, 1]) {
    const dataDir = await mkdtemp(join(tmpdir(), "botyard-chromium-"));
    try {
      const server = await createTestApp({ modules: [coordinator], config: {
        dataDir, env: { BOTYARD_COMPUTERS: "unkernel", BOTYARD_ALPINE_VCPUS: String(cpus) },
      } });
      try {
        const computer = ComputerSpec.parse({ distro: "alpine", memoryMiB: 1024, diskMiB: 128, network: false });
        await server.ctx.docs.put(keys.workspace, keys.bot("cook"), { id: "cook", name: "Cook", computer });
        const lease = await server.ctx.services.coordinator!.acquire("cook", { holder: "test" });
        const online = await lease.exec("cat /sys/devices/system/cpu/online");
        expect(online.stdout.trim()).toBe(cpus === 1 ? "0" : "0-1");
        const started = performance.now();
        const shot = await lease.exec(
          "chromium --headless --disable-gpu --disable-gpu-sandbox --no-first-run " +
          `--user-data-dir=/tmp/profile --window-size=1280,720 --screenshot=/tmp/page.png '${page}'`,
          { timeoutMs: 180_000 },
        );
        const elapsed = Math.round(performance.now() - started);
        expect(shot.exitCode, shot.stderr).toBe(0);
        const png = PNG.sync.read(Buffer.from(await lease.readFile("/tmp/page.png")));
        expect([png.width, png.height]).toEqual([1280, 720]);
        expect([...png.data.subarray(-4)]).toEqual([18, 52, 86, 255]);
        console.info(`Chromium launch through screenshot: ${cpus} vCPU, ${elapsed} ms`);
        await lease.release();
      } finally { await server.close(); }
    } finally { await rm(dataDir, { recursive: true, force: true }); }
  }
}, 800_000);
