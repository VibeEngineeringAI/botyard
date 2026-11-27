// Build with Node on the host. All Alpine package scripts run in a disposable ARM64 guest.
import { execFileSync } from "node:child_process";
import { mkdtemp, open, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createKernel, directBackend, fetchDistro, openDisk } from "unkernel/node";
import { chromiumImage } from "./alpine-image.ts";

const base = await fetchDistro("alpine");
const target = chromiumImage(base);
const scratch = await mkdtemp(join(dirname(base), ".chromium-"));
const image = join(scratch, "root.ext4");
try {
  const file = await open(image, "wx");
  try { await file.truncate(1152 * 1024 ** 2); } finally { await file.close(); }
  execFileSync("mkfs.ext4", ["-q", "-m", "0", "-L", "kwroot", "-O", "^has_journal", image]);
  const vm = await createKernel({
    distro: base, disks: [await openDisk(image)], memoryMiB: 1024, net: directBackend(),
  });
  try {
    const installed = await vm.exec("sh", ["-ec", `
      mount /dev/wdb /mnt
      cp -a /run/kw-lower/kw/distro/. /mnt/
      cp /etc/resolv.conf /mnt/etc/resolv.conf
      mount -o bind /dev /mnt/dev
      chroot /mnt /etc/kw-apk-enable
      chroot /mnt apk add --no-cache chromium font-dejavu
      # The guest sets its resolver at boot.
      rm -f /mnt/etc/resolv.conf
      packages=$(sha256sum /mnt/lib/apk/db/installed)
      printf '%s-chromium-%.16s\\n' "$(cat /mnt/usr/lib/kw-image)" "$packages" > /mnt/usr/lib/kw-image
      umount /mnt/dev
      umount /mnt
    `], { user: "root", signal: AbortSignal.timeout(600_000) });
    if (installed.exitCode !== 0) throw new Error(installed.stdout + installed.stderr);
  } finally {
    vm.write("poweroff\n");
    await vm.exited;
  }
  execFileSync("e2fsck", ["-fn", image], { stdio: "inherit" });
  await rename(image, target);
  console.log(target);
} finally {
  await rm(scratch, { recursive: true, force: true });
}
