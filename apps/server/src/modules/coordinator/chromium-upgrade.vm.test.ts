import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ComputerSpec, computerIdForBot, keys } from "@botyard/core";
import { createKernel, fetchDistro, openDisk } from "unkernel/node";
import { expect, it } from "vitest";
import { createTestApp } from "../../app.ts";
import { requireChromiumImage } from "./alpine-image.ts";
import { prepareDisk } from "./disk.ts";
import coordinator from "./index.ts";

it.skipIf(process.env.BOTYARD_TEST_CHROMIUM !== "1")("upgrades a customized stock Alpine disk offline and preserves its apk world across boots", async () => {
  const baked = await requireChromiumImage();
  const base = await fetchDistro("alpine");
  const dataDir = await mkdtemp(join(tmpdir(), "botyard-chromium-upgrade-"));
  const id = computerIdForBot("old");
  const folder = join(dataDir, "computers", id);
  const disk = join(folder, "data.img");
  try {
    await mkdir(folder, { recursive: true });
    await prepareDisk(disk, 64);
    // The extra read-only device supplies a genuine signed Alpine package while this
    // guest still runs the original distro. Neither guest has a network backend.
    const old = await createKernel({ distro: base, memoryMiB: 512,
      disks: [await openDisk(disk), await openDisk(baked, { readOnly: true })],
    });
    try {
      const result = await old.exec("sh", ["-ec", `
        mount -o ro /dev/wdc /mnt
        apk --no-network --no-cache --repositories-file /dev/null -X /mnt/usr/lib/botyard/chromium-apks/main add libpng
        mkdir -p /tmp/pkg/usr/share/my-tools
        echo custom > /tmp/pkg/usr/share/my-tools/data
        apk mkpkg -I name:my-tools -I version:1.0-r0 -I depends:libpng -F /tmp/pkg -o /tmp/my-tools.apk
        apk --no-network --no-cache --repositories-file /dev/null --allow-untrusted add /tmp/my-tools.apk
        apk info --installed chromium && exit 1
        echo preserved > /home/user/note
        echo '# custom mirror configuration' > /etc/apk/repositories
      `], { user: "root" });
      expect(result.exitCode, result.stderr).toBe(0);
    } finally { old.write("poweroff\n"); await old.exited; }

    const server = await createTestApp({ modules: [coordinator], config: {
      dataDir, env: { BOTYARD_COMPUTERS: "unkernel" },
    } });
    try {
      const service = server.ctx.services.coordinator!;
      const setDisk = (diskMiB: number) => server.ctx.docs.put(keys.workspace, keys.bot("old"), { id: "old", name: "Old",
        computer: ComputerSpec.parse({ distro: "alpine", memoryMiB: 512, diskMiB, network: false }),
      });
      await setDisk(64);
      await expect(service.acquire("old", { holder: "test" })).rejects.toThrow("offline Chromium upgrade failed");
      expect(await readdir(folder)).not.toContain("data.img.chromium-upgrade");
      const original = await createKernel({ distro: base, memoryMiB: 256, disks: [await openDisk(disk, { snapshot: true })] });
      try {
        const intact = await original.exec("sh", ["-ec", "apk info --installed my-tools libpng && ! apk info --installed chromium && grep -qxF preserved /home/user/note"]);
        expect(intact.exitCode, intact.stderr).toBe(0);
      } finally { original.write("poweroff\n"); await original.exited; }
      await setDisk(2048);
      let lease = await service.acquire("old", { holder: "test" });
      const check = await lease.exec(`set -e
        apk info --installed chromium font-dejavu my-tools libpng
        for pkg in chromium font-dejavu libpng; do grep -qxF "$pkg" /etc/apk/world; done
        apk info --who-owns /usr/bin/chromium
        apk info --who-owns /usr/share/my-tools/data | grep -F my-tools-1.0-r0
        grep -qxF custom /usr/share/my-tools/data
        grep -qxF '# custom mirror configuration' /etc/apk/repositories
        sudo apk --no-network --no-cache --repositories-file /dev/null -X /usr/lib/botyard/chromium-apks/main -X /usr/lib/botyard/chromium-apks/community --simulate upgrade
        grep -qxF preserved /home/user/note
        sudo apk --no-network --no-cache --repositories-file /dev/null del font-dejavu
      `);
      expect(check.exitCode, check.stderr).toBe(0);
      await lease.release();
      await service.stop(id, { snapshot: false });
      lease = await service.acquire("old", { holder: "test" });
      const again = await lease.exec("apk info --installed my-tools chromium libpng && ! grep -qxF font-dejavu /etc/apk/world && grep -qxF preserved /home/user/note");
      expect(again.exitCode, again.stderr).toBe(0);
      await lease.release();
    } finally { await server.close(); }
  } finally { await rm(dataDir, { recursive: true, force: true }); }
}, 360_000);
