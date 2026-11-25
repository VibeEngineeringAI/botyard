# Running Botyard

Everything below was run on Linux (Node 26.8.1, pnpm 12) on 2026-11-25.

## Host prerequisites

- **Node 26** (`package.json` allows ≥ 24; only 26 was tested) and **pnpm** (`packageManager` in `package.json`).
- **`mkfs.ext4`** (e2fsprogs) on `PATH` for real computers: the coordinator formats each bot's data disk with it. Computers are [unkernel](https://github.com/pithings/unkernel) VMs (Linux compiled to WebAssembly), so no KVM or root is needed.
- **Docker** and `curl` for the cloud emulators. **`openssl`** for the Cosmos DB emulator certificate.

## Run the server locally

```bash
pnpm install
BOTYARD_SECRET_KEY=$(openssl rand -hex 32) pnpm --filter @botyard/server start   # or: pnpm dev:server
```

It listens on `http://localhost:8787`, stores documents in SQLite and objects on disk under `apps/server/.data`, seeds four demo bots on the key-less demo model and runs real computers. `SIGTERM`/`SIGINT` stops it cleanly: running computers are snapshotted to the object store first.

## Environment

### Server

| Variable | Default | Meaning |
|---|---|---|
| `BOTYARD_PORT` | `8787` | HTTP port. |
| `BOTYARD_PUBLIC_URL` | `http://localhost:<port>` | Base URL shown for webhook endpoints. |
| `BOTYARD_SECRET_KEY` | built-in dev key (logged warning) | Encrypts provider keys and webhook secrets at rest. Keep it stable: changing it makes stored secrets unreadable. |
| `BOTYARD_API_TOKEN` | unset | When set, every `/api` request needs `Authorization: Bearer <token>`. `/hooks/*` stays public (signature-checked). |
| `BOTYARD_DATA_DIR` | `.data` (relative to the working directory) | SQLite file, local objects and computer disks. |
| `BOTYARD_HOST_ID` | random per process | Identifies this process as a computer host and as the sender of live events. Must be unique per running process. |
| `BOTYARD_SEED` | on | `off` skips seeding the demo bots and provider. |
| `BOTYARD_DEMO_DELAY_MS` | `25` | Delay between streamed chunks of the demo model. |

Several processes can share one document store and object store. Live events (`GET /api/events`) reach clients of every process: each process writes its events to the `workspace-events` partition and tails the others' (about 0.1–1 s delay).

### Model providers

The demo model (`prv_demo`, model `demo`) needs no key. With `OPENROUTER_API_KEY` set on first start, the seed also creates an OpenRouter provider and routes the demo bots to `openrouter/auto` with the demo model as fallback. Other providers (`openrouter` or any `openai-compatible` endpoint) are created through `POST /api/providers` or the web client; each bot routes through `routing.primary`, then `routing.fallbacks` in order.

### Computers

| Variable | Default | Meaning |
|---|---|---|
| `BOTYARD_COMPUTERS` | `unkernel` | `unkernel` for real VMs, `mock` for an in-process fake (tests, demos). Each keeps its own local disk file, so switching on one data dir is safe. |

Disks live in `<data dir>/computers/<computerId>/`; snapshots in the object store at `computers/<computerId>/disk.img`. A computer whose local disk is missing is restored from its snapshot on the next boot.

### Marketplace

| Variable | Meaning |
|---|---|
| `BOTYARD_REGISTRIES` | Comma-separated https URLs of extra registries (`{ "items": MarketplaceItem[] }`). Built-in items are always available. |
| `BOTYARD_ALLOW_HOST_MCP` | `1` lets installed MCP servers with a local command run on the server host. |

### Storage

Pick a driver with `BOTYARD_DOCUMENTS` and `BOTYARD_OBJECTS` (independently). Each package's README lists every variable and the IAM/role setup.

**Local** (default) — `BOTYARD_DOCUMENTS=sqlite BOTYARD_OBJECTS=fs`, files under `BOTYARD_DATA_DIR`. `memory` is also accepted for both (lost on restart).

**AWS** — DynamoDB + S3 ([packages/storage-aws/README.md](../packages/storage-aws/README.md)):

```bash
BOTYARD_DOCUMENTS=dynamodb BOTYARD_OBJECTS=s3 AWS_REGION=us-east-1 \
BOTYARD_DYNAMODB_TABLE=botyard BOTYARD_S3_BUCKET=my-botyard-bucket
# optional: BOTYARD_DYNAMODB_CREATE_TABLE=1, BOTYARD_S3_CREATE_BUCKET=1, BOTYARD_S3_PREFIX,
#           BOTYARD_DYNAMODB_ENDPOINT, BOTYARD_S3_ENDPOINT, BOTYARD_S3_FORCE_PATH_STYLE=1 (MinIO)
```

**Google Cloud** — Firestore + Cloud Storage ([packages/storage-gcp/README.md](../packages/storage-gcp/README.md)); credentials from ADC:

```bash
BOTYARD_DOCUMENTS=firestore BOTYARD_OBJECTS=gcs GOOGLE_CLOUD_PROJECT=my-project BOTYARD_GCS_BUCKET=my-botyard-bucket
# optional: BOTYARD_FIRESTORE_COLLECTION, BOTYARD_FIRESTORE_DATABASE, BOTYARD_GCS_PREFIX,
#           FIRESTORE_EMULATOR_HOST, STORAGE_EMULATOR_HOST (emulators)
```

Against the emulators the Google auth library logs a harmless `MetadataLookupWarning` at startup.

**Azure** — Cosmos DB + Blob Storage ([packages/storage-azure/README.md](../packages/storage-azure/README.md)):

```bash
BOTYARD_DOCUMENTS=cosmos BOTYARD_OBJECTS=azure-blob \
BOTYARD_COSMOS_ENDPOINT=https://my-account.documents.azure.com BOTYARD_COSMOS_KEY=... \
BOTYARD_AZURE_STORAGE_CONNECTION_STRING='...' BOTYARD_AZURE_BLOB_CONTAINER=botyard
# optional: BOTYARD_COSMOS_CREATE=1, BOTYARD_AZURE_BLOB_CREATE=1, BOTYARD_COSMOS_DATABASE, BOTYARD_COSMOS_CONTAINER,
#           BOTYARD_AZURE_STORAGE_ACCOUNT_URL (managed identity instead of a connection string)
```

The blob container must exist unless `BOTYARD_AZURE_BLOB_CREATE=1`. `POST /api/settings/storage/test` reports a missing container.

## Tests

```bash
TMPDIR=$PWD/.tmp pnpm -r --workspace-concurrency=1 --filter '!@botyard/web' --filter '!@botyard/desktop' --filter '!@botyard/mobile' test
pnpm -r --filter '!@botyard/web' --filter '!@botyard/desktop' --filter '!@botyard/mobile' typecheck
```

Emulator and VM suites are skipped by default:

```bash
packages/storage-aws/scripts/emulators.sh up                     # DynamoDB Local :18000, MinIO :18001
BOTYARD_TEST_AWS=1 pnpm --filter @botyard/storage-aws test
packages/storage-aws/scripts/emulators.sh down

packages/storage-gcp/scripts/emulators.sh env BOTYARD_TEST_GCP=1 pnpm --filter @botyard/storage-gcp test
# runs the command against fresh Firestore + fake-gcs containers and removes them;
# set BOTYARD_GCP_FIRESTORE_PORT / BOTYARD_GCP_GCS_PORT for fixed host ports (random otherwise)

packages/storage-azure/scripts/emulators.sh up                   # Cosmos vNext :18020 (TLS), Azurite :18021
BOTYARD_TEST_AZURE=1 pnpm --filter @botyard/storage-azure test
packages/storage-azure/scripts/emulators.sh down

BOTYARD_TEST_VM=1 pnpm --filter @botyard/server exec vitest run src/modules/coordinator   # boots real unkernel VMs
```

## Smoke test

`scripts/smoke.mjs` drives a running server through the main paths (health, bots, a provider and a bot with primary + fallback routing, streamed chat, a command on the bot's computer, messages, computers, a routine run, a GitHub-signed webhook sent twice, a marketplace install, the storage test) and exits non-zero on the first failure:

```bash
node scripts/smoke.mjs http://localhost:8787 [--token $BOTYARD_API_TOKEN] [--state state.json]
node scripts/smoke.mjs http://localhost:8787 --check state.json     # after a restart: everything is still there
```

`scripts/smoke-cycle.sh <label> [--wipe-disks]` starts the server with the current environment (`BOTYARD_DATA_DIR` required, `BOTYARD_PORT` default 8811), runs the smoke test, stops it with SIGTERM, optionally deletes the local computer disks, starts it again and runs the persistence check. Example against the AWS emulators:

```bash
packages/storage-aws/scripts/emulators.sh up
BOTYARD_DATA_DIR=$PWD/.tmp/smoke-aws BOTYARD_DOCUMENTS=dynamodb BOTYARD_OBJECTS=s3 \
AWS_REGION=us-east-1 AWS_ACCESS_KEY_ID=minioadmin AWS_SECRET_ACCESS_KEY=minioadmin \
BOTYARD_DYNAMODB_TABLE=botyard-smoke BOTYARD_DYNAMODB_CREATE_TABLE=1 BOTYARD_DYNAMODB_ENDPOINT=http://127.0.0.1:18000 \
BOTYARD_S3_BUCKET=botyard-smoke BOTYARD_S3_CREATE_BUCKET=1 BOTYARD_S3_ENDPOINT=http://127.0.0.1:18001 BOTYARD_S3_FORCE_PATH_STYLE=1 \
scripts/smoke-cycle.sh aws --wipe-disks
packages/storage-aws/scripts/emulators.sh down
```

For the Cosmos emulator, trust its certificate first:
`openssl s_client -connect 127.0.0.1:18020 -showcerts </dev/null 2>/dev/null | awk '/BEGIN CERT/,/END CERT/' > .tmp/cosmos.pem` and set `NODE_EXTRA_CA_CERTS=$PWD/.tmp/cosmos.pem`; use `BOTYARD_COSMOS_ENDPOINT=https://localhost:18020`, the emulator's public key from `packages/storage-azure/src/azure.emulator.test.ts`, `BOTYARD_COSMOS_CREATE=1` and `BOTYARD_AZURE_BLOB_CREATE=1`.
