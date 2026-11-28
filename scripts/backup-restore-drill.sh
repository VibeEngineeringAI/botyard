#!/usr/bin/env bash
# Off-node backup of a Botyard data folder, and a restore drill that proves the backup works.
#
# Backup (writes <out>/botyard-backup-<UTC time>/, then runs the restore drill on it):
#   scripts/backup-restore-drill.sh --data-dir /var/lib/botyard --out /mnt/offsite [--secret-escrow <file>]
#   scripts/backup-restore-drill.sh --k8s-namespace botyard     --out /mnt/offsite [--secret-escrow <file>]
#
# Restore drill only (restores into a scratch folder and checks it; the backup is not changed):
#   scripts/backup-restore-drill.sh --verify-restore <backup-dir> [--secret-escrow <file>]
#
# What a backup holds:
#   botyard.sqlite   consistent copy of the document store taken with VACUUM INTO (safe while the
#                    server writes in WAL mode; a raw file copy without -wal can lose or tear commits)
#   sqlite.counts    row counts per table and per record kind, recomputed by the drill
#   objects.tar      <data>/objects (BOTYARD_OBJECTS=fs), with MANIFEST.sha256 of every file in it
#   computers.tar    local computer disks (data.img with its .stamp), sparse, with MANIFEST.sha256
#   SHA256SUMS       checksums of the files above, for the copy to and from off-node storage
#   MANIFEST         when, from where, the secret-key fingerprint (16 hex digits of its SHA-256), and
#                    one "dirty-disk<TAB><computer id>" line per computer whose local disk is newer than
#                    its snapshot (dirtyLocal) and therefore must be in computers.tar
#
# The secret-key (BOTYARD_SECRET_KEY) is deliberately NOT in the backup: it decrypts the stored
# provider keys and webhook secrets, so it must be escrowed separately (password manager, sealed
# secret store). --secret-escrow names that separately held copy; the drill checks it matches the
# live key without printing either. No secret value is ever written to stdout, stderr or the backup.
#
# The drill restores into a scratch folder and checks, failing (exit 1) on any miss: SHA256SUMS
# lists and matches every backup file; the SQLite database is present, non-empty, passes PRAGMA
# integrity_check and has its documents table; table and record counts; every object and disk file
# against its manifest; every object readable through FsObjectStore (the repository's own reader,
# so the private trailer is parsed exactly as the server parses it); every object the restored
# records reference (computer snapshots with their recorded SHA-256, large chat message parts,
# computer images shown in chat, routine payloads, and non-processed webhook delivery bodies with
# their recorded SHA-256) present and readable; and every dirty local disk
# named by the MANIFEST or by a computer record (dirtyLocal) present, non-empty and in the disk
# manifest. A full restore needs all of these, so none of them is skipped with a warning: a backup
# without the SQLite database, without objects that records reference (objects on S3 and the like),
# or taken with --skip-disks while a computer has a dirty local disk fails the drill.
#
# Options:
#   --data-dir <dir>          local mode: BOTYARD_DATA_DIR of a server on this machine
#   --k8s-namespace <ns>      Kubernetes mode: read from the server pod with kubectl exec
#   --k8s-selector <labels>   server pod selector (default app.kubernetes.io/component=server)
#   --k8s-secret <name>       Secret holding secret-key (default: read from the server Deployment)
#   --out <dir>               where the backup folder is created (must not be inside the data folder)
#   --skip-disks              leave computer disks out (they can be large; snapshots in objects remain;
#                             the drill then fails if any computer has a dirty local disk)
#   --no-verify               back up without running the restore drill afterwards
#   --verify-restore <dir>    run the restore drill on an existing backup
#   --secret-escrow <file>    the separately escrowed copy of the secret-key, to check against
#   --key-file <file>         the same as --secret-escrow
#   --expected-key-sha256 <hex>
#                             SHA-256 of the live cluster's secret-key (64 hex digits, or at least its
#                             first 16); the escrowed key must hash to it. Default $BOTYARD_EXPECTED_KEY_SHA256.
#                             Given, the drill fails unless the escrow is readable and matches it.
#   --secret-key-file <file>  local mode: the live key, when it is not in $BOTYARD_SECRET_KEY
#   --skip-escrow-check       do not fail the drill when the escrow is not checked (prints a warning)
#   --keep-scratch            keep the drill's scratch restore folder and print its path
#
# Exit status: 0 drill passed; 1 a check failed; 2 bad usage; 3 backup verified but the secret-key
# escrow was not (pass --secret-escrow / --key-file, or --skip-escrow-check to accept that knowingly).
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
data_dir="" namespace="" selector="app.kubernetes.io/component=server" k8s_secret="" out=""
skip_disks=0 verify=1 verify_dir="" escrow="" key_file="" skip_escrow=0 keep_scratch=0
expected_key_sha256=${BOTYARD_EXPECTED_KEY_SHA256:-}

usage() { sed -n '2,/^set -euo/{/^set -euo/d;s/^# \{0,1\}//;p;}' "${BASH_SOURCE[0]}"; }
die() { printf 'error: %s\n' "$*" >&2; exit 2; }
say() { printf '%s\n' "$*"; }
warn() { printf 'WARNING: %s\n' "$*" >&2; }

while (($#)); do
  case $1 in
    --data-dir) data_dir=${2:?--data-dir needs a value}; shift 2 ;;
    --k8s-namespace) namespace=${2:?--k8s-namespace needs a value}; shift 2 ;;
    --k8s-selector) selector=${2:?--k8s-selector needs a value}; shift 2 ;;
    --k8s-secret) k8s_secret=${2:?--k8s-secret needs a value}; shift 2 ;;
    --out) out=${2:?--out needs a value}; shift 2 ;;
    --skip-disks) skip_disks=1; shift ;;
    --no-verify) verify=0; shift ;;
    --verify-restore) verify_dir=${2:?--verify-restore needs a value}; shift 2 ;;
    --secret-escrow|--key-file) escrow=${2:?$1 needs a value}; shift 2 ;;
    --expected-key-sha256) expected_key_sha256=${2:?--expected-key-sha256 needs a value}; shift 2 ;;
    --secret-key-file) key_file=${2:?--secret-key-file needs a value}; shift 2 ;;
    --skip-escrow-check) skip_escrow=1; shift ;;
    --keep-scratch) keep_scratch=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown option $1 (see --help)" ;;
  esac
done

if [[ -n $verify_dir ]]; then
  [[ -z $data_dir && -z $namespace && -z $out ]] || die "--verify-restore takes no --data-dir, --k8s-namespace or --out"
elif [[ -n $data_dir && -n $namespace ]] || [[ -z $data_dir && -z $namespace ]]; then
  die "give exactly one of --data-dir, --k8s-namespace or --verify-restore"
else
  [[ -n $out ]] || die "--out is required for a backup"
fi
expected_key_sha256=$(printf '%s' "$expected_key_sha256" | tr 'A-F' 'a-f')
if [[ -n $expected_key_sha256 && ! $expected_key_sha256 =~ ^[0-9a-f]{16,64}$ ]]; then
  die "--expected-key-sha256 (or BOTYARD_EXPECTED_KEY_SHA256) must be 16 to 64 hex digits of the key's SHA-256"
fi

if command -v sha256sum >/dev/null; then sha256() { sha256sum "$@"; }; else sha256() { shasum -a 256 "$@"; }; fi
abspath() { (cd "$(dirname "$1")" && printf '%s/%s\n' "$(pwd -P)" "$(basename "$1")"); }

# ----- SQLite (sqlite3 when installed, otherwise node:sqlite) -----

sql() { # sql <db> <statement>: rows tab-separated, read-only
  if command -v sqlite3 >/dev/null; then
    sqlite3 -readonly -batch -noheader -separator $'\t' "$1" "$2"
  else
    node --no-warnings -e '
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(process.argv[1], { readOnly: true });
      for (const row of db.prepare(process.argv[2]).all()) console.log(Object.values(row).join("\t"));
      db.close();' "$1" "$2"
  fi
}

vacuum_into() { # vacuum_into <live db> <copy>: a consistent copy, safe while the server writes
  if command -v sqlite3 >/dev/null; then
    sqlite3 -batch -cmd ".timeout 10000" "$1" "VACUUM INTO '${2//\'/\'\'}'"
  else
    node --no-warnings -e '
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(process.argv[1]);
      db.exec("PRAGMA busy_timeout = 10000");
      db.prepare("VACUUM INTO ?").run(process.argv[2]);
      db.close();' "$1" "$2"
  fi
}

counts() { # counts <db>: one "name<TAB>rows" line per table and per record kind
  local table
  while IFS= read -r table; do
    printf 'table:%s\t%s\n' "$table" "$(sql "$1" "SELECT count(*) FROM \"${table//\"/\"\"}\"")"
  done < <(sql "$1" "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
  if [[ -n $(sql "$1" "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'documents'") ]]; then
    sql "$1" "SELECT 'kind:' || CASE WHEN instr(pk, '#') > 0 THEN substr(pk, 1, instr(pk, '#') - 1) ELSE pk END AS kind, count(*)
              FROM documents GROUP BY kind ORDER BY kind"
    sql "$1" "SELECT 'computer-records', count(*) FROM documents WHERE pk = 'ws#default' AND sk LIKE 'computer#%'"
  fi
}

# ----- Secret-key fingerprints (values stay in shell variables and pipes, never in output or argv) -----

key_sha256_of() { # reads the key on stdin; prints its full SHA-256 (trailing newlines are not part of the key)
  local key
  key=$(cat)
  [[ -n $key ]] || return 1
  printf '%s' "$key" | sha256 | cut -c1-64
}

fingerprint_of() { # reads the key on stdin; prints the first 16 hex digits of its SHA-256
  local sum
  sum=$(key_sha256_of) || return 1
  printf '%s\n' "${sum:0:16}"
}

escrow_sha256() { # the escrowed key's full SHA-256; empty without an escrow; fails when it is unusable
  [[ -n $escrow ]] || return 0
  [[ -r $escrow ]] || { printf 'error: cannot read the escrow file %s\n' "$escrow" >&2; return 1; }
  local real
  real=$(abspath "$escrow")
  for inside in "${data_dir:+$(abspath "$data_dir")}" "${out:+$(abspath "$out")}" "${verify_dir:+$(abspath "$verify_dir")}"; do
    if [[ -n $inside && $real == "$inside"/* ]]; then
      printf 'error: the escrow file is inside %s; an escrow must be held separately from the data and its backups\n' "$inside" >&2
      return 1
    fi
  done
  if [[ -n $(find "$escrow" -perm -004 2>/dev/null) ]]; then warn "the escrow file $escrow is world-readable"; fi
  key_sha256_of < "$escrow" || { printf 'error: the escrow file %s is empty\n' "$escrow" >&2; return 1; }
}

# ----- Archiving one folder with a manifest of exactly what was archived -----
# Runs under `sh` locally or inside the server pod, so it is POSIX sh. Files are hard-linked into a
# staging folder first: the object store replaces files by rename, so each link is one immutable
# version, and the manifest and the tar read the same bytes. Disks of running computers can still
# change while they are read; the drill then reports them, and they should be backed up stopped.
# shellcheck disable=SC2016
archive_snippet='
set -eu
src=$1 kind=$2
if command -v sha256sum >/dev/null 2>&1; then sum() { sha256sum "$@"; }; else sum() { shasum -a 256 "$@"; }; fi
stage="$src/.drill-stage-$$"
trap '\''rm -rf "$stage"'\'' EXIT INT TERM
mkdir -m 700 "$stage"
cd "$src"
# The staged copies sit one level deeper than the files listed, so they are never listed themselves.
if [ "$kind" = objects ]; then
  find . -maxdepth 1 -type f -name "*.obj"
else
  find . -mindepth 2 -maxdepth 2 -type f ! -path "./.drill-stage-*" \
    \( -name data.img -o -name data.img.stamp -o -name data.img.etag -o -name "*-disk.json" \)
fi | while IFS= read -r file; do
  mkdir -p "$stage/${file%/*}"
  ln "$file" "$stage/$file" 2>/dev/null || cp -p "$file" "$stage/$file"
done
cd "$stage"
find . -type f ! -name MANIFEST.sha256 | sort | while IFS= read -r file; do sum "$file"; done > MANIFEST.sha256
tar -cSf - .
'

# ----- Backup -----

backup() {
  local stamp dest live_db key_fp="" pod="" secret_name
  stamp=$(date -u +%Y%m%dT%H%M%SZ)
  mkdir -p "$out"
  dest="$(abspath "$out")/botyard-backup-$stamp"
  if [[ -n $data_dir ]]; then
    data_dir=$(abspath "$data_dir")
    [[ -d $data_dir ]] || die "no data folder at $data_dir"
    [[ $dest != "$data_dir"/* ]] || die "--out is inside the data folder; a backup must live off the node's data volume"
  fi
  mkdir -m 700 "$dest"
  say "Backing up to $dest"

  if [[ -n $data_dir ]]; then
    live_db="$data_dir/botyard.sqlite"
    if [[ -f $live_db ]]; then
      vacuum_into "$live_db" "$dest/botyard.sqlite"
    else
      warn "no SQLite database at $live_db (documents not on sqlite?); skipped"
    fi
    if [[ -d $data_dir/objects ]]; then
      sh -c "$archive_snippet" sh "$data_dir/objects" objects > "$dest/objects.tar"
    else
      warn "no object folder at $data_dir/objects (objects not on fs?); skipped"
    fi
    if ((skip_disks)); then say "Computer disks skipped (--skip-disks)."
    elif [[ -d $data_dir/computers ]]; then
      sh -c "$archive_snippet" sh "$data_dir/computers" computers > "$dest/computers.tar"
    fi
    if [[ -n $key_file ]]; then
      key_fp=$(fingerprint_of < "$key_file") || die "the secret-key file $key_file is empty"
    elif [[ -n ${BOTYARD_SECRET_KEY:-} ]]; then
      key_fp=$(printf '%s' "$BOTYARD_SECRET_KEY" | fingerprint_of)
    fi
  else
    command -v kubectl >/dev/null || die "kubectl is not installed"
    local k=(kubectl -n "$namespace")
    pod=$("${k[@]}" get pod -l "$selector" --field-selector=status.phase=Running -o jsonpath='{.items[0].metadata.name}')
    [[ -n $pod ]] || die "no running pod matches $selector in namespace $namespace"
    say "Server pod: $pod"
    local x=("${k[@]}" exec "$pod" -c server --)
    local documents objects tmp_copy="/tmp/botyard-drill-$stamp.sqlite"
    documents=$("${x[@]}" printenv BOTYARD_DOCUMENTS || true)
    objects=$("${x[@]}" printenv BOTYARD_OBJECTS || true)
    if [[ $documents == sqlite ]]; then
      # node:sqlite in the server image; the copy goes to the pod's /tmp and is streamed out.
      "${x[@]}" node --no-warnings -e '
        const { DatabaseSync } = require("node:sqlite");
        const db = new DatabaseSync("/data/botyard.sqlite");
        db.exec("PRAGMA busy_timeout = 10000");
        db.prepare("VACUUM INTO ?").run(process.argv[1]);
        db.close();' "$tmp_copy"
      "${x[@]}" cat "$tmp_copy" > "$dest/botyard.sqlite"
      "${x[@]}" rm -f "$tmp_copy"
    else
      warn "documents driver is '${documents:-unset}', not sqlite: back it up with the provider's own tools (PITR / export)"
    fi
    if [[ $objects == fs ]]; then
      "${x[@]}" sh -c "$archive_snippet" sh /data/objects objects > "$dest/objects.tar"
    else
      warn "objects driver is '${objects:-unset}', not fs: rely on the bucket's versioning / replication"
    fi
    if ((skip_disks)); then say "Computer disks skipped (--skip-disks)."
    elif "${x[@]}" test -d /data/computers; then
      "${x[@]}" sh -c "$archive_snippet" sh /data/computers computers > "$dest/computers.tar"
    fi
    secret_name=$k8s_secret
    if [[ -z $secret_name ]]; then
      local deploy
      deploy=$("${k[@]}" get pod "$pod" -o jsonpath='{.metadata.ownerReferences[0].name}')
      deploy=${deploy%-*}
      secret_name=$("${k[@]}" get deployment "$deploy" \
        -o jsonpath='{.spec.template.spec.containers[?(@.name=="server")].env[?(@.name=="BOTYARD_SECRET_KEY")].valueFrom.secretKeyRef.name}' || true)
    fi
    if [[ -n $secret_name ]]; then
      # Decoded straight into the fingerprint; the value is never echoed.
      key_fp=$("${k[@]}" get secret "$secret_name" -o jsonpath='{.data.secret-key}' | base64 -d | fingerprint_of) ||
        warn "the Secret $secret_name has no secret-key"
    else
      warn "could not find the Secret holding secret-key; pass --k8s-secret"
    fi
  fi

  if [[ -f $dest/botyard.sqlite ]]; then
    sql "$dest/botyard.sqlite" "PRAGMA journal_mode = DELETE" >/dev/null 2>&1 ||
      sqlite3 "$dest/botyard.sqlite" "PRAGMA journal_mode = DELETE" >/dev/null 2>&1 || true
    [[ $(sql "$dest/botyard.sqlite" "PRAGMA integrity_check") == ok ]] || { printf 'error: the database copy fails integrity_check\n' >&2; exit 1; }
    counts "$dest/botyard.sqlite" > "$dest/sqlite.counts"
  fi
  {
    printf 'created\t%s\n' "$stamp"
    if [[ -n $data_dir ]]; then printf 'source\tlocal:%s\n' "$data_dir"; else printf 'source\tk8s:%s/%s\n' "$namespace" "$pod"; fi
    printf 'disks\t%s\n' "$( ((skip_disks)) && echo skipped || echo included)"
    printf 'secret-key-fingerprint\t%s\n' "${key_fp:-unknown}"
    # Computers whose local disk is newer than their snapshot: the drill requires each of these disks.
    if [[ -f $dest/botyard.sqlite ]]; then
      sql "$dest/botyard.sqlite" "SELECT 'dirty-disk' || char(9) || coalesce(json_extract(json, '$.id'), substr(sk, 10))
                                  FROM documents WHERE pk = 'ws#default' AND sk LIKE 'computer#%'
                                  AND json_extract(json, '$.dirtyLocal') = 1 ORDER BY sk" ||
        warn "could not list the computers with dirty local disks from the database copy"
    fi
  } > "$dest/MANIFEST"
  (cd "$dest" && for f in botyard.sqlite sqlite.counts objects.tar computers.tar MANIFEST; do if [[ -f $f ]]; then sha256 "$f"; fi; done > SHA256SUMS)
  chmod -R go-rwx "$dest"
  say "Backup written: $(du -sh "$dest" | cut -f1) in $dest"
  [[ -n $key_fp ]] || warn "the live secret-key was not found, so the escrow cannot be compared with it"
  verify_dir=$dest
}

# ----- Restore drill -----

failures=0
scratch=""  # global: the EXIT trap removes it after restore_drill returns
check() { # check <label> <command...>
  local label=$1; shift
  if "$@"; then say "  PASS  $label"; else say "  FAIL  $label"; failures=$((failures + 1)); fi
}

manifest_ok() { # manifest_ok <folder>: every file listed has its checksum, and no file is unlisted
  local folder=$1 bad listed present
  [[ -f $folder/MANIFEST.sha256 ]] || { say "        no MANIFEST.sha256 in $folder"; return 1; }
  bad=$(cd "$folder" && sha256 -c MANIFEST.sha256 2>&1 | grep -v ': OK$' || true)
  [[ -z $bad ]] || { say "        $(printf '%s\n' "$bad" | head -5 | paste -sd ';' -)"; return 1; }
  listed=$(wc -l < "$folder/MANIFEST.sha256" | tr -d ' ')
  present=$(cd "$folder" && find . -type f ! -name MANIFEST.sha256 | wc -l | tr -d ' ')
  [[ $listed == "$present" ]] || { say "        $present files restored, $listed in the manifest"; return 1; }
  say "        $listed file(s) match"
}

deep_check() { # deep_check <scratch> <backup MANIFEST>: objects through FsObjectStore, references, dirty disks
  local node_check
  node_check=$(cat <<'NODE'
const [root, scratch, backupManifest] = process.argv.slice(1);
const { pathToFileURL } = await import("node:url");
const { createHash } = await import("node:crypto");
const { existsSync, readFileSync, statSync } = await import("node:fs");
let failed = 0;
const fail = message => { failed++; console.log(`        ${message}`); };

// Every object in the restored store, read through the reader the server itself uses.
const sums = new Map();
let store = null, objects = 0, bytes = 0;
if (existsSync(`${scratch}/objects`)) {
  const { FsObjectStore } = await import(pathToFileURL(`${root}/packages/storage-local/src/fs.ts`).href);
  store = new FsObjectStore({ root: `${scratch}/objects`, readOnly: true });
  let cursor;
  do {
    const page = await store.list("", { limit: 1000, cursor });
    for (const item of page.items) {
      try {
        const object = await store.get(item.key);
        if (!object) throw new Error("listed but not found");
        const hash = createHash("sha256");
        let size = 0;
        for await (const chunk of object.body) { hash.update(chunk); size += chunk.byteLength; }
        if (size !== object.size) throw new Error(`read ${size} of ${object.size} bytes`);
        sums.set(item.key, hash.digest("hex"));
        objects++; bytes += size;
      } catch (error) { fail(`unreadable object ${item.key}: ${error.message}`); }
    }
    cursor = page.cursor;
  } while (cursor);
  console.log(`        ${objects} object(s), ${bytes} payload bytes read through FsObjectStore`);
} else {
  console.log("        no objects in this backup");
}

// Every object the live records reference, and every computer whose local disk is newer than its snapshot.
const refs = [];
const need = (key, owner, sha256) => { if (typeof key === "string" && key) refs.push({ key, owner, sha256 }); };
const imageRefs = (value, conversationId, owner, depth = 0) => {
  if (!value || typeof value !== "object" || depth > 32) return;
  if (Array.isArray(value)) { for (const item of value) imageRefs(item, conversationId, owner, depth + 1); return; }
  if (typeof value.imageId === "string" && value.imageId) need(`chat/${conversationId}/parts/${value.imageId}`, `${owner}: image ${value.imageId}`);
  for (const item of Object.values(value)) imageRefs(item, conversationId, owner, depth + 1);
};
const dirty = new Map();
const { DatabaseSync } = await import("node:sqlite");
const db = new DatabaseSync(`${scratch}/botyard.sqlite`, { readOnly: true });
const rows = db.prepare("SELECT pk, sk, json FROM documents WHERE expires_at IS NULL OR expires_at > ?").all(Date.now());
db.close();
const activeWebhookStatuses = new Set(["received", "processing", "retrying", "failed"]);
const deletedHooks = new Set(rows.filter(({ pk, sk }) => pk.startsWith("hook#") && sk === "deleted").map(({ pk }) => pk));
let computers = 0, messages = 0, webhookDeliveries = 0, pictures = 0, installs = 0;
const partsObjects = [];
const skillSnapshots = [];
for (const { pk, sk, json } of rows) {
  let data;
  try { data = JSON.parse(json); } catch { fail(`record ${pk} ${sk} is not valid JSON`); continue; }
  if (!data || typeof data !== "object") continue;
  if (pk === "ws#default" && sk.startsWith("computer#")) {
    computers++;
    const id = data.id ?? sk.slice("computer#".length);
    if (data.lastSnapshot) need(data.lastSnapshot.key, `computer ${id}: snapshot`, data.lastSnapshot.storedSha256 ?? data.lastSnapshot.sha256);
    if (data.dirtyLocal === true) dirty.set(id, "its record (dirtyLocal)");
  }
  if (pk === "ws#default" && sk.startsWith("user#") && data.picture && typeof data.picture === "object" && typeof data.picture.id === "string" && data.picture.id) {
    pictures++;
    const userId = data.id ?? sk.slice("user#".length);
    need(`pictures/${userId}/${data.picture.id}`, `user ${userId}: profile picture`);
  }
  if (pk === "ws#default" && sk.startsWith("install#") && !data.authoredItem) {
    const itemId = typeof data.itemId === "string" && data.itemId ? data.itemId : sk.slice("install#".length);
    const copyId = (typeof data.snapshotId === "string" && data.snapshotId) || (typeof data.version === "string" && data.version);
    if (itemId && copyId) {
      installs++;
      const snapKey = `marketplace/${itemId}/${copyId}/item.json`;
      need(snapKey, `install ${itemId}: snapshot`);
      if (data.type === "skill") {
        need(`skills/${itemId}/${copyId}/SKILL.md`, `install ${itemId}: skill`);
        skillSnapshots.push({ key: snapKey, itemId, copyId, owner: `install ${itemId}` });
      }
    }
  }
  if (pk.startsWith("conv#") && sk.startsWith("msg#")) {
    messages++;
    const conversationId = data.conversationId ?? pk.slice("conv#".length);
    imageRefs(data.parts, conversationId, `message ${sk.slice(4)}`);
    if (typeof data.partsObject === "string") partsObjects.push({ key: data.partsObject, conversationId, owner: `message ${sk.slice(4)}` });
  }
  if (pk.startsWith("hook#") && sk.startsWith("dlv#") && !deletedHooks.has(pk) && activeWebhookStatuses.has(data.status)) {
    webhookDeliveries++;
    const id = data.id ?? sk.slice("dlv#".length);
    const owner = `webhook delivery ${pk.slice("hook#".length)}/${id} (${data.status})`;
    const bodyKey = data.request && typeof data.request === "object" ? data.request.bodyKey : undefined;
    const rawSha = data.request && typeof data.request === "object" ? data.request.bodySha256 : undefined;
    const bodySha256 = typeof rawSha === "string" && rawSha ? rawSha.toLowerCase() : undefined;
    if (typeof bodyKey !== "string" || !bodyKey) fail(`${owner}: missing request.bodyKey`);
    else if (!bodySha256) fail(`${owner}: missing request.bodySha256`);
    else need(bodyKey, owner, bodySha256);
  }
  if (typeof data.partsObject === "string") need(data.partsObject, `${pk} ${sk}: message parts`);
  if (typeof data.payloadKey === "string") need(data.payloadKey, `${pk} ${sk}: routine payload`);
}
// Large message parts live in an object of their own; the images they show are referenced from there.
for (const { key, conversationId, owner } of partsObjects) {
  if (!store || !sums.has(key)) continue;
  try {
    imageRefs(JSON.parse(new TextDecoder().decode(await (await store.get(key)).bytes())), conversationId, owner);
  } catch (error) { fail(`${owner}: message parts ${key} are not readable JSON: ${error.message}`); }
}
// Materialized skill snapshots list every sibling file under skills/<itemId>/<copyId>/.
for (const { key, itemId, copyId, owner } of skillSnapshots) {
  if (!store || !sums.has(key)) continue;
  try {
    const snap = JSON.parse(new TextDecoder().decode(await (await store.get(key)).bytes()));
    if (snap && Array.isArray(snap.skillFiles)) {
      for (const filePath of snap.skillFiles) {
        if (typeof filePath === "string" && filePath) need(`skills/${itemId}/${copyId}/${filePath}`, `${owner}: skill file ${filePath}`);
      }
    }
  } catch (error) { fail(`${owner}: marketplace snapshot ${key} is not readable JSON: ${error.message}`); }
}
let unchecked = 0;
for (const { key, owner, sha256 } of refs) {
  const sum = sums.get(key);
  if (sum === undefined) fail(`${owner}: object ${key} is missing from the backup`);
  else if (!sha256) unchecked++;
  else if (sha256 !== sum) fail(`${owner}: object ${key} has SHA-256 ${sum}, the record says ${sha256}`);
}
console.log(`        ${refs.length} referenced object(s) from ${computers} computer(s), ${messages} message(s), ${webhookDeliveries} active webhook delivery(ies), ${pictures} profile picture(s), and ${installs} marketplace install(s) checked` +
  `${unchecked ? ` (${unchecked} recorded without a checksum, checked against the object manifest only)` : ""}`);

for (const line of readFileSync(backupManifest, "utf8").split("\n")) {
  const [field, id] = line.split("\t");
  if (field === "dirty-disk" && id && !dirty.has(id)) dirty.set(id, "the MANIFEST");
}
const diskManifest = existsSync(`${scratch}/computers.MANIFEST.sha256`)
  ? new Set(readFileSync(`${scratch}/computers.MANIFEST.sha256`, "utf8").split("\n").map(line => line.replace(/^[0-9a-f]{64} [ *]/, "")))
  : new Set();
for (const [id, source] of dirty) {
  if (typeof id !== "string" || !/^[A-Za-z0-9_.-]+$/.test(id) || id === "." || id === "..") { fail(`dirty disk named by ${source} has an invalid computer id`); continue; }
  const path = `${scratch}/computers/${id}/data.img`;
  let size = -1;
  try { const stat = statSync(path); if (stat.isFile()) size = stat.size; } catch {}
  if (size < 0) fail(`computer ${id}: dirty local disk (named by ${source}) is missing from the backup`);
  else if (size === 0) fail(`computer ${id}: dirty local disk (named by ${source}) is empty`);
  else if (!diskManifest.has(`./${id}/data.img`)) fail(`computer ${id}: dirty local disk (named by ${source}) is not in the disk manifest, so its checksum was not verified`);
}
console.log(`        ${dirty.size} dirty local disk(s) required`);
process.exit(failed ? 1 : 0);
NODE
)
  node --no-warnings --input-type=module -e "$node_check" "$root" "$1" "$2"
}

fail_check() { say "  FAIL  $1"; [[ -z ${2:-} ]] || say "        $2"; failures=$((failures + 1)); }

restore_drill() {
  local dir escrow_sha="" recorded_fp bad unlisted="" db_ok=0 integrity
  if [[ ! -d $verify_dir ]]; then printf 'error: no backup folder at %s\n' "$verify_dir" >&2; exit 1; fi
  dir=$(abspath "$verify_dir")
  [[ -f $dir/MANIFEST ]] || { printf 'error: %s is not a backup folder (no MANIFEST)\n' "$dir" >&2; exit 1; }
  scratch=$(mktemp -d "${TMPDIR:-/tmp}/botyard-restore-drill.XXXXXX")
  if ((keep_scratch)); then say "Scratch restore kept at $scratch"; else trap 'rm -rf -- "$scratch"' EXIT; fi
  say "Restore drill of $dir"

  if [[ -f $dir/SHA256SUMS ]]; then
    bad=$(cd "$dir" && sha256 -c SHA256SUMS 2>&1 | grep -v ': OK$' || true)
    for f in botyard.sqlite sqlite.counts objects.tar computers.tar MANIFEST; do
      if [[ -e $dir/$f ]] && ! awk -v f="$f" '{ n = $2; sub(/^\*/, "", n) } n == f { found = 1 } END { exit !found }' "$dir/SHA256SUMS"; then
        unlisted+=" $f"
      fi
    done
    if [[ -z $bad && -z $unlisted ]]; then say "  PASS  backup files match SHA256SUMS"
    else fail_check "backup files match SHA256SUMS" "$(printf '%s\n' "$bad" | head -5 | paste -sd ';' -)${unlisted:+ not listed:$unlisted}"; fi
  else
    fail_check "backup files match SHA256SUMS" "no SHA256SUMS in this backup"
  fi

  # Restored the way the server would find it: one database file, no -wal or -shm.
  if [[ ! -f $dir/botyard.sqlite ]]; then
    fail_check "SQLite database present" "no botyard.sqlite in this backup; a full restore needs the document store"
  elif [[ ! -s $dir/botyard.sqlite ]]; then
    fail_check "SQLite database present" "botyard.sqlite is empty"
  else
    cp "$dir/botyard.sqlite" "$scratch/botyard.sqlite"
    integrity=$(sql "$scratch/botyard.sqlite" "PRAGMA integrity_check" 2>&1) || true
    if [[ $integrity != ok ]]; then
      fail_check "SQLite PRAGMA integrity_check" "$(printf '%s\n' "$integrity" | head -3 | paste -sd ';' -)"
    elif [[ -z $(sql "$scratch/botyard.sqlite" "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'documents'" 2>/dev/null) ]]; then
      fail_check "SQLite PRAGMA integrity_check and documents table" "the database has no documents table"
    else
      say "  PASS  SQLite PRAGMA integrity_check and documents table"
      db_ok=1
    fi
  fi
  if ((db_ok)); then
    if ! counts "$scratch/botyard.sqlite" > "$scratch/sqlite.counts"; then
      fail_check "table and record counts" "the restored database could not be counted"
    elif [[ ! -f $dir/sqlite.counts ]]; then
      fail_check "table and record counts" "no sqlite.counts in this backup to compare with"
    else
      check "table and record counts ($(grep -c . "$dir/sqlite.counts") lines) match" cmp -s "$dir/sqlite.counts" "$scratch/sqlite.counts"
      say "        $(grep -E '^(table:documents|computer-records)' "$scratch/sqlite.counts" | tr '\t' '=' | paste -sd ' ' -)"
    fi
  fi

  if [[ -f $dir/objects.tar ]]; then
    mkdir "$scratch/objects"
    if tar -xf "$dir/objects.tar" -C "$scratch/objects"; then
      check "objects match their manifest" manifest_ok "$scratch/objects"
      mv -f "$scratch/objects/MANIFEST.sha256" "$scratch/objects.MANIFEST.sha256" 2>/dev/null || true
    else
      fail_check "objects match their manifest" "objects.tar could not be extracted"
    fi
  else
    say "  NOTE  no objects.tar in this backup; any object a record references fails below"
  fi

  if [[ -f $dir/computers.tar ]]; then
    mkdir "$scratch/computers"
    if tar -xf "$dir/computers.tar" -C "$scratch/computers"; then
      check "computer disks match their manifest" manifest_ok "$scratch/computers"
      mv -f "$scratch/computers/MANIFEST.sha256" "$scratch/computers.MANIFEST.sha256" 2>/dev/null || true
    else
      fail_check "computer disks match their manifest" "computers.tar could not be extracted"
    fi
  else
    say "  NOTE  no computers.tar in this backup; any dirty local disk fails below"
  fi

  if ((db_ok)); then
    check "objects readable; every referenced object and dirty local disk present and verified" deep_check "$scratch" "$dir/MANIFEST"
  else
    fail_check "every referenced object and dirty local disk present and verified" "not checked: the SQLite database did not restore"
  fi

  recorded_fp=$(awk -F'\t' '$1 == "secret-key-fingerprint" { print $2 }' "$dir/MANIFEST")
  escrow_sha=$(escrow_sha256) || { fail_check "secret-key escrow readable and held off the backup"; escrow_sha=""; }
  local escrow_state=unchecked
  if [[ -n $expected_key_sha256 ]]; then
    if [[ -z $escrow && -z $escrow_sha ]]; then
      fail_check "secret-key escrow matches the expected SHA-256 (${expected_key_sha256:0:8}…)" "no escrowed key to check: pass --key-file <file>"
    elif [[ -n $escrow_sha ]]; then
      check "secret-key escrow matches the expected SHA-256 (${expected_key_sha256:0:8}…)" test "${escrow_sha:0:${#expected_key_sha256}}" = "$expected_key_sha256"
      escrow_state=checked
    fi
  fi
  if [[ -n $escrow_sha ]]; then
    if [[ $recorded_fp == unknown || -z $recorded_fp ]]; then
      [[ $escrow_state == checked ]] ||
        say "  WARN  secret-key escrow readable (fingerprint ${escrow_sha:0:8}…), but the backup did not record the live key's fingerprint"
    else
      check "secret-key escrow matches the live key recorded in the MANIFEST (fingerprint ${recorded_fp:0:8}…)" test "${escrow_sha:0:16}" = "$recorded_fp"
      escrow_state=checked
    fi
  fi
  # The backup itself must not hold the key in any form other than its fingerprint.
  check "no secret-key file in the backup" test -z "$(find "$dir" -iname '*secret*' -print -quit)"

  say ""
  if ((failures)); then say "Restore drill FAILED: $failures check(s) failed."; exit 1; fi
  if [[ $escrow_state != checked ]]; then
    if ((skip_escrow)); then
      warn "secret-key escrow NOT verified (--skip-escrow-check). Without that key the stored provider keys cannot be read."
    else
      say "Restore drill passed, but the secret-key escrow was NOT verified: pass --key-file <file> (or --skip-escrow-check)."
      exit 3
    fi
  fi
  say "Restore drill PASSED."
}

if [[ -z $verify_dir ]]; then
  backup
  ((verify)) || { say "Restore drill skipped (--no-verify)."; exit 0; }
fi
restore_drill
