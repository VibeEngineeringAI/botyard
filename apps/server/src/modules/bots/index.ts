import type { Context } from "hono";
import { Bot, BOT_ARCHIVE_RETENTION_MS, BotGlyph, BotInput, BotPatch, BotRestore, computerIdForBot, differentCreators, forMemberBot, forMemberManagedBot, KEY_PATTERN, keys, mayManage, newId, type Computer, type TransactOp, type Viewer } from "@botyard/core";
import { HttpError, notFound, type AppContext, type ServerModule } from "../../context.ts";
import { isAdmin, viewerOf } from "../../lib/auth.ts";
import { readJson, update } from "../../lib/http.ts";
import { initialSetup } from "../chat/setup.ts";
import { registerProviders } from "./providers.ts";
import { deleteBot, finishArchiveCleanups, purgeArchivedBots, shelveBot, unshelveBot } from "./retire.ts";
import { seed } from "./seed.ts";
import { changeWorkspace, listBots, palette, providerIds } from "./workspace.ts";

/** Fields that decide which models a bot uses. Only admins may send or see them. */
const MODEL_FIELDS = ["routing", "modelPolicyId", "pinnedTier"] as const;

/**
 * What two bot names are compared by: compatibility-normalised, case-folded and
 * with spaces collapsed, so "Atlas", "ATLAS", "Ａｔｌａｓ" and "Atlas " are one
 * name. It does not catch look-alike letters ("AtIas" with a capital I), which
 * is why the client shows who created a bot.
 */
function nameKey(name: string): string {
  return name.normalize("NFKC").toLowerCase().trim().replace(/\s+/gu, " ");
}

async function rejectModelFields(c: Context) {
  if (isAdmin(c)) return;
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    return; // readJson reports the bad body
  }
  if (raw && typeof raw === "object" && MODEL_FIELDS.some((key) => Object.hasOwn(raw, key))) {
    throw new HttpError(403, "forbidden_field", "Only an admin can change how a bot chooses its model.");
  }
}

/** Fields a patch may set to `null` to remove. `voice` is not a model field: any manager may clear it. */
const CLEARABLE_FIELDS = [...MODEL_FIELDS, "voice"] as const;

/**
 * BotPatch, plus `null` for the model fields to remove them (an admin moving a
 * bot from pinned routing to a policy, or back to the workspace default), and
 * for `voice` to go back to the default voice.
 */
async function readBotPatch(c: Context) {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new HttpError(400, "invalid_json", "Request body is not valid JSON");
  }
  const clear: (typeof CLEARABLE_FIELDS)[number][] = [];
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const body = { ...(raw as Record<string, unknown>) };
    for (const key of CLEARABLE_FIELDS) {
      if (body[key] === null) {
        clear.push(key);
        delete body[key];
      }
    }
    raw = body;
  }
  const parsed = BotPatch.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.length ? `${issue.path.join(".")}: ` : "";
    throw new HttpError(400, "invalid_request", `${where}${issue?.message ?? "Invalid request"}`);
  }
  // Zod fills defaults for omitted keys; a patch must only carry what was sent.
  const patch = parsed.data as Record<string, unknown>;
  for (const key of Object.keys(patch)) if (!Object.hasOwn(raw as object, key)) delete patch[key];
  delete patch.createdBy; // set once, on create
  return { patch: patch as Partial<Bot>, clear };
}

/** Changing or deleting a bot needs its creator or an admin; seeded bots (no creator) are admin-only. */
function requireManager(viewer: Viewer, bot: Bot) {
  if (!mayManage(viewer, bot.createdBy)) throw new HttpError(403, "not_owner", "Only the person who created this bot or an admin can change it.");
}

const view = (c: Context, bot: Bot) => {
  if (isAdmin(c)) return bot;
  return mayManage(viewerOf(c), bot.createdBy) ? forMemberManagedBot(bot) : forMemberBot(bot);
};

/** Changing an archived bot is refused: what someone restores should be what was archived. */
function requireActive(bot: Bot) {
  if (bot.archived) throw new HttpError(409, "archived", `${bot.name} is archived. Restore it before changing it.`);
}

/** How often each server looks for archived bots whose 30 days are up, and finishes archive cleanups left part-way. */
const PURGE_INTERVAL_MS = 10 * 60 * 1000;

/**
 * Validates a bot. Routing and policy references are checked only when they
 * are being set (`changed`), so an unrelated edit never fails on them, and a
 * member's edit never produces an error that names a provider or policy.
 * Returns the bot and transaction checks that keep the referenced policy alive.
 */
async function validate(ctx: AppContext, input: unknown, bots: Bot[], previous: Bot | undefined, changed: (key: (typeof MODEL_FIELDS)[number]) => boolean) {
  const parsed = Bot.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.length ? `${issue.path.join(".")}: ` : "";
    throw new HttpError(400, "invalid_request", `The bot settings are invalid: ${where}${issue?.message ?? "unknown problem"}`);
  }
  const bot = parsed.data;
  if (bot.name !== bot.name.normalize("NFKC").trim().replace(/\s+/gu, " ")) {
    throw new HttpError(400, "invalid_request", "name: Remove extra spaces and unusual characters from the name.");
  }
  const clash = bots.find(other => other.id !== bot.id && nameKey(other.name) === nameKey(bot.name));
  if (clash?.archived) throw new HttpError(409, "conflict", `An archived bot is called ${clash.name}. Restore it or pick another name.`);
  if (clash) throw new HttpError(409, "conflict", `A bot named ${bot.name} already exists.`);
  if (changed("routing")) {
    for (const id of providerIds(bot.routing)) {
      const sk = keys.provider(id);
      if (!KEY_PATTERN.test(sk) || !(await ctx.docs.get(keys.workspace, sk))) {
        throw new HttpError(400, "invalid_request", `Provider ${id} does not exist.`);
      }
    }
  }
  if (previous && bot.computer.diskMiB !== previous.computer.diskMiB) {
    // A disk only grows (at the next boot). Refuse a smaller size here, where the person choosing it
    // sees why, rather than leaving a computer that will not boot.
    const computer = await ctx.docs.get<Computer>(keys.workspace, keys.computer(computerIdForBot(bot.id)));
    const have = computer?.data.diskMiB;
    if (have !== undefined && bot.computer.diskMiB < have) {
      throw new HttpError(400, "invalid_request", `This bot's computer already has a ${have} MiB disk, and a disk cannot be made smaller. Choose ${have} MiB or more.`);
    }
  }
  const checks: TransactOp[] = [];
  if (bot.modelPolicyId !== undefined && changed("modelPolicyId")) {
    const sk = keys.modelPolicy(bot.modelPolicyId);
    if (!KEY_PATTERN.test(sk) || !(await ctx.docs.get(keys.workspace, sk))) {
      throw new HttpError(400, "invalid_request", `Model policy ${bot.modelPolicyId} does not exist.`);
    }
    // Fails the write if the policy is deleted between this read and the commit.
    checks.push({ type: "check", sk, condition: "exists" });
  }
  if (Array.isArray(bot.canMessage)) {
    const existing = new Set(bots.map(other => other.id));
    // A deleted bot can linger in another bot's list. Drop it rather than block unrelated edits.
    const kept = new Set(Array.isArray(previous?.canMessage) ? previous.canMessage : []);
    for (const id of bot.canMessage) {
      if (!existing.has(id) && !kept.has(id)) throw new HttpError(400, "invalid_request", `Bot ${id} does not exist.`);
    }
    bot.canMessage = bot.canMessage.filter(id => existing.has(id));
  }
  if (bot.connectedBots) {
    const byId = new Map(bots.map(other => [other.id, other]));
    const kept = new Set(previous?.connectedBots ?? []);
    for (const id of new Set(bot.connectedBots)) {
      const other = byId.get(id);
      // As above: a deleted bot that lingers is dropped, a new id must exist.
      if (!other) {
        if (!kept.has(id)) throw new HttpError(400, "invalid_request", `Bot ${id} does not exist.`);
        continue;
      }
      if (other.id === bot.id) throw new HttpError(400, "invalid_request", "connectedBots: A bot cannot be connected to itself.");
      if (!differentCreators(bot, other)) {
        throw new HttpError(400, "invalid_request", `connectedBots: ${other.name} has the same creator as ${bot.name}. Choose it under who ${bot.name} may message instead.`);
      }
    }
    bot.connectedBots = [...new Set(bot.connectedBots)].filter(id => byId.has(id) && id !== bot.id);
  }
  return { bot, checks };
}

function nextValue<T extends string>(choices: T[], used: string[]): T {
  return choices.find(value => !used.includes(value)) ?? choices[used.length % choices.length]!;
}

const botsModule: ServerModule = {
  name: "bots",
  async setup(app, ctx) {
    await seed(ctx);
    registerProviders(app, ctx);
    const changed = (botId: string) => ctx.events.publish({ type: "bot.changed", botId });

    const message = (error: unknown) => ({ error: error instanceof Error ? error.message : String(error) });
    let purging: Promise<unknown> | undefined;
    const purge = () => {
      purging ??= Promise.allSettled([
        purgeArchivedBots(ctx).catch(error => ctx.log("bots", "Could not delete archived bots whose time was up.", message(error))),
        finishArchiveCleanups(ctx).catch(error => ctx.log("bots", "Could not finish pausing or resuming archived bots' routines.", message(error))),
      ]).finally(() => { purging = undefined; });
    };
    const purgeTimer = setInterval(purge, PURGE_INTERVAL_MS).unref();
    // At start too, so an archive or restore left part-way is finished now, not in ten minutes. Only the
    // routines: deleting expired bots waits for the timer, since the coordinator (set up after this module)
    // is not there yet to remove their computers.
    const recovering = finishArchiveCleanups(ctx)
      .catch(error => ctx.log("bots", "Could not finish pausing or resuming archived bots' routines.", message(error)));
    ctx.onShutdown(async () => {
      clearInterval(purgeTimer);
      await Promise.all([purging, recovering]);
    });
    /** The bot as stored now, for the answer to an archive or restore whose cleanup another request may have overtaken. */
    const reread = async (id: string) => {
      const doc = await ctx.docs.get<Bot>(keys.workspace, keys.bot(id));
      if (!doc) throw notFound("Bot");
      return doc.data;
    };

    app.get("/api/bots", async c => c.json({ items: (await listBots(ctx)).sort((a, b) => a.name.localeCompare(b.name)).map(bot => view(c, bot)) }));
    app.get("/api/bots/:id", async c => {
      const sk = keys.bot(c.req.param("id"));
      const bot = KEY_PATTERN.test(sk) ? await ctx.docs.get<Bot>(keys.workspace, sk) : null;
      if (!bot) throw notFound("Bot");
      return c.json(view(c, bot.data));
    });
    app.post("/api/bots", async c => {
      await rejectModelFields(c);
      const { createdBy: _ignored, ...input } = await readJson(c, BotInput);
      const createdBy = viewerOf(c).userId;
      const now = ctx.now();
      const id = newId("bot", now);
      const bot = await changeWorkspace(ctx, async () => {
        const bots = await listBots(ctx);
        const { bot: result, checks } = await validate(ctx, {
          ...input, id, createdBy, createdAt: now, updatedAt: now, computer: input.computer ?? {},
          setup: initialSetup(input.instructions, now, isAdmin(c) ? "admin" : "manager"),
          color: input.color ?? nextValue(palette, bots.map(b => b.color.toUpperCase())),
          glyph: input.glyph ?? nextValue(BotGlyph.options, bots.map(b => b.glyph)),
        }, bots, undefined, () => true);
        const ops: TransactOp[] = [{ type: "put", sk: keys.bot(id), data: result, condition: "absent" }, ...checks];
        return { ops, result };
      });
      changed(id);
      return c.json(view(c, bot), 201);
    });
    app.patch("/api/bots/:id", async c => {
      await rejectModelFields(c);
      const { patch, clear } = await readBotPatch(c);
      const id = c.req.param("id");
      const sk = keys.bot(id);
      if (!KEY_PATTERN.test(sk)) throw notFound("Bot");
      const viewer = viewerOf(c);
      const { connect, disconnect, purpose, ifSetupRevision, ...fields } = patch as Partial<Bot> & { connect?: string[]; disconnect?: string[]; purpose?: string; ifSetupRevision?: number };
      const merge = async (current: Bot) => {
        requireManager(viewer, current);
        requireActive(current);
        // Checked against the bot as stored in the attempt that writes it, so an instruction change that
        // lands between the editor's load and this save (another manager, setup, the review) is not overwritten.
        if (ifSetupRevision !== undefined && (current.setup?.revision ?? 0) !== ifSetupRevision) {
          throw new HttpError(412, "precondition_failed", "These instructions were updated elsewhere. Reload to see the latest version.");
        }
        const now = ctx.now();
        const next: Record<string, unknown> = { ...current, ...fields, updatedAt: now };
        if (connect || disconnect) {
          // Against the list as stored now (this runs again on a retry), not the one the client saw.
          const drop = new Set(disconnect ?? []);
          const list = [...((fields.connectedBots ?? current.connectedBots) ?? []), ...(connect ?? [])];
          next.connectedBots = [...new Set(list)].filter(id => !drop.has(id));
        }
        for (const key of clear) delete next[key];
        const source = viewer.role === "admin" ? "admin" as const : "manager" as const;
        const nextPurpose = purpose !== undefined ? purpose : (current.setup?.purpose ?? "");
        if (patch.instructions !== undefined && patch.instructions !== current.instructions) {
          next.setup = patch.instructions.trim()
            ? { state: "ready", purpose: nextPurpose, revision: (current.setup?.revision ?? 0) + 1, source, updatedAt: now }
            : { state: "pending", purpose: purpose !== undefined ? nextPurpose : "", revision: (current.setup?.revision ?? 0) + 1, updatedAt: now };
        } else if (purpose !== undefined && purpose !== (current.setup?.purpose ?? "")) {
          next.setup = {
            state: current.setup?.state ?? (current.instructions.trim() ? "ready" : "pending"),
            purpose: nextPurpose,
            revision: (current.setup?.revision ?? 0) + 1,
            ...(current.setup?.source ? { source: current.setup.source } : { source }),
            updatedAt: now,
          };
        }
        return validate(ctx, next, await listBots(ctx), current, key => Object.hasOwn(patch, key));
      };
      // Changes visible to other bots' validation/default selection must also
      // advance the workspace revision. Ordinary edits only need the bot CAS.
      const shared = clear.some(key => key !== "voice") || ["name", "routing", "modelPolicyId", "canMessage", "connectedBots", "connect", "disconnect", "color", "glyph"].some(key => Object.hasOwn(patch, key));
      const bot = shared ? await changeWorkspace(ctx, async () => {
        const doc = await ctx.docs.get<Bot>(keys.workspace, sk);
        if (!doc) throw notFound("Bot");
        const { bot: result, checks } = await merge(doc.data);
        return { ops: [{ type: "put", sk, data: result, condition: { version: doc.version } }, ...checks], result };
      }) : await update<Bot>(ctx.docs, keys.workspace, sk, async current => {
        if (!current) throw notFound("Bot");
        return (await merge(current)).bot;
      });
      changed(id);
      return c.json(view(c, bot!));
    });
    // Back to the first-run instructions: the bot asks again what it is for.
    app.post("/api/bots/:id/setup/restart", async c => {
      const id = c.req.param("id");
      const sk = keys.bot(id);
      if (!KEY_PATTERN.test(sk)) throw notFound("Bot");
      const viewer = viewerOf(c);
      const bot = await update<Bot>(ctx.docs, keys.workspace, sk, current => {
        if (!current) throw notFound("Bot");
        requireManager(viewer, current);
        requireActive(current);
        const now = ctx.now();
        return { ...current, instructions: "", setup: { state: "pending", purpose: "", revision: current.setup?.revision ?? 0, updatedAt: now }, updatedAt: now };
      });
      changed(id);
      return c.json(view(c, bot!));
    });
    // Archive and restore are idempotent: running one again finishes side effects an earlier attempt left undone.
    app.post("/api/bots/:id/archive", async c => {
      const id = c.req.param("id");
      const sk = keys.bot(id);
      if (!KEY_PATTERN.test(sk)) throw notFound("Bot");
      const viewer = viewerOf(c);
      const bot = await update<Bot>(ctx.docs, keys.workspace, sk, current => {
        if (!current) throw notFound("Bot");
        requireManager(viewer, current);
        if (current.archived) return null;
        // `archived.at` names this archive for its cleanup and its Undo; a restore moves `updatedAt` past
        // the previous one (below), so the next archive never gets the same `at`, even within a millisecond.
        const now = Math.max(ctx.now(), current.updatedAt);
        return { ...current, archived: { at: now, by: viewer.userId, byName: viewer.name, purgeAt: now + BOT_ARCHIVE_RETENTION_MS }, updatedAt: now };
      });
      changed(id);
      // Bound to this archive: if a restore lands first, the cleanup stops and the answer shows the restored bot.
      await shelveBot(ctx, id, viewer.userId, bot!.archived!.at);
      return c.json(view(c, await reread(id)));
    });
    app.post("/api/bots/:id/restore", async c => {
      const id = c.req.param("id");
      const sk = keys.bot(id);
      if (!KEY_PATTERN.test(sk)) throw notFound("Bot");
      const viewer = viewerOf(c);
      // The body is optional: an empty one restores whatever archive there is.
      const { archivedAt } = (await c.req.text()).trim() ? await readJson(c, BotRestore) : {};
      await update<Bot>(ctx.docs, keys.workspace, sk, current => {
        // Past its date the bot is as good as deleted, even before the purge gets to it.
        if (!current || (current.archived && current.archived.purgeAt <= ctx.now())) throw notFound("Bot");
        requireManager(viewer, current);
        // Only a different archive is refused. A bot that is not archived any more was already
        // restored, perhaps by an earlier try of this Undo whose cleanup failed: that is a success,
        // and the routines are resumed below either way.
        if (archivedAt !== undefined && current.archived && current.archived.at !== archivedAt) {
          throw new HttpError(409, "changed", `${current.name} changed after you archived it, so nothing was undone.`);
        }
        if (!current.archived) return null;
        const { archived: _archived, ...rest } = current;
        return { ...rest, updatedAt: Math.max(ctx.now(), current.archived.at + 1) };
      });
      changed(id);
      // If it was archived again meanwhile, this stops and the answer shows it archived.
      await unshelveBot(ctx, id);
      return c.json(view(c, await reread(id)));
    });
    app.delete("/api/bots/:id", async c => {
      const id = c.req.param("id");
      const existing = KEY_PATTERN.test(keys.bot(id)) ? await ctx.docs.get<Bot>(keys.workspace, keys.bot(id)) : null;
      if (!existing) throw notFound("Bot");
      const viewer = viewerOf(c);
      requireManager(viewer, existing.data);
      await deleteBot(ctx, id, { userId: viewer.userId, name: viewer.name });
      changed(id);
      return c.json({ ok: true });
    });
  },
};

export default botsModule;
