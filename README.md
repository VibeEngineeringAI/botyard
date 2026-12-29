# Botyard

Botyard is a self-hosted, open-source workspace for running a team of always-on AI bots.

- **Direct & group chats:** Chat with named bots individually or in shared rooms where bots can collaborate and message each other.
- **Per-bot Linux computers:** Every bot can lease its own [unkernel](https://github.com/pithings/unkernel) Linux VM (WebAssembly-isolated, no KVM or root required) that boots on demand, snapshots its disk, and powers off when idle.
- **Routines & webhooks:** Run bots on cron schedules or from idempotent incoming webhooks.
- **Marketplace:** Install skills and MCP servers onto bots.
- **Flexible models & storage:** Route per bot across OpenRouter, OpenAI, Anthropic, Google Gemini, xAI Grok, SubQ, or any OpenAI-compatible endpoint. Store state on local disk (SQLite + filesystem) or on AWS, Google Cloud, or Azure.

## Quickstart

### Option 1: Docker Compose (single container)

Starts a single all-in-one container serving both the web app and API on port `8787`, with persistent storage in the `botyard-data` volume (and an auto-generated encryption key saved at `/data/secret-key`).

```bash
pnpm install
pnpm botyard setup          # asks for the address, a model provider and how people sign in, then writes .env
docker compose up --build -d
```

To try it on your own machine you can skip the first two lines: every setting has a default, and you can add a model provider in the app.

To create your first admin account, find the one-time setup code in the logs and open the link printed next to it, which fills the code in:

```bash
docker compose logs botyard | grep -i "setup code"
```

Or open [http://localhost:8787](http://localhost:8787) and paste the code. Each start prints a new code; codes from the last five starts work. To skip the code, set `BOTYARD_ADMIN_EMAIL` and `BOTYARD_ADMIN_PASSWORD` before the first start.

### Option 2: Local development (Node 26 + pnpm)

```bash
pnpm install
pnpm dev
```

`pnpm dev` starts the API server on `http://localhost:8787` and the Vite web client on `http://localhost:5181`, creates `.tmp/`, configures `BOTYARD_TRUSTED_ORIGINS=http://localhost:5181`, and auto-generates a persistent secret key at `apps/server/.data/secret-key` on first run.

The terminal shows a `Botyard setup code` banner. Open the `http://localhost:5181/setup#code=…` link in it, or open [http://localhost:5181](http://localhost:5181) and paste the code.

### Option 3: Single-process production build (no Docker)

Build the web client once and let `@botyard/server` serve it directly:

```bash
pnpm install
pnpm --filter @botyard/web build
BOTYARD_WEB_DIR="$PWD/apps/web/dist" pnpm --filter @botyard/server start
```

Open [http://localhost:8787](http://localhost:8787).

## Setting up for a team

`pnpm botyard setup` writes a `.env` for Docker Compose, or Helm values and a Secret for Kubernetes. It knows what Microsoft Entra ID, Okta, Google Workspace, Keycloak and other OpenID Connect providers need, gives you the redirect address to register, and checks that the provider answers. The admins you name then sign in with it directly, with no setup code. Every question has a flag, so scripts can run it too (`pnpm botyard --help`).

`pnpm botyard doctor` checks settings, address, storage, disk space, sign-in, models and people, and says how to fix what it finds. Admins see the same list in the app under **Settings → Setup**. Run it inside a deployment with:

```bash
docker compose exec botyard node src/cli.ts doctor
kubectl -n botyard exec deploy/botyard-server -- node src/cli.ts doctor
```

## Model providers & sample team

Without any API keys, Botyard starts with a key-less built-in demo model so you can explore the workspace right away. Any of these environment variables set before first start are encrypted and registered automatically:

- `OPENROUTER_API_KEY` — OpenRouter
- `OPENAI_API_KEY` — OpenAI
- `ANTHROPIC_API_KEY` — Anthropic
- `GEMINI_API_KEY` (or `GOOGLE_API_KEY`) — Google Gemini
- `XAI_API_KEY` — xAI Grok
- `SUBQ_API_KEY` — [SubQ Savant and Snap](docs/RUNNING.md#subq)

Set `BOTYARD_SEED=on` before first start to create four sample bots (Atlas, Juno, Pike, Wren) and a starter group chat.

> **Back up your secret key:** On local SQLite installs without `BOTYARD_SECRET_KEY`, Botyard generates a key at `<BOTYARD_DATA_DIR>/secret-key` (`0600`). Back up that file — losing it makes stored provider keys and webhook secrets unreadable.

## Documentation

- [Settings (`docs/SETTINGS.md`)](docs/SETTINGS.md) — every environment variable, what it accepts and its default.
- [Running Botyard (`docs/RUNNING.md`)](docs/RUNNING.md) — configuration, accounts & OIDC SSO, computers, cloud storage, backups, and testing.
- [Kubernetes & Production Deploy (`deploy/README.md`)](deploy/README.md) — Helm chart, separate API/web/runner deployments, Landlock/Shirudo worker isolation, and S3 migration.
- [Web Client (`apps/web/README.md`)](apps/web/README.md) — frontend architecture and development notes.

## License

Botyard is licensed under the [Apache License 2.0](LICENSE). Files that carry their own license header, such as the worker sandbox sources in [`deploy/shirudo`](deploy/shirudo), are under the license named there.
