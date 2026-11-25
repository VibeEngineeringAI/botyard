#!/usr/bin/env bash
# Usage: scripts/screenshot.sh <url> <output.png> [width] [height]
# Renders a page with headless Chromium after giving it time to load data.
set -euo pipefail
url="$1"; out="$2"; width="${3:-1440}"; height="${4:-900}"
mkdir -p "$(dirname "$out")"
# Keep the browser profile inside the repo: /tmp on this machine is short of inodes.
root="$(cd "$(dirname "$0")/.." && pwd)"
profile="$(mkdir -p "$root/.tmp" && mktemp -d "$root/.tmp/chromium.XXXXXX")"
trap 'rm -rf "$profile"' EXIT
chromium --headless=new --disable-gpu --hide-scrollbars --no-first-run \
  --user-data-dir="$profile" --window-size="${width},${height}" \
  --virtual-time-budget=8000 --screenshot="$out" "$url" >/dev/null 2>&1
echo "$out"
