import { ConditionFailedError, RoutineInput, RoutinePatch, RoutineRun, keys, mayManage, newId, type Bot, type Routine, type TransactOp, type Viewer } from "@botyard/core";
import type { Context } from "hono";
import { z } from "zod";
import { HttpError, notFound, type AppContext, type ServerModule } from "../../context.ts";
import { viewerOf } from "../../lib/auth.ts";
import { queryAll, readJson, update } from "../../lib/http.ts";
import { disableWebhooksOwnedBy } from "../webhooks/owners.ts";
import { describeCron, nextTime, schedule } from "./cron.ts";
import { createRuns, getRoutine } from "./runs.ts";

/**
 * Checks a routine before it is saved. Returns it with `botCheck`, which goes in the
 * same transaction as the write: a bot archived after this read fails the write
 * instead of getting an enabled routine past the archive's pause.
 */
async function validate(ctx: AppContext, routine: Routine): Promise<{ routine: Routine; botCheck: TransactOp }> {
  const bot = await ctx.docs.get<Bot>(keys.workspace, keys.bot(routine.botId));
  if (!bot) {
    throw new HttpError(400, "invalid_bot", "The selected bot does not exist.");
  }
  if (bot.data.archived && routine.enabled) {
    throw new HttpError(409, "bot_archived", `${bot.data.name} is archived. Restore it before turning this routine on.`);
  }
  delete routine.nextRunAt;
  if (routine.trigger.type === "schedule") {
    const cron = schedule(routine.trigger.cron, routine.trigger.timezone);
    const next = nextTime(cron, ctx.now());
    if (routine.enabled) routine.nextRunAt = next;
  }
  return { routine, botCheck: { type: "check", sk: keys.bot(routine.botId), condition: { version: bot.version } } };
}

function list(ctx: AppContext) {
  return queryAll<Routine>(ctx.docs, keys.workspace, { prefix: keys.routine("") });
}

/**
 * A routine the caller may see: its creator's, or any for an admin (routines
 * with no creator, from older data, are admin-only). Others get 404.
 */
async function ownedRoutine(ctx: AppContext, c: Context, id: string) {
  const doc = await getRoutine(ctx, id);
  if (!mayManage(viewerOf(c), doc.data.createdBy)) throw notFound("Routine");
  return doc;
}

/**
 * A run as this viewer may see it. Admins looking at someone else's routine get
 * metadata only: the answer preview and the conversation (which they cannot
 * open) are left out.
 */
function runView(viewer: Viewer, routine: Routine, run: RoutineRun): RoutineRun {
  if (routine.createdBy === viewer.userId) return run;
  const { resultPreview: _preview, conversationId: _conversation, ...metadata } = run;
  return metadata;
}

/**
 * Called when a person's account is deleted: their routines and webhook
 * endpoints stop (routines are disabled, endpoints answer 404) and stay
 * visible to admins, who can delete them or take them over by re-creating
 * them. Queued runs then fail because the creator no longer has an account.
 */
export async function disableOwnedBy(ctx: AppContext, userId: string): Promise<{ routines: number; webhooks: number }> {
  let routines = 0;
  for (const doc of await list(ctx)) {
    if (doc.data.createdBy !== userId || !doc.data.enabled) continue;
    let changed = false;
    await update<Routine>(ctx.docs, keys.workspace, doc.sk, (current) => {
      changed = false;
      if (!current || current.createdBy !== userId || !current.enabled) return null;
      changed = true;
      const { nextRunAt: _next, ...rest } = current;
      return { ...rest, enabled: false, updatedAt: ctx.now() };
    });
    if (changed) {
      routines++;
      ctx.events.publish({ type: "routine.changed", routineId: doc.data.id });
    }
  }
  return { routines, webhooks: await disableWebhooksOwnedBy(ctx, userId) };
}

async function tick(ctx: AppContext, runs: ReturnType<typeof createRuns>) {
  runs.startWorker();
  for (const doc of await list(ctx)) {
    const routine = doc.data;
    const now = ctx.now();
    if (!routine.enabled || routine.trigger.type !== "schedule" || routine.nextRunAt === undefined || routine.nextRunAt > now) continue;
    try {
      const cron = schedule(routine.trigger.cron, routine.trigger.timezone);
      // After downtime run only the most recent missed occurrence, then resume from now.
      const end = new Date(Math.floor(now / 1000) * 1000 + 1000);
      const latest = cron.previousRuns(1, end)[0]?.getTime() ?? routine.nextRunAt;
      const scheduled = Math.max(latest, routine.nextRunAt);
      await runs.trigger(routine.id, { trigger: "schedule", dedupeKey: `sched:${routine.id}:${scheduled}` }, doc.version);
      await ctx.docs.put(doc.pk, doc.sk, { ...routine, nextRunAt: nextTime(cron, now) }, { condition: { version: doc.version } });
      ctx.events.publish({ type: "routine.changed", routineId: routine.id });
    } catch (error) {
      if (!(error instanceof ConditionFailedError)) ctx.log("routines", "Could not schedule a routine.", { routineId: routine.id });
    }
  }
}

const routines: ServerModule = {
  name: "routines",
  setup(app, ctx) {
    const runs = createRuns(ctx);
    ctx.services.routines = { trigger: runs.trigger, waitFor: runs.waitFor };
    // When a person's account is deleted, their routines and webhooks stop running (admins can still see them).
    ctx.userDeletedHooks.push(async (userId) => void (await disableOwnedBy(ctx, userId)));
    let active: Promise<void> | undefined;
    const timer = setInterval(() => {
      active ??= tick(ctx, runs).catch(() => ctx.log("routines", "Could not poll scheduled routines.")).finally(() => { active = undefined; });
    }, 5000).unref();
    ctx.onShutdown(async () => {
      clearInterval(timer);
      await active;
      await runs.stop();
    });

    const changed = (id: string) => ctx.events.publish({ type: "routine.changed", routineId: id });
    app.get("/api/routines", async (c) => {
      const viewer = viewerOf(c);
      return c.json({ items: (await list(ctx)).map((doc) => doc.data).filter((routine) => mayManage(viewer, routine.createdBy)) });
    });
    app.post("/api/routines/describe-cron", async (c) => {
      const input = await readJson(c, z.object({ cron: z.string(), timezone: z.string().default("UTC") }));
      return c.json(describeCron(input.cron, input.timezone, ctx.now()));
    });
    app.post("/api/routines", async (c) => {
      const input = await readJson(c, RoutineInput);
      const now = ctx.now();
      const { routine, botCheck } = await validate(ctx, { ...input, enabled: input.enabled ?? true, id: newId("rtn", now), createdBy: viewerOf(c).userId, createdAt: now, updatedAt: now });
      await ctx.docs.transact(keys.workspace, [botCheck, { type: "put", sk: keys.routine(routine.id), data: routine, condition: "absent" }]);
      changed(routine.id);
      return c.json(routine, 201);
    });
    app.get("/api/routines/:id", async (c) => c.json((await ownedRoutine(ctx, c, c.req.param("id"))).data));
    app.patch("/api/routines/:id", async (c) => {
      // The create schema defaults enabled to true. PATCH must preserve an omitted value.
      const patch = await readJson(c, RoutinePatch.extend({ enabled: z.boolean().optional() }));
      const doc = await ownedRoutine(ctx, c, c.req.param("id"));
      const next: Routine = { ...doc.data, ...patch, updatedAt: ctx.now() };
      // Someone switched it on or off themselves: restoring the bot no longer decides it.
      // (Editors resend the unchanged value with every save; that is not a choice.)
      if (patch.enabled !== undefined && patch.enabled !== doc.data.enabled) delete next.pausedByArchive;
      const { routine, botCheck } = await validate(ctx, next);
      await ctx.docs.transact(keys.workspace, [botCheck, { type: "put", sk: doc.sk, data: routine, condition: { version: doc.version } }]);
      changed(routine.id);
      return c.json(routine);
    });
    app.delete("/api/routines/:id", async (c) => {
      const doc = await ownedRoutine(ctx, c, c.req.param("id"));
      await ctx.docs.delete(doc.pk, doc.sk, { condition: { version: doc.version } });
      changed(doc.data.id);
      return c.json({ ok: true });
    });
    app.post("/api/routines/:id/run", async (c) => {
      const { data } = await ownedRoutine(ctx, c, c.req.param("id"));
      const { run } = await runs.submit(data, { trigger: "manual", dedupeKey: newId("manual", ctx.now()) });
      return c.json(run, 202);
    });
    app.get("/api/routines/:id/runs", async (c) => {
      const viewer = viewerOf(c);
      const { data } = await ownedRoutine(ctx, c, c.req.param("id"));
      const limit = c.req.query("limit");
      const page = await ctx.docs.query(keys.routineRuns(data.id), {
        prefix: keys.routineRun(""), reverse: true, cursor: c.req.query("cursor"), limit: limit === undefined ? 100 : Number(limit),
      });
      return c.json({ items: page.items.map((doc) => runView(viewer, data, RoutineRun.parse(doc.data))), cursor: page.cursor });
    });
  },
};
export default routines;
