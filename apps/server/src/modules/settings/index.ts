import { streamSSE } from "hono/streaming";
import {
  ADMIN_EVENT_TYPES,
  keys,
  mayManage,
  type Conversation,
  type Health,
  type SettingsView,
  type StorageDriverView,
  type StorageTestResult,
  type StoragePlugin,
  type Viewer,
  type WorkspaceEvent,
} from "@botyard/core";
import type { AppContext, ServerModule } from "../../context.ts";
import { isParticipant, optionalViewer, sessionIdOf, viewerOf } from "../../lib/auth.ts";
import { DRIVERS, loadPlugin, type DriverInfo } from "../../storage.ts";
import { forMemberComputerEvent } from "../coordinator/records.ts";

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
const CONVERSATION_EVENTS = new Set<WorkspaceEvent["type"]>(["message.created", "message.updated", "conversation.changed", "bot.working", "checkpoint.created"]);
const PARTICIPATION_CACHE_MS = 5_000;

export interface SettingsOptions {
  /** How often an open event stream re-checks that its session is still valid. */
  sessionCheckMs?: number;
  pingMs?: number;
}

/**
 * Decides which live events a viewer receives. Members never get admin-only
 * events; nobody but the service token gets another person's conversation
 * events. Participation is cached briefly; `conversation.changed` always
 * re-reads, because it is how a change of members is announced.
 */
export function eventFilter(ctx: AppContext, viewer: Viewer): (event: WorkspaceEvent) => Promise<boolean> {
  if (viewer.via === "service") return async () => true;
  const cache = new Map<string, { ok: boolean; at: number }>();
  const cached = async (key: string, fresh: boolean, check: () => Promise<boolean>): Promise<boolean> => {
    const hit = cache.get(key);
    if (hit && !fresh && ctx.now() - hit.at < PARTICIPATION_CACHE_MS) return hit.ok;
    let ok = false;
    try {
      ok = await check();
    } catch (error) {
      ctx.log("events", "Could not check who may see an event; it was dropped.", { error: String(error) });
    }
    if (cache.size > 1000) cache.clear();
    cache.set(key, { ok, at: ctx.now() });
    return ok;
  };
  /** Routines and webhooks belong to their creator: only they and admins hear about them. */
  const ownedBy = async (sk: string): Promise<boolean> => {
    if (viewer.role === "admin") return true;
    const doc = await ctx.docs.get<{ createdBy?: string }>(keys.workspace, sk);
    return Boolean(doc && mayManage(viewer, doc.data.createdBy));
  };
  return async (event) => {
    if (viewer.role !== "admin" && ADMIN_EVENT_TYPES.includes(event.type)) return false;
    if (event.type === "routine.changed" || event.type === "routine.run") {
      return cached(`routine:${event.routineId}`, event.type === "routine.changed", () => ownedBy(keys.routine(event.routineId)));
    }
    if (event.type === "webhook.delivery") {
      return cached(`hook:${event.endpointId}`, false, () => ownedBy(keys.hook(event.endpointId)));
    }
    if (event.type === "inbox.read") return event.userId === viewer.userId;
    if (!CONVERSATION_EVENTS.has(event.type)) return true;
    const conversationId = (event as { conversationId: string }).conversationId;
    return cached(`conv:${conversationId}`, event.type === "conversation.changed", async () => {
      // The chat module owns the read rule (owners, members, runs, bot-to-bot chats). Without it, fall back to plain participation.
      const access = ctx.services.conversationAccess;
      if (access) return access.visibleTo(viewer, conversationId);
      const doc = await ctx.docs.get<Conversation>(keys.workspace, keys.conversation(conversationId));
      return Boolean(doc && isParticipant(doc.data, viewer));
    });
  };
}

/** Shapes an event for its viewer: members get computer events without ids that may belong to others. */
function forViewer(viewer: Viewer, event: WorkspaceEvent): WorkspaceEvent {
  if (viewer.role === "admin" || event.type !== "computer.event") return event;
  return { ...event, event: forMemberComputerEvent(event.event) };
}

export function createSettingsModule(options: SettingsOptions = {}): ServerModule {
  const sessionCheckMs = options.sessionCheckMs ?? 10_000;
  const pingMs = options.pingMs ?? 20_000;
  return {
  name: "settings",
  setup(app, ctx) {
    // Public, so it answers load balancers; only admins learn how the server is built.
    app.get("/api/health", (c) => {
      if (optionalViewer(c)?.role !== "admin") return c.json({ ok: true, version: VERSION } satisfies Pick<Health, "ok" | "version">);
      const health: Health = {
        ok: true,
        version: VERSION,
        storage: { documents: ctx.config.documents, objects: ctx.config.objects },
        modules: ctx.modules,
      };
      return c.json(health);
    });

    app.get("/api/settings", async (c) => {
      const drivers: StorageDriverView[] = [];
      for (const kind of ["documents", "objects"] as const) {
        for (const [driver, info] of Object.entries(DRIVERS[kind]) as [string, DriverInfo][]) {
          let plugin: StoragePlugin | undefined;
          if (info.package) plugin = ctx.storagePlugins[info.package] ?? (await loadPlugin(info.package).catch(() => undefined));
          drivers.push({
            driver,
            label: info.label,
            cloud: info.cloud,
            kind,
            active: ctx.config[kind] === driver,
            env: (plugin?.env[driver] ?? []).map((entry) => ({ ...entry, set: Boolean(ctx.config.env[entry.name]) })),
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

    app.post("/api/settings/storage/test", async (c) => {
      const result: StorageTestResult = {
        documents: await timed(() => ctx.docs.ping()),
        objects: await timed(() => ctx.objects.ping()),
      };
      return c.json(result);
    });

    app.get("/api/events", (c) => {
      const viewer = viewerOf(c);
      const sessionId = sessionIdOf(c);
      const allowed = eventFilter(ctx, viewer);
      return streamSSE(c, async (stream) => {
        let open = true;
        let wake: (() => void) | undefined;
        const close = () => {
          open = false;
          wake?.();
        };
        const sleep = (ms: number) =>
          new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, ms);
            wake = () => {
              clearTimeout(timer);
              resolve();
            };
          });
        // Events are checked one at a time so they reach the client in the order they happened.
        let queue = Promise.resolve();
        const unsubscribe = ctx.events.subscribe((event) => {
          queue = queue.then(async () => {
            if (!open || !(await allowed(event))) return;
            await stream.writeSSE({ data: JSON.stringify(forViewer(viewer, event)) }).catch(close);
          });
        });
        let signedOut = false;
        const stopWatching = sessionId
          ? ctx.services.auth?.onSessionEnded((ended) => {
              if (ended !== sessionId) return;
              signedOut = true;
              close();
            })
          : undefined;
        stream.onAbort(close);
        await stream.writeSSE({ event: "ready", data: "{}" });
        let sincePing = 0;
        while (open) {
          await sleep(Math.min(sessionCheckMs, pingMs));
          if (!open) break;
          if (sessionId && !(await ctx.services.auth?.isSessionActive(sessionId))) {
            signedOut = true;
            break;
          }
          sincePing += Math.min(sessionCheckMs, pingMs);
          if (sincePing >= pingMs) {
            sincePing = 0;
            await stream.writeSSE({ event: "ping", data: "{}" }).catch(close);
          }
        }
        open = false;
        unsubscribe();
        stopWatching?.();
        await queue;
        // Tells the client to sign in again instead of reconnecting in a loop.
        if (signedOut) await stream.writeSSE({ event: "signed-out", data: "{}" }).catch(() => undefined);
      });
    });
  },
  };
}

const settings = createSettingsModule();
export default settings;
