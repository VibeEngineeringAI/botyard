#!/usr/bin/env bash
set -euo pipefail
cosmos=botyard-storage-azure-cosmos
blob=botyard-storage-azure-azurite
label=botyard.task.storage-azure

owned() {
  [[ $(docker inspect -f "{{index .Config.Labels \"$label\"}}" "$1") == true ]] || {
    echo "Container $1 belongs to another task." >&2
    exit 1
  }
}

start() {
  local name=$1
  shift
  if docker container inspect "$name" >/dev/null 2>&1; then
    owned "$name"
    docker start "$name" >/dev/null
  else
    docker run -d --name "$name" --label "$label=true" "$@"
  fi
}

case ${1:-} in
  up)
    start "$blob" -p 127.0.0.1:18021:10000 mcr.microsoft.com/azure-storage/azurite azurite-blob --blobHost 0.0.0.0 --skipApiVersionCheck
    start "$cosmos" -p 127.0.0.1:18020:18020 mcr.microsoft.com/cosmosdb/linux/azure-cosmos-emulator:vnext-preview --protocol https --port 18020 --enable-explorer false
    for ((i=0; i<180; i++)); do
      if curl -fksS --max-time 2 https://127.0.0.1:18020/ -o /dev/null 2>/dev/null &&
         curl -sS --max-time 2 http://127.0.0.1:18021/ -o /dev/null 2>/dev/null; then exit 0; fi
      sleep 2
    done
    echo "Timed out waiting for Azure emulators." >&2
    exit 1 ;;
  down)
    for name in "$cosmos" "$blob"; do
      if docker container inspect "$name" >/dev/null 2>&1; then owned "$name"; docker rm -f "$name"; fi
    done ;;
  *) echo "Usage: $0 up|down" >&2; exit 2 ;;
esac
