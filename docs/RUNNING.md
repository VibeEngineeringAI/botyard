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

On first start there are no accounts. Either set `BOTYARD_ADMIN_EMAIL` and `BOTYARD_ADMIN_PASSWORD` (the admin is created at startup, once), or look for this line in the server log and enter the code in the app's setup screen (`POST /api/auth/setup`):

```
[auth] No accounts exist yet. Create the first admin in the app with this one-time setup code: ABCDE-FGHJK-MNPQR-STVWX
```

Each process that starts before setup prints its own code; any of them works until the first admin exists. Only a hash of the code is stored.

## Environment

### Server

| Variable | Default | Meaning |
|---|---|---|
| `BOTYARD_PORT` | `8787` | HTTP port. |
| `BOTYARD_PUBLIC_URL` | `http://localhost:<port>` | Base URL shown for webhook endpoints. |
| `BOTYARD_SECRET_KEY` | built-in dev key (logged warning) | Encrypts provider keys and webhook secrets at rest. Keep it stable: changing it makes stored secrets unreadable. |
| `BOTYARD_API_TOKEN` | unset | A service token for scripts: `Authorization: Bearer <token>` acts as an admin. Tokens in the query string are never accepted. |
| `BOTYARD_DATA_DIR` | `.data` (relative to the working directory) | SQLite file, local objects and computer disks. |
| `BOTYARD_HOST_ID` | random per process | Identifies this process as a computer host and as the sender of live events. Must be unique per running process. |
| `BOTYARD_SEED` | on | `off` skips seeding the demo bots and provider. |
| `BOTYARD_DEMO_DELAY_MS` | `25` | Delay between streamed chunks of the demo model. |

### Accounts and sign-in

Two roles: **admins** manage the workspace (users, providers, model profiles and policies, settings) and see routing metadata; **members** use every section of the product but never see which models, providers or policies are configured or how a turn was routed. Neither role can read conversations it does not take part in.

Browsers sign in with an `HttpOnly`, `SameSite=Lax` session cookie (`Secure` and `__Host-` prefixed when `BOTYARD_PUBLIC_URL` is https). The desktop and mobile apps use the `token` from the sign-in answer as `Authorization: Bearer`. Only a SHA-256 of each session token is stored.

| Variable | Default | Meaning |
|---|---|---|
| `BOTYARD_ADMIN_EMAIL`, `BOTYARD_ADMIN_PASSWORD` | unset | Creates this admin at startup when no account exists (password ≥ 10 characters). Ignored once any account exists. `BOTYARD_ADMIN_NAME` sets the display name. |
| `BOTYARD_SESSION_IDLE_HOURS` | `168` (7 days) | A session ends after this long without use. Each use extends it. |
| `BOTYARD_SESSION_MAX_HOURS` | `720` (30 days) | A session ends this long after sign-in, however active. |
| `BOTYARD_PUBLIC_URL` | `http://localhost:<port>` | Also the origin whose pages may use the session cookie, and the base of the single sign-on callback. Set it to the URL people open. |
| `BOTYARD_TRUSTED_ORIGINS` | unset | More origins whose pages may use the cookie (comma-separated), for browsers that send no `Sec-Fetch-Site` header. Not needed for the Vite dev server, whose proxy makes requests same-origin. |
| `BOTYARD_APP_ORIGINS` | `app://botyard,capacitor://localhost,https://localhost,http://localhost` | Origins allowed to call the API cross-origin with a bearer token (desktop shell, iOS and Android WebViews). They never get cookies. Set it to an empty value to allow none. |
| `BOTYARD_APP_REDIRECTS` | `botyard://auth` | Exact deep links single sign-on may return to (desktop and mobile apps). |
| `BOTYARD_TRUST_PROXY` | unset | `1` takes the client address for sign-in throttling from the last `X-Forwarded-For` entry. Set it only behind a reverse proxy you run. |
| `BOTYARD_LOCAL_LOGIN` | on | `0` turns off email + password sign-in. Honoured only when single sign-on is configured. |

Sign-in is throttled per email (10 attempts per 15 minutes) and per client address (100 per 15 minutes) in expiring documents shared by every process; past the limit the server answers `429 too_many_attempts` with `Retry-After`. Changing a password, changing someone's role, disabling or deleting them ends their sessions (a person changing their own password stays signed in on that device). The last enabled admin cannot be demoted, disabled or deleted.

State-changing requests authenticated by the cookie must be same-origin by the browser's own `Sec-Fetch-Site` header, or carry an `Origin` that is `BOTYARD_PUBLIC_URL` or a trusted origin; bearer requests are exempt. CORS answers trusted origins with credentials, app origins without, and nobody else. `GET /api/health` stays public but answers anonymous callers and members with `{ ok, version }` only.

### Single sign-on (OpenID Connect)

| Variable | Meaning |
|---|---|
| `BOTYARD_OIDC_ISSUER` | Issuer URL (https; http only for localhost). Its `/.well-known/openid-configuration` must name exactly this issuer. |
| `BOTYARD_OIDC_CLIENT_ID`, `BOTYARD_OIDC_CLIENT_SECRET` | The client registered at the provider. The secret is optional (public client with PKCE). |
| `BOTYARD_OIDC_NAME` | Button label, e.g. `Pocket ID`. Default `Single sign-on`. |
| `BOTYARD_OIDC_SCOPES` | Default `openid email profile`. `openid` is always added. |
| `BOTYARD_OIDC_ADMIN_CLAIM`, `BOTYARD_OIDC_ADMIN_VALUE` | People whose ID token (or userinfo) claim contains this value become admins, e.g. `groups` + `botyard-admins`. Dotted paths work (`realm_access.roles`). |
| `BOTYARD_ADMIN_EMAILS` | Comma-separated verified emails that become admins on single sign-on. |
| `BOTYARD_OIDC_AUTO_CREATE` | Default on: unknown people get a member account. `0` admits only people an admin has added (matched by verified email). |
| `BOTYARD_OIDC_TRUST_EMAIL` | `1` accepts the provider's email without `email_verified: true` (only for providers that verify every address themselves). |

The flow is the authorization-code flow with PKCE (S256), a random `state` bound to the browser by a short-lived cookie and used once, and a `nonce`. The ID token's signature is checked against the provider's JWKS (RS*, PS*, ES*, EdDSA; `none` and HMAC are refused), along with issuer, audience, `azp`, expiry and nonce. A person is matched by provider identity first, then by verified email (linking it to the existing account); otherwise a member is created. Admin rules only promote: demoting someone is done in Botyard.

Register the redirect URI `<BOTYARD_PUBLIC_URL>/api/auth/oidc/callback` at the provider. Browsers start at `/api/auth/oidc/start?redirect=/chats` (any path on this server); apps start at `/api/auth/oidc/start?redirect=botyard://auth` in the system browser, receive `botyard://auth?code=…` and trade the code once, within a minute, at `POST /api/auth/exchange` for a bearer token. On failure the browser lands on `/?authError=<code>` (or the deep link with `?authError=<code>`).

Worked example with [Pocket ID](https://pocket-id.org) at `https://id.example.org`, Botyard at `https://botyard.example.org`: in Pocket ID create an OIDC client "Botyard" with callback URL `https://botyard.example.org/api/auth/oidc/callback`, create a group `botyard-admins` and add yourself, then start Botyard with

```bash
BOTYARD_PUBLIC_URL=https://botyard.example.org \
BOTYARD_OIDC_ISSUER=https://id.example.org \
BOTYARD_OIDC_CLIENT_ID=<client id from Pocket ID> \
BOTYARD_OIDC_CLIENT_SECRET=<client secret from Pocket ID> \
BOTYARD_OIDC_NAME="Pocket ID" \
BOTYARD_OIDC_SCOPES="openid email profile groups" \
BOTYARD_OIDC_ADMIN_CLAIM=groups BOTYARD_OIDC_ADMIN_VALUE=botyard-admins \
BOTYARD_LOCAL_LOGIN=0 \
BOTYARD_SECRET_KEY=... pnpm --filter @botyard/server start
```

The sign-in screen shows "Sign in with Pocket ID"; you become an admin on first sign-in, everyone else in Pocket ID becomes a member. Keycloak works the same way with `BOTYARD_OIDC_ISSUER=https://kc.example.org/realms/<realm>` and `BOTYARD_OIDC_ADMIN_CLAIM=realm_access.roles`.

### Multiple processes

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
export BOTYARD_ADMIN_EMAIL=admin@example.org BOTYARD_ADMIN_PASSWORD='a long password'   # same values the server started with
node scripts/smoke.mjs http://localhost:8787 [--state state.json]
node scripts/smoke.mjs http://localhost:8787 --check state.json     # after a restart: everything is still there
node scripts/smoke.mjs http://localhost:8787 --auth-only            # only sign-in and member checks, on the seeded bots
```

It signs in as that admin (or uses `--token $BOTYARD_API_TOKEN` when no admin credentials are set) and also checks the account rules: anonymous callers get 401 and a terse health; a new member can list bots and chat, but no bot, message or stream chunk they receive carries `routing`, `modelPolicyId`, `pinnedTier`, `provider`, `model`, token counts or routing ids; the member gets 403 on providers, model profiles and policies, routing decisions, users and settings, and 404 on the admin's conversation.

`scripts/smoke-cycle.sh <label> [--wipe-disks]` starts the server with the current environment (`BOTYARD_DATA_DIR` required, `BOTYARD_PORT` default 8811, admin credentials default to `smoke-admin@botyard.test` with a password kept in `<data dir>/<label>-admin-password`), runs the smoke test, stops it with SIGTERM, optionally deletes the local computer disks, starts it again and runs the persistence check. Example against the AWS emulators:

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
