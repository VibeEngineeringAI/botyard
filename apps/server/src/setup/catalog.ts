/**
 * Every BOTYARD_* environment variable the server knows: what it accepts and what it is for.
 *
 * One list serves the startup warnings, `botyard doctor`, the Setup section in the web client and
 * docs/SETTINGS.md. catalog.test.ts fails when the source reads a variable that is not here, or when
 * the document is out of date (regenerate it with `pnpm botyard docs`).
 */
export type SettingKind =
  | { type: "text" }
  | { type: "flag" } // exactly "1" or "0": the code compares with those, so "true" would be ignored
  | { type: "integer"; min?: number; max?: number }
  | { type: "number"; min?: number; max?: number }
  | { type: "url" }
  | { type: "choice"; values: readonly string[] };

export interface Setting {
  name: string;
  group: string;
  kind: SettingKind;
  summary: string;
  /** Shown as the default; absent means unset. */
  default?: string;
  /** Its value is never shown. */
  secret?: boolean;
}

const text: SettingKind = { type: "text" };
const flag: SettingKind = { type: "flag" };
const url: SettingKind = { type: "url" };
const whole = (min = 1, max?: number): SettingKind => ({ type: "integer", min, ...(max === undefined ? {} : { max }) });
const choice = (...values: string[]): SettingKind => ({ type: "choice", values });

type Row = [name: string, kind: SettingKind, summary: string, fallback?: string, secret?: "secret"];
const group = (title: string, rows: Row[]): Setting[] =>
  rows.map(([name, kind, summary, fallback, secret]) => ({
    name: `BOTYARD_${name}`,
    group: title,
    kind,
    summary,
    ...(fallback ? { default: fallback } : {}),
    ...(secret ? { secret: true } : {}),
  }));

export const SETTINGS: readonly Setting[] = [
  ...group("Server", [
    ["PUBLIC_URL", url, "The exact address people open. Sign-in, webhook URLs and shared links depend on it.", "http://localhost:<port>"],
    ["PORT", whole(1, 65535), "HTTP port.", "8787"],
    ["DATA_DIR", text, "Folder for the SQLite file, local objects and computer disks.", ".data"],
    ["WEB_DIR", text, "Folder with the built web client, when this server also serves it."],
    ["TRUST_PROXY", flag, "Take the client address from the last X-Forwarded-For entry. Only behind a reverse proxy you run.", "0"],
    ["API_TOKEN", text, "Token that lets scripts call the API as an admin.", undefined, "secret"],
    ["SEED", choice("on", "off"), "First start only. `on` also creates four sample bots; `off` creates no demo model either.", "demo model only"],
    ["ROLE", choice("api", "runner"), "`runner` hosts computers only; anything else runs the API.", "api"],
    ["HOST_ID", text, "Identifies this process. Must be unique per running process and stable across restarts to keep its computers.", "random"],
    ["PEER_URL", text, "Address other server processes use to wake this one, or `off`.", "first network address"],
    ["SHARED_EVENTS", flag, "Send live events through the document store.", "on for cloud stores"],
    ["MAX_SSE_STREAMS", whole(), "Open live event streams allowed in one process.", "256"],
    ["SHUTDOWN_TIMEOUT_MS", whole(), "Longest a shutdown may take.", "100000"],
    ["DEMO_DELAY_MS", whole(0), "Delay between chunks of the demo model.", "25"],
  ]),
  ...group("Encryption", [
    ["SECRET_KEY", text, "Encrypts stored provider keys, webhook and install secrets. Keep it stable and backed up.", "generated on SQLite", "secret"],
    ["AUTO_SECRET_KEY", flag, "Generate and save a key on SQLite when none is set.", "1"],
    ["SECRET_KEYS", text, "Keyring for rotation: `<id>:<key>` entries, the active one first.", undefined, "secret"],
    ["SECRET_KEY_PREVIOUS", text, "Retired keys, kept for reading only.", undefined, "secret"],
  ]),
  ...group("First admin", [
    ["ADMIN_EMAIL", text, "With the password, creates this admin on first start instead of printing a setup code."],
    ["ADMIN_PASSWORD", text, "At least 10 characters.", undefined, "secret"],
    ["ADMIN_NAME", text, "Display name of that admin.", "Admin"],
  ]),
  ...group("Sign-in", [
    ["LOCAL_LOGIN", flag, "Email and password sign-in. `0` works only with single sign-on set up.", "1"],
    ["OIDC_ISSUER", url, "Issuer URL of your identity provider. Turns single sign-on on."],
    ["OIDC_CLIENT_ID", text, "Client registered at the provider."],
    ["OIDC_CLIENT_SECRET", text, "Its secret. Leave out for a public client.", undefined, "secret"],
    ["OIDC_NAME", text, "Label of the sign-in button.", "Single sign-on"],
    ["OIDC_SCOPES", text, "Scopes to ask for.", "openid email profile"],
    ["OIDC_ADMIN_CLAIM", text, "Claim that names admins, such as `groups` or `realm_access.roles`."],
    ["OIDC_ADMIN_VALUE", text, "Value in that claim that makes a person an admin."],
    ["ADMIN_EMAILS", text, "Verified emails that become admins on single sign-on, comma-separated."],
    ["OIDC_AUTO_CREATE", flag, "Create a member account at first sign-in. `0` admits only people an admin added and those in BOTYARD_ADMIN_EMAILS.", "1"],
    ["OIDC_TRUST_EMAIL", flag, "Accept emails the provider does not mark as verified.", "0"],
    ["SESSION_IDLE_HOURS", { type: "number", min: 0 }, "Hours without use after which a session ends.", "168"],
    ["SESSION_MAX_HOURS", { type: "number", min: 0 }, "Hours after sign-in at which a session ends.", "720"],
    ["TRUSTED_ORIGINS", text, "More addresses people may sign in from, comma-separated."],
    ["APP_ORIGINS", text, "Origins of the desktop and mobile apps.", "the Botyard apps"],
    ["APP_REDIRECTS", text, "Deep links single sign-on may return to.", "botyard://auth"],
    ["PASSWORD_HASH_CONCURRENCY", whole(1, 64), "Password hashes computed at once.", "2"],
  ]),
  ...group("Storage", [
    ["DOCUMENTS", choice("sqlite", "dynamodb", "firestore", "cosmos", "memory"), "Where records live.", "sqlite"],
    ["OBJECTS", choice("fs", "s3", "gcs", "azure-blob", "memory"), "Where files and snapshots live.", "fs"],
    ["DYNAMODB_TABLE", text, "DynamoDB table."],
    ["DYNAMODB_ENDPOINT", url, "DynamoDB-compatible endpoint."],
    ["DYNAMODB_CREATE_TABLE", flag, "Create the table when it is missing.", "0"],
    ["S3_BUCKET", text, "S3 bucket."],
    ["S3_PREFIX", text, "Key prefix in the bucket."],
    ["S3_ENDPOINT", url, "S3-compatible endpoint, such as MinIO or SeaweedFS."],
    ["S3_FORCE_PATH_STYLE", flag, "Path-style addressing, which most S3-compatible stores need.", "0"],
    ["S3_CREATE_BUCKET", flag, "Create the bucket when it is missing.", "0"],
    ["FIRESTORE_COLLECTION", text, "Firestore root collection.", "botyard"],
    ["FIRESTORE_DATABASE", text, "Firestore database.", "(default)"],
    ["GCS_BUCKET", text, "Cloud Storage bucket."],
    ["GCS_PREFIX", text, "Key prefix in the bucket."],
    ["COSMOS_ENDPOINT", url, "Cosmos DB account endpoint."],
    ["COSMOS_KEY", text, "Account key. Leave out for managed identity.", undefined, "secret"],
    ["COSMOS_DATABASE", text, "Cosmos DB database.", "botyard"],
    ["COSMOS_CONTAINER", text, "Cosmos DB container.", "botyard"],
    ["COSMOS_CREATE", flag, "Create the database and container when missing.", "0"],
    ["AZURE_BLOB_CONTAINER", text, "Blob container."],
    ["AZURE_BLOB_PREFIX", text, "Prefix in the container."],
    ["AZURE_BLOB_CREATE", flag, "Create the container when it is missing.", "0"],
    ["AZURE_STORAGE_ACCOUNT_URL", url, "Blob service address, for managed identity."],
    ["AZURE_STORAGE_CONNECTION_STRING", text, "Connection string, instead of the account URL.", undefined, "secret"],
  ]),
  ...group("Computers", [
    ["COMPUTERS", choice("unkernel", "mock"), "`unkernel` runs real VMs; `mock` pretends, for demos and tests.", "unkernel"],
    ["ALPINE_VCPUS", whole(1, 16), "CPUs per computer.", "4"],
    ["REQUIRE_CHROMIUM", flag, "Refuse to start without the Chromium image.", "1 in Docker"],
    ["COMPUTER_MAX_MEMORY_MIB", whole(), "Most memory one computer may have.", "1024"],
    ["COMPUTER_MAX_TOTAL_MEMORY_MIB", whole(), "Most memory all computers together may have."],
    ["COMPUTER_MAX_DISK_MIB", whole(), "Largest disk one computer may have.", "5120"],
    ["COMPUTER_MIN_FREE_MIB", whole(0), "No computer starts with less free disk space than this.", "1024"],
    ["COMPUTER_MAX_RECORDS", whole(), "Most computers the workspace may hold.", "50"],
    ["COMPUTER_MAX_CONCURRENT", whole(), "Computers one runner hosts at once. Read by runners only."],
    ["COMPUTER_EXEC_PER_PERSON", whole(), "Commands one person runs at once.", "2"],
    ["COMPUTER_EXEC_PER_COMPUTER", whole(), "Commands run at once on one computer.", "4"],
    ["COMPUTER_NET_ALLOW", text, "Private hosts or CIDR ranges computers may reach, comma-separated."],
    ["COMPUTER_ABANDON_DISK", text, "Computers whose stranded disk an operator gives up on, as `<id>:<generation>`."],
    ["MAX_DISK_TRANSFERS", whole(), "Disk images moved at once.", "2"],
    ["MEMORY_SAVES", choice("on", "off", "1", "0", "true", "false"), "Resume computers from memory instead of a cold boot.", "on"],
    ["SNAPSHOT_ENCODING", choice("zstd", "sparse"), "Snapshot format. Use `sparse` once every server can read it.", "zstd"],
    ["BROWSER_MAX_VIEWERS", whole(), "People watching one live browser at once.", "8"],
    ["TAKEOVER_MAX_MS", whole(), "Longest a person may hold control of a browser.", "1800000"],
    ["EXIT_ON_FENCE", flag, "Exit when this host loses its lease, so an orchestrator restarts it.", "0"],
    ["LANDLOCK_WORKER", text, "Sandbox for computers: `off`, `required`, `best-effort` or a launcher path.", "best-effort in Docker"],
    ["LANDLOCK_MODE", choice("required", "best-effort"), "How strict that sandbox is."],
    ["LANDLOCK_EXTRA_RO", text, "More paths the sandbox may read."],
    ["SHIRUDO_DISK_GUARD", choice("off", "required"), "eBPF disk guard on prepared nodes.", "off"],
    ["WORKER_LAUNCHER", text, "Absolute path of a custom computer launcher."],
    ["ALPINE_IMAGE_SHA256", text, "Accept only a guest image with this checksum."],
    ["ALPINE_ARTIFACT_VERSION", text, "Accept only this guest image version."],
  ]),
  ...group("Computer backups", [
    ["COMPUTER_BACKUP_S3_BUCKET", text, "Bucket for disk backups before image updates. Without it idle computers are not updated automatically."],
    ["COMPUTER_BACKUP_S3_ENDPOINT", url, "S3-compatible endpoint."],
    ["COMPUTER_BACKUP_S3_PREFIX", text, "Key prefix."],
    ["COMPUTER_BACKUP_S3_REGION", text, "Region."],
    ["COMPUTER_BACKUP_S3_FORCE_PATH_STYLE", flag, "Path-style addressing.", "0"],
    ["COMPUTER_BACKUP_S3_CREATE_BUCKET", flag, "Create the bucket when it is missing.", "0"],
    ["COMPUTER_BACKUP_S3_ACCESS_KEY_ID", text, "Access key ID. Set both keys or neither.", undefined, "secret"],
    ["COMPUTER_BACKUP_S3_SECRET_ACCESS_KEY", text, "Secret access key.", undefined, "secret"],
    ["COMPUTER_BACKUP_DAYS", whole(1, 365), "Days backups are kept.", "7"],
  ]),
  ...group("Runners", [
    ["RUNNER_URLS", text, "Addresses of runner processes, comma-separated."],
    ["RUNNER_TOKEN", text, "Token the API and its runners share.", undefined, "secret"],
    ["RUNNER_ALLOW_INSECURE_HTTP", flag, "Allow http runner addresses.", "0"],
    ["RUNNER_DETACH_GRACE_MS", whole(0, 1_800_000), "How long a runner keeps computers without its API.", "300000"],
    ["API_DETACH_GRACE_MS", whole(0, 1_800_000), "How long the API waits for a runner.", "as the runner's"],
  ]),
  ...group("Bots and chat", [
    ["REVIEW_REWRITE_INSTRUCTIONS", flag, "Let periodic reviews rewrite a bot's instructions.", "0"],
    ["COMPLEXITY_JUDGE", flag, "Ask a model to judge how hard a message is.", "0"],
    ["APPROVAL_DEFAULT_TTL_SECONDS", whole(), "How long an approval request stays open.", "86400"],
    ["APPROVAL_MIN_TTL_SECONDS", whole(), "Shortest a bot may ask for.", "300"],
    ["APPROVAL_MAX_TTL_SECONDS", whole(), "Longest a bot may ask for.", "604800"],
    ["MAX_RUN_APPROVAL_PAUSES", whole(), "Times one unattended run may stop for approval."],
    ["MEMORY_MAX_ENTRIES", whole(), "Memories kept per person, bot or workspace.", "100"],
    ["MEMORY_MAX_BYTES", whole(), "Bytes of memories kept per person, bot or workspace.", "131072"],
  ]),
  ...group("Tools and marketplace", [
    ["REGISTRIES", text, "Extra marketplace registries, comma-separated https URLs."],
    ["MCP_ALLOW", text, "Private hosts or CIDR ranges tool servers may use, comma-separated."],
    ["ALLOW_HOST_MCP", flag, "Let tool servers run commands on the server itself.", "0"],
    ["STRICT_CATALOG", flag, "Stop on an invalid built-in item instead of skipping it.", "0"],
  ]),
  ...group("Routines and webhooks", [
    ["MAX_ROUTINES_PER_PERSON", whole(), "Routines one person may have.", "50"],
    ["WEBHOOK_RATE_PER_MINUTE", whole(), "Requests a minute one endpoint accepts.", "120"],
    ["WEBHOOK_RATE_PER_ADDRESS_PER_MINUTE", whole(), "Requests a minute from one address.", "60"],
    ["WEBHOOK_MAX_BACKLOG", whole(), "Deliveries that may wait per endpoint.", "100"],
    ["WEBHOOK_MAX_PARKED_APPROVALS", whole(), "Deliveries per endpoint that may wait for approval.", "50"],
  ]),
  ...group("Files", [
    ["LIBRARY_QUOTA_GIB", whole(), "Space one person's Library may use.", "100"],
    ["LIBRARY_MAX_FILE_MIB", whole(), "Largest file in the Library.", "20480"],
    ["LIBRARY_RETENTION_DAYS", whole(), "Days an unpinned file is kept.", "14"],
    ["SHARED_FILE_MAX_MIB", whole(), "Largest file a bot may share in a chat.", "1024"],
    ["SHARED_FILES_PER_CHAT_MIB", whole(), "Shared files one chat keeps.", "5120"],
    ["DESTINATIONS", text, "JSON list of places Library files can be sent to.", undefined, "secret"],
  ]),
  ...group("Notifications", [
    ["SMTP_HOST", text, "Mail server. Email alerts need it."],
    ["SMTP_PORT", whole(1, 65535), "Mail server port.", "587"],
    ["SMTP_USER", text, "Mail user."],
    ["SMTP_PASS", text, "Mail password.", undefined, "secret"],
    ["SMTP_FROM", text, "Sender address.", "botyard@<host>"],
    ["SMTP_SECURE", flag, "Connect with TLS from the start.", "on for port 465"],
    ["SMTP_ALLOW_INSECURE", flag, "Allow mail without TLS.", "0"],
    ["SMTP_ALLOW_INSECURE_AUTH", flag, "Same as the setting above.", "0"],
    ["NOTIFY_ALLOW", text, "Private hosts or CIDR ranges alert webhooks may use."],
    ["NOTIFY_RATE_PER_10M", whole(), "Alerts one person gets in ten minutes.", "10"],
    ["VAPID_PUBLIC_KEY", text, "Browser push public key.", "generated"],
    ["VAPID_PRIVATE_KEY", text, "Browser push private key.", "generated", "secret"],
    ["VAPID_SUBJECT", text, "Contact address sent to push services.", "the public URL"],
  ]),
  ...group("Logs, metrics and retention", [
    ["LOG_LEVEL", choice("debug", "info", "warn", "error"), "Least severe level written.", "info"],
    ["LOG_FORMAT", choice("json", "pretty"), "Log format.", "json outside a terminal"],
    ["AUDIT_RETENTION_DAYS", whole(1, 3650), "Days audit events are kept.", "90"],
    ["ROUTING_RETENTION_DAYS", whole(), "Days single model calls are kept.", "30"],
    ["USAGE_FLUSH_MS", whole(0, 60_000), "How long usage is added up before it is written.", "500"],
    ["METRICS_PORT", whole(1, 65535), "Port for Prometheus. Unset: no metrics listener."],
    ["METRICS_HOST", text, "Address that listener binds to.", "127.0.0.1"],
    ["TRACE_STORE", flag, "Trace every storage call.", "0"],
  ]),
];

/** Set by Botyard for its own child processes, or read by build and maintenance scripts: known, but not settings. */
export const INTERNAL_NAMES: ReadonlySet<string> = new Set(
  [
    "KERNEL_STOP_TIMEOUT_MS", "WATCHDOG_EXPIRES_AT", "WATCHDOG_REMAINING_MS", "WORKER_DIRECTORY", "WORKER_NODE",
    "ALPINE_ARCHIVE", "ALPINE_REPOSITORY", "PLATFORM", "GUEST_IMAGE", "URL", "SERVER_URL", "BENCH_CONFIG", "WRAPPED_KEY_K2",
  ].map((name) => `BOTYARD_${name}`),
);
