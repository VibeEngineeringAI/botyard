#!/usr/bin/env bash
# Builds the two Botyard images and pushes them to a registry.
#
#   deploy/build-images.sh <registry> [tag]
#   deploy/build-images.sh localhost:5000            # tag defaults to the current git commit
#   deploy/build-images.sh ghcr.io/you 0.1.0
#
# Prints the --set flags to give Helm for these images.
set -euo pipefail
registry="${1:?Usage: deploy/build-images.sh <registry> [tag]}"
root="$(cd "$(dirname "$0")/.." && pwd)"
tag="${2:-$(git -C "$root" rev-parse --short HEAD)}"
for name in server web; do
  image="$registry/botyard-$name:$tag"
  docker build -f "$root/deploy/docker/$name.Dockerfile" -t "$image" "$root"
  docker push "$image"
done
cat <<OUT

Pushed $registry/botyard-server:$tag and $registry/botyard-web:$tag. Give Helm:
  --set image.server.repository=$registry/botyard-server --set image.server.tag=$tag \\
  --set image.web.repository=$registry/botyard-web --set image.web.tag=$tag
OUT
