#!/usr/bin/env bash
# Usage: scripts/screenshot.sh <url> <output.png> [width] [height] [--dark]
# Renders a page with headless Chromium after giving it time to load data.
set -euo pipefail
url="$1"; out="$2"; width="${3:-1440}"; height="${4:-900}"; dark="${5:-}"
mkdir -p "$(dirname "$out")"
# Chromium crashes when TMPDIR points at a deep path inside the repo, so give it the system default.
unset TMPDIR
profile="$(mktemp -d /tmp/botyard-chromium.XXXXXX)"
trap 'rm -rf "$profile"' EXIT
extra=()
[ "$dark" = "--dark" ] && extra+=(--force-dark-mode)
chromium --headless=new --disable-gpu --hide-scrollbars --no-first-run "${extra[@]}" \
  --user-data-dir="$profile" --window-size="${width},${height}" \
  --virtual-time-budget=8000 --screenshot="$out" "$url" >/dev/null 2>&1
echo "$out"
