import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ComputerSpec, keys } from "@botyard/core";
import { expect, it } from "vitest";
import { createTestApp } from "../../app.ts";
import coordinator from "./index.ts";

it.skipIf(process.env.BOTYARD_TEST_VM !== "1")("restores a live two-CPU snapshot taken during guest writes", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "botyard-smp-snapshot-"));
  try {
    const server = await createTestApp({ modules: [coordinator], config: {
      dataDir, env: { BOTYARD_COMPUTERS: "unkernel", BOTYARD_ALPINE_VCPUS: "2" },
    } });
    try {
      const computer = ComputerSpec.parse({ distro: "alpine", memoryMiB: 512, diskMiB: 128, network: false });
      await server.ctx.docs.put(keys.workspace, keys.bot("writer"), { id: "writer", name: "Writer", computer });
      const service = server.ctx.services.coordinator!;
      const lease = await service.acquire("writer", { holder: "snapshot" });
      expect((await lease.exec("cat /sys/devices/system/cpu/online")).stdout.trim()).toBe("0-1");
      const sources = await lease.exec("head -c 262144 /dev/urandom > a && head -c 262144 /dev/urandom > b && sha256sum a b");
      expect(sources.exitCode).toBe(0);
      const hashes = sources.stdout.trim().split("\n").map(line => line.split(" ")[0]);
      // Readers of 'current' must see one complete file, including after journal replay.
      const started = await lease.exec(`
        (
          while [ ! -e /tmp/stop-writer ]; do
            for source in a b; do
              cp "$source" pending && mv pending current || exit 1
            done
          done
        ) </dev/null >/dev/null 2>&1 &
        while [ ! -f current ]; do sleep 0.05; done
      `);
      expect(started.exitCode).toBe(0);
      await service.snapshot(lease.computerId);
      expect((await lease.exec("touch /tmp/stop-writer")).exitCode).toBe(0);
      await lease.release();
      await service.stop(lease.computerId, { snapshot: false });
      await rm(join(dataDir, "computers", lease.computerId, "data.img"));
      const restored = await service.acquire("writer", { holder: "restore" });
      const digest = await restored.exec("sha256sum current");
      expect(digest.exitCode).toBe(0);
      expect(hashes).toContain(digest.stdout.split(" ")[0]);
      await restored.release();
    } finally { await server.close(); }
  } finally { await rm(dataDir, { recursive: true, force: true }); }
}, 120_000);
