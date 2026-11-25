#!/usr/bin/env bash
set -euo pipefail
ddb=botyard-storage-aws-dynamodb
minio=botyard-storage-aws-minio
label=botyard.storage-aws.emulator
owned() {
  [[ $(docker inspect -f "{{index .Config.Labels \"$label\"}}" "$1") == yes ]] || {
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
    docker run -d --name "$name" --label "$label=yes" "$@" >/dev/null
  fi
}
case ${1:-} in
  up)
    start "$ddb" -p 127.0.0.1:18000:8000 amazon/dynamodb-local@sha256:6ada631ec7aa5fc83446855eb17233e3dad184fec47477e8140c6c569cfe0c86 -jar DynamoDBLocal.jar -inMemory -sharedDb
    start "$minio" --tmpfs /data:rw,size=512m -p 127.0.0.1:18001:9000 quay.io/parseablehq/minio@sha256:88276d0a028d758ffaf80d65dd80071386e91b4114251a3dda101eadf000faeb server /data
    curl -sS --retry 30 --retry-all-errors --retry-delay 1 -o /dev/null http://127.0.0.1:18000/
    curl -fsS --retry 30 --retry-all-errors --retry-delay 1 -o /dev/null http://127.0.0.1:18001/minio/health/ready
    ;;
  down)
    docker info >/dev/null
    for name in "$ddb" "$minio"; do
      if docker container inspect "$name" >/dev/null 2>&1; then
        owned "$name"
        docker rm -fv "$name"
      fi
    done
    ;;
  *) echo "Usage: $0 up|down" >&2; exit 2 ;;
esac
