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
      expect(sources.exitCode, sources.stderr).toBe(0);
      const hashes = sources.stdout.trim().split("\n").map(line => line.split(" ")[0]);
      // Make the initial name durable and fsync each replacement before and after rename.
      // Readers of 'current' must see one complete file, including after journal replay.
      const started = await lease.exec(`
        set -e
        cp a current
        sync current .
        (
          while [ ! -e /tmp/stop-writer ]; do
            for source in b a; do
              cp "$source" pending
              sync pending
              mv pending current
              sync .
              touch /tmp/writer-ready
            done
          done
        ) </dev/null >/tmp/writer-log 2>&1 &
        writer=$!
        while [ ! -e /tmp/writer-ready ]; do
          kill -0 "$writer" || { cat /tmp/writer-log >&2; exit 1; }
          sleep 0.05
        done
      `);
      expect(started.exitCode, started.stderr).toBe(0);
      await service.snapshot(lease.computerId);
      expect((await lease.exec("touch /tmp/stop-writer")).exitCode).toBe(0);
      await lease.release();
      await service.stop(lease.computerId, { snapshot: false });
      await rm(join(dataDir, "computers", lease.computerId, "data.img"));
      // The disk it last wrote is gone and was not saved after the live snapshot, so starting from
      // that snapshot is an admin's choice (BOTYARD_COMPUTER_ABANDON_DISK, read at each start).
      const { diskWriter } = (await server.ctx.docs.get<{ diskWriter: { generation: string } }>(keys.workspace, keys.computer(lease.computerId)))!.data;
      server.ctx.config.env.BOTYARD_COMPUTER_ABANDON_DISK = `${lease.computerId}:${diskWriter.generation}`;
      const restored = await service.acquire("writer", { holder: "restore" });
      const digest = await restored.exec("sha256sum current");
      expect(digest.exitCode, digest.stderr).toBe(0);
      expect(hashes).toContain(digest.stdout.split(" ")[0]);
      await restored.release();
    } finally { await server.close(); }
  } finally { await rm(dataDir, { recursive: true, force: true }); }
}, 120_000);
