#!/usr/bin/env bash
# Starts the server with the current environment, runs scripts/smoke.mjs,
# stops it with SIGTERM, starts it again on the same stores and runs the
# persistence check. With --wipe-disks the local computer disks are deleted
# between the runs, so the computer must be restored from the object store.
#
#   BOTYARD_DOCUMENTS=... BOTYARD_OBJECTS=... scripts/smoke-cycle.sh <label> [--wipe-disks]
#
# Needs BOTYARD_PORT (default 8811) and BOTYARD_DATA_DIR. Logs go to <data dir>/<label>-*.log.
set -euo pipefail
label=${1:?Usage: scripts/smoke-cycle.sh <label> [--wipe-disks]}
wipe=${2:-}
root=$(cd "$(dirname "$0")/.." && pwd)
port=${BOTYARD_PORT:-8811}
data=${BOTYARD_DATA_DIR:?Set BOTYARD_DATA_DIR}
export BOTYARD_PORT=$port
# The smoke test expects the sample bots on a fresh store.
export BOTYARD_SEED=${BOTYARD_SEED:-on}
mkdir -p "$data"
# The server creates this admin on first start and the smoke test signs in with it.
# The password is kept next to the data so a second cycle on the same stores still signs in.
export BOTYARD_ADMIN_EMAIL=${BOTYARD_ADMIN_EMAIL:-smoke-admin@botyard.test}
if [[ -z ${BOTYARD_ADMIN_PASSWORD:-} ]]; then
  password_file="$data/$label-admin-password"
  [[ -s $password_file ]] || (umask 077 && openssl rand -hex 16 >"$password_file")
  BOTYARD_ADMIN_PASSWORD=$(cat "$password_file")
fi
export BOTYARD_ADMIN_PASSWORD
# The server refuses to start on a persistent store without a secret key; keep one next to the data too.
if [[ -z ${BOTYARD_SECRET_KEY:-} ]]; then
  key_file="$data/$label-secret-key"
  [[ -s $key_file ]] || (umask 077 && openssl rand -hex 32 >"$key_file")
  BOTYARD_SECRET_KEY=$(cat "$key_file")
fi
export BOTYARD_SECRET_KEY
url=http://127.0.0.1:$port
pid=""

start() {
  (cd "$root/apps/server" && exec node --import tsx src/index.ts) >"$data/$label-$1.log" 2>&1 &
  pid=$!
  for _ in $(seq 1 120); do
    if curl -fsS -o /dev/null "$url/api/health" 2>/dev/null; then return 0; fi
    if ! kill -0 "$pid" 2>/dev/null; then echo "The server exited during startup:" >&2; cat "$data/$label-$1.log" >&2; exit 1; fi
    sleep 0.5
  done
  echo "The server did not become healthy." >&2
  exit 1
}
stop() {
  [[ -n "$pid" ]] || return 0
  kill -TERM "$pid" 2>/dev/null || true
  for _ in $(seq 1 120); do kill -0 "$pid" 2>/dev/null || { pid=""; return 0; }; sleep 0.5; done
  echo "The server did not stop within 60 s of SIGTERM." >&2
  kill -KILL "$pid" 2>/dev/null || true
  pid=""
  return 1
}
trap stop EXIT

start first
node "$root/scripts/smoke.mjs" "$url" --state "$data/$label-state.json"
stop
if [[ $wipe == --wipe-disks ]]; then
  rm -rf "$data/computers"
  echo "Deleted the local computer disks in $data/computers."
fi
start second
node "$root/scripts/smoke.mjs" "$url" --check "$data/$label-state.json"
stop
