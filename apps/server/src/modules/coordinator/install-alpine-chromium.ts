// Spawned by the image builder so even a stalled emulator can be killed and cleaned up.
import { createKernel } from "unkernel/node";
import { basePackages, chromiumInstalledSha256 } from "./alpine-build-inputs.ts";

const [base, image] = process.argv.slice(2);
if (!base || !image) throw new Error("The builder must supply the Alpine base and target disk.");
const deadline = AbortSignal.timeout(9 * 60_000);
const vm = await createKernel({
  distro: base, disks: [{ kind: "file", path: image }], memoryMiB: 1024, signal: deadline,
});
try {
  const installed = await vm.exec("sh", ["-ec", `
    mount /dev/wdb /mnt
    cp -a /run/kw-lower/kw/distro/. /mnt/
    mount -o bind /dev /mnt/dev
    r=/usr/lib/botyard/chromium-apks
    chown -R 0:0 "/mnt/usr/lib/botyard"
    printf '%s\\n' "$r/main" "$r/community" > /mnt/tmp/chromium-repositories
    chroot /mnt apk --no-network --repositories-file /tmp/chromium-repositories add ${basePackages.join(" ")}
    chroot /mnt /etc/kw-apk-enable
    chroot /mnt fc-cache -f
    rm /mnt/tmp/chromium-repositories
    db=/mnt/lib/apk/db/installed
    # The base can already satisfy some dependencies. Pin the final APK identities too.
    awk '/^C:/{c=substr($0,3)} /^P:/{p=substr($0,3)} /^V:/{print p,substr($0,3),c}' "$db" > /tmp/package-list
    LC_ALL=C sort /tmp/package-list > /tmp/sorted-packages
    installed=$(sha256sum /tmp/sorted-packages)
    if [ "\${installed%% *}" != "${chromiumInstalledSha256}" ]; then
      echo "The installed Alpine package set has changed ($installed)." >&2
      exit 1
    fi
    packages=$(sha256sum "$db")
    printf '%s-chromium-%.16s\\n' "$(cat /mnt/usr/lib/kw-image)" "$packages" > /mnt/usr/lib/kw-image
    # Keep at least 256 MiB for package growth and image maintenance.
    [ "$(df -Pk /mnt | awk 'END {print $4}')" -ge 262144 ]
    umount /mnt/dev
    umount /mnt
  `], { user: "root", signal: deadline });
  if (installed.exitCode !== 0) throw new Error(installed.stdout + installed.stderr);
  vm.write("poweroff\n");
  const shutdown = setTimeout(() => { void vm.stop({ code: 1, reason: "Shutdown timed out." }); }, 20_000);
  try {
    const exit = await vm.exited;
    if (exit.code !== 0) throw new Error(`The builder VM failed to shut down. ${exit.reason}`);
  } finally {
    clearTimeout(shutdown);
  }
} finally {
  await vm.stop();
}
