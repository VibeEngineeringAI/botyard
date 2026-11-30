/**
 * Layered structured memory HTTP routes:
 * - `/api/memory/user/*`: private to the signed-in caller (never readable/editable by other users or admins).
 * - `/api/memory/bots/:botId/*`: readable by anyone signed in; editable by the bot's creator or an admin.
 * - `/api/memory/workspace/*`: readable by anyone signed in; editable by admins only (also enforced by ADMIN_ROUTES).
 *
 * Shared entries leave here through `redactProvenance`, so who wrote one and in which conversation is
 * only shown to people allowed to know. A person's private memory is purged when their account is deleted.
 */
import type { Context } from "hono";
import {
  KEY_PATTERN,
  keys,
  mayManage,
  MemoryEntryInput,
  MemoryEntryPatch,
  type Bot,
  type MemoryEntry,
  type MemoryListResponse,
  type MemorySource,
  type MemoryTarget,
  type Viewer,
} from "@botyard/core";
import { HttpError, notFound, type AppContext, type ServerModule } from "../../context.ts";
import { isAdmin, viewerOf } from "../../lib/auth.ts";
import { readJson } from "../../lib/http.ts";
import { redactProvenance } from "./provenance.ts";
import { memoryLimits, MemoryStore, type MemoryLimits } from "./store.ts";

export interface MemoryOptions {
  limits?: Partial<MemoryLimits>;
}

function listQuery(c: Context): { q?: string; tag?: string; pinnedOnly?: boolean; limit?: number } {
  const rawLimit = c.req.query("limit");
  let limit: number | undefined;
  if (rawLimit !== undefined && rawLimit !== "") {
    limit = Number(rawLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
      throw new HttpError(400, "invalid_request", "limit must be a whole number from 1 to 500.");
    }
  }
  const q = c.req.query("q") || undefined;
  const tag = c.req.query("tag") || undefined;
  const pinnedOnly = c.req.query("pinned") === "1" || c.req.query("pinned") === "true" || undefined;
  return {
    ...(q ? { q } : {}),
    ...(tag ? { tag } : {}),
    ...(pinnedOnly ? { pinnedOnly } : {}),
    ...(limit !== undefined ? { limit } : {}),
  };
}

function optionalIfRevision(c: Context): number | undefined {
  const raw = c.req.query("ifRevision");
  if (raw === undefined || raw === "") return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new HttpError(400, "invalid_request", "ifRevision must be a positive whole number.");
  }
  return value;
}

async function requireBot(ctx: AppContext, botId: string): Promise<Bot> {
  const sk = keys.bot(botId);
  const doc = KEY_PATTERN.test(sk) ? await ctx.docs.get<Bot>(keys.workspace, sk) : null;
  if (!doc) throw notFound("Bot");
  return doc.data;
}

function requireBotManager(viewer: Viewer, bot: Bot): void {
  if (!mayManage(viewer, bot.createdBy)) {
    throw new HttpError(403, "not_owner", "Only the person who created this bot or an admin can change its memory.");
  }
  if (bot.archived) {
    throw new HttpError(409, "archived", `${bot.name} is archived. Restore it before changing its memory.`);
  }
}

/**
 * What a PATCH hands the store. The entry is re-attributed to the editor only when its text changes:
 * pinning or unpinning is not authorship, so an entry a bot wrote still says so afterwards.
 */
function storePatch(patch: MemoryEntryPatch, viewer: Viewer) {
  const rewritten = patch.title !== undefined || patch.content !== undefined || patch.tags !== undefined;
  const source: MemorySource = { type: "manual", userId: viewer.userId };
  return {
    ...(patch.title !== undefined ? { title: patch.title } : {}),
    ...(patch.content !== undefined ? { content: patch.content } : {}),
    ...(patch.tags !== undefined ? { tags: patch.tags } : {}),
    ...(patch.pinned !== undefined ? { pinned: patch.pinned } : {}),
    ...(patch.ifRevision !== undefined ? { ifRevision: patch.ifRevision } : {}),
    ...(rewritten ? { source } : {}),
  };
}

export function createMemoryModule(options: MemoryOptions = {}): ServerModule & { store?: MemoryStore } {
  const module: ServerModule & { store?: MemoryStore } = {
    name: "memory",
    setup(app, ctx) {
      const limits = { ...memoryLimits(ctx.config.env), ...options.limits };
      const store = new MemoryStore(ctx, limits);
      module.store = store;
      ctx.services.memory = store;

      // Only on permanent deletion: a disabled account can be enabled again and must find its memory as it left it.
      ctx.userDeletedHooks.push(async (userId, reason) => {
        if (reason !== "deleting") return;
        const { failed } = await store.deleteUserMemory(userId);
        if (failed) throw new Error(`${failed} private memory entries of a deleted user could not be removed.`);
      });

      const listResponse = async (c: Context, target: MemoryTarget, canEdit: boolean, bot?: Bot): Promise<Response> => {
        const [entries, usage] = await Promise.all([store.list(target, listQuery(c)), store.usage(target)]);
        const viewer = viewerOf(c);
        const items = entries.map((entry) => redactProvenance(entry, viewer, bot));
        return c.json({ items, usage, canEdit } satisfies MemoryListResponse);
      };
      const shown = (c: Context, entry: MemoryEntry, bot?: Bot) => redactProvenance(entry, viewerOf(c), bot);

      // --- User memory (strictly private to caller) ---

      app.get("/api/memory/user", async (c) => {
        const viewer = viewerOf(c);
        return listResponse(c, { scope: "user", ownerId: viewer.userId }, true);
      });

      app.post("/api/memory/user", async (c) => {
        const viewer = viewerOf(c);
        const input = await readJson(c, MemoryEntryInput);
        const created = await store.create(
          { scope: "user", ownerId: viewer.userId },
          {
            title: input.title,
            content: input.content,
            ...(input.tags !== undefined ? { tags: input.tags } : {}),
            ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
            source: { type: "manual", userId: viewer.userId },
          },
        );
        return c.json(created, 201);
      });

      app.get("/api/memory/user/:id", async (c) => {
        const viewer = viewerOf(c);
        const entry = await store.get({ scope: "user", ownerId: viewer.userId }, c.req.param("id"));
        if (!entry) throw notFound("Memory entry");
        return c.json(entry);
      });

      app.patch("/api/memory/user/:id", async (c) => {
        const viewer = viewerOf(c);
        const patch = await readJson(c, MemoryEntryPatch);
        const updated = await store.update(
          { scope: "user", ownerId: viewer.userId },
          c.req.param("id"),
          storePatch(patch, viewer),
        );
        return c.json(updated);
      });

      app.delete("/api/memory/user/:id", async (c) => {
        const viewer = viewerOf(c);
        const ifRevision = optionalIfRevision(c);
        const removed = await store.remove(
          { scope: "user", ownerId: viewer.userId },
          c.req.param("id"),
          ifRevision !== undefined ? { ifRevision } : {},
        );
        if (!removed) throw notFound("Memory entry");
        return c.json({ ok: true });
      });

      // --- Bot memory (readable by everyone; editable by bot creator or admin) ---

      app.get("/api/memory/bots/:botId", async (c) => {
        const viewer = viewerOf(c);
        const bot = await requireBot(ctx, c.req.param("botId"));
        const canEdit = mayManage(viewer, bot.createdBy) && !bot.archived;
        return listResponse(c, { scope: "bot", botId: bot.id }, canEdit, bot);
      });

      app.post("/api/memory/bots/:botId", async (c) => {
        const viewer = viewerOf(c);
        const bot = await requireBot(ctx, c.req.param("botId"));
        requireBotManager(viewer, bot);
        const input = await readJson(c, MemoryEntryInput);
        const created = await store.create(
          { scope: "bot", botId: bot.id },
          {
            title: input.title,
            content: input.content,
            ...(input.tags !== undefined ? { tags: input.tags } : {}),
            ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
            source: { type: "manual", userId: viewer.userId },
          },
        );
        return c.json(shown(c, created, bot), 201);
      });

      app.get("/api/memory/bots/:botId/:id", async (c) => {
        const bot = await requireBot(ctx, c.req.param("botId"));
        const entry = await store.get({ scope: "bot", botId: bot.id }, c.req.param("id"));
        if (!entry) throw notFound("Memory entry");
        return c.json(shown(c, entry, bot));
      });

      app.patch("/api/memory/bots/:botId/:id", async (c) => {
        const viewer = viewerOf(c);
        const bot = await requireBot(ctx, c.req.param("botId"));
        requireBotManager(viewer, bot);
        const patch = await readJson(c, MemoryEntryPatch);
        const updated = await store.update(
          { scope: "bot", botId: bot.id },
          c.req.param("id"),
          storePatch(patch, viewer),
        );
        return c.json(shown(c, updated, bot));
      });

      app.delete("/api/memory/bots/:botId/:id", async (c) => {
        const viewer = viewerOf(c);
        const bot = await requireBot(ctx, c.req.param("botId"));
        requireBotManager(viewer, bot);
        const ifRevision = optionalIfRevision(c);
        const removed = await store.remove(
          { scope: "bot", botId: bot.id },
          c.req.param("id"),
          ifRevision !== undefined ? { ifRevision } : {},
        );
        if (!removed) throw notFound("Memory entry");
        return c.json({ ok: true });
      });

      // --- Workspace memory (readable by everyone; editable by admins only) ---

      app.get("/api/memory/workspace", async (c) => {
        return listResponse(c, { scope: "workspace" }, isAdmin(c));
      });

      app.post("/api/memory/workspace", async (c) => {
        const viewer = viewerOf(c);
        if (!isAdmin(c)) throw new HttpError(403, "forbidden", "Only an admin can change workspace memory.");
        const input = await readJson(c, MemoryEntryInput);
        const created = await store.create(
          { scope: "workspace" },
          {
            title: input.title,
            content: input.content,
            ...(input.tags !== undefined ? { tags: input.tags } : {}),
            ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
            source: { type: "manual", userId: viewer.userId },
          },
        );
        return c.json(shown(c, created), 201);
      });

      app.get("/api/memory/workspace/:id", async (c) => {
        const entry = await store.get({ scope: "workspace" }, c.req.param("id"));
        if (!entry) throw notFound("Memory entry");
        return c.json(shown(c, entry));
      });

      app.patch("/api/memory/workspace/:id", async (c) => {
        const viewer = viewerOf(c);
        if (!isAdmin(c)) throw new HttpError(403, "forbidden", "Only an admin can change workspace memory.");
        const patch = await readJson(c, MemoryEntryPatch);
        const updated = await store.update(
          { scope: "workspace" },
          c.req.param("id"),
          storePatch(patch, viewer),
        );
        return c.json(shown(c, updated));
      });

      app.delete("/api/memory/workspace/:id", async (c) => {
        if (!isAdmin(c)) throw new HttpError(403, "forbidden", "Only an admin can change workspace memory.");
        const ifRevision = optionalIfRevision(c);
        const removed = await store.remove(
          { scope: "workspace" },
          c.req.param("id"),
          ifRevision !== undefined ? { ifRevision } : {},
        );
        if (!removed) throw notFound("Memory entry");
        return c.json({ ok: true });
      });
    },
  };
  return module;
}

export default createMemoryModule();
