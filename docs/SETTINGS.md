# Settings

<!-- Generated from apps/server/src/setup/catalog.ts by `pnpm botyard docs`. Do not edit. -->

Environment variables the server reads. Most installs need only the few that `pnpm botyard setup` writes.
`pnpm botyard doctor` finds misspelt names and unusable values. An empty value counts as unset.
[RUNNING.md](RUNNING.md) explains the larger ones in detail.

## Server

| Setting | Accepts | Default | What it does |
|---|---|---|---|
| `BOTYARD_PUBLIC_URL` | address | http://localhost:<port> | The exact address people open. Sign-in, webhook URLs and shared links depend on it. |
| `BOTYARD_PORT` | 1 to 65535 | 8787 | HTTP port. |
| `BOTYARD_DATA_DIR` | text | .data | Folder for the SQLite file, local objects and computer disks. |
| `BOTYARD_WEB_DIR` | text |  | Folder with the built web client, when this server also serves it. |
| `BOTYARD_TRUST_PROXY` | `1` or `0` | 0 | Take the client address from the last X-Forwarded-For entry. Only behind a reverse proxy you run. |
| `BOTYARD_API_TOKEN` | text |  | Token that lets scripts call the API as an admin. **Secret.** |
| `BOTYARD_SEED` | `on`, `off` | demo model only | First start only. `on` also creates four sample bots; `off` creates no demo model either. |
| `BOTYARD_ROLE` | `api`, `runner` | api | `runner` hosts computers only; anything else runs the API. |
| `BOTYARD_HOST_ID` | text | random | Identifies this process. Must be unique per running process and stable across restarts to keep its computers. |
| `BOTYARD_PEER_URL` | text | first network address | Address other server processes use to wake this one, or `off`. |
| `BOTYARD_SHARED_EVENTS` | `1` or `0` | on for cloud stores | Send live events through the document store. |
| `BOTYARD_MAX_SSE_STREAMS` | number | 256 | Open live event streams allowed in one process. |
| `BOTYARD_SHUTDOWN_TIMEOUT_MS` | number | 100000 | Longest a shutdown may take. |
| `BOTYARD_DEMO_DELAY_MS` | number | 25 | Delay between chunks of the demo model. |

## Encryption

| Setting | Accepts | Default | What it does |
|---|---|---|---|
| `BOTYARD_SECRET_KEY` | text | generated on SQLite | Encrypts stored provider keys, webhook and install secrets. Keep it stable and backed up. **Secret.** |
| `BOTYARD_AUTO_SECRET_KEY` | `1` or `0` | 1 | Generate and save a key on SQLite when none is set. |
| `BOTYARD_SECRET_KEYS` | text |  | Keyring for rotation: `<id>:<key>` entries, the active one first. **Secret.** |
| `BOTYARD_SECRET_KEY_PREVIOUS` | text |  | Retired keys, kept for reading only. **Secret.** |

## First admin

| Setting | Accepts | Default | What it does |
|---|---|---|---|
| `BOTYARD_ADMIN_EMAIL` | text |  | With the password, creates this admin on first start instead of printing a setup code. |
| `BOTYARD_ADMIN_PASSWORD` | text |  | At least 10 characters. **Secret.** |
| `BOTYARD_ADMIN_NAME` | text | Admin | Display name of that admin. |

## Sign-in

| Setting | Accepts | Default | What it does |
|---|---|---|---|
| `BOTYARD_LOCAL_LOGIN` | `1` or `0` | 1 | Email and password sign-in. `0` works only with single sign-on set up. |
| `BOTYARD_OIDC_ISSUER` | address |  | Issuer URL of your identity provider. Turns single sign-on on. |
| `BOTYARD_OIDC_CLIENT_ID` | text |  | Client registered at the provider. |
| `BOTYARD_OIDC_CLIENT_SECRET` | text |  | Its secret. Leave out for a public client. **Secret.** |
| `BOTYARD_OIDC_NAME` | text | Single sign-on | Label of the sign-in button. |
| `BOTYARD_OIDC_SCOPES` | text | openid email profile | Scopes to ask for. |
| `BOTYARD_OIDC_ADMIN_CLAIM` | text |  | Claim that names admins, such as `groups` or `realm_access.roles`. |
| `BOTYARD_OIDC_ADMIN_VALUE` | text |  | Value in that claim that makes a person an admin. |
| `BOTYARD_ADMIN_EMAILS` | text |  | Verified emails that become admins on single sign-on, comma-separated. |
| `BOTYARD_OIDC_AUTO_CREATE` | `1` or `0` | 1 | Create a member account at first sign-in. `0` admits only people an admin added and those in BOTYARD_ADMIN_EMAILS. |
| `BOTYARD_OIDC_TRUST_EMAIL` | `1` or `0` | 0 | Accept emails the provider does not mark as verified. |
| `BOTYARD_SESSION_IDLE_HOURS` | number | 168 | Hours without use after which a session ends. |
| `BOTYARD_SESSION_MAX_HOURS` | number | 720 | Hours after sign-in at which a session ends. |
| `BOTYARD_TRUSTED_ORIGINS` | text |  | More addresses people may sign in from, comma-separated. |
| `BOTYARD_APP_ORIGINS` | text | the Botyard apps | Origins of the desktop and mobile apps. |
| `BOTYARD_APP_REDIRECTS` | text | botyard://auth | Deep links single sign-on may return to. |
| `BOTYARD_PASSWORD_HASH_CONCURRENCY` | 1 to 64 | 2 | Password hashes computed at once. |

## Storage

| Setting | Accepts | Default | What it does |
|---|---|---|---|
| `BOTYARD_DOCUMENTS` | `sqlite`, `dynamodb`, `firestore`, `cosmos`, `memory` | sqlite | Where records live. |
| `BOTYARD_OBJECTS` | `fs`, `s3`, `gcs`, `azure-blob`, `memory` | fs | Where files and snapshots live. |
| `BOTYARD_DYNAMODB_TABLE` | text |  | DynamoDB table. |
| `BOTYARD_DYNAMODB_ENDPOINT` | address |  | DynamoDB-compatible endpoint. |
| `BOTYARD_DYNAMODB_CREATE_TABLE` | `1` or `0` | 0 | Create the table when it is missing. |
| `BOTYARD_S3_BUCKET` | text |  | S3 bucket. |
| `BOTYARD_S3_PREFIX` | text |  | Key prefix in the bucket. |
| `BOTYARD_S3_ENDPOINT` | address |  | S3-compatible endpoint, such as MinIO or SeaweedFS. |
| `BOTYARD_S3_FORCE_PATH_STYLE` | `1` or `0` | 0 | Path-style addressing, which most S3-compatible stores need. |
| `BOTYARD_S3_CREATE_BUCKET` | `1` or `0` | 0 | Create the bucket when it is missing. |
| `BOTYARD_FIRESTORE_COLLECTION` | text | botyard | Firestore root collection. |
| `BOTYARD_FIRESTORE_DATABASE` | text | (default) | Firestore database. |
| `BOTYARD_GCS_BUCKET` | text |  | Cloud Storage bucket. |
| `BOTYARD_GCS_PREFIX` | text |  | Key prefix in the bucket. |
| `BOTYARD_COSMOS_ENDPOINT` | address |  | Cosmos DB account endpoint. |
| `BOTYARD_COSMOS_KEY` | text |  | Account key. Leave out for managed identity. **Secret.** |
| `BOTYARD_COSMOS_DATABASE` | text | botyard | Cosmos DB database. |
| `BOTYARD_COSMOS_CONTAINER` | text | botyard | Cosmos DB container. |
| `BOTYARD_COSMOS_CREATE` | `1` or `0` | 0 | Create the database and container when missing. |
| `BOTYARD_AZURE_BLOB_CONTAINER` | text |  | Blob container. |
| `BOTYARD_AZURE_BLOB_PREFIX` | text |  | Prefix in the container. |
| `BOTYARD_AZURE_BLOB_CREATE` | `1` or `0` | 0 | Create the container when it is missing. |
| `BOTYARD_AZURE_STORAGE_ACCOUNT_URL` | address |  | Blob service address, for managed identity. |
| `BOTYARD_AZURE_STORAGE_CONNECTION_STRING` | text |  | Connection string, instead of the account URL. **Secret.** |

## Computers

| Setting | Accepts | Default | What it does |
|---|---|---|---|
| `BOTYARD_COMPUTERS` | `unkernel`, `mock` | unkernel | `unkernel` runs real VMs; `mock` pretends, for demos and tests. |
| `BOTYARD_ALPINE_VCPUS` | 1 to 16 | 4 | CPUs per computer. |
| `BOTYARD_REQUIRE_CHROMIUM` | `1` or `0` | 1 in Docker | Refuse to start without the Chromium image. |
| `BOTYARD_COMPUTER_MAX_MEMORY_MIB` | number | 1024 | Most memory one computer may have. |
| `BOTYARD_COMPUTER_MAX_TOTAL_MEMORY_MIB` | number |  | Most memory all computers together may have. |
| `BOTYARD_COMPUTER_MAX_DISK_MIB` | number | 5120 | Largest disk one computer may have. |
| `BOTYARD_COMPUTER_MIN_FREE_MIB` | number | 1024 | No computer starts with less free disk space than this. |
| `BOTYARD_COMPUTER_MAX_RECORDS` | number | 50 | Most computers the workspace may hold. |
| `BOTYARD_COMPUTER_MAX_CONCURRENT` | number |  | Computers one runner hosts at once. Read by runners only. |
| `BOTYARD_COMPUTER_EXEC_PER_PERSON` | number | 2 | Commands one person runs at once. |
| `BOTYARD_COMPUTER_EXEC_PER_COMPUTER` | number | 4 | Commands run at once on one computer. |
| `BOTYARD_COMPUTER_NET_ALLOW` | text |  | Private hosts or CIDR ranges computers may reach, comma-separated. |
| `BOTYARD_COMPUTER_ABANDON_DISK` | text |  | Computers whose stranded disk an operator gives up on, as `<id>:<generation>`. |
| `BOTYARD_MAX_DISK_TRANSFERS` | number | 2 | Disk images moved at once. |
| `BOTYARD_MEMORY_SAVES` | `on`, `off`, `1`, `0`, `true`, `false` | on | Resume computers from memory instead of a cold boot. |
| `BOTYARD_SNAPSHOT_ENCODING` | `zstd`, `sparse` | zstd | Snapshot format. Use `sparse` once every server can read it. |
| `BOTYARD_BROWSER_MAX_VIEWERS` | number | 8 | People watching one live browser at once. |
| `BOTYARD_TAKEOVER_MAX_MS` | number | 1800000 | Longest a person may hold control of a browser. |
| `BOTYARD_EXIT_ON_FENCE` | `1` or `0` | 0 | Exit when this host loses its lease, so an orchestrator restarts it. |
| `BOTYARD_LANDLOCK_WORKER` | text | best-effort in Docker | Sandbox for computers: `off`, `required`, `best-effort` or a launcher path. |
| `BOTYARD_LANDLOCK_MODE` | `required`, `best-effort` |  | How strict that sandbox is. |
| `BOTYARD_LANDLOCK_EXTRA_RO` | text |  | More paths the sandbox may read. |
| `BOTYARD_SHIRUDO_DISK_GUARD` | `off`, `required` | off | eBPF disk guard on prepared nodes. |
| `BOTYARD_WORKER_LAUNCHER` | text |  | Absolute path of a custom computer launcher. |
| `BOTYARD_ALPINE_IMAGE_SHA256` | text |  | Accept only a guest image with this checksum. |
| `BOTYARD_ALPINE_ARTIFACT_VERSION` | text |  | Accept only this guest image version. |

## Computer backups

| Setting | Accepts | Default | What it does |
|---|---|---|---|
| `BOTYARD_COMPUTER_BACKUP_S3_BUCKET` | text |  | Bucket for disk backups before image updates. Without it idle computers are not updated automatically. |
| `BOTYARD_COMPUTER_BACKUP_S3_ENDPOINT` | address |  | S3-compatible endpoint. |
| `BOTYARD_COMPUTER_BACKUP_S3_PREFIX` | text |  | Key prefix. |
| `BOTYARD_COMPUTER_BACKUP_S3_REGION` | text |  | Region. |
| `BOTYARD_COMPUTER_BACKUP_S3_FORCE_PATH_STYLE` | `1` or `0` | 0 | Path-style addressing. |
| `BOTYARD_COMPUTER_BACKUP_S3_CREATE_BUCKET` | `1` or `0` | 0 | Create the bucket when it is missing. |
| `BOTYARD_COMPUTER_BACKUP_S3_ACCESS_KEY_ID` | text |  | Access key ID. Set both keys or neither. **Secret.** |
| `BOTYARD_COMPUTER_BACKUP_S3_SECRET_ACCESS_KEY` | text |  | Secret access key. **Secret.** |
| `BOTYARD_COMPUTER_BACKUP_DAYS` | 1 to 365 | 7 | Days backups are kept. |

## Runners

| Setting | Accepts | Default | What it does |
|---|---|---|---|
| `BOTYARD_RUNNER_URLS` | text |  | Addresses of runner processes, comma-separated. |
| `BOTYARD_RUNNER_TOKEN` | text |  | Token the API and its runners share. **Secret.** |
| `BOTYARD_RUNNER_ALLOW_INSECURE_HTTP` | `1` or `0` | 0 | Allow http runner addresses. |
| `BOTYARD_RUNNER_DETACH_GRACE_MS` | 0 to 1800000 | 300000 | How long a runner keeps computers without its API. |
| `BOTYARD_API_DETACH_GRACE_MS` | 0 to 1800000 | as the runner's | How long the API waits for a runner. |

## Bots and chat

| Setting | Accepts | Default | What it does |
|---|---|---|---|
| `BOTYARD_REVIEW_REWRITE_INSTRUCTIONS` | `1` or `0` | 0 | Let periodic reviews rewrite a bot's instructions. |
| `BOTYARD_COMPLEXITY_JUDGE` | `1` or `0` | 0 | Ask a model to judge how hard a message is. |
| `BOTYARD_APPROVAL_DEFAULT_TTL_SECONDS` | number | 86400 | How long an approval request stays open. |
| `BOTYARD_APPROVAL_MIN_TTL_SECONDS` | number | 300 | Shortest a bot may ask for. |
| `BOTYARD_APPROVAL_MAX_TTL_SECONDS` | number | 604800 | Longest a bot may ask for. |
| `BOTYARD_MAX_RUN_APPROVAL_PAUSES` | number |  | Times one unattended run may stop for approval. |
| `BOTYARD_MEMORY_MAX_ENTRIES` | number | 100 | Memories kept per person, bot or workspace. |
| `BOTYARD_MEMORY_MAX_BYTES` | number | 131072 | Bytes of memories kept per person, bot or workspace. |

## Tools and marketplace

| Setting | Accepts | Default | What it does |
|---|---|---|---|
| `BOTYARD_REGISTRIES` | text |  | Extra marketplace registries, comma-separated https URLs. |
| `BOTYARD_MCP_ALLOW` | text |  | Private hosts or CIDR ranges tool servers may use, comma-separated. |
| `BOTYARD_ALLOW_HOST_MCP` | `1` or `0` | 0 | Let tool servers run commands on the server itself. |
| `BOTYARD_STRICT_CATALOG` | `1` or `0` | 0 | Stop on an invalid built-in item instead of skipping it. |

## Routines and webhooks

| Setting | Accepts | Default | What it does |
|---|---|---|---|
| `BOTYARD_MAX_ROUTINES_PER_PERSON` | number | 50 | Routines one person may have. |
| `BOTYARD_WEBHOOK_RATE_PER_MINUTE` | number | 120 | Requests a minute one endpoint accepts. |
| `BOTYARD_WEBHOOK_RATE_PER_ADDRESS_PER_MINUTE` | number | 60 | Requests a minute from one address. |
| `BOTYARD_WEBHOOK_MAX_BACKLOG` | number | 100 | Deliveries that may wait per endpoint. |
| `BOTYARD_WEBHOOK_MAX_PARKED_APPROVALS` | number | 50 | Deliveries per endpoint that may wait for approval. |

## Files

| Setting | Accepts | Default | What it does |
|---|---|---|---|
| `BOTYARD_LIBRARY_QUOTA_GIB` | number | 100 | Space one person's Library may use. |
| `BOTYARD_LIBRARY_MAX_FILE_MIB` | number | 20480 | Largest file in the Library. |
| `BOTYARD_LIBRARY_RETENTION_DAYS` | number | 14 | Days an unpinned file is kept. |
| `BOTYARD_SHARED_FILE_MAX_MIB` | number | 1024 | Largest file a bot may share in a chat. |
| `BOTYARD_SHARED_FILES_PER_CHAT_MIB` | number | 5120 | Shared files one chat keeps. |
| `BOTYARD_DESTINATIONS` | text |  | JSON list of places Library files can be sent to. **Secret.** |

## Notifications

| Setting | Accepts | Default | What it does |
|---|---|---|---|
| `BOTYARD_SMTP_HOST` | text |  | Mail server. Email alerts need it. |
| `BOTYARD_SMTP_PORT` | 1 to 65535 | 587 | Mail server port. |
| `BOTYARD_SMTP_USER` | text |  | Mail user. |
| `BOTYARD_SMTP_PASS` | text |  | Mail password. **Secret.** |
| `BOTYARD_SMTP_FROM` | text | botyard@<host> | Sender address. |
| `BOTYARD_SMTP_SECURE` | `1` or `0` | on for port 465 | Connect with TLS from the start. |
| `BOTYARD_SMTP_ALLOW_INSECURE` | `1` or `0` | 0 | Allow mail without TLS. |
| `BOTYARD_SMTP_ALLOW_INSECURE_AUTH` | `1` or `0` | 0 | Same as the setting above. |
| `BOTYARD_NOTIFY_ALLOW` | text |  | Private hosts or CIDR ranges alert webhooks may use. |
| `BOTYARD_NOTIFY_RATE_PER_10M` | number | 10 | Alerts one person gets in ten minutes. |
| `BOTYARD_VAPID_PUBLIC_KEY` | text | generated | Browser push public key. |
| `BOTYARD_VAPID_PRIVATE_KEY` | text | generated | Browser push private key. **Secret.** |
| `BOTYARD_VAPID_SUBJECT` | text | the public URL | Contact address sent to push services. |

## Logs, metrics and retention

| Setting | Accepts | Default | What it does |
|---|---|---|---|
| `BOTYARD_LOG_LEVEL` | `debug`, `info`, `warn`, `error` | info | Least severe level written. |
| `BOTYARD_LOG_FORMAT` | `json`, `pretty` | json outside a terminal | Log format. |
| `BOTYARD_AUDIT_RETENTION_DAYS` | 1 to 3650 | 90 | Days audit events are kept. |
| `BOTYARD_ROUTING_RETENTION_DAYS` | number | 30 | Days single model calls are kept. |
| `BOTYARD_USAGE_FLUSH_MS` | 0 to 60000 | 500 | How long usage is added up before it is written. |
| `BOTYARD_METRICS_PORT` | 1 to 65535 |  | Port for Prometheus. Unset: no metrics listener. |
| `BOTYARD_METRICS_HOST` | text | 127.0.0.1 | Address that listener binds to. |
| `BOTYARD_TRACE_STORE` | `1` or `0` | 0 | Trace every storage call. |
