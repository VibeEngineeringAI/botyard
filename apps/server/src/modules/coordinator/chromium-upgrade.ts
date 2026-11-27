// Reconcile a persistent apk database using apk's solver, scripts and signed packages.
import { rename, rm } from "node:fs/promises";
import type { KernelHandle } from "unkernel/node";
import { copyImage, DiskError } from "./disk.ts";

const marker = "/data/distros/alpine/.botyard-chromium-v1";
// Match apk-world constraints including version pins, repository tags and conflicts.
const worldHas = (name: string) => `grep -Eq '^!?${name}([@=<>~]|$)' /etc/apk/world`;
const repository = "/run/kw-lower/kw/distro/usr/lib/botyard/chromium-apks";

async function shutdown(vm: KernelHandle) {
  vm.write("poweroff\n");
  if ((await vm.exited).code !== 0) throw new DiskError("The Alpine computer did not shut down cleanly during its Chromium upgrade.");
}

export async function upgradeAlpineDisk(disk: string, first: KernelHandle, boot: (path: string) => Promise<KernelHandle>) {
  // An explicit removal after the first Chromium boot must survive restarts and restores.
  const check = await first.exec("sh", ["-ec", `
    [ -d "${repository}" ]
    [ ! -e "${marker}" ] || exit 0
    if apk info --installed chromium font-dejavu >/dev/null && ${worldHas("chromium")} && ${worldHas("font-dejavu")}; then
      touch "${marker}"
    else
      exit 42
    fi
  `], { user: "root" });
  if (check.exitCode === 0) return first;
  if (check.exitCode !== 42) throw new DiskError("The Alpine computer could not check its installed packages.");

  // The coordinator holds the computer's exclusive host lease during boot.
  // A killed worker can leave this copy behind. Replacing it on retry always
  // starts from the last committed image.
  await shutdown(first);
  const staged = disk + ".chromium-upgrade";
  try {
    await copyImage(disk, staged);
    const next = await boot(staged);
    try {
      const result = await next.exec("sh", ["-ec", `
        set --
        ${worldHas("chromium")} || set -- "$@" chromium
        ${worldHas("font-dejavu")} || set -- "$@" font-dejavu
        apk --no-network --no-cache --repositories-file /dev/null \\
          -X "${repository}/main" -X "${repository}/community" add "$@"
        apk info --installed chromium font-dejavu
        touch "${marker}"
      `], { user: "root" });
      if (result.exitCode !== 0) throw new DiskError("The offline Chromium upgrade failed. Check free space on the bot disk and its Alpine package constraints, then retry.");
    } finally { await shutdown(next); }
    await rename(staged, disk);
  } finally { await rm(staged, { force: true }); }
  return boot(disk);
}
