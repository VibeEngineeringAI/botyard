import { ConditionFailedError, RoutineInput, RoutinePatch, RoutineRun, keys, newId, type Routine } from "@botyard/core";
import { z } from "zod";
import { HttpError, type AppContext, type ServerModule } from "../../context.ts";
import { queryAll, readJson } from "../../lib/http.ts";
import { describeCron, nextTime, schedule } from "./cron.ts";
import { createRuns, getRoutine } from "./runs.ts";

async function validate(ctx: AppContext, routine: Routine) {
  if (!await ctx.docs.get(keys.workspace, keys.bot(routine.botId))) {
    throw new HttpError(400, "invalid_bot", "The selected bot does not exist.");
  }
  delete routine.nextRunAt;
  if (routine.trigger.type === "schedule") {
    const cron = schedule(routine.trigger.cron, routine.trigger.timezone);
    const next = nextTime(cron, ctx.now());
    if (routine.enabled) routine.nextRunAt = next;
  }
  return routine;
}

function list(ctx: AppContext) {
  return queryAll<Routine>(ctx.docs, keys.workspace, { prefix: keys.routine("") });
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
    app.get("/api/routines", async (c) => c.json({ items: (await list(ctx)).map((doc) => doc.data) }));
    app.post("/api/routines/describe-cron", async (c) => {
      const input = await readJson(c, z.object({ cron: z.string(), timezone: z.string().default("UTC") }));
      return c.json(describeCron(input.cron, input.timezone, ctx.now()));
    });
    app.post("/api/routines", async (c) => {
      const input = await readJson(c, RoutineInput);
      const now = ctx.now();
      const routine = await validate(ctx, { ...input, enabled: input.enabled ?? true, id: newId("rtn", now), createdAt: now, updatedAt: now });
      await ctx.docs.put(keys.workspace, keys.routine(routine.id), routine, { condition: "absent" });
      changed(routine.id);
      return c.json(routine, 201);
    });
    app.get("/api/routines/:id", async (c) => c.json((await getRoutine(ctx, c.req.param("id"))).data));
    app.patch("/api/routines/:id", async (c) => {
      // The create schema defaults enabled to true. PATCH must preserve an omitted value.
      const patch = await readJson(c, RoutinePatch.extend({ enabled: z.boolean().optional() }));
      const doc = await getRoutine(ctx, c.req.param("id"));
      const routine = await validate(ctx, { ...doc.data, ...patch, updatedAt: ctx.now() });
      await ctx.docs.put(doc.pk, doc.sk, routine, { condition: { version: doc.version } });
      changed(routine.id);
      return c.json(routine);
    });
    app.delete("/api/routines/:id", async (c) => {
      const doc = await getRoutine(ctx, c.req.param("id"));
      await ctx.docs.delete(doc.pk, doc.sk, { condition: { version: doc.version } });
      changed(doc.data.id);
      return c.json({ ok: true });
    });
    app.post("/api/routines/:id/run", async (c) => {
      const { data } = await getRoutine(ctx, c.req.param("id"));
      const { run } = await runs.submit(data, { trigger: "manual", dedupeKey: newId("manual", ctx.now()) });
      return c.json(run, 202);
    });
    app.get("/api/routines/:id/runs", async (c) => {
      const { data } = await getRoutine(ctx, c.req.param("id"));
      const limit = c.req.query("limit");
      const page = await ctx.docs.query(keys.routineRuns(data.id), {
        prefix: keys.routineRun(""), reverse: true, cursor: c.req.query("cursor"), limit: limit === undefined ? 100 : Number(limit),
      });
      return c.json({ items: page.items.map((doc) => RoutineRun.parse(doc.data)), cursor: page.cursor });
    });
  },
};
export default routines;
