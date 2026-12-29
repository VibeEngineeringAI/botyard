# Running Botyard

Everything below was run on Linux (Node 26.8.1, pnpm 12) on 2026-11-25.

## Host prerequisites

- **Node 26** (`package.json` allows ≥ 24; only 26 was tested) and **pnpm** (`packageManager` in `package.json`).
- **`openssl`** (or Node) to generate `BOTYARD_SECRET_KEY`, and for the Cosmos DB emulator certificate.
- **`mkfs.ext4`, `e2fsck` and `resize2fs`** (e2fsprogs) on `PATH` for real computers: the coordinator formats each bot's data disk and grows it when the bot's disk size is raised. Computers are [unkernel](https://github.com/pithings/unkernel) VMs (Linux compiled to WebAssembly), so no KVM or root is needed. Without e2fsprogs, start the server with `BOTYARD_COMPUTERS=mock`.
- **Docker** and `curl` for the cloud emulators.
- **A `.tmp/` directory in the repository** for the commands below that write there (`TMPDIR=$PWD/.tmp` for the tests, the smoke state, the Cosmos certificate, Alpine build inputs). It is gitignored and a fresh clone does not have it: run `mkdir -p .tmp` once. A `TMPDIR` that does not exist makes every test that creates a temporary directory fail with `ENOENT`.

## First run: from an empty data dir to signing in

For local development, run the API server (`:8787`) and Vite web client (`:5181`) together with one command from the repository root:

```bash
pnpm install
pnpm dev
```

`pnpm dev` (via `scripts/dev.mjs`) ensures `.tmp/` exists, sets `BOTYARD_TRUSTED_ORIGINS` to include `http://localhost:5181` so sign-in and setup requests succeed through the Vite proxy, and starts `@botyard/server` and `@botyard/web` together. On a local SQLite install without `BOTYARD_SECRET_KEY`, the server generates a 32-byte key once, saves it with mode `0600` at `<BOTYARD_DATA_DIR>/secret-key`, and logs its path so you can back it up (losing it makes stored provider keys and webhook secrets unreadable).

You can also run everything in a single container with Docker Compose (`docker compose up --build`, serving both the web app and API on `http://localhost:8787` with persistent `/data`), or serve a production web build directly from `@botyard/server`:

```bash
pnpm --filter @botyard/web build
BOTYARD_WEB_DIR="$PWD/apps/web/dist" pnpm --filter @botyard/server start
```

Open `http://localhost:5181` (dev) or `http://localhost:8787` (Docker Compose / `BOTYARD_WEB_DIR`). On a workspace without accounts it goes to the setup screen, which asks for your name, email, a password (at least 10 characters) and the one-time setup code from the server's output. While no account exists, the server prints the code twice at startup. On stderr it prints a plain-text banner, with a link that opens the setup screen with the code filled in:

```
========================================================================
  Botyard setup code: ABCDE-FGHJK-MNPQR-STVWX

  No accounts exist yet. Create the first admin in the app.
  Open this link to use the setup code: http://localhost:5181/setup#code=ABCDE-FGHJK-MNPQR-STVWX
  Or open this link to use the setup code: http://localhost:8787/setup#code=ABCDE-FGHJK-MNPQR-STVWX

  A new setup code is printed each time the server starts.
  Codes from the last 5 starts work until the first admin exists.
========================================================================
```

It also logs the code as an ordinary log line on stdout. In a terminal that line reads:

```
2026-12-13T10:00:00.000Z INFO [auth] No accounts exist yet. Create the first admin in the app with this one-time setup code: ABCDE-FGHJK-MNPQR-STVWX service="botyard-server" hostId="..."
```

Without a terminal (Docker, Kubernetes, or `NODE_ENV=production`), stdout is JSON, one record per line, and the code is in the `msg` field:

```
{"service":"botyard-server","hostId":"...","scope":"auth","msg":"No accounts exist yet. Create the first admin in the app with this one-time setup code: ABCDE-FGHJK-MNPQR-STVWX","ts":"2026-12-13T10:00:00.000Z","level":"info"}
```

The banner goes to stderr so stdout stays valid JSON for log shippers. Every banner line you need contains "setup code", so one `grep` finds the code, the link and the log record:

```bash
docker compose logs botyard | grep -i "setup code"                          # Docker Compose
kubectl -n <namespace> logs deploy/botyard-server | grep -i "setup code"   # Helm (deployment <release>-server)
```

Under `pnpm dev`, look in the terminal running it. The link carries the code in the URL fragment (`#code=…`), which browsers never send to a server or proxy, and the setup screen removes it from the address bar. The link uses `BOTYARD_PUBLIC_URL`. When the server does not serve the web client itself (no `BOTYARD_WEB_DIR`, as under `pnpm dev`), links for the other `BOTYARD_TRUSTED_ORIGINS` come first, since that is where the web client runs.

Setup signs you in as the first admin. From then on the same page shows the sign-in screen. If someone finishes setup while your setup screen is open, submitting it says the workspace is already set up (API error `409 setup_done`) and offers a link to sign in. Each process that starts before setup prints its own code, and so does every restart; the five most recent codes work until the first admin exists, so use one from the latest start. Only a hash of the code is stored.

**Skipping the code.** Set the first admin's credentials in the environment instead, before the first start (they are ignored once any account exists):

```bash
export BOTYARD_ADMIN_EMAIL=admin@example.org BOTYARD_ADMIN_PASSWORD='a long password'
pnpm dev
```

and sign in at `http://localhost:5181` with them. The same variables let `scripts/smoke.mjs` sign in (see [Smoke test](#smoke-test)).

**Setup without a browser.** `curl` sends no `Origin`, so the API accepts setup from it without a trusted origin, but this only creates the account; to use it in a browser you still need the web app and `BOTYARD_TRUSTED_ORIGINS` as above.

```bash
curl -sS -X POST http://localhost:8787/api/auth/setup -H 'content-type: application/json' \
  -d '{"code":"ABCDE-FGHJK-MNPQR-STVWX","email":"admin@example.org","name":"Admin","password":"a long password"}'
```

### What the server does

`pnpm dev` runs `scripts/dev.mjs`, which starts `pnpm dev:server` (the server, restarted on code changes) and `pnpm dev:web` together and forwards `SIGINT`/`SIGTERM` cleanly to both; either can be run alone, and `pnpm --filter @botyard/server start` runs the server without watching. When `BOTYARD_DOCUMENTS=sqlite` and neither `BOTYARD_SECRET_KEY` nor `BOTYARD_SECRET_KEYS` is set, the server reads or atomically creates `<BOTYARD_DATA_DIR>/secret-key` (disable with `BOTYARD_AUTO_SECRET_KEY=0`). Cloud document stores (`dynamodb`, `firestore`, `cosmos`) still refuse to start without `BOTYARD_SECRET_KEY` or `BOTYARD_SECRET_KEYS`.

It listens on `http://localhost:8787`, stores documents in SQLite and objects on disk under `apps/server/.data` (pnpm runs it in `apps/server`; set `BOTYARD_DATA_DIR` to an absolute path to put them elsewhere), creates the key-less demo model provider plus any first-party providers whose API keys are in the environment (no bots by default: the Chats page offers "Create your first bot", or start with `BOTYARD_SEED=on` for four sample bots) and runs real computers. `SIGTERM`/`SIGINT` stops it cleanly: running computers are snapshotted to the object store first. The server exits 30 seconds after the signal whatever is still going on; a computer whose snapshot was not finished by then keeps its disk in the data dir and boots from it next time.

To serve the web app without Vite's dev server, build it (`pnpm --filter @botyard/web build`) and either point the server at it with `BOTYARD_WEB_DIR=/path/to/apps/web/dist` (single-process self-hosting, used by the `all-in-one` Docker target and `docker-compose.yml`) or serve `apps/web/dist` behind a reverse proxy that sends `/api` and `/hooks` to the server, with `BOTYARD_PUBLIC_URL` set to the URL people open (see [Headers for the web build](#headers-for-the-web-build)). `pnpm --filter @botyard/web preview` serves the build on `:5181` with the same proxy and needs `BOTYARD_TRUSTED_ORIGINS=http://localhost:5181`.

## Environment

[SETTINGS.md](SETTINGS.md) lists every variable; the sections below explain the main ones. `pnpm botyard setup` writes the ones most installs need, and `pnpm botyard doctor` checks them. Docker Compose, `pnpm dev` and `doctor` read `.env` in the repository's folder. Switches take only `1` or `0`: any other value, such as `true`, is ignored. The server logs a warning at startup for a misspelt name or an unusable value.

### Server

| Variable | Default | Meaning |
|---|---|---|
| `BOTYARD_PORT` | `8787` | HTTP port. |
| `BOTYARD_PUBLIC_URL` | `http://localhost:<port>` | The address people open Botyard at, and the base of webhook URLs and shared links. Set it whenever that is not `localhost` on the server itself (a LAN address, a Tailscale name, a reverse proxy): sign-in and setup are refused from any other address (see [Accounts and sign-in](#accounts-and-sign-in)), and webhook URLs built on `localhost` cannot be reached by senders. |
| `BOTYARD_SECRET_KEY` | auto-persisted on `sqlite`; required on cloud stores (`memory` uses a built-in dev key) | Encrypts provider keys, webhook secrets and install secrets at rest. On `sqlite`, if neither `BOTYARD_SECRET_KEY` nor `BOTYARD_SECRET_KEYS` is set, a 32-byte hex key is generated and saved at `<BOTYARD_DATA_DIR>/secret-key` (`0600`). Cloud stores refuse to start without it. Generate one with `openssl rand -hex 32`. Keep it stable: changing it makes stored secrets unreadable. |
| `BOTYARD_AUTO_SECRET_KEY` | `1` (on) | Set to `0` to disable automatic `<BOTYARD_DATA_DIR>/secret-key` creation on `sqlite` and require `BOTYARD_SECRET_KEY` / `BOTYARD_SECRET_KEYS`. |
| `BOTYARD_WEB_DIR` | unset | Path to a built web client directory (containing `index.html`, e.g. `apps/web/dist`). When set, the server serves static assets and SPA routes publicly while keeping `/api/*` and `/hooks/*` on the API middleware stack. |
| `BOTYARD_API_TOKEN` | unset | A service token for scripts: `Authorization: Bearer <token>` acts as an admin. Tokens in the query string are never accepted. |
| `BOTYARD_DATA_DIR` | `.data` (relative to the working directory) | SQLite file, local objects and computer disks. |
| `BOTYARD_HOST_ID` | random per process | Identifies this process as a computer host and as the sender of live events. Must be unique per running process. |
| `BOTYARD_PEER_URL` | first non-loopback IPv4 address and `BOTYARD_PORT` | Where the other server processes reach this one to wake it after sharing a live event (`POST /internal/events/wake`, signed with the secret key). Set it when that address is not reachable from them (NAT, a different port); `off` makes them poll for this process instead. |
| `BOTYARD_SEED` | unset | Read on first start only. Unset: creates the built-in demo model provider. `on`: also creates four sample bots (Atlas, Juno, Pike, Wren) and their chats. `off`: creates neither. |
| `BOTYARD_DEMO_DELAY_MS` | `25` | Delay between streamed chunks of the demo model. |

### Accounts and sign-in

Two roles: **admins** manage the workspace (users, providers, model profiles and policies, settings) and see routing metadata; **members** use every section of the product but never see which models, providers or policies are configured or how a turn was routed. Neither role can read conversations it does not take part in.

Everyone has an **Account** page (their picture at the foot of the navigation rail, or the top of More on a phone): their name, email, role and what it allows, how they sign in, their password and sign-out. A profile picture is a PNG, JPEG or WebP of at most 512 KiB and 1024 pixels a side (the apps scale a picked photo down to 256 pixels first); the server reads the type from the bytes and keeps the file in the object store under `pictures/`. A person's picture is readable by that person and by admins.

Browsers sign in with an `HttpOnly`, `SameSite=Lax` session cookie (`Secure` and `__Host-` prefixed when `BOTYARD_PUBLIC_URL` is https). The desktop and mobile apps use the `token` from the sign-in answer as `Authorization: Bearer`. Only a SHA-256 of each session token is stored.

| Variable | Default | Meaning |
|---|---|---|
| `BOTYARD_ADMIN_EMAIL`, `BOTYARD_ADMIN_PASSWORD` | unset | Creates this admin at startup when no account exists (password ≥ 10 characters). Ignored once any account exists. `BOTYARD_ADMIN_NAME` sets the display name. |
| `BOTYARD_SESSION_IDLE_HOURS` | `168` (7 days) | A session ends after this long without use. Each use extends it. |
| `BOTYARD_SESSION_MAX_HOURS` | `720` (30 days) | A session ends this long after sign-in, however active. |
| `BOTYARD_PUBLIC_URL` | `http://localhost:<port>` | Also the origin whose pages may use the session cookie, and the base of the single sign-on callback. Set it to the URL people open. |
| `BOTYARD_TRUSTED_ORIGINS` | unset | More origins whose pages may use the cookie and sign in (comma-separated). **The Vite dev server needs it for sign-in:** `BOTYARD_TRUSTED_ORIGINS=http://localhost:5181` (see below). |
| `BOTYARD_APP_ORIGINS` | `app://botyard,capacitor://localhost,https://localhost` | Origins allowed to call the API cross-origin with a bearer token (desktop shell, iOS and Android WebViews). They never get cookies. Set it to an empty value to allow none. `http://localhost` is not in the default (any program on the visitor's machine can serve a page there); add it only for an Android build for plain-http servers (`androidScheme: "http"`). |
| `BOTYARD_APP_REDIRECTS` | `botyard://auth` | Exact deep links single sign-on may return to (desktop and mobile apps). |
| `BOTYARD_TRUST_PROXY` | unset | `1` takes the client address for sign-in throttling and webhook rate limits from the last `X-Forwarded-For` entry. Set it only behind a reverse proxy you run. |
| `BOTYARD_LOCAL_LOGIN` | on | `0` turns off email + password sign-in. Honoured only when single sign-on is configured. |
| `BOTYARD_PASSWORD_HASH_CONCURRENCY` | `2` | Password hashes one process computes at once (1–64). Each takes 128 MiB and a libuv thread; Node has 4 such threads (`UV_THREADPOOL_SIZE`), shared with file reads and DNS lookups. |
| `BOTYARD_USAGE_FLUSH_MS` | `500` (in-memory store: `0`) | Model-call usage is added up for this long (0–60000 ms) before it is written, so a busy server makes one usage write per window instead of one per call. A process that dies mid-window loses nothing: each call is recorded first and the periodic check counts it. Daily budgets are not delayed: they read a per-bot spend record written with each call. |

Sign-in limits live in expiring documents shared by every process; past a limit the server answers `429 too_many_attempts` with `Retry-After`. A "client address" is one IPv4 address or one IPv6 /64 (one subscriber usually holds a whole /64). Per 15-minute window:

- **One email from one client address: 10 attempts**, then that pair is locked for the rest of the window. Locking the pair, not the email, means someone hammering an account cannot lock its owner out from elsewhere. A successful sign-in clears the pair's count.
- **One client address: 100 attempts** across all emails (offices behind one NAT).
- **One email from everywhere: past 50 attempts** the account is treated as under attack. Nothing is locked; addresses that have already tried it without success get one attempt per minute, while an address that has not been failing (the owner) signs in normally.

Starting single sign-on is limited to 30 per client address per 15 minutes. Passwords are hashed with scrypt N = 2^17, r = 8 (128 MiB each); older, weaker hashes are replaced at the next successful sign-in. At most 2 hashes (`BOTYARD_PASSWORD_HASH_CONCURRENCY`) are computed at once and up to 200 more wait (then `503 busy`), so a burst of sign-ins cannot exhaust memory or every libuv thread. Setup checks its one-time code before hashing anything.

`POST /api/auth/logout-all` ends every session of the caller. Changing a password, changing someone's role, disabling or deleting them ends their sessions (a person changing their own password stays signed in on that device). The last enabled admin cannot be demoted, disabled or deleted. Disabling or deleting someone also turns off their routines and webhook endpoints (admins still see them); enabling the account again leaves them off, so the person or an admin turns back on what should run. Nothing runs for a disabled account in the meantime: its endpoints answer 404 and its queued runs and deliveries fail saying why.

Request bodies under `/api` may be at most 1 MiB (`413 body_too_large`), checked before sign-in, also for streamed bodies without `Content-Length`. The largest legitimate ones, a chat message with inline attachments (about 200 KB) and a profile picture (512 KiB), fit. Webhook ingest has its own 1 MiB limit.

State-changing requests authenticated by the cookie must be same-origin by the browser's own `Sec-Fetch-Site` header, or carry an `Origin` that is `BOTYARD_PUBLIC_URL` or a trusted origin; bearer requests are exempt. Sign-in, setup and the code exchange (public, no cookie yet) accept only an `Origin` that is the public URL, a trusted origin or an app origin, not `Sec-Fetch-Site: same-origin` alone: a DNS-rebinding page (another site whose name has been pointed at this server) is "same-origin" with the server in the browser's eyes, and would otherwise be able to guess passwords or race the setup code from the visitor's browser against a server that is only reachable locally. Its `Origin` names the other site, so it is refused. The Vite dev server's proxy keeps the page's `Origin` (`http://localhost:5181`), so in development start the server with `BOTYARD_TRUSTED_ORIGINS=http://localhost:5181`.

**Opened at another address.** A refused request answers 403 `forbidden_origin` with the page's address and the fix in its message (`set BOTYARD_PUBLIC_URL=<that address> … and restart it`) and in `error.details` (`{ origin, publicUrl }`). `GET /api/auth/config?origin=<page origin>` (public) answers under `origins` with `publicUrl` and whether that one address is accepted (`pageAccepted`; the trusted origins themselves are not listed), so the setup and sign-in screens warn before anyone types, with the line to add to the server's environment. Admins also see a warning next to webhook URLs and in Settings → Server when the public URL is on `localhost` but the browser reaches the server at another address.

Every response carries `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer` and, unless a route chose otherwise, `Cache-Control: no-store`.

#### Headers for the web build

When `BOTYARD_WEB_DIR` is set, the server serves `apps/web/dist` directly with `Content-Security-Policy: frame-ancestors 'none'`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, immutable caching for `/assets/*`, and `Cache-Control: no-store` for `index.html` and SPA routes. Add `Strict-Transport-Security` at your TLS reverse proxy. When serving `apps/web/dist` separately (for example behind nginx), a deployment should add:

```
Content-Security-Policy: frame-ancestors 'none'
Strict-Transport-Security: max-age=63072000; includeSubDomains
X-Content-Type-Options: nosniff
Referrer-Policy: no-referrer
```

The web build already carries its full policy in a meta tag, written by the build with the hash of its one inline script; a meta tag cannot set `frame-ancestors`, which is why the header adds only that. Do not repeat `script-src` in the header without that hash: both policies must pass, and the page's theme script would be blocked. `docs/security/client-headers.md` has the details, including how to allow an API on another origin (`VITE_API_URL`, `BOTYARD_CSP_CONNECT_SRC`). Send HSTS only over https, and add `preload` only once every subdomain is on https. CORS answers trusted origins with credentials, app origins without, and nobody else. `GET /api/health` stays public but answers anonymous callers and members with `{ ok, version }` only.

### Single sign-on (OpenID Connect)

| Variable | Meaning |
|---|---|
| `BOTYARD_OIDC_ISSUER` | Issuer URL (https; http only for localhost). Its `/.well-known/openid-configuration` must name exactly this issuer. |
| `BOTYARD_OIDC_CLIENT_ID`, `BOTYARD_OIDC_CLIENT_SECRET` | The client registered at the provider. The secret is optional (public client with PKCE). |
| `BOTYARD_OIDC_NAME` | Button label, e.g. `Pocket ID`. Default `Single sign-on`. |
| `BOTYARD_OIDC_SCOPES` | Default `openid email profile`. `openid` is always added. |
| `BOTYARD_OIDC_ADMIN_CLAIM`, `BOTYARD_OIDC_ADMIN_VALUE` | People whose ID token (or userinfo) claim contains this value become admins, e.g. `groups` + `botyard-admins`. Dotted paths work (`realm_access.roles`). |
| `BOTYARD_ADMIN_EMAILS` | Comma-separated verified emails that become admins on single sign-on. |
| | With either mapping configured, the role follows it at every single sign-on, both ways: someone the provider no longer names becomes a member (their sessions end), unless they are the last enabled admin. Without a mapping, roles are managed in Botyard and sign-in never changes them. |
| `BOTYARD_OIDC_AUTO_CREATE` | Default on: unknown people get a member account. `0` admits only people an admin has added (matched by verified email) and those in `BOTYARD_ADMIN_EMAILS`. |
| `BOTYARD_OIDC_TRUST_EMAIL` | `1` accepts the provider's email without `email_verified: true` (only for providers that verify every address themselves). |

The flow is the authorization-code flow with PKCE (S256), a random `state` bound to the browser by a short-lived cookie and used once, and a `nonce`. The ID token's signature is checked against the provider's JWKS (RS*, PS*, ES*, EdDSA; `none` and HMAC are refused), along with issuer, audience, `azp`, expiry and nonce. A person is matched by provider identity first, then by verified email (linking it to the existing account); otherwise a member is created. Admin rules only promote: demoting someone is done in Botyard.

Register the redirect URI `<BOTYARD_PUBLIC_URL>/api/auth/oidc/callback` at the provider. Browsers start at `/api/auth/oidc/start?redirect=/chats` (any path on this server); apps make a random verifier, start at `/api/auth/oidc/start?redirect=botyard://auth&challenge=<base64url SHA-256 of the verifier>` in the system browser, receive `botyard://auth?code=…` and trade the code once, within a minute, at `POST /api/auth/exchange` with `{ code, verifier }` for a bearer token. A code is used up by the first exchange attempt, right or wrong, so a code that reaches another app is worthless without the verifier. On failure the browser lands on `/?authError=<code>` (or the deep link with `?authError=<code>`).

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

While no account exists and `BOTYARD_ADMIN_EMAILS` or an admin claim is set, the first screen offers single sign-on instead of asking for the setup code, which still works at `/setup`. The sign-in screen shows "Sign in with Pocket ID"; you become an admin on first sign-in, everyone else in Pocket ID becomes a member. Keycloak works the same way with `BOTYARD_OIDC_ISSUER=https://kc.example.org/realms/<realm>` and `BOTYARD_OIDC_ADMIN_CLAIM=realm_access.roles`.

### Multiple processes

Several processes can share one document store and object store. Live events (`GET /api/events`) reach clients of every process through the store:

- Each process announces itself in the `workspace-peers` partition (one write every 30 s) and reads the others' every 10 s. A process that finds no other writes no events to the store and polls nothing, so one replica costs about one write and two reads per 10–30 s.
- With others around, events published within 10 ms share one record in `workspace-events`. Once the write lands, the publisher wakes every other process with a signed request to its `BOTYARD_PEER_URL`; the woken process reads exactly those records, so an event arrives in about one network round trip. A new process greets the others the same way as it starts, so they write for it at once.
- Polling stays as a fallback, every 15 s while every peer can wake this process. A process that cannot wake another logs it once, and the one it could not wake notices records it should have been woken for and polls every 0.1–4 s until wake-ups arrive again.
- The other server processes must be able to reach each process's HTTP port. The Helm chart's network policy allows server pods to reach each other on 8787.
- During a rolling upgrade from a version without this, processes notice older ones by their records and switch to writing one event per record and polling quickly for as long as an older one writes (it is remembered for 10 minutes after its last record). An older process that has published nothing yet is not seen, and until it publishes it misses live updates from newer processes; pages pick them up when they reload or reconnect.

### Model providers

The demo model (`prv_demo`, model `demo`) needs no key. On first start, any of these environment variables are encrypted and created automatically as providers:

- `OPENROUTER_API_KEY` → `prv_openrouter` (OpenRouter)
- `OPENAI_API_KEY` → `prv_openai` (OpenAI)
- `ANTHROPIC_API_KEY` → `prv_anthropic` (Anthropic)
- `GEMINI_API_KEY` or `GOOGLE_API_KEY` → `prv_google` (Google Gemini)
- `XAI_API_KEY` → `prv_xai` (xAI Grok)
- `SUBQ_API_KEY` → `prv_subq` (SubQ Savant 1.5)

With `BOTYARD_SEED=on`, the sample bots route to the first configured real provider (preferring OpenRouter, then OpenAI, Anthropic, Google Gemini, xAI Grok, then SubQ) with the demo model as fallback. Other providers are created through `POST /api/providers` or the web client (Settings → Model providers): `openrouter`, `openai` (OpenAI's Responses API; requests are sent with `store: false`, so OpenAI keeps no copy to continue from), `anthropic` (Anthropic's Messages API), `google`, `xai`, `subq`, or any `openai-compatible` endpoint. The first-party providers need only a key; a base URL is for a gateway in front of them. Each bot routes through `routing.primary`, then `routing.fallbacks` in order.

### SubQ

1. Create a key in the [SubQ console](https://console.subq.ai/api-keys). Open **Models → Providers → Add provider**, pick **SubQ**, enter a name and the key, and leave the base URL empty for `https://api.subq.ai/v1`. For an empty workspace you can instead pass `SUBQ_API_KEY` to the server on first start with seeding enabled.
2. Use recommended models to set up `subq-savant-1.5` for Fast, Everyday and Heavy. This changes the default policy. Uncheck automatic setup to keep your current policy, then add a profile and assign it to selected tasks. Test the connection and check the provider's model list for availability.
3. Optionally create a separate `subq-snap-1.3` profile and assign it only to **Review** in the policy's per-task settings. Snap answers the reviewer's yes/no questions through `/systemone` with `store: false`. Keep Savant on tasks that generate text, including titles and summaries.

Savant uses Chat Completions with tools, image input and a 4M-token context window. Simple, standard and complex chat tiers use low, high and maximum reasoning effort respectively. Short helper calls use low effort. The default output budget of 32,768 tokens includes reasoning. A profile's explicit output cap still applies. Botyard preserves SubQ's opaque reasoning state for later turns with the same provider.

The [SubQ plan](https://docs.subq.ai/using-the-api/plans/) applies to direct API calls across the organization's keys. Botyard estimates usage at standard list rates, including cached input. Check the SubQ console for remaining weekly usage, discounts and prepaid charges. Review [SubQ data retention](https://docs.subq.ai/using-the-api/data-retention/) before connecting private data.

The Providers page shows what is left to spend. OpenRouter reports it: the limit that applies to the key, and the account's credit if the key may read it (a key that may not says so; OpenRouter lets management keys and some account owners' keys). OpenAI and Anthropic report neither to an ordinary API key, so for those and other providers an admin can enter a monthly budget. It is compared with the spend Botyard recorded in the current UTC month, so it is an estimate that leaves out other uses of the same key, and it never stops a bot (a bot's own daily limit does).

### Bot setup, reviews and prompt caching

Nobody writes a bot's system prompt. A new bot knows only its name: it opens the conversation by saying what it assumes it is for, asks a few questions (offering up to five answers to click), and its instructions are then written from the answers by the model assigned to the **Write instructions** task. The bot's page shows what it is set up to do and lets its manager start setup again; admins can also read the instructions that were written.

Every few messages a conversation is reviewed by the model assigned to the **Review** task (a small model with a decisions endpoint, such as `gpt-6-luna`, suits it). It decides whether the bot's instructions need a lasting change the manager asked for, and whether older messages can be replaced by a summary. Both rewrite the start of the prompt, which the model provider would otherwise serve from its cache at a fraction of the price, so a review waits until the conversation has been quiet for longer than the cache lives and acts only when the reviewer is clearly sure. The settings are on each policy's **Reviews** tab.

Prompts are built so that a conversation only ever appends to what was sent before; Anthropic and OpenAI calls are marked for caching. The routing log shows how much of each call was read from the cache. Cost estimates reflect that: the published prices include the cache rates (reading from the cache, and writing to it where the provider charges for that: Anthropic, and OpenAI from GPT-5.6 on), and a profile's own price can carry a `cacheReadPerMTok` (the "Cached input price" field) and a `cacheWritePerMTok`; without them a profile's own price counts cached input at the full input price.

### Usage

Admins get a Usage page (`/usage`, `GET /api/usage`): spend, tokens and requests over time, by person, bot, model, provider and task. Every model call is counted, including titles, the complexity judge, group routing, summaries, reviews and instruction writing (they show under their own task). The figures are approximate and say so:

- A cost is what the provider reported (OpenRouter) or an estimate from a price per token (every other provider kind). Estimates are marked "≈".
- The price is the model profile's own when it has one. Otherwise it is the provider's published API price for the model, for providers of kind `anthropic` and `openai` (`packages/core/src/pricing.ts`: standard tier, with cache rates and the higher rates for long prompts, checked on the date in that file). Published prices know nothing of a discount you negotiated, batch or fast tiers, or regional pricing; set the profile's price (Models, then Profiles, then Edit) if you pay something else, and empty its price fields to go back to the published one. Prices change: the table has to be updated by hand when a provider changes its prices or adds a model.
- A model with neither (an `openai-compatible` endpoint, or a model that is not in the table) has no cost. Its calls and tokens are counted and shown as "No price", and no total includes a guess for them. Give the profile a price to have later calls estimated.
- A bot's `maxDailyUsd` counts the same estimates, so it now also limits bots on Anthropic and OpenAI models that have no price of their own. Review calls are charged the same way, with one difference: a review asked through a provider's decisions endpoint reports only its token totals, so input it read from or wrote to the cache counts as plain input. (A review asked in plain text, for a model without that endpoint, is an ordinary call and is charged with its cache figures.)
- Times are UTC: a day is a UTC day, like a bot's daily budget.

A call nobody asked for directly (a routine or webhook run, a bot-to-bot message, a review or a summary) is counted for the person its conversation belongs to: the creator of the routine or webhook, or the person whose chat it happened in. Calls in conversations that belong to nobody show as "No person".

The totals are written as each call is recorded and are kept for good; hourly figures are kept for a week. The single calls behind them are the routing decisions, kept for `BOTYARD_ROUTING_RETENTION_DAYS` (default 30). On start, and every hour after, each server checks the stored decisions against the totals and adds any that are missing, so a server that starts on data from before the totals existed fills them in from the decisions that are still stored (the server log says how many it added). Decisions stored without a cost are counted at today's price for their model (the profile's own if the profile still names that model, else the published one), marked as estimates. Nothing older than that can be recovered. Several server processes can share a store: a call is counted once whichever of them records or re-checks it.

### Computers

| Variable | Default | Meaning |
|---|---|---|
| `BOTYARD_COMPUTERS` | `unkernel` | `unkernel` for real VMs, `mock` for an in-process fake (tests, demos). Each keeps its own local disk file, so switching on one data dir is safe. |
| `BOTYARD_REQUIRE_CHROMIUM` | Docker `1`, native unset | Verify the required Chromium image at server startup and at guest boot. Set this to `1` on native servers that must always provide Chromium. |
| `BOTYARD_ALPINE_VCPUS` | `4` | Number of CPUs per Alpine VM, from `1` to `16` (4 recommended for balanced speed/density; 6 for single-browser speed). A change takes effect on the next guest boot. In Helm, set `computers.alpineVcpus`. |
| `BOTYARD_COMPUTER_NET_ALLOW` | unset | Hosts, addresses or CIDR ranges (comma-separated) a computer may reach although they are private, e.g. a self-hosted model server: `192.168.1.50,10.20.0.0/16,models.lan`. A host name opens whatever addresses it resolves to when a guest looks it up, for as long as that computer runs, so only list names whose DNS you control; prefer an address or a narrow range. Ranges broader than /8 (IPv4) or /32 (IPv6) are refused at startup. |
| `BOTYARD_COMPUTER_MAX_MEMORY_MIB` | `1024` | Most memory a bot's computer may boot with. A bot asking for more fails to start with a message saying so. |
| `BOTYARD_COMPUTER_MAX_DISK_MIB` | `5120` | Largest data disk a bot's computer may boot with, and the largest disk image a restore accepts. A bot asking for more fails to start with a message saying so. |
| `BOTYARD_COMPUTER_MIN_FREE_MIB` | `1024` | No computer starts while the data dir's volume has less free space than this; the refusal says so. `0` turns the check off. |
| `BOTYARD_COMPUTER_MAX_RECORDS` | `50` | Most computers (one per bot that has used one) the workspace may hold. Each keeps its disk and one snapshot; deleting the bot frees both. |
| `BOTYARD_COMPUTER_EXEC_PER_PERSON` | `2` | Most commands one person runs at once through `POST /api/computers/:id/exec`; more are refused (429) until one finishes. Counted per server process. |
| `BOTYARD_COMPUTER_EXEC_PER_COMPUTER` | `4` | Most commands that route runs at once on one computer, whoever asks. |
| `BOTYARD_SHARED_FILE_MAX_MIB` | `1024` | Largest file a bot may give to a chat with `computer_share_file`. A larger file is refused. |
| `BOTYARD_SHARED_FILES_PER_CHAT_MIB` | `5120` | Most shared files one conversation keeps, in total. Never below the file limit. Files go when the conversation is deleted. |
| `BOTYARD_COMPUTER_BACKUP_S3_BUCKET` | unset | S3-compatible bucket for disk backups taken before image updates, separate from `BOTYARD_OBJECTS`. Without it, idle computers are not updated automatically. In Helm, set `computers.updateBackup.s3`. |
| `BOTYARD_COMPUTER_BACKUP_S3_ENDPOINT`, `_PREFIX`, `_REGION` | unset | Endpoint for a store other than AWS S3 (for example `http://s3.seaweedfs.svc:8333`), key prefix, and region (`us-east-1` when an endpoint is set). |
| `BOTYARD_COMPUTER_BACKUP_S3_FORCE_PATH_STYLE`, `_CREATE_BUCKET` | unset | `1` for path-style addressing (SeaweedFS, MinIO) and to create the bucket at first use. |
| `BOTYARD_COMPUTER_BACKUP_S3_ACCESS_KEY_ID`, `_SECRET_ACCESS_KEY` | unset | Keys for the backup bucket. Set both or neither; with neither, the AWS SDK finds its own credentials. In Helm, put them in a Secret of your own with keys `access-key-id` and `secret-access-key` and name it in `computers.updateBackup.s3.existingSecret`, so they never appear in Helm values. |
| `BOTYARD_COMPUTER_BACKUP_DAYS` | `7` | How long backups are kept, 1 to 365 days. |
| `BOTYARD_SNAPSHOT_ENCODING` | `zstd` | `sparse` stores new snapshots and backups as `zstd-sparse` (only the disk's data, so packing and restoring skip its empty part). Set it only once every server and runner is on a version that reads `zstd-sparse`; see **Snapshots** below. |
| `BOTYARD_MEMORY_SAVES` | `on` | Saves a VM's memory alongside its disk snapshot on idle shutdown and LRU eviction so the next start resumes instead of cold-booting. Set to `off` (or `0`/`false`) to disable saving and resuming memory; see **Memory saves** below. |

Disks live in `<data dir>/computers/<computerId>/`; snapshots in the object store at `computers/<computerId>/disk-<snapshotId>.img` (one object per snapshot). A computer whose local disk is missing is restored from its snapshot on the next boot.

**Disk size.** A computer has one data disk, which holds everything it changes: its files and the software installed on it (the system's root is an overlay on that disk). Its size is the bot's `computer.diskMiB`, 2048 unless changed (64 to 65536, and at most `BOTYARD_COMPUTER_MAX_DISK_MIB`); the bot editor has it next to memory. The image is a sparse file: a new 2 GiB disk takes under 2 MiB on the host and grows as the guest writes. Space the guest frees again is not given back to the host.

A disk grows, never shrinks. When a computer boots with a disk smaller than its bot's setting (every computer from before disks had a size has 64 MiB, and gets 2048), the file system is grown with its files intact: on a copy that replaces the image only after `e2fsck` and `resize2fs` succeeded, so a crash leaves the old disk. If the file system cannot be checked, the computer boots at its old size, says so in its events, and tries again next time. Saving a bot with a disk size below the disk its computer already has is refused ("…a disk cannot be made smaller…"), and so is booting one.

Nothing stops running computers from writing their disks full, and on a default install those files share a volume with the SQLite database and the local object store. Budget the data dir for the disks you expect to fill plus their snapshots, or lower the ceiling; `BOTYARD_COMPUTER_MIN_FREE_MIB` only keeps new computers from starting on a nearly full volume.

**Chromium in Alpine guests.** The Docker server ships Chromium and DejaVu fonts in the read-only Alpine image. Each bot starts its own browser and stores its profile on its own disk. Run Chromium as the default guest user. The GPU helper needs `--disable-gpu-sandbox` under unkernel; the page renderers keep their sandbox.

```sh
chromium --headless --disable-gpu --disable-gpu-sandbox \
  --window-size=1280,720 --screenshot=/tmp/page.png https://example.com
```

For a native install, run the following from the repository root as the server user, with the same `UNKERNEL_CACHE_DIR` as the server. The builder requires Node 26, the installed workspace dependencies, e2fsprogs, and access to the package sources at build time. The resulting cache can be provisioned before starting an offline server.

```sh
node apps/server/src/modules/coordinator/build-alpine-chromium.ts
BOTYARD_TEST_CHROMIUM=1 pnpm --filter @botyard/server test chromium.vm.test.ts
```

If a bot installed packages on an older Alpine image, its first Chromium boot reconciles its existing package database using signed packages bundled with the image. This works with guest networking disabled. Allow space on the host for a staged copy of the data disk and roughly 1.2 GiB free inside the guest. A 2 GiB data disk is a reasonable starting point. If the host lacks space for staging or the APK transaction fails, the bot boots its original data disk and records the reason in its boot event. Free host space, increase the guest disk size, or repair the package constraints inside the running bot. The next boot retries the update. User files and custom repositories persist. On a later browser package revision the coordinator reconciles older installed browser packages against the signed local repository again, including for guests with networking disabled. Upper-layer APK pins and explicit removals remain in effect. A package migration has a separate 15-minute boot budget.

The read-only Chromium root has a logical size of 2 GiB and is packaged once per server image. Each bot writes to its own separate data disk.

**Archived build inputs.** The pinned tar contains all 257 ARM64 APKs and both signed package indexes. Its SHA-256 is recorded in `alpine-build-inputs.ts`. Alpine's live mirror deletes a package once a newer revision replaces it, so the archive is kept in the repository release `alpine-chromium-inputs-2056be451850`. Docker builds download it (about 430 MB) and check the digest. They use the live mirror only when no release holds the current pins, as while the pins are being refreshed.

To build without that download, or natively, save the tar in a directory such as `.tmp/apk-context`:

```sh
mkdir -p .tmp/apk-context
node apps/server/src/modules/coordinator/fetch-alpine-archive.ts .tmp/apk-context/alpine-chromium-apks.tar
```

For native or Docker builds, use the corresponding command below.

```sh
BOTYARD_ALPINE_ARCHIVE="$PWD/.tmp/apk-context/alpine-chromium-apks.tar" \
  node apps/server/src/modules/coordinator/build-alpine-chromium.ts
docker build --build-context alpine-apks=.tmp/apk-context \
  -f deploy/docker/server.Dockerfile -t botyard-server .
```

For an unpacked archive, point `BOTYARD_ALPINE_REPOSITORY` at the directory containing `main/aarch64/` and `community/aarch64/`. To refresh Chromium, or to add a package to the image, change `basePackages` in `alpine-build-inputs.ts` if the package list changes, then resolve those packages recursively against Alpine v3.24 aarch64. Refresh `alpine-chromium.packages` with each archive's SHA-256 and repository-relative path. Verify the signed indexes and final APK identities, then update the installed-set and archive digests in `alpine-build-inputs.ts` and the release tag and cache key in the CI workflow. Package the two repository directories with the signed indexes as a tar file, verify its checksum, and attach it as `alpine-chromium-apks.tar` to the matching GitHub release. Build and test the new cache before distribution. A native host should restrict cache writes to trusted operators. Each bot gets a base package it has never been offered on its next boot, unless its `/etc/apk/world` forbids it (`!name`). A base package it was offered and removed stays removed. The marker `/data/distros/alpine/.botyard-chromium-v1` records the revision and the packages offered.

**Rolling out a new image.** A computer runs the image it booted. Its record names that image (`image`, for example `alpine-chromium:<sha256>` or `debian:v<unkernel version>`). Changing any build input changes the image's identity. On a native host, the build check then rejects the cached image as stale until you rebuild it. When the server that hosts a running computer has a different image, `GET /api/computers` sets `updateAvailable` on it and the Computers page shows "New image". A Docker or Helm release restarts the server, which stops every computer, so they all boot the new image. On a native host that rebuilds while the server runs, running computers move to the new image in any of these ways:

- **When idle, automatically.** This is on by default (policy `autoUpdateIdle`) and needs a backup bucket (`BOTYARD_COMPUTER_BACKUP_S3_BUCKET`). Without one, the server logs once that it is not updating idle computers. The coordinator restarts each idle computer onto the new image, one at a time per host. It skips computers whose disk takes more than `autoUpdateMaxDiskMiB` (2048 by default) on the host, because their snapshot would be slow. Those move on their next ordinary restart. Programs running in the guest stop, as they would at its idle shutdown.
- **On request.** Use Update on the Computers page or `POST /api/computers/:id/update`. A leased computer is refused (409 `leased`) unless `force` is set, which needs the bot's creator or an admin.
- **From the bot.** The `computer_update` tool gives back the turn's own lease and asks for the same update. Other conversations' leases still refuse it.

With a backup bucket, every update first copies the running computer's disk to it, crash-consistent like `POST /api/computers/:id/snapshot`. If that copy fails, nothing else happens: the computer keeps running its current image, a manual update answers 502 `backup_failed`, and an automatic one waits 15 minutes before it tries again (as after any failed automatic update). An automatic update that waited in the queue checks the policy again before it starts, and an update first makes the same memory, disk and free-space checks a start makes, so a refusal leaves the computer running. Each backup is stored as `update-backups/<computer id>/<backup id>.img`, compressed, followed by a small manifest `<backup id>.json` with its sizes, base image and the SHA-256 of the stored bytes; an image without its manifest is incomplete, is never listed or restored, and expires like the rest. A restore copies the backup into the server's object store under a new snapshot key, checks it against the manifest on the way, and switches the computer's record to it only if the computer did not change meanwhile. They are deleted after `BOTYARD_COMPUTER_BACKUP_DAYS`, by a sweep that runs hourly, and when their computer is deleted. `GET /api/computers/:id/backups` lists them, and so does Backups on the Computers page. `POST /api/computers/:id/backups/:backupId/restore` makes one the stopped computer's saved disk, so its next boot starts from it on any host; this needs the bot's creator or an admin. In Helm, keys set in `computers.updateBackup.s3` live in the chart's Secret, and changing them restarts the server pod. Keys in a Secret of your own (`existingSecret`) are read only when the pod starts: after rotating them, run `kubectl -n <namespace> rollout restart deployment/<fullname>-server` (e.g. `deployment/botyard-server`).

Next, the update powers the guest off cleanly and snapshots its disk to object storage before booting the new image. If the new image fails to boot, the computer ends `failed` and its local disk is deleted. Its next start restores the snapshot taken before the update. It still boots the new image, because the old one may no longer exist. A snapshot that fails leaves the computer `failed` with its local disk intact, the same as a failed stop.

To free the space that earlier builds take, run `node apps/server/src/modules/coordinator/prune-alpine-images.ts` (add `--dry-run` to only list) as the server user with the server's `UNKERNEL_CACHE_DIR`, after a build has finished. It deletes every `alpine-chromium-*.ext4` in the current release directory except the one the manifest names and any that a process still has open, which it lists. Run it again once those computers have restarted. It reads `/proc`, so it runs on Linux only.

One vCPU is the default. With two 1 GiB guests simultaneously launching separate browsers and capturing 1280 × 720 offline pages, both screenshots finished in 16.3 seconds at one vCPU each and 10.0 seconds at two vCPUs each on the test host. A second CPU per VM also increases host CPU demand when several bots browse at once. Size the server pod's CPU requests and limits and the coordinator's concurrency for the number of active browsers. Reuse a browser within a batch to avoid paying startup time for each page.

Bots can install additional packages with `sudo apk add <package>` on Alpine or `sudo apt-get install -y <package>` on Debian. The Chromium image enables Alpine's community repository. On stock Alpine, `sudo /etc/kw-apk-enable` enables it. The default 512 MiB guest can run Chromium; allow more memory for complex pages. Guests swap to zram, compressed swap held in the guest's own memory (at most half of it): under memory pressure a guest slows down instead of having programs killed, it takes no host memory beyond the computer's memory setting, and nothing is written to the data disk or its snapshots.

**Video and downloads.** A bot whose computer has network access is told that saving video, audio and subtitles for the person's own use is allowed, YouTube included, and to do it with `yt-dlp` rather than refuse or scrape pages. That is this project's default, and whoever runs the server answers for how it is used: a site's terms may forbid downloading, and what may be done with someone else's video depends on its licence and the local law. The bot gives such a caution once, in a sentence, and then does the job. The built-in skill "YouTube and web video" (Marketplace) holds the detailed commands; the prompt alone is enough for a simple download.

What was measured on 2026-11-28 with a 512 MiB Alpine computer on a home connection: `sudo apk add yt-dlp` takes about 12 seconds and brings ffmpeg and Deno (about 430 MiB of the data disk); listing a video's formats takes about 40 seconds, most of it solving YouTube's JavaScript challenge; a 181 MB 720p video downloads and merges in 69 seconds; `computer_share_file` copies that file out of the guest in under a second. YouTube asked for no sign-in. One request pattern was refused: fetching many subtitle languages in a row got "HTTP Error 429", and one language with yt-dlp's `-t sleep` pacing did not. On Debian the bot installs yt-dlp with pipx and Deno from its release archive, because Debian's own packages are too old (about 6 minutes, 800 MiB). A server in a data centre is more likely to be asked to sign in than a home connection; that case was not tested, and neither was the `cookies.txt` route the skill describes for it.

A file reaches people through `computer_share_file`: the server copies it out of the guest, stores it with the conversation's other objects (`chat/<conversation>/parts/file_…`) and serves it at `GET /api/conversations/:id/files/:fileId` to whoever can read the conversation, always as an attachment, with byte ranges so MP4 and WebM play and seek in the chat. Copying needs twice the file limit free on the data volume above `BOTYARD_COMPUTER_MIN_FREE_MIB`. Shared files are deleted with their conversation and not before, so budget the object store for them. The desktop and mobile apps sign in with a token a media element cannot send; there the chat shows the file's name and asks for a web browser.

**Network.** A bot with `computer.network: true` may reach the public internet and nothing else. Its connections leave through the server's own sockets, and every one is checked against the address it actually goes to: loopback, link-local (including the cloud metadata address 169.254.169.254 and fe80::/10), private (10/8, 172.16/12, 192.168/16), carrier-grade NAT (100.64/10), unique-local (fc00::/7), unspecified, multicast, reserved and documentation ranges are refused, for IPv4, IPv6 and IPv4 inside IPv6 (mapped, compatible, NAT64, 6to4), and so are this server's own addresses (its interfaces and what `BOTYARD_PUBLIC_URL` resolves to). The guest's DNS answers leave such addresses out, and the address that was checked is the one connected to, so a name pointing inside (or rebinding) does not get around it. The guest has no IPv6 and no UDP beyond DNS.

**Host process.** Each VM runs in its own Node process that gets only `PATH`, `HOME`, `TMPDIR`, `UNKERNEL_CACHE_DIR` and `XDG_CACHE_HOME` from the server's environment, never its secrets.

**Leases and commands.** A lease never lasts longer than the policy's `leaseTtlSeconds` without a heartbeat, whatever a caller asks for, and one command runs for at most 10 minutes (`POST /api/computers/:id/exec` refuses a longer `timeoutMs`; that route renews its lease while the command runs). Members see computers without lease holders or host details; force-stopping a computer needs the bot's creator or an admin.

**Snapshots.** A snapshot is the whole disk image, compressed with zstd as it is uploaded (object metadata `encoding: zstd`), so the empty part of a disk costs nothing: an empty 2 GiB disk is stored as about 70 KiB. Each snapshot is a new object (`computers/<id>/disk-<snapshot id>.img`); the computer record names it with the SHA-256 of its stored bytes, and the object it replaced is deleted afterwards. A stop uploads nothing when nobody has leased the computer since its last snapshot after power-off. A snapshot of a running computer is refused when copying its disk would leave less than `BOTYARD_COMPUTER_MIN_FREE_MIB` free. A restore refuses an object that does not match its checksum (older snapshots: the image's SHA-256 in the object's metadata), cannot be unpacked, is larger or smaller than recorded or larger than `BOTYARD_COMPUTER_MAX_DISK_MIB`, and the computer ends `failed` with the reason. Restored images are written sparse. Uploads and restores have no fixed time limit; they are given up when no data has moved for 30 seconds. Plain images stored by earlier versions restore as before; a server from before compression cannot restore a compressed snapshot (it reports the saved disk as incomplete). With `BOTYARD_SNAPSHOT_ENCODING=sparse`, new snapshots are stored as `encoding: zstd-sparse` instead: only the stretches of the disk that hold data, with their offsets, compressed, followed by the disk's size. Packing and restoring then skip the empty part of the disk instead of compressing and decompressing its zeros (a 2 GiB disk holding 55 MiB: about 0.3–0.7 s to pack instead of 0.7–1.0 s, 0.1 s to unpack instead of 0.5 s). The default stays `zstd`, and this version restores both. A server or runner from before it refuses a `zstd-sparse` snapshot as stored in a way it does not know, so in a rolling deploy upgrade every server and runner first and set the variable only once no older one is left. Unsetting it again is safe: snapshots already stored as `zstd-sparse` still restore.

Measured with SQLite, local objects and a 2 GiB disk: with the disk nearly empty, a snapshot takes 1–2 s and a restore with boot 3–4 s. Holding 1.5 GiB (Chromium plus 700 MB of random data, stored as 1.0 GiB), a snapshot takes 5–9 s and a restore with boot 3–7 s when the host's disk is free: about 1.2 s to checksum, 3 s to pack or unpack. On a host whose disk was saturated by other work the same operations took up to a minute. A snapshot taken when a computer stops (forced stops included) is copied after the guest has powered off, so it holds a cleanly unmounted file system. A snapshot of a running computer (`POST /api/computers/:id/snapshot`) flushes the guest's disks and copies the image while the thread that serves guest block writes is paused (without a copy-on-write file system, with `cp --sparse=always` on Linux, which skips the disk's holes instead of reading them), including when Alpine runs with two vCPUs: a crash-consistent image, like after a power cut. The journal makes the file system consistent on the next boot, but a file being written at that moment may be partial; the guest image has no `fsfreeze`, so the server cannot quiesce applications. Snapshots from before checksums existed restore with a size check only.

**Memory saves.** When a computer shuts down because it went idle or was evicted for room (and `BOTYARD_MEMORY_SAVES` is not `off`), the coordinator saves the VM's memory alongside its disk snapshot in object storage as `computers/<id>/mem-<snapshot id>.snap` (compressed with zstd level 1 and SHA-256 verified) and commits both objects atomically in the computer record. Explicit stops, restarts, image updates, and max-lifetime stops shut down normally and delete any earlier memory save once the new disk snapshot commits. On the next start — including on a different host or runner pod in Kubernetes — if the memory size, disk size, CPU count, distro image, and network setting still match and unkernel's `.kwsnap` disk write-generation check matches the sealed disk, the computer resumes (`bootKind: "resumed"`) with its guest processes intact; on any mismatch, corruption, or restore error it logs a plain sentence once and falls back to a normal disk boot. Active vsock sessions and TCP sockets are reset across a restore; when memory saves are on, Chromium is launched detached on guest FIFOs held open by a small holder process and bridged to the host over pipes so a warm browser survives a resume at pipe speed (resyncing the NUL-delimited CDP stream and probing it before reuse, falling back to a fresh launch on failure, and closing the browser before suspend if conversation disposal does not finish in time); with `BOTYARD_MEMORY_SAVES=off` it launches directly on plain pipes. Measured on a 1 GiB stock Alpine VM in fresh child processes: with 1 vCPU, cold boot took ~413 ms, memory save 51 ms (32.9 MiB raw, 4.4 MiB zstd stored), and fresh-process resume 272 ms (coordinator end-to-end: 407 ms cold, 283 ms same-host resume, 432 ms cross-host resume from object storage); with 4 vCPUs, cold boot took ~855 ms, memory save 119 ms (47.4 MiB raw, 4.6 MiB zstd stored), and fresh-process resume 463 ms. Expect ~4–5 MiB per idle Alpine computer in object storage (more when guest RAM holds large working sets such as Chromium pages), deleted automatically whenever the paired disk snapshot is replaced or the computer is removed.

### Marketplace

| Variable | Meaning |
|---|---|
| `BOTYARD_REGISTRIES` | Comma-separated https URLs of extra registries (`{ "items": MarketplaceItem[] }`). Built-in items are always available. |
| `BOTYARD_ALLOW_HOST_MCP` | `1` lets installed MCP servers with a local command run on the server host. |
| `BOTYARD_MCP_ALLOW` | Hosts, addresses or CIDR ranges (comma-separated, as in `BOTYARD_COMPUTER_NET_ALLOW`) that MCP servers from a registry or added in chat may use although they are private or plain http, e.g. `models.lan,10.20.0.0/16`, or `100.64.0.0/10,fd7a:115c:a1e0::/48` for every device on a Tailscale tailnet (Helm: `mcpAllow`). Without it, such a tool server must be an https URL whose address (and every address its name resolves to) is public and not this server; others are not listed, installed or handed to bots. |

### Routines

| Variable | Default | Meaning |
|---|---|---|
| `BOTYARD_MAX_ROUTINES_PER_PERSON` | `50` | Routines one person (or the service token) may have; beyond it creating one answers `409 too_many_routines`. |

A routine runs at most once a minute: a six-field cron (with seconds) must name one second, e.g. `30 * * * * *`. Routines saved before this rule run at most once a minute too. Each process keeps the next due time of every scheduled routine in memory, so its 5-second poll reads nothing while nothing is due; changes reach it through live events, and it re-reads all routines every 5 minutes in case one was missed.

### Webhooks

| Variable | Default | Meaning |
|---|---|---|
| `BOTYARD_WEBHOOK_RATE_PER_MINUTE` | `120` | Requests per minute one endpoint accepts from everyone together. |
| `BOTYARD_WEBHOOK_RATE_PER_ADDRESS_PER_MINUTE` | `60` | Requests per minute one endpoint accepts from one client address. |
| `BOTYARD_WEBHOOK_MAX_BACKLOG` | `100` | Deliveries of one endpoint that may wait to be processed; beyond it new ones get `429 backlog_full`. |

Limits are counted in expiring documents, so they hold across processes; past one, `POST /hooks/:endpointId` answers `429` with `Retry-After`. Only `accept`, `content-*`, `user-agent` and a few event headers (GitHub, GitLab, `x-event-type`, `x-request-id`) are stored with a delivery; headers whose names look like credentials (containing authorization, cookie, key, token, secret, signature, password, credential, session or auth) are stored as `[redacted]`, everything else is dropped. A repeat with the same idempotency key and the same body is answered as a duplicate; the same key with a different body gets `409 idempotency_key_conflict` with only the first delivery's id, and nothing is processed. Endpoints without a signature ignore caller-supplied keys (header or JSON path) and deduplicate by the body's SHA-256. GitHub and HMAC signatures cover only the body, not a time, so on those endpoints a body that was already accepted is answered as a duplicate for as long as deliveries are kept (30 days), whatever idempotency key comes with it: a captured request cannot be replayed with a fresh key. A sender that sends byte-identical bodies for distinct events needs a field that differs (an id or a timestamp). Stripe signatures carry a timestamp and keep their tolerance instead. A delivery to a routine created by someone else (an admin's endpoint) keeps only the run id, not the answer, its conversation or its error.

Creating an endpoint (`POST /api/webhooks`) takes an optional idempotency key (the `Idempotency-Key` header or an `idempotencyKey` body field), scoped to the person and remembered for 24 hours. A retry with the same key, after an answer was lost, gets the endpoint the first request made instead of a second one. That answer has `secretShown: false` and no secret: the generated secret is shown only in the first answer and is not kept anywhere it could be shown again, so rotate the secret to get one you can use. The web editor sends one key per new-endpoint form and keeps it until the server definitely refuses a create.

### Notifications

Each person adds their own channels on the Account page under "Approval notifications": browser push, a webhook (Slack, Discord, ntfy or generic JSON), or email to their account address. A channel is told when a bot pauses for that person's approval or asks them to take over; ordinary chat messages do not notify. An admin's channels are also told when messages go unanswered because the model providers fail (see below). A channel waits its grace delay (0 to 300 seconds; the form suggests 15, and 60 for email) and sends nothing if the request was answered in the app meanwhile.

| Variable | Default | Meaning |
|---|---|---|
| `BOTYARD_VAPID_PUBLIC_KEY`, `BOTYARD_VAPID_PRIVATE_KEY` | generated | The key pair that signs browser push messages (base64url uncompressed P-256 public key, PKCS#8 PEM private key). Unset, the server generates a pair on first use and stores the private key encrypted with `BOTYARD_SECRET_KEY`. After the pair changes, push must be enabled again on every device. |
| `BOTYARD_VAPID_SUBJECT` | `BOTYARD_PUBLIC_URL` | Contact address (`https:` or `mailto:`) sent to the push service with each message. |
| `BOTYARD_NOTIFY_RATE_PER_10M` | `10` | Alerts one person is sent in ten minutes, counted over all their channels; more are dropped. |
| `BOTYARD_NOTIFY_ALLOW` | | Hosts, addresses or CIDR ranges (as in `BOTYARD_MCP_ALLOW`) that a webhook channel may use although they are private or not on port 443. Without it a destination must be https on port 443 at a public address that is not this server. |
| `BOTYARD_SMTP_HOST` | | Mail server for email channels; without it they cannot send. `BOTYARD_SMTP_PORT` (default `587`; `465` or `BOTYARD_SMTP_SECURE=1` connects with TLS), `BOTYARD_SMTP_USER`, `BOTYARD_SMTP_PASS` and `BOTYARD_SMTP_FROM` (default `botyard@<host>`) go with it. |

**When bots cannot answer.** If every model tried for a call fails, Botyard counts that against each provider involved. (One message can make several calls: the answer, then a title for the chat.) A provider counts as down after two such calls when only a person can fix it (a rejected key, no credit), or after three over at least five minutes when it may recover (rate limits, timeouts, server errors). Admins then see a banner on every page and get one alert per channel, repeated daily while it lasts. It clears when the provider answers a message again, or when an admin changes the provider. A provider that fails while another model answers in its place raises no alert; the routing log shows those.

**Browser push on a phone.** Nothing needs configuring on the server, but three things must be true: people open Botyard over https (a Tailscale `ts.net` name with its certificate counts); `BOTYARD_PUBLIC_URL` is that address, because the link in a notification is built from it; and the server can reach the browser makers' push services on port 443 (`fcm.googleapis.com` for Chrome, `updates.push.services.mozilla.com` for Firefox, `*.push.apple.com` for Safari). The phone has to reach Botyard only to enable push and to open a notification's link; the alert itself arrives through the push service.

1. **Android:** open Botyard in Chrome or Firefox and sign in. **iPhone or iPad (iOS 16.4 or later):** open Botyard in Safari, tap Share, then Add to Home Screen, open Botyard from the new icon and sign in there. Push does not work in a Safari tab.
2. Account → Approval notifications → Add channel → Browser push (this device) → Enable push on this device, and allow notifications when asked.
3. Press Test on the new row. A notification should arrive within a few seconds.

A channel belongs to one browser's push subscription: each browser on each device has its own, and enabling push again in the same browser updates its channel instead of adding another. When a push service reports that a subscription no longer exists, the channel is removed; enable push again on that device. Removing a channel leaves the browser subscribed, since another account signed in there may share the subscription; nothing is sent to it. An alert whose push fails because the push service is unreachable or overloaded is tried once more a few seconds later; the Test button, webhooks and email are not retried.

This was verified with Chromium on a Linux desktop, and the signing and encryption against Google's and Mozilla's push services. On 2026-12-01 the steps above also worked on a phone against a running install; which phone it was is not recorded, so Apple's push service counts as unverified.

### Storage

Pick a driver with `BOTYARD_DOCUMENTS` and `BOTYARD_OBJECTS` (independently). Each package's README lists every variable and the IAM/role setup. The examples below `export` the variables, so run them in the shell that then starts the server (`pnpm dev` or `pnpm --filter @botyard/server start`), or put the assignments in front of that command on the same line. Bare `NAME=value` lines on their own only set shell variables the server never sees, and it starts on SQLite and local files without saying so; the startup line `Botyard listening on … {"documents":…,"objects":…}` shows which drivers it picked.

**Local** (default) — `BOTYARD_DOCUMENTS=sqlite BOTYARD_OBJECTS=fs`, files under `BOTYARD_DATA_DIR`. `memory` is also accepted for both (lost on restart).

**AWS** — DynamoDB + S3 ([packages/storage-aws/README.md](../packages/storage-aws/README.md)):

```bash
export BOTYARD_DOCUMENTS=dynamodb BOTYARD_OBJECTS=s3 AWS_REGION=us-east-1 \
  BOTYARD_DYNAMODB_TABLE=botyard BOTYARD_S3_BUCKET=my-botyard-bucket
# optional: BOTYARD_DYNAMODB_CREATE_TABLE=1, BOTYARD_S3_CREATE_BUCKET=1, BOTYARD_S3_PREFIX,
#           BOTYARD_DYNAMODB_ENDPOINT, BOTYARD_S3_ENDPOINT, BOTYARD_S3_FORCE_PATH_STYLE=1 (MinIO)
```

**Google Cloud** — Firestore + Cloud Storage ([packages/storage-gcp/README.md](../packages/storage-gcp/README.md)); credentials from ADC:

```bash
export BOTYARD_DOCUMENTS=firestore BOTYARD_OBJECTS=gcs GOOGLE_CLOUD_PROJECT=my-project BOTYARD_GCS_BUCKET=my-botyard-bucket
# optional: BOTYARD_FIRESTORE_COLLECTION, BOTYARD_FIRESTORE_DATABASE, BOTYARD_GCS_PREFIX,
#           FIRESTORE_EMULATOR_HOST, STORAGE_EMULATOR_HOST (emulators)
```

Against the emulators the Google auth library logs a harmless `MetadataLookupWarning` at startup.

**Azure** — Cosmos DB + Blob Storage ([packages/storage-azure/README.md](../packages/storage-azure/README.md)):

```bash
export BOTYARD_DOCUMENTS=cosmos BOTYARD_OBJECTS=azure-blob \
  BOTYARD_COSMOS_ENDPOINT=https://my-account.documents.azure.com BOTYARD_COSMOS_KEY=... \
  BOTYARD_AZURE_STORAGE_CONNECTION_STRING='...' BOTYARD_AZURE_BLOB_CONTAINER=botyard
# optional: BOTYARD_COSMOS_CREATE=1, BOTYARD_AZURE_BLOB_CREATE=1, BOTYARD_COSMOS_DATABASE, BOTYARD_COSMOS_CONTAINER,
#           BOTYARD_AZURE_STORAGE_ACCOUNT_URL (managed identity instead of a connection string)
```

The blob container must exist unless `BOTYARD_AZURE_BLOB_CREATE=1`. `POST /api/settings/storage/test` reports a missing container.

## Tests

```bash
mkdir -p .tmp   # TMPDIR must exist
TMPDIR=$PWD/.tmp pnpm -r --workspace-concurrency=1 --filter '!@botyard/web' --filter '!@botyard/desktop' --filter '!@botyard/mobile' test
pnpm -r --filter '!@botyard/web' --filter '!@botyard/desktop' --filter '!@botyard/mobile' typecheck
```

Emulator and VM suites are skipped by default:

```bash
packages/storage-aws/scripts/emulators.sh up                     # DynamoDB Local :18000, MinIO :18001
BOTYARD_TEST_AWS=1 pnpm --filter @botyard/storage-aws test
packages/storage-aws/scripts/emulators.sh down
# Emulators on other ports: BOTYARD_TEST_AWS_DYNAMODB_ENDPOINT, BOTYARD_TEST_AWS_S3_ENDPOINT,
# BOTYARD_TEST_AZURE_COSMOS_ENDPOINT, BOTYARD_TEST_AZURE_BLOB_ENDPOINT

packages/storage-gcp/scripts/emulators.sh env BOTYARD_TEST_GCP=1 pnpm --filter @botyard/storage-gcp test
# runs the command against fresh Firestore + fake-gcs containers and removes them;
# set BOTYARD_GCP_FIRESTORE_PORT / BOTYARD_GCP_GCS_PORT for fixed host ports (random otherwise)

packages/storage-azure/scripts/emulators.sh up                   # Cosmos vNext :18020 (TLS), Azurite :18021
BOTYARD_TEST_AZURE=1 pnpm --filter @botyard/storage-azure test
packages/storage-azure/scripts/emulators.sh down

BOTYARD_TEST_VM=1 pnpm --filter @botyard/server exec vitest run src/modules/coordinator   # boots real unkernel VMs
```

## Smoke test

`scripts/smoke.mjs` drives a running server through the main paths (health, bots, a provider and a bot with primary + fallback routing, streamed chat, a command on the bot's computer, messages, computers, a routine run, a GitHub-signed webhook sent twice, a marketplace install, the storage test) and exits non-zero on the first failure. It works on a brand-new workspace: it makes its own provider and bot and needs no sample bots, only the demo model provider the server creates on first start (so not `BOTYARD_SEED=off`):

```bash
export BOTYARD_ADMIN_EMAIL=admin@example.org BOTYARD_ADMIN_PASSWORD='a long password'   # an admin of that server, e.g. the values it first started with
node scripts/smoke.mjs http://localhost:8787                # one pass over the main paths
node scripts/smoke.mjs http://localhost:8787 --auth-only    # only sign-in and member checks (makes a demo bot if there is none)
```

To check that everything survives a restart, save the ids the first run created, restart the server on the same stores, and check them:

```bash
mkdir -p .tmp
node scripts/smoke.mjs http://localhost:8787 --state .tmp/smoke-state.json
# stop the server (SIGTERM), start it again with the same environment, then:
node scripts/smoke.mjs http://localhost:8787 --check .tmp/smoke-state.json
```

Add `--expect-restore` to the `--check` command when the computer disks were deleted in between (`scripts/smoke-cycle.sh <label> --wipe-disks`, for example `scripts/smoke-cycle.sh local --wipe-disks`, does all of this). The script refuses arguments it does not know, so a flag copied with its brackets from a usage line stops it instead of being ignored.

**Which model answers the smoke bot.** The smoke bot pins a primary model on a provider that cannot be reached and the demo model as its fallback. On a fresh workspace the default model policy ("Standard") routes no models (unless an OpenRouter provider already existed when the workspace first needed a model, e.g. from `OPENROUTER_API_KEY` at first start, or an admin has since put models in it), so the bot's pinned routing is used as written: the primary fails and the demo fallback answers, which the script checks (`fellBack=true`). When the default policy does route chat to models, those answer and the pins are only a last resort; the script then skips the fallback check, and its checks that the reply names the bot and runs a command assume the demo model, so run it against a workspace without such a policy.

It signs in as that admin (or uses `--token $BOTYARD_API_TOKEN` when no admin credentials are set) and also checks the account rules: anonymous callers get 401 and a terse health; a new member can list bots and chat, but no bot, message or stream chunk they receive carries `routing`, `modelPolicyId`, `pinnedTier`, `provider`, `model`, token counts or routing ids; the member gets 403 on providers, model profiles and policies, routing decisions, usage, users and settings, and 404 on the admin's conversation; the member sees computers without lease holders or hosts and gets `403 not_owner` force-stopping the admin's bot's computer; `logout-all` ends both of two sessions. It checks that the usage totals equal the sum of the stored routing decisions, and again after the restart. It also checks the security headers, that a command longer than 10 minutes is refused, that a webhook with a reused delivery id and another body gets `409 idempotency_key_conflict` and stored headers are redacted, and (with real VMs) that the computer cannot reach the metadata address, the host gateway or the server's LAN address.

`scripts/smoke-cycle.sh <label> [--wipe-disks]` starts the server with the current environment (`BOTYARD_DATA_DIR` required, `BOTYARD_PORT` default 8811, admin credentials default to `smoke-admin@botyard.test` with a password kept in `<data dir>/<label>-admin-password`), runs the smoke test, stops it with SIGTERM, optionally deletes the local computer disks, starts it again and runs the persistence check. It stops with exit 2 and the usage line when the label is missing or starts with `-`, or when the second argument is not `--wipe-disks`. A relative `BOTYARD_DATA_DIR` is resolved against the directory you run the script in and handed to the server as an absolute path, so the server (which runs in `apps/server`) and the wipe use the same directory; use a disposable one, not your real data dir. With `--wipe-disks` it first checks that the smoke bot's disk is in `<data dir>/computers/<id>/` (it stops if not, since deleting the wrong directory would prove nothing), deletes it, and the persistence check then fails unless the computer was restored from its snapshot after the first run (`smoke.mjs --check … --expect-restore`). Example against the AWS emulators:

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
