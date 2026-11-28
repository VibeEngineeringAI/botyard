#!/bin/sh
# Installs or upgrades what this skill uses. Safe to run again; run it again when a site that used to work fails.
# Write this file to your computer and run it with: sh setup.sh
set -eu

if command -v apk >/dev/null 2>&1; then
  # Alpine keeps yt-dlp current and it brings ffmpeg, the challenge solver and a JavaScript runtime (deno).
  sudo apk add --upgrade yt-dlp py3-pip
  # A browser's TLS fingerprint for the requests that expect one (subtitles, some sites).
  pip install --user --break-system-packages --only-binary :all: --upgrade curl_cffi
elif command -v apt-get >/dev/null 2>&1; then
  # Debian's own yt-dlp package is too old for YouTube, and its Node is a version yt-dlp does not accept.
  sudo apt-get update -qq
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq pipx ffmpeg unzip
  pipx install --force 'yt-dlp[default,curl-cffi]'
  # Deno solves YouTube's JavaScript challenges; yt-dlp finds it on PATH.
  mkdir -p "$HOME/.local/bin"
  curl -fsSL -o /tmp/deno.zip "https://github.com/denoland/deno/releases/latest/download/deno-$(uname -m)-unknown-linux-gnu.zip"
  unzip -o -q /tmp/deno.zip -d "$HOME/.local/bin"
  rm /tmp/deno.zip
  case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) echo "Add ~/.local/bin to PATH: export PATH=\"\$HOME/.local/bin:\$PATH\"" ;; esac
else
  echo "No package manager found. Install yt-dlp and ffmpeg by hand." >&2
  exit 1
fi

PATH="$HOME/.local/bin:$PATH"
mkdir -p "$HOME/videos"
echo "yt-dlp $(yt-dlp --version)"
ffmpeg -version | head -n 1
yt-dlp --list-impersonate-targets 2>/dev/null | grep -c -i chrome | sed 's/^/browser impersonation targets: /'
df -h "$HOME" | tail -n 1
