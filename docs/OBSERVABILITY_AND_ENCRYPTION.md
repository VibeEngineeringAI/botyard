# Observability and Encryption Operations Guide

This guide covers Botyard's structured logging, OpenTelemetry (OTLP/HTTP) tracing and metrics, Prometheus scraping, security audit logging, `v2` authenticated encryption, and zero-downtime secret key rotation for local/Docker installs, Helm-managed Kubernetes deployments, and GitOps (`existingSecret`) clusters.

---

## 1. Structured Logging

Botyard writes structured logs to `stdout` on both the API server and split-runner pods.

### Configuration

| Environment Variable | Helm Value | Default (Helm / Prod) | Allowed Values | Applies To |
|---|---|---|---|---|
| `BOTYARD_LOG_FORMAT` | `observability.logging.format` | `json` (local TTY defaults to `pretty`) | `json`, `pretty` | Server, Runner |
| `BOTYARD_LOG_LEVEL` | `observability.logging.level` | `info` | `debug`, `info`, `warn`, `error` | Server, Runner |

### JSON Log Schema

Each line emitted in `json` mode is a single JSON object terminated by `\n`:

```json
{
  "ts": "2026-12-02T03:45:12.418Z",
  "level": "info",
  "service": "botyard-server",
  "hostId": "botyard",
  "requestId": "9a7c2b0e-5e78-4f66-a888-90b7d1a59d11",
  "traceId": "4bf92f3577b34da6a3ce929d0e0e4736",
  "spanId": "00f067aa0ba902b7",
  "userId": "usr_01J...",
  "role": "admin",
  "via": "cookie",
  "scope": "http",
  "msg": "POST /api/settings/secrets/rotate",
  "method": "POST",
  "route": "/api/settings/secrets/rotate",
  "status": 200,
  "durationMs": 14.32
}
```

- **Request & trace correlation (`AsyncLocalStorage`):** Every HTTP request attaches `requestId` (from a validated incoming `X-Request-Id` header or a generated UUIDv4), W3C `traceId` and `spanId` (honoring incoming `traceparent` / `tracestate`), and authenticated identity fields (`userId`, `role`, `via`). Responses echo `X-Request-Id`, `traceparent`, and `Server-Timing: total;dur=<ms>`.
- **Probe noise reduction:** Health routes (`/api/health`, `/api/health/live`, `/api/health/ready`) log at `debug` level so kubelet probes do not flood `info` logs. Responses with status `>= 500` log at `error`.
- **Route normalization:** Dynamic identifiers (UUIDs, numeric IDs, `conv_*`, `bot_*`, `cmp_*`) are normalized to `/:id`, and library download links are redacted to `/api/library/download/:token` so download tokens never appear in logs or metrics.

### Automatic Secret Redaction Guarantees

All log fields, nested objects, error stacks, and span attributes pass through `redactLogValue()` before serialization:

1. **Key-name redaction:** Any object property matching `authorization`, `cookie`, `password`, `secret`, `token`, `apikey`, `privatekey`, `credential` (case-insensitive, ignoring `-`, `_`, `.`, spaces, plural forms) or `secret[-_.]?key` is replaced with `"[REDACTED]"`.
2. **Active secret scrubbing:** Raw secret key material from the active keyring (`BOTYARD_SECRET_KEY`, `BOTYARD_SECRET_KEYS`, `BOTYARD_SECRET_KEY_PREVIOUS`) is dynamically registered with the logger and replaced wherever it appears in strings or keys.
3. **Pattern redaction:**
   - PEM private key blocks (`-----BEGIN ... PRIVATE KEY-----`) → `"[REDACTED]"`
   - `Bearer <token>` values → `"Bearer [REDACTED]"`
   - Embedded URL credentials (`scheme://user:pass@host`) → `"scheme://[REDACTED]@host"`
   - Encrypted Botyard envelopes (`v1.*` and `v2.*`) → `"[REDACTED]"`
4. **Safe bounds:** Strings longer than 16,384 characters are replaced whole with `"[Truncated]"` (preventing partial credential exposure at truncation boundaries). Traversal is capped at depth 8, 48 keys/items per container, and 256 nodes total; binary buffers serialize as `"[Binary]"` and cycles as `"[Circular]"`.

---

## 2. OpenTelemetry (OTLP/HTTP)

Botyard ships a lightweight, zero-dependency OTLP/HTTP JSON exporter using Node's built-in `fetch`, flushing traces and metrics every 10 seconds with a 5-second request timeout, a bounded in-memory ring buffer (1,024 spans), `redirect: "error"`, and automatic retry on transient failures (`429`, `502`, `503`, `504`, or network errors).

### Configuration

| Environment Variable | Helm Value | Default | Notes |
|---|---|---|---|
| `OTEL_SERVICE_NAME` | `observability.otel.serviceName` / `runnerServiceName` | `botyard-server` (server), `botyard-runner` (runner) | Set per pod role. |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | `observability.otel.endpoint` | unset | Base OTLP/HTTP URL (e.g. `http://otel-collector.monitoring.svc:4318`). Appends `/v1/traces` and `/v1/metrics`. |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | `observability.otel.tracesEndpoint` | unset | Overrides the traces export URL. |
| `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` | `observability.otel.metricsEndpoint` | unset | Overrides the metrics export URL. |
| `OTEL_EXPORTER_OTLP_HEADERS` | `observability.otel.headers` or `existingSecret` | unset | **Sensitive.** Always stored in a Kubernetes `Secret` (`otel-otlp-headers`), **never** in a `ConfigMap`. |
| `OTEL_RESOURCE_ATTRIBUTES` | `observability.otel.resourceAttributes` | unset | Comma-separated `k=v` pairs (e.g. `deployment.environment=production,service.namespace=botyard`). |
| `OTEL_TRACES_SAMPLER_ARG` | `observability.otel.tracesSamplerArg` | `1` (100%) | Parent-based sampling ratio `0.0` to `1.0`. |
| `BOTYARD_TRACE_STORE` | `server.extraEnv` | unset (`0`) | Set to `1` to emit spans for every document/object store call; by default only slow (`> 100ms`) or errored store ops emit child spans. |

### Runner Isolation with OpenTelemetry

When `runner.enabled: true`:

- Runner pods **never** mount or reference the API Secret (`<fullname>` or `auth.existingSecret`) and **never** receive `BOTYARD_SECRET_KEY*`, `BOTYARD_AUDIT_RETENTION_DAYS`, or `BOTYARD_METRICS_*`.
- When `observability.otel.enabled: true` and `observability.otel.runnerEnabled: true` (default), runner pods receive `OTEL_SERVICE_NAME=botyard-runner` and the non-secret `OTEL_*` variables through their dedicated `<fullname>-runner-env` ConfigMap.
- For `OTEL_EXPORTER_OTLP_HEADERS` with `runner.enabled: true`:
  - **Chart-managed Secrets:** The chart writes `otel-otlp-headers` into both `<fullname>` (server) and `<fullname>-runner` (runner).
  - **GitOps (`existingSecret`):** Prefer creating a small dedicated Secret containing only `otel-otlp-headers` and setting `observability.otel.existingSecret: botyard-otel-headers` so OTLP credentials are neither duplicated nor mixed with API secrets.
  - **Enabling OTel on API only:** Set `observability.otel.runnerEnabled: false` to avoid modifying runner pod templates.
- **NetworkPolicy reminder:** If `networkPolicy.enabled: true` or `runner.networkPolicy.enabled: true` blocks cluster-internal CIDRs and your OTel Collector runs in-cluster, add an egress rule to port `4318` under `networkPolicy.server.extraEgress` (and `runner.networkPolicy.extraEgress` if `runnerEnabled: true`).

### Example: Helm Values for OTel Collector + Grafana Tempo + Prometheus

```yaml
observability:
  logging:
    format: json
    level: info
  audit:
    retentionDays: 90
  metrics:
    enabled: true
    port: 9090
    host: "0.0.0.0"
    path: /metrics
    podAnnotations: true
    serviceMonitor:
      enabled: true
      namespace: monitoring
      interval: 30s
      scrapeTimeout: 10s
      additionalLabels:
        release: kube-prometheus-stack
  otel:
    enabled: true
    endpoint: http://otel-collector.monitoring.svc.cluster.local:4318
    # Prefer a dedicated Secret in GitOps instead of inline headers:
    existingSecret: botyard-otel-headers
    resourceAttributes: "deployment.environment=production,service.namespace=botyard"
    tracesSamplerArg: "0.25"

# Required only when networkPolicy.enabled: true
networkPolicy:
  server:
    extraIngress:
      - from:
          - namespaceSelector:
              matchLabels:
                kubernetes.io/metadata.name: monitoring
        ports:
          - port: 9090
            protocol: TCP
    extraEgress:
      - to:
          - namespaceSelector:
              matchLabels:
                kubernetes.io/metadata.name: monitoring
        ports:
          - port: 4318
            protocol: TCP
```

Minimal OpenTelemetry Collector pipeline forwarding traces to Grafana Tempo and metrics to Prometheus remote-write:

```yaml
receivers:
  otlp:
    protocols:
      http:
        endpoint: 0.0.0.0:4318

processors:
  batch: {}

exporters:
  otlp/tempo:
    endpoint: tempo.monitoring.svc.cluster.local:4317
    tls:
      insecure: true
  prometheusremotewrite:
    endpoint: http://prometheus-operated.monitoring.svc.cluster.local:9090/api/v1/write

service:
  pipelines:
    traces:
      receivers: [otlp]
      processors: [batch]
      exporters: [otlp/tempo]
    metrics:
      receivers: [otlp]
      processors: [batch]
      exporters: [prometheusremotewrite]
```

---

## 3. Prometheus Metrics & `ServiceMonitor`

Botyard exposes metrics in two ways:

1. **Dedicated internal metrics listener (recommended for Kubernetes):** Set `BOTYARD_METRICS_PORT=9090` and `BOTYARD_METRICS_HOST=0.0.0.0` (in Helm: `observability.metrics.enabled: true`).
   - Serves Prometheus exposition format (`text/plain; version=0.0.4`) at `GET /metrics` and a health check at `GET /healthz`.
   - Exposed only on the server container port `metrics` and the internal ClusterIP Service `<fullname>-server`. It is **never** exposed through the web nginx proxy, web Service, Ingress, or HTTPRoute.
   - Adds `prometheus.io/scrape`, `prometheus.io/port`, and `prometheus.io/path` pod annotations by default (`observability.metrics.podAnnotations: true`).
   - Optionally renders a `monitoring.coreos.com/v1` `ServiceMonitor` when `observability.metrics.serviceMonitor.enabled: true`.
2. **Admin-only API route:** `GET /api/metrics` on the main API port (`8787`), gated by admin session/bearer authentication (useful for quick checks or single-port Docker setups).

### Metric Catalog

All metrics enforce a 255-series cardinality cap (excess label combinations roll into `__overflow__`). Latency histograms use buckets `[0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10]` seconds.

| Metric | Type | Labels | Description |
|---|---|---|---|
| `botyard_http_requests_total` | Counter | `method`, `route`, `status_class` | Completed HTTP requests (`2xx`, `4xx`, `5xx`). |
| `botyard_http_request_duration_seconds` | Histogram | `method`, `route` | HTTP request latency. |
| `botyard_sse_streams_active` | Gauge | — | Currently open SSE streams. |
| `botyard_store_ops_total` | Counter | `store`, `op`, `outcome` | Document (`document`) and object (`object`) store operations. |
| `botyard_store_op_duration_seconds` | Histogram | `store`, `op` | Storage operation latency. |
| `botyard_llm_calls_total` | Counter | `task`, `provider`, `outcome`, `fallback` | Completed model calls. |
| `botyard_llm_tokens_total` | Counter | `kind` | Tokens consumed by model calls. |
| `botyard_llm_cost_usd_total` | Counter | `task` | Cumulative model cost in USD. |
| `botyard_queue_jobs_total` | Counter | `queue`, `outcome` | Completed background queue job attempts. |
| `botyard_queue_job_duration_seconds` | Histogram | `queue` | Background job attempt duration. |
| `botyard_computer_ops_total` | Counter | `op`, `outcome` | Completed bot computer lifecycle/exec operations. |
| `botyard_computer_op_duration_seconds` | Histogram | `op` | Bot computer operation latency. |
| `botyard_computers_active` | Gauge | — | Currently active bot computers. |
| `botyard_auth_attempts_total` | Counter | `method`, `outcome` | Authentication attempts. |
| `botyard_secrets_decrypt_total` | Counter | `key_id`, `format`, `needs_rotation` | Secret decryptions by key id, envelope format (`v1`/`v2`), and rotation state. |
| `process_resident_memory_bytes` | Gauge | — | Process RSS in bytes. |
| `nodejs_heap_used_bytes` | Gauge | — | Used V8 heap in bytes. |
| `nodejs_eventloop_lag_seconds` | Gauge | — | Mean Node.js event loop delay in seconds. |

> **Rotation monitoring tip:** Alert or dashboard on `sum by (key_id, format) (rate(botyard_secrets_decrypt_total{needs_rotation="true"}[5m])) > 0` during a key rotation window to confirm traffic has drained off retired keys before removing them.

---

## 4. Security & Admin Audit Log

Security-sensitive and administrative actions (sign-ins, denials, user/role/password changes, provider/webhook/install secret changes, secret rotation runs, etc.) are persisted to the DocumentStore under daily partitions (`audit#YYYY-MM-DD`, sort key `aud#<id>`) with automatic TTL expiry and echoed to the structured log under `scope: "audit"`.

### Retention & Querying

- **Retention:** Configured with `BOTYARD_AUDIT_RETENTION_DAYS` (Helm: `observability.audit.retentionDays`), integer `1`–`3650`, default `90` days. Changing `observability.audit.retentionDays` affects only the API server ConfigMap and never rolls runner pods.
- **Admin API:** `GET /api/audit` (admin-only). Supports query parameters:
  - `from` / `to`: inclusive Unix epoch milliseconds (clamped to the retention window)
  - `action`: exact action identifier filter
  - `actorId`: filter by `actor.userId`
  - `limit`: `1`–`200` (default `50`), returned newest-first

### Audit Event Shape & Privacy Guarantees

```json
{
  "id": "aud_01J...",
  "at": 1764647112418,
  "action": "secrets.rotate",
  "outcome": "ok",
  "actor": { "userId": "usr_01J...", "role": "admin", "via": "cookie", "ip": "203.0.113.10" },
  "target": { "type": "secrets" },
  "requestId": "9a7c2b0e-5e78-4f66-a888-90b7d1a59d11",
  "traceId": "4bf92f3577b34da6a3ce929d0e0e4736",
  "detail": { "format": "v2" }
}
```

- Every event is validated against a strict schema (`outcome` is `ok`, `denied`, or `failed`; `detail` allows only finite numbers, booleans, and known string enumerations such as `method`, `role`, `previousRole`, `newRole`, `via`, `format`, `reason`).
- Sensitive keys (`password`, `secret`, `token`, `prompt`, `message`, `body`, `headers`, `email`, `stack`, etc.) are rejected, and any field modified by `logger.redact()` is stripped before persistence so secret material can never enter the audit log.

---

## 5. Encryption Architecture & Cryptographic Upgrade (`v1` → `v2`)

Botyard encrypts five categories of stored secrets in the DocumentStore:

| Category | Partition | Sort Key | Encrypted Field(s) |
|---|---|---|---|
| `providers` | `ws#default` | `provider#<id>` | `apiKeyEnc` |
| `webhooks` | `ws#default` | `hook#<id>` | `secretEnc` |
| `installs` | `ws#default` | `install#<itemId>` | `secretsEnc.<name>` |
| `notifications` | `notify#<userId>` | `channel#<id>` | `urlEnc`, `secretEnc`, `pushSubscriptionEnc` |
| `vapid` | `ws#default` | `notify#vapid` | `privateKeyEnc` |

### Envelope Formats

- **Legacy `v1` format (`v1.<iv>.<tag>.<ciphertext>`):** AES-256-GCM with one HKDF-SHA256 key derived from `BOTYARD_SECRET_KEY` (empty salt, info `"botyard secrets v1"`), no key id, and no AAD. Existing `v1` values remain transparently readable (trying `legacy` first, then other configured keys) and are always reported as `needsRotation: true`.
- **Upgraded `v2` format (`v2.<kid>.<salt>.<iv>.<tag>.<ciphertext>`):** AES-256-GCM (unpadded base64url fields) with:
  - **Key ID (`<kid>`):** `[a-zA-Z0-9_-]{1,32}`, allowing O(1) key lookup during decryption and deterministic rotation inventory.
  - **Per-ciphertext HKDF-SHA256 subkey:** Each encryption generates a fresh 16-byte random salt and 12-byte random IV and derives a unique 256-bit AES key via `HKDF-SHA256(keyMaterial, salt, "botyard secrets v2" [+"\0"+aad])`, removing single-key GCM wear limits.
  - **GCM AAD context binding:** GCM Additional Authenticated Data is set to `v2.<kid>` (or `v2.<kid>.<aad>` when record context binding is enabled via `secretAad`, e.g. `["provider.apiKey","prv_..."]`). This prevents key-id substitution and cross-record ciphertext swapping.
- **Domain-separated rotatable HMACs (`k1.<kid>.<mac>`):** Server-keyed MACs (such as library download links and approval pins) derive per-key, per-purpose HMAC-SHA256 subkeys using `HKDF-SHA256(keyMaterial, "", "botyard hmac v1\0" + purpose)`. A MAC issued for one purpose can never validate for another, and verification accepts any key in the ring in constant time (`timingSafeEqual`) with fallback for legacy signatures.

### Keyring Environment Variables

| Environment Variable | Helm Value / Secret Key | Purpose |
|---|---|---|
| `BOTYARD_SECRET_KEY` | `auth.secretKey` / `secret-key` | Backwards-compatible single key. Assigned key id `legacy`. When `BOTYARD_SECRET_KEYS` is also set (without an explicit `legacy` entry), `BOTYARD_SECRET_KEY` is automatically appended as decrypt-only `legacy`. |
| `BOTYARD_SECRET_KEYS` | `auth.secretKeys` / `secret-keys` | Versioned keyring: comma-separated `<kid>:<secret>` entries, **primary (encrypting) key FIRST**, retired decrypt/verify-only keys after it (e.g. `k2:<new>,k1:<old>`). |
| `BOTYARD_SECRET_KEY_PREVIOUS` | `auth.secretKeyPrevious` / `secret-key-previous` | Comma-separated retired raw key(s) (auto-named `prev-1`, `prev-2`, ...) or `<kid>:<secret>` entries for zero-downtime single-key rotation while `BOTYARD_SECRET_KEY` holds the new key. |

> **Helm `--set` warning:** Helm splits `--set` values on unescaped commas. When passing comma-separated keyring values (`auth.secretKeys`, `auth.secretKeyPrevious`, `observability.otel.headers`), use a values YAML file or escape commas with `--set-string 'auth.secretKeys=k2:...,k1:...'`.

### Cloud KMS Envelope-Encryption Extension Path

`apps/server/src/lib/secrets.ts` exposes a `MasterKeyProvider` seam (`wrap`, `unwrap`, `WrappedDek`, `dekAad`, `generateWrappedKey`, `unwrapKeyring`, and reference `createLocalKeyringProvider`):

- The keyring's raw key material acts as data-encryption keys (DEKs) wrapped by an external KMS (AWS KMS, Google Cloud KMS, or Azure Key Vault) and bound to `dekAad(keyId)` (`"botyard keyring dek\0" + keyId`).
- DEKs are unwrapped once at process startup via `unwrapKeyring(provider, entries)` (one KMS API call per configured key per boot).
- Runtime encryption, decryption, and HMAC operations stay completely synchronous in memory with zero per-request KMS latency or availability coupling. Rotating the KMS master key only re-wraps the DEK blobs; rotating a DEK uses the standard keyring rotation procedure below.

---

## 6. Rotation Tools & Admin API

Every rotation write uses optimistic concurrency (`condition: { version }`, up to 5 retries per record) so rotation is **safe to run online** while the server serves traffic. Neither the API nor the CLI ever prints or logs plaintexts or ciphertexts.

### Admin HTTP Endpoints

- **`GET /api/settings/secrets/status`** — Returns the active key id, configured key ids, total stored encrypted fields, per-key-id and per-category counts, `needsRotationCount`, and any `unconfiguredKeyIds`.
- **`POST /api/settings/secrets/rotate`** — Body: `{ "dryRun": true }` (preview) or `{ "dryRun": false }` (apply). Re-encrypts all `v1` and non-active-key fields to the active key and records a `secrets.rotate` audit event.

### Operator CLI (`scripts/rotate-secrets.ts`)

Runnable directly on Node 26 (no `tsx` required) with the server's storage and keyring environment variables:

```bash
# 1. Inspect inventory and verify every stored secret decrypts cleanly
node /app/scripts/rotate-secrets.ts --status

# 2. Preview what would be re-encrypted (optional --bind-aad to bind record AAD context)
node /app/scripts/rotate-secrets.ts --dry-run

# 3. Re-encrypt all legacy/retired fields to the active primary key
node /app/scripts/rotate-secrets.ts --apply

# 4. Gate before removing an old key: exits 0 ONLY when 0 fields remain on <kid> AND 0 in v1
node /app/scripts/rotate-secrets.ts --verify-retired <old-kid>
```

Use `--user <id>` (repeatable) if non-account viewers other than `service` own notification channels.

---

## 7. Zero-Downtime Key Rotation Runbooks

> **Rule #1:** Never replace a key in place without keeping the old key configured for decryption during the transition. Always confirm `--verify-retired <old-kid>` exits `0` before removing the old key.

### Runbook A: Local or Docker Installs

Suppose you currently run with `BOTYARD_SECRET_KEY=<old-key>` (implicit key id `legacy`) and want to move to a versioned keyring with new key `k2026-12`:

1. **Generate the new key:**

   ```bash
   NEW_KEY="$(openssl rand -base64 36)"
   ```

2. **Add the new key first while keeping the old key decrypt-only:**

   ```bash
   export BOTYARD_SECRET_KEYS="k2026-12:${NEW_KEY}"
   export BOTYARD_SECRET_KEY="<old-key>"   # automatically kept as decrypt-only "legacy"
   ```

   *(Alternatively, list both explicitly in `BOTYARD_SECRET_KEYS="k2026-12:${NEW_KEY},legacy:<old-key>"` and unset `BOTYARD_SECRET_KEY`.)*

3. **Restart every Botyard server process** so all new writes encrypt under `k2026-12` (if any old process stays running, it will continue writing under `legacy`).

4. **Inspect, dry-run, and apply re-encryption:**

   ```bash
   node scripts/rotate-secrets.ts --status
   node scripts/rotate-secrets.ts --dry-run
   node scripts/rotate-secrets.ts --apply
   ```

   *(Or call `POST /api/settings/secrets/rotate` with `{"dryRun": true}` and then `{"dryRun": false}` as an admin.)*

5. **Verify the retired key is completely unused (mandatory gate):**

   ```bash
   node scripts/rotate-secrets.ts --verify-retired legacy
   # Expected exit 0:
   # No stored secret is under "legacy" or in the v1 format. The key can be removed.
   ```

   Wait for any signed library download links / approval tokens issued before step 3 to expire if you want zero broken links, and confirm `botyard_secrets_decrypt_total{needs_rotation="true"}` is no longer increasing.

6. **Remove the old key and restart:**
   Unset `BOTYARD_SECRET_KEY` (or remove `,legacy:<old-key>` from `BOTYARD_SECRET_KEYS`), keeping only `BOTYARD_SECRET_KEYS="k2026-12:${NEW_KEY}"`, and restart the server. Run `--status` one last time to confirm `needsRotation: 0` and `unreadable: 0`.

*(For simple single-key rotation without named key ids, move the old key to `BOTYARD_SECRET_KEY_PREVIOUS="<old-key>"`, set `BOTYARD_SECRET_KEY="<new-key>"`, restart, run `--apply`, verify with `--verify-retired prev-1`, then unset `BOTYARD_SECRET_KEY_PREVIOUS`.)*

---

### Runbook B: Kubernetes with Helm-Managed Secrets

When `auth.existingSecret` is empty, the chart manages Secret `<fullname>` and computes a `checksum/secret` annotation on `botyard-server` so upgrading Secret values automatically restarts the server pod (while leaving runner pods untouched).

1. **Back up the current key first:**

   ```bash
   OLD_KEY="$(kubectl -n botyard get secret botyard -o jsonpath='{.data.secret-key}' | base64 -d)"
   # Store OLD_KEY safely in your password manager / vault before proceeding.
   ```

2. **Generate a new key and upgrade with the keyring (`k2026-12` primary, existing `secret-key` automatically retained as `legacy`):**

   ```bash
   NEW_KEY="$(openssl rand -base64 36)"
   helm upgrade botyard deploy/helm/botyard -n botyard --reset-then-reuse-values \
     --set-string "auth.secretKeys=k2026-12:${NEW_KEY}"
   kubectl -n botyard rollout status deployment/botyard-server
   ```

   Because `botyard.secretKey` preserves the existing `secret-key` via `lookup`, the server starts with `k2026-12` active and `legacy` decrypt-only.

3. **Run status, dry-run, and apply inside the server pod (or via the admin API):**

   ```bash
   kubectl -n botyard exec deploy/botyard-server -- node /app/scripts/rotate-secrets.ts --status
   kubectl -n botyard exec deploy/botyard-server -- node /app/scripts/rotate-secrets.ts --dry-run
   kubectl -n botyard exec deploy/botyard-server -- node /app/scripts/rotate-secrets.ts --apply
   ```

4. **Verify the retired key before removing it:**

   ```bash
   kubectl -n botyard exec deploy/botyard-server -- node /app/scripts/rotate-secrets.ts --verify-retired legacy
   ```

   Require exit status `0` before proceeding.

5. **Retire the old key:**
   - For subsequent rotations (`k2026-12` → `k2027-03`), pass `auth.secretKeys="k2027-03:${NEXT_KEY},k2026-12:${NEW_KEY}"`, run `--apply` and `--verify-retired k2026-12`, then upgrade to `auth.secretKeys="k2027-03:${NEXT_KEY}"` (leaving only the active key in `auth.secretKeys`).
   - Note: In chart-managed Secret mode, `secret-key` stays populated in the Secret (`legacy`). To permanently purge the original `legacy` key material from the Secret, either overwrite `auth.secretKey` with a fresh unused value after verifying `legacy` has zero records, or migrate to `auth.existingSecret` (Runbook C).

---

### Runbook C: Kubernetes with GitOps (`auth.existingSecret`)

With GitOps (Argo CD, Flux, External Secrets Operator, Sealed Secrets, SOPS), the chart never writes the Secret and does not watch it for changes. You manage the Secret keys directly and trigger a server rollout.

1. **Ensure your `existingSecret` contains the new primary key AND the old key:**

   If migrating from a single `secret-key`:

   ```bash
   NEW_KEY="$(openssl rand -base64 36)"
   OLD_KEY="$(kubectl -n botyard get secret botyard-secrets -o jsonpath='{.data.secret-key}' | base64 -d)"

   kubectl -n botyard create secret generic botyard-secrets \
     --from-literal="secret-keys=k2026-12:${NEW_KEY},legacy:${OLD_KEY}" \
     --from-literal="secret-key=${OLD_KEY}" \
     --dry-run=client -o yaml | kubectl apply -f -
   ```

   *(Preserve all other keys in `botyard-secrets`, such as `oidc-client-secret`, `api-token`, storage keys, or `otel-otlp-headers`, via your ExternalSecret / SOPS / SealedSecret manifest rather than overwriting the Secret blindly.)*

2. **Restart `botyard-server` so it loads the updated Secret:**

   ```bash
   kubectl -n botyard rollout restart deployment/botyard-server
   kubectl -n botyard rollout status deployment/botyard-server
   ```

   *(Or bump an annotation in your GitOps values, e.g. `server.podAnnotations.botyard/secret-version: "2"`.)*

3. **Run status, dry-run, and apply:**

   ```bash
   kubectl -n botyard exec deploy/botyard-server -- node /app/scripts/rotate-secrets.ts --status
   kubectl -n botyard exec deploy/botyard-server -- node /app/scripts/rotate-secrets.ts --dry-run
   kubectl -n botyard exec deploy/botyard-server -- node /app/scripts/rotate-secrets.ts --apply
   ```

4. **Verify retirement before dropping the old key (mandatory gate):**

   ```bash
   kubectl -n botyard exec deploy/botyard-server -- node /app/scripts/rotate-secrets.ts --verify-retired legacy
   ```

   Confirm exit status `0` and zero remaining `v1` or `legacy` fields.

5. **Remove the retired key from `botyard-secrets` and roll `botyard-server`:**
   Update `botyard-secrets` so `secret-keys` contains only `k2026-12:${NEW_KEY}` and remove `secret-key` (and `secret-key-previous` if used) — the chart mounts `BOTYARD_SECRET_KEY`, `BOTYARD_SECRET_KEYS`, and `BOTYARD_SECRET_KEY_PREVIOUS` with `optional: true`, so `secret-keys` alone is fully supported once `legacy` is retired. Then restart `botyard-server` and re-run `--status` to verify all stored secrets decrypt under `k2026-12`.
