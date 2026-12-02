import { mkdir, mkdtemp, readdir, readFile, readlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ComputerSpec, computerIdForBot, keys } from "@botyard/core";
import { createKernel, fetchDistro } from "unkernel/node";
import { expect, it } from "vitest";
import { createTestApp } from "../../app.ts";
import { reconcileRevision } from "./chromium-upgrade.ts";
import { requireChromiumImage } from "./alpine-image.ts";
import { prepareDisk } from "./disk.ts";
import coordinator from "./index.ts";

async function openWorkerDisks(disk: string) {
  // Tasks, child processes and descriptors can disappear during a /proc walk.
  const vanished = (error: unknown) => {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return "";
  };
  const children = new Set<string>();
  for (const tid of await readdir("/proc/self/task")) {
    const pids = await readFile(`/proc/self/task/${tid}/children`, "utf8").catch(vanished);
    for (const pid of pids.trim().split(/\s+/)) if (pid) children.add(pid);
  }
  const disks: string[] = [];
  for (const pid of children) {
    const folder = `/proc/${pid}/fd`;
    const entries = await readdir(folder).catch((error: unknown) => { vanished(error); return []; });
    for (const entry of entries) {
      const path = await readlink(join(folder, entry)).catch(vanished);
      if (path.startsWith(disk)) disks.push(path);
    }
  }
  return disks;
}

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
    const old = await createKernel({ worker: true, distro: base, memoryMiB: 512,
      disks: [{ kind: "file", path: disk }, { kind: "file", path: baked, readOnly: true }],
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

    // The host free-space floor has its own tests. Here it would only make the staged
    // copies depend on how full the machine running the test is.
    const server = await createTestApp({ modules: [coordinator], config: {
      dataDir, env: { BOTYARD_COMPUTERS: "unkernel", BOTYARD_COMPUTER_MIN_FREE_MIB: "0" },
    } });
    try {
      const service = server.ctx.services.coordinator!;
      const setDisk = (diskMiB: number) => server.ctx.docs.put(keys.workspace, keys.bot("old"), { id: "old", name: "Old",
        computer: ComputerSpec.parse({ distro: "alpine", memoryMiB: 512, diskMiB, network: false }),
      });
      await setDisk(64);
      // A skipped or failed upgrade still boots; its reason is only in the boot event.
      const acquire = async () => {
        const next = await service.acquire("old", { holder: "test" });
        const booted = (await service.events({ computerId: id })).find(event => event.type === "booted");
        expect(booted?.detail ?? "", "boot event").not.toContain("Chromium setup");
        return next;
      };
      // A failed staged install must leave a working guest so the bot can repair its world.
      const recovery = await service.acquire("old", { holder: "test" });
      expect((await service.events({ computerId: id })).some(event =>
        event.type === "booted" && event.detail?.includes("Chromium setup is pending"))).toBe(true);
      expect(await readdir(folder)).not.toContain("data.img.chromium-upgrade");
      const intact = await recovery.exec(`set -e
        apk info --installed my-tools libpng
        ! apk info --installed chromium
        grep -qxF preserved /home/user/note
        # Reproduce inherited world entries missing from a customized installed database.
        for pkg in chromium font-dejavu; do
          grep -qxF "$pkg" /etc/apk/world || echo "$pkg" >> /etc/apk/world
        done
        echo 'chromium=0.0-r0' >> /etc/apk/world
      `, { user: "root" });
      expect(intact.exitCode, intact.stderr).toBe(0);
      await recovery.release();
      await service.stop(id, { snapshot: false });
      await setDisk(2048);
      const conflict = await service.acquire("old", { holder: "repair" });
      const repair = await conflict.exec(`set -e
        grep -qxF 'chromium=0.0-r0' /etc/apk/world
        sed -i '/^chromium=0[.]0-r0$/d' /etc/apk/world
        for pkg in chromium font-dejavu; do grep -qxF "$pkg" /etc/apk/world; done
        ! apk info --installed chromium
      `, { user: "root" });
      expect(repair.exitCode, repair.stderr).toBe(0);
      await conflict.release();
      await service.stop(id, { snapshot: false });
      const started = performance.now();
      let lease = await acquire();
      console.info(`Offline upgrade of the customized Alpine disk and guest boot: ${Math.round(performance.now() - started)} ms`);
      if (process.platform === "linux") expect(await openWorkerDisks(disk)).toEqual([disk]);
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
      const reboot = async () => {
        await lease.release();
        await service.stop(id, { snapshot: false });
        lease = await acquire();
      };
      const marker = "/data/distros/alpine/.botyard-chromium-v1";
      const root = async (command: string) => {
        const result = await lease.exec(command, { user: "root" });
        expect(result.exitCode, result.stderr).toBe(0);
      };
      // Install a small, file-owning browser fixture to emulate an overlay from
      // a different release. apk itself records the older package and its files.
      const installBrowser = (version: string, pinned: boolean) => root(`set -e
        apk_local() { apk --no-network --no-cache --repositories-file /dev/null "$@"; }
        apk_local del chromium
        mkdir -p /tmp/pkg/usr/bin
        echo fixture > /tmp/pkg/usr/bin/chromium
        apk mkpkg -I name:chromium -I version:${version} -F /tmp/pkg -o /tmp/browser.apk
        apk_local --allow-untrusted add /tmp/browser.apk
        apk_local add 'chromium${pinned ? "=" + version : ""}'
        apk info --installed 'chromium=${version}'
      `);
      await installBrowser("1.0-r0", false);
      await root(`echo old-revision > "${marker}"`);
      await reboot();
      await root(`set -e
        lower=/run/kw-lower/kw/distro
        version=$(apk --root "$lower" list --installed --manifest chromium | awk '{print $2}')
        apk info --installed "chromium=$version" my-tools libpng
        grep -qxF '${reconcileRevision}' "${marker}"
        grep -qxF font-dejavu /etc/apk/world && exit 1
        apk info --installed font-dejavu && exit 1
        grep -qxF preserved /home/user/note
        apk info --who-owns /usr/bin/chromium | grep -F "chromium-$version"
      `);
      // The former empty marker also represents a migrated user. Respect an
      // explicit pin and negative world constraint during conversion.
      await installBrowser("1.0-r0", true);
      await root(`apk --no-network --no-cache --repositories-file /dev/null add '!font-dejavu' && : > "${marker}"`);
      await reboot();
      await root(`set -e
        apk info --installed 'chromium=1.0-r0'
        grep -qxF 'chromium=1.0-r0' /etc/apk/world
        grep -qxF '!font-dejavu' /etc/apk/world
        grep -qxF '${reconcileRevision}' "${marker}"
      `);
      await installBrowser("999.0-r0", false);
      await root(`echo previous > "${marker}"`);
      await reboot();
      await root("apk info --installed 'chromium=999.0-r0' my-tools && grep -qxF preserved /home/user/note");
      // A base package added to the image after the bot's last reconcile is installed,
      // while one it was offered before and removed stays removed.
      await root(`set -e
        sed -i '/^!font-dejavu$/d' /etc/apk/world
        apk info --installed font-dejavu && exit 1
        printf '%s\\n' previous chromium > "${marker}"
      `);
      await reboot();
      await root(`set -e
        apk info --installed font-dejavu 'chromium=999.0-r0' my-tools
        grep -qxF font-dejavu /etc/apk/world
        [ "$(head -n 1 "${marker}")" = '${reconcileRevision}' ]
        grep -qxF font-dejavu "${marker}"
        apk --no-network --no-cache --repositories-file /dev/null del font-dejavu
        printf '%s\\n' previous chromium font-dejavu > "${marker}"
      `);
      await reboot();
      await root("apk info --installed font-dejavu && exit 1; grep -qxF preserved /home/user/note");
      // A stock disk can also explicitly exclude both packages before its first migration.
      await root(`set -e
        apk --no-network --no-cache --repositories-file /dev/null del chromium
        apk --no-network --no-cache --repositories-file /dev/null add '!chromium' '!font-dejavu'
        rm "${marker}"
      `);
      await reboot();
      await root(`set -e
        apk info --installed chromium && exit 1
        apk info --installed font-dejavu && exit 1
        grep -qxF '!chromium' /etc/apk/world
        grep -qxF '!font-dejavu' /etc/apk/world
        grep -qxF '${reconcileRevision}' "${marker}"
      `);
      await lease.release();
    } finally { await server.close(); }
  } finally { await rm(dataDir, { recursive: true, force: true }); }
}, 360_000);
