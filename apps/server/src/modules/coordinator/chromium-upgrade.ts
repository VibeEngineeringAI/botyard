// Reconcile a persistent apk database using apk's solver, scripts and signed packages.
import { rename, rm, stat, statfs } from "node:fs/promises";
import type { KernelHandle } from "unkernel/node";
import { chromiumInstalledSha256 } from "./alpine-build-inputs.ts";
import { copyImage, DiskError, MiB } from "./disk.ts";
import { deadline } from "./provider.ts";

const marker = "/data/distros/alpine/.botyard-chromium-v1";
const lower = "/run/kw-lower/kw/distro";
const repository = lower + "/usr/lib/botyard/chromium-apks";

// Check and apply use the same plan. An empty legacy marker means the bot has
// already received its first browser; absent packages then stay absent.
const reconcile = `
  marker="${marker}"
  revision="${chromiumInstalledSha256}"
  if [ -f "$marker" ] && grep -qxF "$revision" "$marker"; then exit 0; fi
  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT
  apk_local() {
    apk --no-network --no-cache --repositories-file /dev/null \\
      -X "${repository}/main" -X "${repository}/community" "$@"
  }
  initial=0
  if [ ! -e "$marker" ]; then initial=1; fi
  : > "$tmp/add"
  : > "$tmp/upgrade"
  : > "$tmp/verify"
  : > "$tmp/absent"
  : > "$tmp/required"
  for pkg in chromium font-dejavu; do
    if [ "$initial" = 1 ]; then
      grep -Eq "^!$pkg([@=<>~]|$)" /etc/apk/world && continue
      if ! grep -Eq "^$pkg([@=<>~]|$)" /etc/apk/world; then echo "$pkg" >> "$tmp/add"; fi
      # An inherited world constraint may be missing from the persistent database.
      if ! apk info --installed "$pkg" >/dev/null; then echo "$pkg" >> "$tmp/required"; fi
    elif ! apk info --installed "$pkg" >/dev/null; then
      echo "$pkg" >> "$tmp/absent"
    fi
  done

  apk --no-network --root "${lower}" list --installed --manifest > "$tmp/baked"
  apk --no-network list --installed --manifest > "$tmp/current"
  awk 'NR==FNR {v[$1]=$2; next} $1 in v && v[$1]!=$2 {print $1,v[$1],$2}' "$tmp/current" "$tmp/baked" > "$tmp/different"
  while read -r pkg current baked; do
    if [ "$(apk version -t "$current" "$baked")" != '<' ]; then
      echo "$pkg>=$current" >> "$tmp/verify"
      continue
    fi
    # The lower image also contains stock Alpine packages outside the browser repository.
    if [ ! -f "${repository}/main/aarch64/$pkg-$baked.apk" ] && [ ! -f "${repository}/community/aarch64/$pkg-$baked.apk" ]; then continue; fi
    echo "$pkg" >> "$tmp/upgrade"
    case "$pkg" in chromium|font-dejavu)
      if ! grep -Eq "^!?$pkg[@=<>~]" /etc/apk/world; then echo "$pkg>=$baked" >> "$tmp/verify"; fi ;;
    esac
  done < "$tmp/different"

  if [ -s "$tmp/add" ] || [ -s "$tmp/upgrade" ] || [ -s "$tmp/required" ]; then
    [ "$1" = apply ] || exit 42
    set -f
    if [ -s "$tmp/add" ] || [ -s "$tmp/required" ]; then
      apk_local add $(cat "$tmp/add")
      while read -r pkg; do apk info --installed "$pkg" >/dev/null; done < "$tmp/required"
    fi
    if [ -s "$tmp/upgrade" ]; then apk_local upgrade --no-preupgrade $(cat "$tmp/upgrade"); fi
    while read -r constraint; do apk info --installed "$constraint" >/dev/null; done < "$tmp/verify"
    while read -r pkg; do
      if apk info --installed "$pkg" >/dev/null; then exit 1; fi
    done < "$tmp/absent"
  fi
  printf '%s\\n' "$revision" > "$marker.new"
  mv "$marker.new" "$marker"
`;

async function shutdown(vm: KernelHandle) {
  vm.write("poweroff\n");
  const timeout = "The Alpine computer took more than 20 seconds to shut down during its Chromium upgrade.";
  const exit = await deadline(vm.exited, 20_000, timeout).catch((cause: unknown) => {
    // The parent terminates the failed boot worker, including a stalled kernel.
    throw new DiskError(timeout, { cause });
  });
  if (exit.code !== 0) throw new DiskError("The Alpine computer did not shut down cleanly during its Chromium upgrade.");
}

const packageWarning = "The computer booted with its original data disk. Chromium setup is pending. Check free space in the guest and its Alpine package constraints, then restart.";
const spaceWarning = "The computer booted with its original data disk. Chromium setup needs more free space on the host for a staged disk copy.";

type BootKernel = (path: string, staged?: boolean) => Promise<KernelHandle>;

async function checkOriginal(disk: string, boot: BootKernel, onUpgrade: () => void, keepFreeBytes: number) {
  const kernel = await boot(disk);
  const check = await kernel.exec("sh", ["-ec", reconcile, "sh", "check"], { user: "root" });
  if (check.exitCode === 0) return { kernel };
  if (check.exitCode !== 42) return { kernel, warning: packageWarning };

  const [file, volume] = await Promise.all([stat(disk), statfs(disk)]);
  // A sparse copy needs its allocated blocks plus room for the guest package writes, on top of
  // what the server keeps free and has promised to other disk copies.
  const needed = Math.min(file.size, file.blocks * 512 + 900 * MiB) + keepFreeBytes;
  if (volume.bavail * volume.bsize < needed) return { kernel, warning: spaceWarning };
  onUpgrade();
  await shutdown(kernel);
  return undefined;
}

async function installOnCopy(kernel: KernelHandle) {
  let applied = false;
  try {
    const result = await kernel.exec("sh", ["-ec", reconcile, "sh", "apply"], { user: "root" });
    applied = result.exitCode === 0;
  } finally {
    try { await shutdown(kernel); }
    catch (cause) {
      if (applied) throw cause;
      throw new DiskError("The staged Chromium transaction failed and its guest could not shut down cleanly. The original disk was preserved.", { cause });
    }
  }
  return applied;
}

export async function upgradeAlpineDisk(disk: string, boot: BootKernel, onUpgrade: () => void, keepFreeBytes = 0): Promise<{ kernel: KernelHandle; warning?: string; upgraded?: boolean }> {
  const original = await checkOriginal(disk, boot, onUpgrade, keepFreeBytes);
  if (original) return original;

  // The host lease covers the staged transaction. No failed transaction replaces the original.
  const staged = disk + ".chromium-upgrade";
  let warning: string | undefined;
  let upgraded = false;
  try {
    await copyImage(disk, staged);
    if (await installOnCopy(await boot(staged, true))) {
      await rename(staged, disk);
      upgraded = true;
    } else warning = packageWarning;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOSPC" && code !== "EDQUOT") throw error;
    warning = spaceWarning;
  } finally { await rm(staged, { force: true }); }
  return { kernel: await boot(disk), ...(warning ? { warning } : {}), ...(upgraded ? { upgraded } : {}) };
}
