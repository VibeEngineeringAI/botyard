// Reconcile a persistent apk database using apk's solver, scripts and signed packages.
import { rename, rm } from "node:fs/promises";
import type { KernelHandle } from "unkernel/node";
import { chromiumInstalledSha256 } from "./alpine-build-inputs.ts";
import { copyImage, DiskError } from "./disk.ts";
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
  solve=0
  for pkg in chromium font-dejavu; do
    if [ "$initial" = 1 ]; then
      grep -Eq "^!$pkg([@=<>~]|$)" /etc/apk/world && continue
      if ! grep -Eq "^$pkg([@=<>~]|$)" /etc/apk/world; then echo "$pkg" >> "$tmp/add"; fi
      # An inherited world constraint may be missing from the persistent database.
      if ! apk info --installed "$pkg" >/dev/null; then solve=1; fi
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

  if [ -s "$tmp/add" ] || [ -s "$tmp/upgrade" ] || [ "$solve" = 1 ]; then
    [ "$1" = apply ] || exit 42
    set -f
    if [ -s "$tmp/add" ] || [ "$solve" = 1 ]; then
      apk_local add $(cat "$tmp/add")
      while read -r pkg; do apk info --installed "$pkg" >/dev/null; done < "$tmp/add"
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

export async function upgradeAlpineDisk(disk: string, first: KernelHandle, boot: (path: string) => Promise<KernelHandle>, onUpgrade: () => void) {
  const check = await first.exec("sh", ["-ec", reconcile, "sh", "check"], { user: "root" });
  if (check.exitCode === 0) return first;
  if (check.exitCode !== 42) throw new DiskError("The Alpine computer could not check its installed packages.");

  // The coordinator holds the computer's exclusive host lease during boot.
  // A killed worker can leave this copy behind. Replacing it on retry always
  // starts from the last committed image.
  onUpgrade();
  await shutdown(first);
  const staged = disk + ".chromium-upgrade";
  try {
    await copyImage(disk, staged);
    const next = await boot(staged);
    try {
      const result = await next.exec("sh", ["-ec", reconcile, "sh", "apply"], { user: "root" });
      if (result.exitCode !== 0) throw new DiskError("The offline Chromium upgrade failed. Check free space on the bot disk and its Alpine package constraints, then retry.");
    } finally { await shutdown(next); }
    await rename(staged, disk);
  } finally { await rm(staged, { force: true }); }
  return boot(disk);
}
