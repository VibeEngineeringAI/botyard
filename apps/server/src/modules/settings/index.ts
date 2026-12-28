import { streamSSE } from "hono/streaming";
import { z } from "zod";
import {
  ADMIN_EVENT_TYPES,
  keys,
  mayManage,
  type Conversation,
  type Health,
  type SettingsView,
  type SetupReport,
  type StorageDriverView,
  type StorageTestResult,
  type StoragePlugin,
  type Viewer,
  type WorkspaceEvent,
  type WorkspaceFeatures,
} from "@botyard/core";
import { HttpError, type AppContext, type ServerModule } from "../../context.ts";
import { isParticipant, optionalViewer, requireAdmin, sessionIdOf, viewerOf } from "../../lib/auth.ts";
import { readJson } from "../../lib/http.ts";
import { inspectEncryptedSecrets, rotateEncryptedSecrets } from "../../lib/secret-rotation.ts";
import { runSetupChecks } from "../../setup/checks.ts";
import { DRIVERS, loadDriverEnv, type DriverInfo } from "../../storage.ts";
import { forMemberComputerEvent } from "../coordinator/records.ts";

const RotateSecretsInput = z.object({
  dryRun: z.boolean().optional(),
  bindAad: z.boolean().optional(),
});

const VERSION = "0.0.1";

async function timed(run: () => Promise<void>): Promise<{ ok: boolean; message: string; latencyMs: number }> {
  const started = performance.now();
  try {
    await run();
    return { ok: true, message: "Reachable and writable", latencyMs: Math.round(performance.now() - started) };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error), latencyMs: Math.round(performance.now() - started) };
  }
}

/** Events about one conversation: delivered only to people who take part in it. */
const CONVERSATION_EVENTS = new Set<WorkspaceEvent["type"]>(["message.created", "message.updated", "conversation.changed", "bot.working", "checkpoint.created", "screen.changed"]);
const READY_PROBE_CACHE_MS = 1_000;
const ACCESS_CACHE_MS = 5_000;
const ACCESS_CACHE_SCOPES = 5_000;

export interface SettingsOptions {
  /** How often a session with open event streams is re-checked (once for all its streams in this process). */
  sessionCheckMs?: number;
  pingMs?: number;
  /** A stream whose reader has fallen this many events behind is closed (the client reconnects and refetches). */
  maxPendingEvents?: number;
  /** Open event streams per session in one server process; opening one more closes the oldest. */
  maxStreamsPerSession?: number;
  /** Open event streams in one server process, all callers together. Default: BOTYARD_MAX_SSE_STREAMS, else 256. */
  maxStreams?: number;
  /** How long the readiness probe waits for the document store. */
  readyTimeoutMs?: number;
}

/**
 * Who may see what, shared by every event stream in this process, so one event
 * fanned out to many streams reads the store once rather than once per stream.
 * Entries are grouped by the thing they are about (`conv:<id>`, `doc:<sk>`) and
 * hold the promise of the check, so streams checking the same event at the same
 * time share one read. `invalidate` drops a whole group; a check still running
 * then answers only the callers that already waited on it.
 */
export interface AccessCache {
  get<T>(scope: string, key: string, load: () => Promise<T>): Promise<T>;
  invalidate(scope: string): void;
}

function createAccessCache(now: () => number): AccessCache {
  const scopes = new Map<string, Map<string, { at: number; value: Promise<unknown> }>>();
  return {
    get<T>(scope: string, key: string, load: () => Promise<T>): Promise<T> {
      let entries = scopes.get(scope);
      const hit = entries?.get(key);
      if (hit && now() - hit.at < ACCESS_CACHE_MS) return hit.value as Promise<T>;
      if (!entries) {
        if (scopes.size >= ACCESS_CACHE_SCOPES) scopes.clear();
        scopes.set(scope, (entries = new Map()));
      }
      const entry = { at: now(), value: load() as Promise<unknown> };
      entries.set(key, entry);
      // A failed check is not remembered: the next event tries again.
      entry.value.catch(() => {
        if (scopes.get(scope)?.get(key) === entry) scopes.get(scope)!.delete(key);
      });
      return entry.value as Promise<T>;
    },
    invalidate(scope) {
      scopes.delete(scope);
    },
  };
}

const accessCaches = new WeakMap<AppContext, AccessCache>();

/**
 * The process's access cache. It forgets a conversation on `conversation.changed`
 * (how a change of members or a deletion is announced, unless the event only
 * announces a stored message) and a routine on `routine.changed`. Its listener is
 * subscribed before any stream's, so a stream checking that event reads afresh.
 */
export function accessCacheFor(ctx: AppContext): AccessCache {
  let cache = accessCaches.get(ctx);
  if (cache) return cache;
  const created = createAccessCache(ctx.now);
  cache = created;
  accessCaches.set(ctx, created);
  const unsubscribe = ctx.events.subscribe((event) => {
    if (event.type === "conversation.changed" && !event.messageOnly) created.invalidate(`conv:${event.conversationId}`);
    else if (event.type === "webhook.changed") created.invalidate(`doc:${keys.hook(event.endpointId)}`);
    else if (event.type === "routine.changed") created.invalidate(`doc:${keys.routine(event.routineId)}`);
  });
  ctx.onShutdown(() => void unsubscribe(), "signal");
  return created;
}

/**
 * Decides which live events a viewer receives. Members never get admin-only
 * events; nobody but the service token gets another person's conversation
 * events. Answers are cached briefly in the process's access cache.
 */
export function eventFilter(ctx: AppContext, viewer: Viewer): (event: WorkspaceEvent) => Promise<boolean> {
  if (viewer.via === "service") return async () => true;
  const cache = accessCacheFor(ctx);
  const viewerKey = `${viewer.via}:${viewer.role}:${viewer.userId}`;
  const safely = async (check: () => Promise<boolean>): Promise<boolean> => {
    try {
      return await check();
    } catch (error) {
      ctx.log("events", "Could not check who may see an event; it was dropped.", { error: String(error) });
      return false;
    }
  };
  /** Routines and webhooks belong to their creator: only they and admins hear about them. The record is read once for every viewer. */
  const ownedBy = async (sk: string): Promise<boolean> => {
    if (viewer.role === "admin") return true;
    const doc = await cache.get(`doc:${sk}`, "", () => ctx.docs.get<{ createdBy?: string }>(keys.workspace, sk));
    return Boolean(doc && mayManage(viewer, doc.data.createdBy));
  };
  /**
   * The chat module owns the read rule (owners, members, runs, bot-to-bot chats). Its reader reads the
   * conversation once for every viewer; a service without one is asked once per viewer. Without the
   * chat module, fall back to plain participation, the record read once for every viewer.
   */
  const conversationVisible = async (conversationId: string): Promise<boolean> => {
    const scope = `conv:${conversationId}`;
    const access = ctx.services.conversationAccess;
    if (access?.readerFor) {
      const reader = await cache.get(scope, "reader", () => access.readerFor!(conversationId));
      return reader(viewer);
    }
    if (access) return cache.get(scope, viewerKey, () => access.visibleTo(viewer, conversationId));
    const doc = await cache.get(scope, "record", () => ctx.docs.get<Conversation>(keys.workspace, keys.conversation(conversationId)));
    return Boolean(doc && isParticipant(doc.data, viewer));
  };
  return async (event) => {
    if (viewer.role !== "admin" && ADMIN_EVENT_TYPES.includes(event.type)) return false;
    if (event.type === "routine.changed" || event.type === "routine.run") return safely(() => ownedBy(keys.routine(event.routineId)));
    if (event.type === "webhook.changed" || event.type === "webhook.delivery") return safely(() => ownedBy(keys.hook(event.endpointId)));
    if (event.type === "inbox.read") return event.userId === viewer.userId;
    // Pending approval updates are strictly scoped to the authorized userIds AND live conversation visibility.
    if (event.type === "approval.changed") {
      if (!event.userIds.includes(viewer.userId)) return false;
      return safely(() => conversationVisible(event.conversationId));
    }
    // A Library is private to its owner, admins included.
    if (event.type === "library.changed") return event.ownerId === viewer.userId;
    // User memory is strictly private to its owner (never delivered to other users or admins); bot & workspace memory are shared.
    if (event.type === "memory.changed") return event.scope === "user" ? event.ownerId === viewer.userId : true;
    if (!CONVERSATION_EVENTS.has(event.type)) return true;
    const conversationId = (event as { conversationId: string }).conversationId;
    return safely(() => conversationVisible(conversationId));
  };
}

/** Shapes an event for its viewer: members get computer events without ids that may belong to others, and approval events never expose peer reader ids. */
function forViewer(viewer: Viewer, event: WorkspaceEvent): WorkspaceEvent {
  if (event.type === "approval.changed") {
    return { ...event, userIds: [viewer.userId] };
  }
  if (viewer.role === "admin" || event.type !== "computer.event") return event;
  return { ...event, event: forMemberComputerEvent(event.event) };
}

/** Which `forViewer` variant a viewer gets: viewers with the same shape get the same text. Keep in step with `forViewer`. */
function shapeFor(viewer: Viewer, event: WorkspaceEvent): string {
  if (event.type === "approval.changed") return `user:${viewer.userId}`;
  return viewer.role === "admin" || event.type !== "computer.event" ? "" : "member";
}

/**
 * Events as sent, once per shape, shared by every stream in the process. The bus hands the same
 * event object to every listener, so it keys the cache and drops the text once the event is gone.
 */
const serialized = new WeakMap<WorkspaceEvent, Map<string, string>>();

function serializeFor(viewer: Viewer, event: WorkspaceEvent): string {
  let shapes = serialized.get(event);
  if (!shapes) serialized.set(event, (shapes = new Map()));
  const shape = shapeFor(viewer, event);
  let text = shapes.get(shape);
  if (text === undefined) shapes.set(shape, (text = JSON.stringify(forViewer(viewer, event))));
  return text;
}

/** A positive whole number from the environment, or the fallback when unset. */
function positiveInt(env: Record<string, string | undefined>, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} must be a positive whole number, not "${raw}".`);
  return value;
}

type CoordinatorHealth = { ok: boolean; fenced?: boolean; closing?: boolean; reason?: string };

export function createSettingsModule(options: SettingsOptions = {}): ServerModule {
  const sessionCheckMs = options.sessionCheckMs ?? 10_000;
  const pingMs = options.pingMs ?? 20_000;
  const maxPending = options.maxPendingEvents ?? 100;
  const maxStreams = options.maxStreamsPerSession ?? 8;
  const readyTimeoutMs = options.readyTimeoutMs ?? 2_000;
  return {
  name: "settings",
  setup(app, ctx) {
    const maxTotalStreams = options.maxStreams ?? positiveInt(ctx.config.env, "BOTYARD_MAX_SSE_STREAMS", 256);
    /** Open event streams by session, oldest first: each entry closes its stream. */
    const streams = new Map<string, Set<() => void>>();
    /**
     * Sessions with open streams in this process, each checked once per sessionCheckMs for all its
     * streams together, so a session in many tabs costs one store read per interval. A session ended
     * in this process is announced by `onSessionEnded` at once; this check notices one ended in
     * another process (or expired) within sessionCheckMs plus one read.
     */
    const sessionChecks = new Map<string, { streams: Set<(outcome: "signed-out" | "unknown") => void>; timer: ReturnType<typeof setInterval> }>();
    const checkSession = (sessionId: string, ended: (outcome: "signed-out" | "unknown") => void): (() => void) => {
      let watch = sessionChecks.get(sessionId);
      if (!watch) {
        let checking = false;
        const created = {
          streams: new Set<(outcome: "signed-out" | "unknown") => void>(),
          timer: setInterval(() => {
            // One check at a time: a slow store does not pile up reads.
            if (checking) return;
            checking = true;
            void Promise.resolve()
              .then(() => ctx.services.auth?.isSessionActive(sessionId))
              .then(
                (active) => {
                  if (!active) for (const end of [...created.streams]) end("signed-out");
                },
                (error: unknown) => {
                  // Not a sign-out: the session may well be valid. Ending the streams makes the clients reconnect, which checks it again.
                  ctx.log("events", "Could not check whether a session is still active; its live events streams were closed.", { error: String(error) });
                  for (const end of [...created.streams]) end("unknown");
                },
              )
              .finally(() => {
                checking = false;
              });
          }, sessionCheckMs),
        };
        // Open streams must not keep the process alive on their own.
        created.timer.unref?.();
        sessionChecks.set(sessionId, (watch = created));
      }
      const current = watch;
      current.streams.add(ended);
      return () => {
        current.streams.delete(ended);
        if (current.streams.size) return;
        clearInterval(current.timer);
        if (sessionChecks.get(sessionId) === current) sessionChecks.delete(sessionId);
      };
    };
    /** Every open event stream in this process: `drop` ends it, `done` settles once it has cleaned up. */
    const live = new Set<{ drop: () => void; done: Promise<void> }>();
    // Subscribe the cache's invalidation before any stream subscribes.
    accessCacheFor(ctx);
    // First thing on shutdown: end every stream so clients reconnect to a process that is staying up.
    ctx.onShutdown(async () => {
      const open = [...live];
      for (const stream of open) stream.drop();
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.allSettled(open.map((stream) => stream.done)),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 2_000);
          timer.unref?.();
        }),
      ]);
      clearTimeout(timer);
    }, "signal");

    const coordinatorHealth = (): CoordinatorHealth | undefined => {
      try {
        return ctx.services.coordinator?.health?.();
      } catch (error) {
        ctx.log("server", "The computer coordinator could not report its health.", { error: String(error) });
        return { ok: false, reason: "The computer coordinator could not report its health." };
      }
    };
    /** Why this process should be restarted: only a permanently fenced coordinator. */
    const deadReason = (health: CoordinatorHealth | undefined) =>
      health?.fenced ? (health.reason ?? "This server lost its computer host lease and must restart.") : undefined;
    /** Why this process should not get new traffic, without touching the store. */
    const unreadyReason = (health: CoordinatorHealth | undefined) => {
      if (ctx.isClosing()) return "The server is shutting down.";
      if (health && !health.ok) return health.reason ?? "The computer coordinator is not healthy.";
      return undefined;
    };

    // At most one store ping is ever out: concurrent probes share it, and a probe that gives up after
    // readyTimeoutMs leaves it running rather than starting another against a store that is already stalled.
    // Only the ping itself settling clears it.
    let inflightPing: Promise<void> | undefined;
    const unavailable = "The document store is not reachable.";
    let storeDown = false;
    let checkedAt: number | undefined;
    const storeProblem = async (): Promise<string | undefined> => {
      // Public probes share completed failures as well as successes, including under writer contention.
      const now = ctx.now();
      if (checkedAt !== undefined && now >= checkedAt && now - checkedAt < READY_PROBE_CACHE_MS) {
        return storeDown ? unavailable : undefined;
      }
      const ping = (inflightPing ??= Promise.resolve()
        .then(() => ctx.docs.ping())
        .finally(() => {
          inflightPing = undefined;
        }));
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          ping,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`no answer within ${readyTimeoutMs} ms`)), readyTimeoutMs);
            timer.unref?.();
          }),
        ]);
        if (storeDown) ctx.log("server", "The document store answers again.");
        storeDown = false;
        return undefined;
      } catch (error) {
        // The probe is public: the details go to the log, not the answer.
        if (!storeDown) ctx.log("server", "The document store did not answer the readiness check.", { error: error instanceof Error ? error.message : String(error) });
        storeDown = true;
        return unavailable;
      } finally {
        checkedAt = ctx.now();
        clearTimeout(timer);
      }
    };

    // Liveness: is this process worth keeping? Cheap, never touches the store.
    app.get("/api/health/live", (c) => {
      const reason = deadReason(coordinatorHealth());
      if (reason) return c.json({ ok: false, version: VERSION, reason } satisfies Health, 503);
      return c.json({ ok: true, version: VERSION } satisfies Health);
    });

    // Readiness: should this process get new requests?
    app.get("/api/health/ready", async (c) => {
      const health = coordinatorHealth();
      const reason = deadReason(health) ?? unreadyReason(health) ?? (await storeProblem());
      if (reason) return c.json({ ok: false, ready: false, version: VERSION, reason } satisfies Health, 503);
      return c.json({ ok: true, ready: true, version: VERSION } satisfies Health);
    });

    // Public, so it answers load balancers; only admins learn how the server is built.
    // It fails only when the process is shutting down or fenced; /api/health/ready also checks the store.
    app.get("/api/health", (c) => {
      const coordinator = coordinatorHealth();
      const dead = deadReason(coordinator);
      const failure = dead ?? (ctx.isClosing() ? "The server is shutting down." : undefined);
      const status = failure ? 503 : 200;
      if (optionalViewer(c)?.role !== "admin") {
        const terse: Health = failure ? { ok: false, version: VERSION, reason: failure } : { ok: true, version: VERSION };
        return c.json(terse, status);
      }
      const reason = failure ?? unreadyReason(coordinator);
      const health: Health = {
        ok: !failure,
        version: VERSION,
        ready: !reason,
        ...(reason ? { reason } : {}),
        storage: { documents: ctx.config.documents, objects: ctx.config.objects },
        modules: ctx.modules,
      };
      return c.json(health, status);
    });

    // Signed-in feature flags (no secrets or admin routing details).
    app.get("/api/features", (c) => {
      const features: WorkspaceFeatures = {
        autoRewriteInstructions: ctx.config.env.BOTYARD_REVIEW_REWRITE_INSTRUCTIONS === "1",
        memory: Boolean(ctx.services.memory),
      };
      return c.json(features);
    });

    app.get("/api/settings", async (c) => {
      const drivers: StorageDriverView[] = [];
      for (const kind of ["documents", "objects"] as const) {
        for (const [driver, info] of Object.entries(DRIVERS[kind]) as [string, DriverInfo][]) {
          let env: StoragePlugin["env"] | undefined;
          // The active drivers' packages are already loaded; the others are read without their SDKs.
          if (info.package) env = ctx.storagePlugins[info.package]?.env ?? (await loadDriverEnv(info.package));
          drivers.push({
            driver,
            label: info.label,
            cloud: info.cloud,
            kind,
            active: ctx.config[kind] === driver,
            env: (env?.[driver] ?? []).map((entry) => ({ ...entry, set: Boolean(ctx.config.env[entry.name]) })),
          });
        }
      }
      const view: SettingsView = {
        version: VERSION,
        publicUrl: ctx.config.publicUrl,
        auth: { tokenRequired: Boolean(ctx.config.apiToken) },
        storage: { documents: ctx.config.documents, objects: ctx.config.objects, drivers },
      };
      return c.json(view);
    });

    app.get("/api/settings/setup", async (c) => {
      requireAdmin(c);
      const report: SetupReport = { checks: await runSetupChecks({ config: ctx.config, stores: ctx, now: ctx.now }) };
      return c.json(report);
    });

    app.post("/api/settings/storage/test", async (c) => {
      const result: StorageTestResult = {
        documents: await timed(() => ctx.docs.ping()),
        objects: await timed(() => ctx.objects.ping()),
      };
      return c.json(result);
    });

    app.get("/api/settings/secrets/status", async (c) => {
      requireAdmin(c);
      const status = await inspectEncryptedSecrets(ctx.docs, ctx.secrets);
      return c.json(status);
    });

    app.post("/api/settings/secrets/rotate", async (c) => {
      requireAdmin(c);
      const input = await readJson(c, RotateSecretsInput);
      const dryRun = input.dryRun ?? false;
      const bindAad = input.bindAad ?? false;
      const report = await rotateEncryptedSecrets(ctx.docs, ctx.secrets, { dryRun, bindAad });
      await ctx.audit.record({
        action: "secrets.rotate",
        outcome: report.failedRecords.length ? "failed" : "ok",
        target: { type: "secrets" },
        detail: {
          dryRun,
          bindAad,
          rotatedRecords: report.rotatedRecords,
          rotatedFields: report.rotatedFields,
          failedRecords: report.failedRecords.length,
        },
      });
      return c.json(report);
    });

    app.get("/api/metrics", (c) => {
      requireAdmin(c);
      return c.text(ctx.telemetry.renderPrometheusMetrics(), 200, {
        "Content-Type": "text/plain; version=0.0.4; charset=utf-8",
      });
    });

    app.get("/api/audit", async (c) => {
      requireAdmin(c);
      const parseIntParam = (name: string): number | undefined => {
        const raw = c.req.query(name);
        if (raw === undefined || raw === "") return undefined;
        const parsed = Number(raw);
        if (!Number.isSafeInteger(parsed) || parsed < 0) {
          throw new HttpError(400, "invalid_request", `${name} must be a non-negative integer.`);
        }
        return parsed;
      };
      const from = parseIntParam("from");
      const to = parseIntParam("to");
      const limit = parseIntParam("limit");
      const action = c.req.query("action") || undefined;
      const actorId = c.req.query("actorId") || undefined;
      const items = await ctx.audit.query({
        ...(from !== undefined ? { from } : {}),
        ...(to !== undefined ? { to } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(action ? { action } : {}),
        ...(actorId ? { actorId } : {}),
      });
      return c.json({ items });
    });

    app.get("/api/events", (c) => {
      if (ctx.isClosing()) throw new HttpError(503, "shutting_down", "The server is shutting down. Reconnect to continue.");
      const viewer = viewerOf(c);
      const sessionId = sessionIdOf(c);
      // A session at its own limit replaces its oldest stream, so it does not add to the total.
      const replaces = Boolean(sessionId && (streams.get(sessionId)?.size ?? 0) >= maxStreams);
      if (live.size >= maxTotalStreams && !replaces) {
        throw Object.assign(new HttpError(429, "too_many_streams", "Too many live connections are open on this server. Try again in a moment."), { retryAfter: 5 });
      }
      const allowed = eventFilter(ctx, viewer);
      return streamSSE(c, async (stream) => {
        let open = true;
        let wake: (() => void) | undefined;
        const close = () => {
          open = false;
          wake?.();
        };
        /** Ends the response too: a write the reader never takes would otherwise wait forever. */
        const drop = () => {
          close();
          stream.abort();
        };
        let finished!: () => void;
        // Registered before the first await, so the limit check above sees this stream at once.
        const entry = { drop, done: new Promise<void>((resolve) => (finished = resolve)) };
        live.add(entry);
        ctx.telemetry.metrics.sseStreamsActive.set(live.size);
        // The API token has no session; each signed-in session gets a few streams (a tab each).
        let mine: Set<() => void> | undefined;
        if (sessionId) {
          mine = streams.get(sessionId);
          if (!mine) streams.set(sessionId, (mine = new Set()));
          mine.add(drop);
          // A Set keeps insertion order: the first entries are the oldest streams.
          for (const oldest of [...mine].slice(0, Math.max(0, mine.size - maxStreams))) {
            mine.delete(oldest);
            oldest();
          }
        }
        const sleep = (ms: number) =>
          new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, ms);
            // An open stream must not keep the process alive on its own.
            timer.unref?.();
            wake = () => {
              clearTimeout(timer);
              resolve();
            };
          });
        // Events wait here and are checked and written one at a time, so they reach the client in the
        // order they happened. A reader that stops reading lets this fill up: at maxPending events the
        // stream is dropped, and the client reconnects and refetches.
        const backlog: WorkspaceEvent[] = [];
        let draining = false;
        let drained = Promise.resolve();
        const drain = async () => {
          try {
            while (open && backlog.length) {
              const event = backlog[0]!;
              if ((await allowed(event)) && open) await stream.writeSSE({ data: serializeFor(viewer, event) }).catch(close);
              backlog.shift();
            }
          } finally {
            draining = false;
          }
        };
        let signedOut = false;
        let unsubscribe: (() => void) | undefined;
        let stopWatching: (() => void) | undefined;
        let stopChecking: (() => void) | undefined;
        try {
          unsubscribe = ctx.events.subscribe((event) => {
            if (!open) return;
            if (backlog.length >= maxPending) return drop();
            backlog.push(event);
            if (draining) return;
            draining = true;
            drained = drain().catch((error: unknown) => {
              ctx.log("events", "Could not send a live event; the live events stream was closed.", { error: String(error) });
              drop();
            });
          });
          if (sessionId) {
            const ended = (outcome: "signed-out" | "unknown") => {
              if (outcome === "signed-out") signedOut = true;
              close();
            };
            stopWatching = ctx.services.auth?.onSessionEnded((id) => {
              if (id === sessionId) ended("signed-out");
            });
            stopChecking = checkSession(sessionId, ended);
          }
          stream.onAbort(close);
          // Shutdown may have begun between the request check and here.
          if (ctx.isClosing()) close();
          await stream.writeSSE({ event: "ready", data: "{}" });
          while (open) {
            await sleep(pingMs);
            if (!open) break;
            await stream.writeSSE({ event: "ping", data: "{}" }).catch(close);
          }
        } finally {
          open = false;
          unsubscribe?.();
          stopWatching?.();
          stopChecking?.();
          if (sessionId && mine) {
            mine.delete(drop);
            if (!mine.size && streams.get(sessionId) === mine) streams.delete(sessionId);
          }
          await drained;
          // Tells the client to sign in again instead of reconnecting in a loop.
          if (signedOut) await stream.writeSSE({ event: "signed-out", data: "{}" }).catch(() => undefined);
          live.delete(entry);
          ctx.telemetry.metrics.sseStreamsActive.set(live.size);
          finished();
        }
      });
    });
  },
  };
}

const settings = createSettingsModule();
export default settings;
