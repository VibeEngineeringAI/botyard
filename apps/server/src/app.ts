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
import { HttpError, type AppContext, type AuthenticatedSession, type Config, type ServerModule } from "./context.ts";
import { createSharedEventBus } from "./lib/events.ts";
import { SERVICE_VIEWER, setSessionId, setViewer, TEST_VIEWER_HEADER } from "./lib/auth.ts";
import { clearCookie, cookieValue, sessionCookie } from "./lib/cookies.ts";
import { errorResponse } from "./lib/http.ts";
import { corsMiddleware, isUnsafeMethod, knownOriginOrNone, loadAuthSettings, sameOriginRequest, secretEquals, securityHeaders } from "./lib/security.ts";
import { createSecrets } from "./lib/secrets.ts";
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

/** Setup order. Modules must not rely on it: services are read lazily with `need()`. */
export const MODULES: ServerModule[] = [settings, queue, auth, models, bots, coordinator, marketplace, chat, compaction, routines, webhooks];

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
 * Largest request body under /api. The largest legitimate bodies are a chat
 * message (its parts at most 200 KB, inline attachments included) and a
 * profile picture (MAX_PICTURE_BYTES, 512 KiB); both fit with room to spare.
 */
export const API_BODY_LIMIT = 1024 * 1024;

const DEVELOPMENT_KEY = "botyard-development-secret-key-do-not-use-in-production";

/**
 * Stored secrets (provider keys, webhook secrets, install secrets) are
 * encrypted under BOTYARD_SECRET_KEY. Without one, only the in-memory store
 * may start, on a built-in key; anything that persists refuses to, because
 * the built-in key is public.
 */
export function checkSecretKey(config: Config, log: AppContext["log"]): void {
  if (config.secretKey && config.secretKey !== DEVELOPMENT_KEY) return;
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
}

export interface BotyardApp {
  app: Hono;
  ctx: AppContext;
  /** Stops workers, computers and stores. */
  close(): Promise<void>;
}

/** Test helper: an app on in-memory stores with a fixed secret key and no logging. */
export function createTestApp(options: CreateAppOptions = {}): Promise<BotyardApp> {
  return createApp({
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
  const shutdown: (() => Promise<void> | void)[] = [];
  const log: AppContext["log"] = (scope, message, extra) => {
    if (options.silent) return;
    console.log(`[${scope}] ${message}${extra ? ` ${JSON.stringify(extra)}` : ""}`);
  };

  checkSecretKey(config, log);

  let docs = options.docs;
  let objects = options.objects;
  let storagePlugins: Record<string, StoragePlugin> = {};
  if (!docs || !objects) {
    const opened = await openStorage(config);
    docs ??= opened.docs;
    objects ??= opened.objects;
    storagePlugins = opened.plugins;
  }
  shutdown.push(async () => {
    await docs.close();
    await objects.close();
  });
  const now = options.now ?? Date.now;
  // Shuts down before the stores (shutdown runs in reverse), so pending event writes land.
  const events = createSharedEventBus({ docs, hostId: config.hostId, now, log });
  shutdown.push(() => events.stop());
  events.start();

  const ctx: AppContext = {
    config,
    docs,
    objects,
    storagePlugins,
    now,
    events,
    secrets: createSecrets(config.secretKey),
    services: {},
    userDeletedHooks: [],
    modules: [],
    onShutdown: (fn) => void shutdown.push(fn),
    log,
  };

  const app = new Hono();
  const auth = loadAuthSettings(config);
  app.use("*", securityHeaders());
  app.use("/api/*", corsMiddleware(auth));
  // Before sign-in, so nobody can make the server read a large body. Webhook ingest (/hooks) has its own limit.
  app.use("/api/*", bodyLimit({
    maxSize: API_BODY_LIMIT,
    onError: () => {
      throw new HttpError(413, "body_too_large", `The request is too large. The server accepts at most ${API_BODY_LIMIT / 1024 / 1024} MiB.`);
    },
  }));
  app.use("*", async (c, next) => {
    if (c.req.method === "OPTIONS") return next();
    const path = c.req.path;
    const unsafe = isUnsafeMethod(c.req.method);
    const resolved = await resolveCaller(c);
    if (resolved.viewer) setViewer(c, resolved.viewer);
    if (resolved.session) setSessionId(c, resolved.session.sessionId);
    if (resolved.staleCookie) c.header("Set-Cookie", clearCookie(auth.cookieName, auth), { append: true });

    if (isPublicRoute(path)) {
      if (path.startsWith("/api/") && unsafe && !knownOriginOrNone(c, auth)) {
        throw new HttpError(403, "forbidden_origin", "Requests from this website are not accepted.");
      }
      return next();
    }
    if (!resolved.viewer) {
      throw new HttpError(401, "unauthorized", resolved.rejected ? "Your session has ended. Sign in again." : "Sign in to continue.");
    }
    if (isAdminRoute(c.req.method, path) && resolved.viewer.role !== "admin") {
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
    if (status >= 500) log("server", `${c.req.method} ${c.req.path} failed`, { error: error instanceof Error ? (error.stack ?? error.message) : String(error) });
    return c.json(body, status as 400);
  });
  app.notFound((c) => c.json({ error: { code: "not_found", message: `No route for ${c.req.method} ${c.req.path}` } }, 404));

  for (const module of options.modules ?? MODULES) {
    await module.setup(app, ctx);
    ctx.modules.push(module.name);
  }

  let closed = false;
  return {
    app,
    ctx,
    async close() {
      if (closed) return;
      closed = true;
      for (const fn of shutdown.reverse()) {
        try {
          await fn();
        } catch (error) {
          log("server", "shutdown step failed", { error: String(error) });
        }
      }
    },
  };
}
