import { randomBytes } from "node:crypto";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { MemoryDocumentStore, MemoryObjectStore, type DocumentStore, type ObjectStore, type StoragePlugin, type Viewer } from "@botyard/core";
import { HttpError, type AppContext, type Config, type ServerModule } from "./context.ts";
import { createSharedEventBus } from "./lib/events.ts";
import { SERVICE_VIEWER, setViewer, TEST_VIEWER_HEADER } from "./lib/auth.ts";
import { errorResponse } from "./lib/http.ts";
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

  if (!config.secretKey) {
    config.secretKey = "botyard-development-secret-key-do-not-use-in-production";
    log("server", "BOTYARD_SECRET_KEY is not set; using a built-in development key. Set it before storing real secrets.");
  }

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
    modules: [],
    onShutdown: (fn) => void shutdown.push(fn),
    log,
  };

  const app = new Hono();
  app.use("/api/*", cors({ origin: (origin) => origin || "*", allowHeaders: ["authorization", "content-type"], exposeHeaders: ["x-vercel-ai-ui-message-stream"] }));
  // Skeleton auth: the server token (when set) is required, and every caller is the service admin.
  // The auth module replaces this with sessions, roles and the route rules in @botyard/core (management.ts).
  app.use("/api/*", async (c, next) => {
    if (c.req.method === "OPTIONS") return next();
    if (options.testViewers) {
      const header = c.req.header(TEST_VIEWER_HEADER);
      if (header) {
        setViewer(c, JSON.parse(header) as Viewer);
        return next();
      }
    }
    if (config.apiToken) {
      const header = c.req.header("authorization") ?? "";
      const token = header.startsWith("Bearer ") ? header.slice(7) : c.req.query("token");
      if (token !== config.apiToken) throw new HttpError(401, "unauthorized", "Missing or wrong API token");
    }
    setViewer(c, SERVICE_VIEWER);
    await next();
  });
  app.onError((error, c) => {
    const { status, body } = errorResponse(error);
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
