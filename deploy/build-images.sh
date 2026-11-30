#!/usr/bin/env bash
# Builds Botyard container images and pushes them to a registry.
#
# Usage:
#   deploy/build-images.sh [options] <registry> [tag]
#   deploy/build-images.sh localhost:5000                         # tag defaults to git short SHA (+ -dirty if modified)
#   deploy/build-images.sh ghcr.io/you 0.1.0
#   deploy/build-images.sh --target guest ghcr.io/you alpine-v1   # publish decoupled /opt/unkernel guest image
#   deploy/build-images.sh --guest-image ghcr.io/you/botyard-guest:alpine-v1 ghcr.io/you 0.1.0
#
# Options:
#   --platform <plat>       Target platform (default: $BOTYARD_PLATFORM or linux/amd64)
#   --alpine-apks <dir>     Directory containing alpine-chromium-apks.tar (default: $ALPINE_APKS_DIR)
#   --guest-image <ref>     Prebuilt guest image reference for server builds (default: $BOTYARD_GUEST_IMAGE)
#   --target <name>         What to build: all (default: server + web), server, web, or guest
#   --build-arg <K=V>       Extra --build-arg passed to server/guest builds (repeatable)
#   --no-push               Build locally without pushing to the registry
#   -h, --help              Show this help text
set -euo pipefail

usage() {
  sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'
}

platform="${BOTYARD_PLATFORM:-linux/amd64}"
alpine_apks_dir="${ALPINE_APKS_DIR:-}"
guest_image="${BOTYARD_GUEST_IMAGE:-}"
target="all"
push_images=1
extra_build_args=()
positional=()

while (($# > 0)); do
  case "$1" in
    --platform)
      platform="${2:?--platform requires a value}"
      shift 2
      ;;
    --platform=*)
      platform="${1#*=}"
      shift
      ;;
    --alpine-apks)
      alpine_apks_dir="${2:?--alpine-apks requires a directory}"
      shift 2
      ;;
    --alpine-apks=*)
      alpine_apks_dir="${1#*=}"
      shift
      ;;
    --guest-image)
      guest_image="${2:?--guest-image requires an image reference}"
      shift 2
      ;;
    --guest-image=*)
      guest_image="${1#*=}"
      shift
      ;;
    --target)
      target="${2:?--target requires one of: all, server, web, guest}"
      shift 2
      ;;
    --target=*)
      target="${1#*=}"
      shift
      ;;
    --build-arg)
      extra_build_args+=(--build-arg "${2:?--build-arg requires KEY=VALUE}")
      shift 2
      ;;
    --build-arg=*)
      extra_build_args+=(--build-arg "${1#*=}")
      shift
      ;;
    --no-push)
      push_images=0
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    --)
      shift
      positional+=("$@")
      break
      ;;
    -*)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
    *)
      positional+=("$1")
      shift
      ;;
  esac
done

if ((${#positional[@]} < 1 || ${#positional[@]} > 2)); then
  usage >&2
  exit 2
fi

case "$target" in
  all|server|web|guest) ;;
  *)
    echo "Invalid --target '$target' (expected: all, server, web, or guest)." >&2
    exit 2
    ;;
esac

if [[ -n "$alpine_apks_dir" && ! -d "$alpine_apks_dir" ]]; then
  echo "Alpine APK directory does not exist: $alpine_apks_dir" >&2
  exit 2
fi

registry="${positional[0]}"
explicit_tag="${positional[1]:-}"
root="$(cd "$(dirname "$0")/.." && pwd)"

is_dirty=0
if git -C "$root" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  if [[ -n "$(git -C "$root" status --porcelain)" ]]; then
    is_dirty=1
  fi
fi

if [[ -n "$explicit_tag" ]]; then
  tag="$explicit_tag"
  if ((is_dirty)); then
    echo "Warning: working tree has uncommitted changes; building explicit tag '$tag' from a dirty tree." >&2
  fi
else
  tag="$(git -C "$root" rev-parse --short HEAD)"
  if ((is_dirty)); then
    tag="${tag}-dirty"
    echo "Warning: working tree has uncommitted changes; appending '-dirty' -> tag '$tag'." >&2
  fi
fi

build_and_push() {
  local name="$1"
  local dockerfile="$2"
  shift 2
  local image="$registry/botyard-$name:$tag"
  local cmd=(docker build --platform "$platform" -f "$dockerfile" -t "$image")
  cmd+=("$@" "$root")
  echo "==> Building $image (platform: $platform)"
  "${cmd[@]}"
  if ((push_images)); then
    echo "==> Pushing $image"
    docker push "$image"
  fi
}

server_flags=()
if [[ -n "$alpine_apks_dir" ]]; then
  server_flags+=(--build-context "alpine-apks=$alpine_apks_dir")
fi
if [[ -n "$guest_image" ]]; then
  server_flags+=(--build-arg "GUEST_IMAGE=$guest_image")
fi
if ((${#extra_build_args[@]} > 0)); then
  server_flags+=("${extra_build_args[@]}")
fi

if [[ "$target" == "guest" ]]; then
  guest_flags=(--target guest)
  if [[ -n "$alpine_apks_dir" ]]; then
    guest_flags+=(--build-context "alpine-apks=$alpine_apks_dir")
  fi
  if ((${#extra_build_args[@]} > 0)); then
    guest_flags+=("${extra_build_args[@]}")
  fi
  build_and_push guest "$root/deploy/docker/server.Dockerfile" "${guest_flags[@]}"
  if ((push_images)); then
    guest_action="Built and pushed"
  else
    guest_action="Built"
  fi
  cat <<OUT

$guest_action $registry/botyard-guest:$tag. Reuse it for server builds:
  deploy/build-images.sh --guest-image $registry/botyard-guest:$tag $registry <tag>
OUT
  exit 0
fi

if [[ "$target" == "all" || "$target" == "server" ]]; then
  build_and_push server "$root/deploy/docker/server.Dockerfile" "${server_flags[@]}"
fi

if [[ "$target" == "all" || "$target" == "web" ]]; then
  build_and_push web "$root/deploy/docker/web.Dockerfile"
fi

action="Built"
if ((push_images)); then
  action="Pushed"
fi

if [[ "$target" == "all" ]]; then
  cat <<OUT

$action $registry/botyard-server:$tag and $registry/botyard-web:$tag. Give Helm:
  --set image.server.repository=$registry/botyard-server --set image.server.tag=$tag \\
  --set image.web.repository=$registry/botyard-web --set image.web.tag=$tag
OUT
elif [[ "$target" == "server" ]]; then
  cat <<OUT

$action $registry/botyard-server:$tag. Give Helm:
  --set image.server.repository=$registry/botyard-server --set image.server.tag=$tag
OUT
else
  cat <<OUT

$action $registry/botyard-web:$tag. Give Helm:
  --set image.web.repository=$registry/botyard-web --set image.web.tag=$tag
OUT
fi
