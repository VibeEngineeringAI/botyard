import { randomBytes } from "node:crypto";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import {
  isAdminRoute,
  isPublicRoute,
  MemoryDocumentStore,
  MemoryObjectStore,
  Role,
  type DocumentStore,
  type ObjectStore,
  type StoragePlugin,
  type Viewer,
} from "@botyard/core";
import { HttpError, type AppContext, type AuthenticatedSession, type Config, type ServerModule, type ShutdownPhase } from "./context.ts";
import { createAuditLog } from "./lib/audit.ts";
import { createEventBus, createSharedEventBus, type SharedEventBus } from "./lib/events.ts";
import { handleWake, peerUrl, WAKE_PATH, wakeBodyLimit, wakeSender } from "./lib/event-wake.ts";
import { SERVICE_VIEWER, setSessionId, setViewer, TEST_VIEWER_HEADER } from "./lib/auth.ts";
import { clearCookie, cookieValue, sessionCookie } from "./lib/cookies.ts";
import { errorResponse } from "./lib/http.ts";
import { createLogger, updateLogContext } from "./lib/logger.ts";
import { corsMiddleware, forbiddenOrigin, isUnsafeMethod, knownOriginOrNone, loadAuthSettings, sameOriginRequest, secretEquals, securityHeaders } from "./lib/security.ts";
import { loadOrCreateSecretKey } from "./lib/secret-file.ts";
import { createSecretsFromEnv, parseSecretKeyring, type SecretKeyring } from "./lib/secrets.ts";
import { checkStaticWebDir, compressJsonResponses, createStaticWebMiddleware, describeStaticWebDirProblem } from "./lib/static-web.ts";
import { createWebHelpMiddleware, webHelpLogLine } from "./lib/web-help.ts";
import { createTelemetry, instrumentDocumentStore, instrumentObjectStore, observabilityMiddleware } from "./lib/telemetry.ts";
import { checkEnv } from "./setup/check-env.ts";
import { openStorage } from "./storage.ts";

import settings from "./modules/settings/index.ts";
import queue from "./modules/queue/index.ts";
import auth from "./modules/auth/index.ts";
import models from "./modules/models/index.ts";
import compaction from "./modules/compaction/index.ts";
import bots from "./modules/bots/index.ts";
import coordinator from "./modules/coordinator/index.ts";
import marketplace from "./modules/marketplace/index.ts";
import chat from "./modules/chat/index.ts";
import routines from "./modules/routines/index.ts";
import webhooks from "./modules/webhooks/index.ts";
import library, { LIBRARY_UPLOAD_PATH } from "./modules/library/index.ts";
import memory from "./modules/memory/index.ts";
import notifications from "./modules/notifications/index.ts";
import voice from "./modules/voice/index.ts";

/** Setup order. Modules must not rely on it: services are read lazily with `need()`. */
export const MODULES: ServerModule[] = [settings, queue, auth, models, bots, coordinator, marketplace, chat, compaction, routines, webhooks, library, memory, notifications, voice];

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const port = Number(env.BOTYARD_PORT ?? 8787);
  const config: Config = {
    port,
    publicUrl: (env.BOTYARD_PUBLIC_URL ?? `http://localhost:${port}`).replace(/\/+$/, ""),
    secretKey: env.BOTYARD_SECRET_KEY || "",
    dataDir: env.BOTYARD_DATA_DIR ?? ".data",
    documents: env.BOTYARD_DOCUMENTS ?? "sqlite",
    objects: env.BOTYARD_OBJECTS ?? "fs",
    hostId: env.BOTYARD_HOST_ID ?? `host_${randomBytes(4).toString("hex")}`,
    env,
  };
  if (env.BOTYARD_API_TOKEN) config.apiToken = env.BOTYARD_API_TOKEN;
  return config;
}

export { createEventBus } from "./lib/events.ts";

/**
 * Whether live events must travel through the document store to reach other
 * server processes. SQLite and memory stores are single-node, so they use the
 * in-process bus unless BOTYARD_SHARED_EVENTS=1 (several processes on one
 * SQLite file); cloud stores always share, unless BOTYARD_SHARED_EVENTS=0.
 */
export function usesSharedEvents(config: Pick<Config, "documents" | "env">): boolean {
  const setting = config.env.BOTYARD_SHARED_EVENTS;
  if (setting === "1") return true;
  if (setting === "0") return false;
  return config.documents !== "sqlite" && config.documents !== "memory";
}

/** Shutdown phases, in the order they run. */
export const SHUTDOWN_PHASES: readonly ShutdownPhase[] = ["signal", "drain", "compute", "store"];

export interface ShutdownResult {
  /** False when any shutdown step threw. */
  ok: boolean;
  errors: { phase: ShutdownPhase; error: unknown }[];
}

/**
 * Largest request body under /api. The largest legitimate bodies are a chat
 * message (its parts at most 200 KB, inline attachments included) and a
 * profile picture (MAX_PICTURE_BYTES, 512 KiB); both fit with room to spare.
 */
export const API_BODY_LIMIT = 1024 * 1024;
/** A Library download link (public in core's PUBLIC_ROUTES). Its path is never logged with the token. */
const LIBRARY_DOWNLOAD = /^\/api\/library\/download\/[^/]+$/;
const loggedPath = (path: string) => (LIBRARY_DOWNLOAD.test(path) ? "/api/library/download/:token" : path);

const DEVELOPMENT_KEY = "botyard-development-secret-key-do-not-use-in-production";

/**
 * Stored secrets (provider keys, webhook secrets, install secrets) are
 * encrypted under BOTYARD_SECRET_KEY. Without one:
 * - `memory` starts on a built-in development key.
 * - `sqlite` reads or atomically creates `<dataDir>/secret-key` (unless `BOTYARD_AUTO_SECRET_KEY=0`).
 * - Cloud/external stores (`dynamodb`, `firestore`, `cosmos`) refuse to start.
 */
export function checkSecretKey(config: Config, log: AppContext["log"]): void {
  const secretEnv: Record<string, string | undefined> = { ...config.env, ...(config.secretKey ? { BOTYARD_SECRET_KEY: config.secretKey } : {}) };
  const hasKeyList = Boolean(secretEnv.BOTYARD_SECRET_KEYS?.trim());
  if (hasKeyList) {
    const parsed = parseSecretKeyring(secretEnv);
    if (parsed[0]!.secret === DEVELOPMENT_KEY && config.documents !== "memory") {
      throw new Error(
        "BOTYARD_SECRET_KEY is not set. The built-in development key cannot be the active key on persistent storage. " +
        "Generate one with `openssl rand -hex 32` (or `node -e \"console.log(require('crypto').randomBytes(32).toString('hex'))\"`), " +
        "store it with your other secrets and keep it stable.",
      );
    }
    if (!config.secretKey) config.secretKey = parsed[0]!.secret;
    return;
  }
  if (config.secretKey && config.secretKey !== DEVELOPMENT_KEY) return;
  if (config.documents === "sqlite" && !config.secretKey && config.env.BOTYARD_AUTO_SECRET_KEY !== "0") {
    const loaded = loadOrCreateSecretKey(config.dataDir);
    config.secretKey = loaded.key;
    log(
      "server",
      loaded.created
        ? `BOTYARD_SECRET_KEY is not set; generated and saved a secret key at ${loaded.path}. Back up this file: losing it makes stored secrets unreadable.`
        : `BOTYARD_SECRET_KEY is not set; using the saved secret key at ${loaded.path}. Back up this file: losing it makes stored secrets unreadable.`,
    );
    return;
  }
  if (config.documents !== "memory") {
    throw new Error(
      "BOTYARD_SECRET_KEY is not set. It encrypts provider keys and webhook secrets at rest, so the server will not start without it. " +
      "Generate one with `openssl rand -hex 32` (or `node -e \"console.log(require('crypto').randomBytes(32).toString('hex'))\"`), " +
      "store it with your other secrets and keep it stable: changing it makes stored secrets unreadable.",
    );
  }
  config.secretKey = DEVELOPMENT_KEY;
  log("server", "BOTYARD_SECRET_KEY is not set; using a built-in development key because the document store is in memory. Set it before storing real secrets.");
}

function parseTestViewer(header: string): Viewer {
  const raw = JSON.parse(header) as Partial<Viewer>;
  const role = Role.parse(raw.role ?? "member");
  const userId = raw.userId ?? "test-user";
  return { userId, role, name: raw.name ?? userId, email: raw.email ?? `${userId}@test.local`, via: raw.via ?? "session" };
}

export interface CreateAppOptions {
  config?: Partial<Config>;
  /** Supply stores directly (tests). Otherwise they are opened from the config. */
  docs?: DocumentStore;
  objects?: ObjectStore;
  now?: () => number;
  /** Which modules to set up. Default: all. */
  modules?: ServerModule[];
  silent?: boolean;
  /** Tests only: let a request act as any viewer by sending the `x-botyard-test-viewer` header (JSON `Viewer`). */
  testViewers?: boolean;
  /**
   * Tests only, and only with `testViewers`: the viewer of a request that carries
   * no credentials. `createTestApp` defaults it to SERVICE_VIEWER (unless the
   * test sets an API token) so module tests need not sign in; pass null to test
   * real sign-in rules.
   */
  testDefaultViewer?: Viewer | null;
  /** Overrides `usesSharedEvents(config)`. */
  sharedEvents?: boolean;
  /**
   * Shared events only: find the other server processes, write nothing while there are none, and wake
   * them directly after each write (see createSharedEventBus). Default true; `createTestApp` turns it off
   * so tests see every event in the store.
   */
  eventPresence?: boolean;
}

export interface BotyardApp {
  app: Hono;
  ctx: AppContext;
  /** Stops workers, computers and stores (see `shutdown`). */
  close(timeoutMs?: number): Promise<void>;
  /**
   * Stops workers, computers and stores, phase by phase, and reports what failed.
   * Never throws: a failed step is logged and the remaining steps still run.
   * Calling it (or `close`) again returns the same result.
   */
  shutdown(timeoutMs?: number): Promise<ShutdownResult>;
}

/**
 * Test helper: an app on in-memory stores with a fixed secret key and no logging.
 * Its events go through the store, as in a multi-process deployment, so two test
 * apps on one store see each other's events; a test that sets BOTYARD_SHARED_EVENTS
 * (or passes `sharedEvents`) chooses for itself.
 */
export function createTestApp(options: CreateAppOptions = {}): Promise<BotyardApp> {
  const env = options.config?.env ?? process.env;
  return createApp({
    sharedEvents: env.BOTYARD_SHARED_EVENTS === undefined ? true : undefined,
    eventPresence: false,
    docs: new MemoryDocumentStore(options.now ? { now: options.now } : {}),
    objects: new MemoryObjectStore(options.now ? { now: options.now } : {}),
    silent: true,
    testViewers: true,
    // A test that sets an API token wants it enforced.
    testDefaultViewer: options.config?.apiToken ? null : SERVICE_VIEWER,
    ...options,
    config: { documents: "memory", objects: "memory", secretKey: "test-secret-key-test-secret-key-0000", ...options.config },
  });
}

export async function createApp(options: CreateAppOptions = {}): Promise<BotyardApp> {
  const config: Config = { ...loadConfig(options.config?.env ?? process.env), ...options.config };
  type ShutdownStep = (remainingMs?: number) => Promise<void> | void;
  const shutdown: Record<ShutdownPhase, ShutdownStep[]> = { signal: [], drain: [], compute: [], store: [] };
  const onShutdown = (fn: ShutdownStep, phase: ShutdownPhase = "drain") => void shutdown[phase].push(fn);
  const shutdownController = new AbortController();
  let closing = false;
  const now = options.now ?? Date.now;
  let secretsRef: SecretKeyring | undefined;
  const log = createLogger({
    env: config.env,
    hostId: config.hostId,
    silent: options.silent,
    now,
    getActiveSecrets: () => [
      ...(secretsRef ? secretsRef.allRawKeys() : config.secretKey ? [config.secretKey] : []),
      ...(config.apiToken ? [config.apiToken] : []),
    ],
  });

  // Said, not enforced: an upgrade must not stop a server over a setting that was already being ignored.
  for (const problem of checkEnv(config.env)) log.warn("settings", problem.message, { setting: problem.name });
  checkSecretKey(config, log);
  const telemetry = createTelemetry({ env: config.env, log });
  const secretEnv = { ...config.env, ...(config.secretKey ? { BOTYARD_SECRET_KEY: config.secretKey } : {}) };
  const secrets = createSecretsFromEnv(secretEnv, config.secretKey || undefined, {
    onDecrypt: (info) => {
      telemetry.metrics.secretsDecrypt.inc({
        key_id: info.keyId,
        format: info.format,
        needs_rotation: String(info.needsRotation),
      });
    },
  });
  secretsRef = secrets;

  let rawDocs = options.docs;
  let rawObjects = options.objects;
  let storagePlugins: Record<string, StoragePlugin> = {};
  if (!rawDocs || !rawObjects) {
    const opened = await openStorage(config);
    rawDocs ??= opened.docs;
    rawObjects ??= opened.objects;
    storagePlugins = opened.plugins;
  }
  const docs = instrumentDocumentStore(rawDocs, telemetry);
  const objects = instrumentObjectStore(rawObjects, telemetry);
  // Steps run in reverse order within a phase: telemetry flushes and the event bus stops before stores close.
  onShutdown(async () => {
    await rawDocs!.close();
    await rawObjects!.close();
  }, "store");
  let events: AppContext["events"];
  let sharedBus: SharedEventBus | undefined;
  if (options.sharedEvents ?? usesSharedEvents(config)) {
    const url = (options.eventPresence ?? true) ? peerUrl(config.env, config.port) : undefined;
    const shared = createSharedEventBus({
      docs,
      hostId: config.hostId,
      now,
      log,
      ...((options.eventPresence ?? true) ? { presence: { ...(url ? { url } : {}), sendWake: wakeSender(secrets, now) } } : {}),
    });
    onShutdown(() => shared.stop(), "store");
    shared.start();
    events = shared;
    sharedBus = shared;
  } else {
    events = createEventBus();
  }
  onShutdown(() => telemetry.shutdown(), "store");
  const audit = createAuditLog({ docs, now, logger: log });

  const ctx: AppContext = {
    config,
    docs,
    objects,
    storagePlugins,
    now,
    events,
    secrets,
    telemetry,
    audit,
    services: {},
    userDeletedHooks: [],
    modules: [],
    shutdownSignal: shutdownController.signal,
    isClosing: () => closing,
    onShutdown,
    logger: log,
    log,
  };

  const app = new Hono();
  const auth = loadAuthSettings(config);
  app.use("*", observabilityMiddleware({ logger: log, telemetry, pathSanitizer: loggedPath, logRequests: !options.silent }));
  app.use("*", securityHeaders());
  // Signed by the other server process, not by a user, so it is answered before sign-in.
  const bus = sharedBus;
  if (bus) app.post(WAKE_PATH, wakeBodyLimit, (c) => handleWake(c, bus, secrets, now));
  app.use("/api/*", corsMiddleware(auth));
  // JSON answers only; event streams and downloads pass untouched (see compressJsonResponses).
  app.use("/api/*", compressJsonResponses());
  // Before sign-in, so nobody can make the server read a large body. Webhook ingest (/hooks) has its own limit.
  // So does a Library upload, which streams its body to the object store only once the caller is signed in.
  const apiBodyLimit = bodyLimit({
    maxSize: API_BODY_LIMIT,
    onError: () => {
      throw new HttpError(413, "body_too_large", `The request is too large. The server accepts at most ${API_BODY_LIMIT / 1024 / 1024} MiB.`);
    },
  });
  app.use("/api/*", (c, next) => (c.req.method === "POST" && c.req.path === LIBRARY_UPLOAD_PATH ? next() : apiBodyLimit(c, next)));
  const staticWeb = checkStaticWebDir(config.env.BOTYARD_WEB_DIR);
  if (staticWeb.dir) {
    app.use("*", createStaticWebMiddleware(staticWeb.dir));
    log("server", `Serving web client from ${staticWeb.dir}`);
  } else {
    // Without this, a browser opening the server sees only the auth guard's 401.
    app.use("*", createWebHelpMiddleware(staticWeb.problem));
    if (staticWeb.problem) log("server", `${describeStaticWebDirProblem(staticWeb.problem)} Static web serving is disabled.`);
    log("server", webHelpLogLine(config.publicUrl));
  }
  app.use("*", async (c, next) => {
    if (c.req.method === "OPTIONS") return next();
    const path = c.req.path;
    const unsafe = isUnsafeMethod(c.req.method);
    const resolved = await resolveCaller(c);
    if (resolved.viewer) {
      setViewer(c, resolved.viewer);
      updateLogContext({ userId: resolved.viewer.userId, role: resolved.viewer.role, via: resolved.via });
    }
    if (resolved.session) setSessionId(c, resolved.session.sessionId);
    if (resolved.staleCookie) c.header("Set-Cookie", clearCookie(auth.cookieName, auth), { append: true });

    if (isPublicRoute(path)) {
      if (path.startsWith("/api/") && unsafe && !knownOriginOrNone(c, auth)) {
        const refused = forbiddenOrigin(c, config.publicUrl);
        throw new HttpError(403, "forbidden_origin", refused.message, refused.details);
      }
      return next();
    }
    if (!resolved.viewer) {
      throw new HttpError(401, "unauthorized", resolved.rejected ? "Your session has ended. Sign in again." : "Sign in to continue.");
    }
    if (isAdminRoute(c.req.method, path) && resolved.viewer.role !== "admin") {
      await audit.record({
        action: "auth.admin_denied",
        outcome: "denied",
        target: { type: "route" },
        detail: { reason: "forbidden", method: c.req.method },
      });
      throw new HttpError(403, "forbidden", "Only an admin can do this.");
    }
    // The cookie is sent by the browser on its own, so a state-changing request must prove it came from our pages.
    if (resolved.via === "cookie" && unsafe && !sameOriginRequest(c, auth)) {
      throw new HttpError(403, "csrf_failed", "This request did not come from a Botyard page. Reload the page and try again.");
    }
    if (resolved.via === "cookie" && resolved.session?.renewedUntil) {
      c.header("Set-Cookie", sessionCookie(auth, cookieValue(c, auth.cookieName)!, resolved.session.renewedUntil - now()), { append: true });
    }
    await next();
  });

  type Caller = {
    viewer?: Viewer;
    via?: "bearer" | "cookie" | "service" | "test";
    session?: AuthenticatedSession;
    /** Credentials were sent but are not (or no longer) valid. */
    rejected?: boolean;
    staleCookie?: boolean;
  };
  /** Resolves who is calling. A bearer header, when present, is the only credential looked at. Tokens in the query string are never read. */
  async function resolveCaller(c: Context): Promise<Caller> {
    if (options.testViewers) {
      const header = c.req.header(TEST_VIEWER_HEADER);
      if (header) return { viewer: parseTestViewer(header), via: "test" };
    }
    const authorization = c.req.header("authorization");
    if (authorization !== undefined) {
      const match = /^Bearer\s+(\S+)$/i.exec(authorization.trim());
      if (!match) return { rejected: true };
      const token = match[1]!;
      if (config.apiToken && secretEquals(token, config.apiToken)) return { viewer: SERVICE_VIEWER, via: "service" };
      const session = await ctx.services.auth?.authenticate(token);
      return session ? { viewer: session.viewer, via: "bearer", session } : { rejected: true };
    }
    const cookie = cookieValue(c, auth.cookieName);
    if (cookie) {
      const session = await ctx.services.auth?.authenticate(cookie);
      return session ? { viewer: session.viewer, via: "cookie", session } : { rejected: true, staleCookie: true };
    }
    if (options.testViewers && options.testDefaultViewer) return { viewer: options.testDefaultViewer, via: "test" };
    return {};
  }

  app.onError((error, c) => {
    const { status, body } = errorResponse(error);
    const retryAfter = (error as { retryAfter?: unknown }).retryAfter;
    if (status === 429 && typeof retryAfter === "number") c.header("Retry-After", String(retryAfter));
    if (status >= 500) log("server", `${c.req.method} ${loggedPath(c.req.path)} failed`, { error: error instanceof Error ? (error.stack ?? error.message) : String(error) });
    return c.json(body, status as 400);
  });
  app.notFound((c) => c.json({ error: { code: "not_found", message: `No route for ${c.req.method} ${c.req.path}` } }, 404));

  for (const module of options.modules ?? MODULES) {
    await module.setup(app, ctx);
    ctx.modules.push(module.name);
  }

  let result: Promise<ShutdownResult> | undefined;
  async function runShutdown(timeoutMs?: number): Promise<ShutdownResult> {
    const deadlineAt = typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Date.now() + timeoutMs
      : undefined;
    const errors: ShutdownResult["errors"] = [];
    for (const phase of SHUTDOWN_PHASES) {
      // Read the list as each step finishes: a step may register a later one in its own phase.
      const steps = shutdown[phase];
      while (steps.length) {
        const step = steps.pop()!;
        const remainingMs = deadlineAt !== undefined ? Math.max(1000, deadlineAt - Date.now()) : undefined;
        try {
          await step(remainingMs);
        } catch (error) {
          errors.push({ phase, error });
          log("server", `A shutdown step failed in the ${phase} phase.`, { error: error instanceof Error ? (error.stack ?? error.message) : String(error) });
        }
      }
    }
    return { ok: errors.length === 0, errors };
  }
  // Zero-arg runtime signatures (reading `arguments[0]`) keep `afterAll(close)` compatible with
  // Vitest v5's fixture parser, which rejects any hook function declaring a non-destructured 1st param.
  const shutdownOnce = (function shutdown(): Promise<ShutdownResult> {
    const timeoutMs = arguments[0] as number | undefined;
    if (!result) {
      closing = true;
      shutdownController.abort();
      result = runShutdown(timeoutMs);
    }
    return result;
  }) as BotyardApp["shutdown"];
  const close = (async function close(): Promise<void> {
    await shutdownOnce(arguments[0] as number | undefined);
  }) as BotyardApp["close"];
  return {
    app,
    ctx,
    close,
    shutdown: shutdownOnce,
  };
}
