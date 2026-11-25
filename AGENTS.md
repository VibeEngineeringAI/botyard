# Botyard — rules for everyone working in this repository

Botyard is a self-hosted, open-source workspace for running a team of always-on AI bots. You chat with named bots (AI SDK UI on the client, AI SDK on the server), bots message each other and share group chats, each bot can lease its own computer (an [unkernel](https://github.com/pithings/unkernel) Linux VM that the coordinator boots, snapshots and shuts down when idle), routines run bots on a schedule or from idempotent webhooks, and a marketplace installs skills and MCP servers onto bots. Model calls are routed per bot through OpenRouter or any OpenAI-compatible endpoint. All state goes through two storage interfaces so the same server runs on local disk, AWS (DynamoDB + S3), Google Cloud (Firestore + Cloud Storage) or Azure (Cosmos DB + Blob Storage).

Several agents work in this checkout at the same time. The rules below keep that safe.

## Layout and ownership

```
packages/core            contracts: storage interfaces, domain types, service interfaces, API contract, conformance tests   (owner: lead)
packages/storage-local   SQLite document store + local-disk object store
packages/storage-aws     DynamoDB + S3
packages/storage-gcp     Firestore + Cloud Storage
packages/storage-azure   Cosmos DB + Blob Storage
packages/queue           durable job queue on the DocumentStore
apps/server              Hono server. src/app.ts, src/context.ts, src/storage.ts, src/lib/* and modules/settings are the lead's.
apps/server/src/modules/<name>/   one folder per module: queue, bots, chat, coordinator, marketplace, routines, webhooks
apps/web                 Vite + React client (AI SDK UI). Read apps/web/README.md. src/lib, src/ui and src/app are shared: add files, do not change existing exports.
apps/desktop, apps/mobile   native shells around the web client
```

- **Write only inside the folders your task names.** Never edit `packages/core`, `apps/server/src/app.ts`, `context.ts`, `storage.ts`, `lib/`, root config files, or another agent's folder. If you need a contract changed or something added elsewhere, do not work around it silently: finish with what exists and list the request under "Contract requests" in your final report.
- Other folders will be changing under you and may be half-written. Do not "fix" them. If `pnpm -r typecheck` fails in a folder that is not yours, ignore it and check only your own package.
- **No git writes**: no commit, stash, reset, checkout, clean or rebase. The lead commits. Reading (`git status`, `git diff`, `git log`) is fine.

## Read these first

- `packages/core/src/storage.ts` — `DocumentStore` and `ObjectStore`, the only way to persist anything. No SQL, no joins, no secondary indexes: partition key + sort key, conditional writes, single-partition transactions, expiry.
- `packages/core/src/keys.ts` — where every record lives, and `newId()` for time-sortable ids.
- `packages/core/src/domain.ts` — every stored and returned shape (zod).
- `packages/core/src/services.ts` — the interfaces modules use to call each other.
- `packages/core/src/api.ts` — every HTTP route with its request and response type. Implement your routes exactly as listed.
- `apps/server/src/context.ts`, `apps/server/src/lib/http.ts`, `apps/server/src/modules/settings/index.ts` — how a server module is written: `export default { name, setup(app, ctx) }`, validate bodies with `readJson(c, Schema)`, throw `HttpError`/`notFound`, read other modules' services lazily with `need(ctx, "coordinator")` inside handlers (never at setup), publish your own service by assigning `ctx.services.<name>` in `setup`, use `ctx.now()` for time, `ctx.events.publish()` for live updates, `ctx.onShutdown()` for cleanup, `ctx.secrets` for anything secret at rest.

## Conventions

- TypeScript, strict, ESM. Relative imports carry the `.ts` extension. Only erasable syntax (no `enum`, no parameter properties, no namespaces). zod v4 (`import { z } from "zod"`). Node 26; prefer built-ins (`node:sqlite`, `node:crypto`, global `fetch`, web streams) over dependencies.
- Packages export their TypeScript source directly (`"exports": { ".": "./src/index.ts" }`), no build step. Copy `packages/core/package.json` and `tsconfig.json` as the template for a new package (name it `@botyard/<folder>`, depend on `"@botyard/core": "workspace:*"`).
- Tests: vitest, next to the code as `*.test.ts`. `pnpm --filter <your package> test` and `pnpm --filter <your package> typecheck` must both pass before you report. Default tests must run offline with no credentials and finish in seconds. Tests that need Docker emulators or boot a real VM are separate files named `*.emulator.test.ts` / `*.vm.test.ts`, skipped unless the env var your task names is set — and you must actually run them and report the result.
- Server module tests use `createTestApp()` from `apps/server/src/app.ts` (in-memory stores, injectable clock via `now`) and `app.request(...)`; pass `modules: [...]` to set up only what you need. Fake other modules' services by assigning to `ctx.services` in the test.
- Errors a user can see are plain sentences. Never log or return secret values.
- Write the code a careful maintainer would want: correct under concurrency (several server processes may share one store — use conditional writes, never read-then-write without a condition), no silent catch-alls, no speculative abstractions, comments only where the reason is not obvious.

## Dependencies

- Add dependencies only to your own package: `flock /tmp/botyard-pnpm.lock pnpm add --filter <your package> <name>` (always through that `flock`; concurrent installs corrupt the lockfile).
- pnpm enforces a supply-chain policy here: a package version must be at least one day old (`ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION`). That guard is deliberate. Never disable or bypass it; pin the newest version that is old enough.
- Packages with install scripts are blocked unless allow-listed. Do not approve builds yourself; pick a dependency that needs none, or report it.
- The libraries here are newer than your training data may assume (for example `ai` is at v7, zod at v4, TypeScript at v7, vite at v8). Read the installed package's types and README under `node_modules` before using an API from memory.

## Shared machine etiquette

- Use only the ports your task assigns. Name any Docker container you start `botyard-<your task>-...`, and stop and remove it before you finish. Do not stop, restart or remove containers or processes you did not start.
- `/tmp` on this machine is almost out of inodes. Run your commands with `TMPDIR=<repo>/.tmp` (gitignored; create it if missing), put browser profiles and scratch files there too, and delete what you created when you finish. Do not delete anything in `/tmp` that you did not create.
- Screenshots: `scripts/screenshot.sh <url> <out.png> [width] [height]` (headless Chromium, profile kept in `.tmp`).

## Final report (under 350 words)

1. What you built, file by file in one line each.
2. Exact commands you ran to verify and their real results (test counts, failures). If something is unverified or does not work, say so plainly.
3. Contract requests: anything you needed changed outside your folders.
4. Anything the lead must know to wire or run it (env vars, ports, containers, known gaps).
