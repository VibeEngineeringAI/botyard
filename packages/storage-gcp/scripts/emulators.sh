#!/usr/bin/env bash
# Run the supplied command against two fresh emulators.
# Host ports are random unless BOTYARD_GCP_FIRESTORE_PORT / BOTYARD_GCP_GCS_PORT are set.
set -euo pipefail
fire=""
gcs=""
cleanup() {
  if [[ -n "$gcs" ]]; then docker rm -f "$gcs" >/dev/null; fi
  if [[ -n "$fire" ]]; then docker rm -f "$fire" >/dev/null; fi
}
trap cleanup EXIT
trap 'exit 130' INT TERM
name=botyard-storage-gcp-$$
fire=$(docker run -d --name "$name-firestore" -p "127.0.0.1:${BOTYARD_GCP_FIRESTORE_PORT:-}:8080" \
  gcr.io/google.com/cloudsdktool/google-cloud-cli@sha256:17b4e7f940db19984c051a321c32f57bf679cb7148835fd16ddc7ce2908a70d8 \
  gcloud emulators firestore start --host-port=0.0.0.0:8080 --project=botyard-test --quiet)
gcs=$(docker run -d --name "$name-gcs" -p "127.0.0.1:${BOTYARD_GCP_GCS_PORT:-}:4443" \
  fsouza/fake-gcs-server@sha256:797ce226d62f947c009dc40246b30cfb456b8473d8241407f9d6f2c04e4d69ef \
  -scheme http -backend memory)
export GOOGLE_CLOUD_PROJECT=botyard-test BOTYARD_GCS_BUCKET=botyard-test
FIRESTORE_EMULATOR_HOST=$(docker port "$fire" 8080/tcp)
STORAGE_EMULATOR_HOST=http://$(docker port "$gcs" 4443/tcp)
export FIRESTORE_EMULATOR_HOST STORAGE_EMULATOR_HOST
curl -fsS --retry 40 --retry-all-errors --retry-delay 1 "http://$FIRESTORE_EMULATOR_HOST/" >/dev/null
curl -fsS --retry 10 --retry-all-errors --retry-delay 1 -X PUT "$STORAGE_EMULATOR_HOST/_internal/config" \
  -H 'Content-Type: application/json' -d "{\"externalUrl\":\"$STORAGE_EMULATOR_HOST\"}" >/dev/null
curl -fsS -X POST "$STORAGE_EMULATOR_HOST/storage/v1/b?project=$GOOGLE_CLOUD_PROJECT" \
  -H 'Content-Type: application/json' -d "{\"name\":\"$BOTYARD_GCS_BUCKET\"}" >/dev/null
"$@"
