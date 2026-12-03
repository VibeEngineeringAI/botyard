import {
  ConditionFailedError,
  MAX_PENDING_APPROVALS_PER_ROUTINE,
  RoutineInput,
  RoutinePatch,
  RoutineRun,
  keys,
  mayManage,
  newId,
  type Bot,
  type Doc,
  type Routine,
  type RoutineTrigger,
  type RoutineWithWebhook,
  type TransactOp,
  type Viewer,
} from "@botyard/core";
import type { Context } from "hono";
import { z } from "zod";
import { HttpError, need, notFound, type AppContext, type ServerModule } from "../../context.ts";
import { viewerOf } from "../../lib/auth.ts";
import { queryAll, readJson, update } from "../../lib/http.ts";
import { disableWebhooksOwnedBy } from "../webhooks/owners.ts";
import { checkFrequency, describeCron, MIN_INTERVAL_MS, nextTime, schedule } from "./cron.ts";
import { fingerprint, IDEMPOTENCY_TTL_MS, IdempotencyKey, idempotencyKeyOf, idempotencySk } from "./idempotency.ts";
import { startPayloadSweeper } from "./retention.ts";
import { createRuns, getRoutine, listActiveRuns, type StoredRun } from "./runs.ts";

/**
 * Checks a routine before it is saved. Returns it with `botCheck`, which goes in the
 * same transaction as the write: a bot archived after this read fails the write
 * instead of getting an enabled routine past the archive's pause.
 */
async function validate(ctx: AppContext, routine: Routine, previous?: Routine): Promise<{ routine: Routine; botCheck: TransactOp }> {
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
    checkFrequency(routine.trigger.cron);
    const next = nextTime(cron, ctx.now());
    if (routine.enabled) routine.nextRunAt = keepsSchedule(previous, routine) ? previous!.nextRunAt : next;
  }
  return { routine, botCheck: { type: "check", sk: keys.bot(routine.botId), condition: { version: bot.version } } };
}

/**
 * Whether an edit leaves the schedule alone: the routine was already on the
 * same cron and timezone, and stays enabled. Then it keeps its next due time,
 * even one already past that the scheduler has not picked up yet; recomputing
 * it from now would skip that occurrence.
 */
function keepsSchedule(previous: Routine | undefined, routine: Routine): boolean {
  const before = previous?.trigger;
  const after = routine.trigger;
  return (
    previous !== undefined && previous.enabled && routine.enabled && previous.nextRunAt !== undefined &&
    before?.type === "schedule" && after.type === "schedule" && before.cron === after.cron && before.timezone === after.timezone
  );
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
  const { resultPreview: _preview, conversationId: _conversation, approval, ...metadata } = run;
  if (!approval) return metadata;
  const { messageId: _messageId, ...safeApproval } = approval;
  return { ...metadata, approval: safeApproval };
}

/**
 * Called when a person's account is deleted or disabled: their routines and
 * webhook endpoints stop (routines are disabled, endpoints answer 404) and
 * stay visible to admins, who can delete them or take them over by
 * re-creating them. Queued runs then fail because the creator has no usable
 * account. Enabling the account again does not turn them back on.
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

/** How often the scheduler re-reads every routine, in case it missed a change published by another process. */
export const SCHEDULE_REFRESH_MS = 5 * 60_000;
const POLL_MS = 5000;

/** When an enabled scheduled routine is next due; undefined for every other routine. */
const dueAt = (routine: Routine) =>
  routine.enabled && routine.trigger.type === "schedule" ? routine.nextRunAt : undefined;

/**
 * Retry delay after a routine's `failures`-th consecutive failure: one minute,
 * doubling, at most the full-refresh interval. Bounds reads and log lines for a
 * routine that keeps failing.
 */
export const retryDelay = (failures: number) => Math.min(MIN_INTERVAL_MS * 2 ** (failures - 1), SCHEDULE_REFRESH_MS);

/**
 * What a log line may say about an error. JSON parse errors quote the stored
 * text, which can hold a routine's private prompt, so their message is left out.
 */
function errorSummary(error: unknown): string {
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    if (cause instanceof SyntaxError) return "SyntaxError: the stored routine is not valid JSON.";
  }
  if (error instanceof Error) return `${error.name}: ${error.message}`.slice(0, 300);
  return "A non-error value was thrown.";
}

/**
 * Starts due scheduled routines. Every process polls, but it keeps the next
 * due time of each routine in memory, so a poll with nothing due reads
 * nothing: a routine is read only when it is due or a `routine.changed` event
 * (from any process) says it changed, and all routines are re-read every
 * SCHEDULE_REFRESH_MS in case an event was lost. Starting a run is
 * conditional on the routine's version, so processes never start one twice.
 *
 * A failure that belongs to one routine (its read, its stored schedule, its
 * run) is logged and retried with backoff without holding up the others.
 * Listing the routines failing is not per-routine: the poll stops and logs it.
 */
function createScheduler(ctx: AppContext, runs: ReturnType<typeof createRuns>) {
  let due: Map<string, number> | undefined;
  let loadedAt = 0;
  const changed = new Set<string>();
  /** Routines whose last attempt failed: how many times in a row, and when to try again. */
  const failing = new Map<string, { failures: number; retryAt: number }>();
  const unsubscribe = ctx.events.subscribe((event) => {
    if (event.type === "routine.changed") changed.add(event.routineId);
  });

  async function fire(doc: Doc<Routine>, now: number): Promise<number> {
    const routine = doc.data;
    if (routine.trigger.type !== "schedule" || routine.nextRunAt === undefined) throw new Error("The routine is not scheduled.");
    const cron = schedule(routine.trigger.cron, routine.trigger.timezone);
    // After downtime run only the most recent missed occurrence, then resume from now.
    const end = new Date(Math.floor(now / 1000) * 1000 + 1000);
    const latest = cron.previousRuns(1, end)[0]?.getTime() ?? routine.nextRunAt;
    const scheduled = Math.max(latest, routine.nextRunAt);
    const overlapPolicy = routine.overlapPolicy ?? "skip";
    const activeRuns = await listActiveRuns(ctx, routine.id);
    const pausedRuns = activeRuns.filter((r) => r.status === "awaiting_approval");
    let shouldTrigger = true;
    if (pausedRuns.length > 0) {
      if (overlapPolicy === "skip") {
        shouldTrigger = false;
      } else if (overlapPolicy === "cancel_previous") {
        for (const prior of pausedRuns) {
          let cancelled = !prior.conversationId;
          if (prior.conversationId) {
            cancelled = Boolean(
              await ctx.services.approvals?.cancelConversation(
                prior.conversationId,
                "Superseded by a newer scheduled run.",
                ...(prior.approval?.generation !== undefined ? [{ expectedGeneration: prior.approval.generation }] : []),
              ),
            );
          }
          if (cancelled) {
            await runs.failPausedRun(routine.id, prior.id, {
              generation: prior.approval?.generation ?? prior.lastGeneration ?? 1,
              error: "Superseded by a newer scheduled run.",
            });
          }
        }
      } else if (overlapPolicy === "allow") {
        if (pausedRuns.length >= MAX_PENDING_APPROVALS_PER_ROUTINE) shouldTrigger = false;
      }
    }
    if (shouldTrigger) {
      await runs.trigger(routine.id, { trigger: "schedule", dedupeKey: `sched:${routine.id}:${scheduled}` }, doc.version);
    }
    // At most one run a minute, also for routines saved before the API refused faster schedules.
    const nextRunAt = nextTime(cron, Math.max(now, scheduled + MIN_INTERVAL_MS - 1));
    await ctx.docs.put(doc.pk, doc.sk, { ...routine, nextRunAt }, { condition: { version: doc.version } });
    ctx.events.publish({ type: "routine.changed", routineId: routine.id });
    // That event is this write; reading it back would tell nothing new.
    changed.delete(routine.id);
    return nextRunAt;
  }

  /** Reads one due routine and starts it if it is still due. Returns when to look at it next, or undefined to forget it. */
  async function step(id: string, now: number): Promise<number | undefined> {
    const doc = await ctx.docs.get<Routine>(keys.workspace, keys.routine(id));
    const next = doc ? dueAt(doc.data) : undefined;
    // A stored value like "abc" or null would compare as never due or always due; treat it as a broken row.
    if (next !== undefined && !Number.isFinite(next)) throw new TypeError("The stored routine has no valid next run time.");
    if (next === undefined || next > now) return next;
    try {
      return await fire(doc!, now);
    } catch (error) {
      // Another process started it or the routine changed: read it again at the next poll.
      if (error instanceof ConditionFailedError) return -Infinity;
      throw error;
    }
  }

  function failed(id: string, now: number, error: unknown): number {
    const failures = (failing.get(id)?.failures ?? 0) + 1;
    const retryAt = now + retryDelay(failures);
    failing.set(id, { failures, retryAt });
    ctx.log("routines", "Could not schedule a routine; other routines are not affected. It will be retried.", {
      routineId: id, failures, retryInSeconds: (retryAt - now) / 1000, error: errorSummary(error),
    });
    return retryAt;
  }

  function recovered(id: string) {
    const entry = failing.get(id);
    if (!entry) return;
    failing.delete(id);
    ctx.log("routines", "Scheduling a routine works again.", { routineId: id, failuresBefore: entry.failures });
  }

  async function tick() {
    runs.startWorker();
    const now = ctx.now();
    if (!due || now - loadedAt >= SCHEDULE_REFRESH_MS || now < loadedAt) {
      const fresh = new Map<string, number>();
      for (const doc of await list(ctx)) {
        const id = doc.sk.slice(keys.routine("").length);
        let at: number | undefined;
        try {
          at = dueAt(doc.data);
        } catch {
          // A malformed row: step() reads it again, logs why it fails and backs off.
          at = -Infinity;
        }
        // A full re-read does not cut a failing routine's backoff short, but a clock
        // that stepped back must not stretch it beyond one retry delay from now.
        const backoff = failing.get(id);
        const retryAt = backoff ? Math.min(backoff.retryAt, now + retryDelay(backoff.failures)) : -Infinity;
        if (at !== undefined) fresh.set(id, Math.max(at, retryAt));
      }
      for (const id of failing.keys()) if (!fresh.has(id)) failing.delete(id);
      due = fresh;
      loadedAt = now;
    }
    // Changed routines are read again below. (A change the list above already saw costs one extra read.)
    for (const id of changed) due.set(id, -Infinity);
    changed.clear();
    let attempted = 0;
    let errors = 0;
    let lastError: unknown;
    for (const [id, at] of due) {
      const now = ctx.now();
      if (at > now) continue;
      attempted++;
      let next: number | undefined;
      try {
        next = await step(id, now);
        // Deleted or switched off: nothing to report as working again.
        if (next !== undefined) recovered(id);
      } catch (error) {
        errors++;
        lastError = error;
        next = failed(id, now, error);
      }
      if (next === undefined) {
        due.delete(id);
        failing.delete(id);
      } else due.set(id, next);
    }
    if (attempted > 1 && errors === attempted) {
      // Every routine failed: most likely the store, not the routines.
      ctx.log("routines", "Could not schedule any due routine; check the document store.", { routines: attempted, error: errorSummary(lastError) });
    }
  }

  let active: Promise<void> | undefined;
  const timer = setInterval(() => {
    active ??= tick().catch((error) => ctx.log("routines", "Could not poll scheduled routines; no routine is being started. Retrying at the next poll.", { error: errorSummary(error) })).finally(() => { active = undefined; });
  }, POLL_MS).unref();
  return {
    async stop() {
      clearInterval(timer);
      unsubscribe();
      await active;
    },
  };
}

const ManualRunBody = z.object({ idempotencyKey: z.string().optional(), routineUpdatedAt: z.number().optional() });

/**
 * The dedupe key of a manual run. A client sends one idempotency key per
 * press of Run now and repeats it when it retries that press, so a retry after
 * a lost response returns the first run instead of queuing a second. Keys are
 * scoped to the person who sent them; without one every request is a new run.
 */
function manualRunKey(userId: string, key: string | undefined, now: number) {
  if (key === undefined) return newId("manual", now);
  if (!/^[\x21-\x7e]{1,200}$/.test(key)) {
    throw new HttpError(400, "invalid_idempotency_key", "The idempotency key must be 1 to 200 printable characters without spaces.");
  }
  return `manual:${userId}:${key}`;
}

/** Routines one person may have. Each enabled schedule costs a poll and a bot run per occurrence. */
function routineLimit(env: Record<string, string | undefined>): number {
  const raw = env.BOTYARD_MAX_ROUTINES_PER_PERSON;
  if (raw === undefined || raw === "") return 50;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) throw new Error("BOTYARD_MAX_ROUTINES_PER_PERSON must be a positive whole number.");
  return value;
}

/**
 * Serializes one person's routine creations: each create rewrites this
 * document conditionally in the same transaction as the routine, so two
 * creates that both counted 49 cannot both succeed. It expires; an absent
 * document is claimed with an "absent" condition just the same.
 */
const quotaKey = (userId: string) => `routinequota#${userId}`;

/**
 * Remembers which routine a create with an idempotency key made, written in
 * the same transaction as the routine. Not under `routine#`, so listings of
 * routines never see it.
 */
type CreateRecord = { routineId: string; requestSha256: string };
const createRecordKey = (userId: string, key: string) => idempotencySk("routinecreate", userId, key);

/** The create body: a routine, and optionally the idempotency key for browsers that cannot send the header. */
const CreateBody = RoutineInput.extend({ idempotencyKey: IdempotencyKey.optional() });

type TriggerInput = z.output<typeof RoutineInput>["trigger"];
type Provisioned = NonNullable<RoutineWithWebhook["webhook"]>;

/** The trigger as stored. A webhook trigger without an endpoint gets `endpointId` once one is provisioned. */
function storedTrigger(input: TriggerInput, endpointId = ""): RoutineTrigger {
  if (input.type !== "webhook") return input;
  return { type: "webhook", endpointId: input.endpointId ?? endpointId };
}

/** What identifies a create request for idempotency. A supplied signing secret is never hashed into it. */
function requestShape(input: z.output<typeof RoutineInput>) {
  const trigger = input.trigger;
  if (trigger.type !== "webhook" || trigger.webhook?.secret === undefined) return input;
  const { secret: _secret, ...webhook } = trigger.webhook;
  return { ...input, trigger: { ...trigger, webhook: { ...webhook, secretSupplied: true } } };
}

/** Prepares the routine's own managed webhook endpoint so it commits atomically with the routine. */
function prepareProvisionEndpoint(ctx: AppContext, routine: Routine, viewer: Viewer, trigger: TriggerInput): { op: TransactOp; endpoint: Provisioned } {
  const webhooks = need(ctx, "webhooks");
  if (!webhooks.prepareProvisionForRoutine) {
    throw new HttpError(503, "service_unavailable", "Webhook triggers cannot be set up on this server.");
  }
  const config = trigger.type === "webhook" ? trigger.webhook : undefined;
  return webhooks.prepareProvisionForRoutine({
    routineId: routine.id,
    name: routine.name,
    enabled: routine.enabled,
    viewer,
    ownerId: routine.createdBy ?? viewer.userId,
    signature: config?.signature,
    idempotency: config?.idempotency,
    maxAttempts: config?.maxAttempts,
    secret: config?.secret,
    approvalMode: routine.approvalMode,
    approvalTtlSeconds: routine.approvalTtlSeconds,
    approvalTimeoutAction: routine.approvalTimeoutAction,
    approvalProfile: routine.approvalProfile,
  });
}

const routines: ServerModule = {
  name: "routines",
  setup(app, ctx) {
    const runs = createRuns(ctx);
    const maxPerPerson = routineLimit(ctx.config.env);
    ctx.services.routines = {
      trigger: runs.trigger,
      waitFor: runs.waitFor,
      getRun: runs.getRun,
      resumeRun: runs.resumeRun,
      failPausedRun: runs.failPausedRun,
      syncPausedRun: runs.syncPausedRun,
    };
    // When a person's account is deleted or disabled, their routines and webhooks stop running (admins can still see them).
    ctx.userDeletedHooks.push(async (userId) => void (await disableOwnedBy(ctx, userId)));
    const scheduler = createScheduler(ctx, runs);
    const payloadSweeper = startPayloadSweeper(ctx);
    ctx.onShutdown(async () => {
      await scheduler.stop();
      await payloadSweeper.stop();
      await runs.stop();
    }, "drain");

    const changed = (id: string) => ctx.events.publish({ type: "routine.changed", routineId: id });
    /**
     * Keeps a webhook endpoint in step with its routine. Best effort: the routine is saved
     * already, and the endpoint stays editable on its own page if this fails.
     */
    async function syncEndpoint(endpointId: string, routineId: string, patch: { name?: string; enabled?: boolean; ensureTarget?: boolean; viewer: Viewer }) {
      try {
        await ctx.services.webhooks?.syncForRoutine?.(endpointId, routineId, patch);
      } catch (error) {
        ctx.log("routines", "Could not update the routine's webhook endpoint.", { endpointId, routineId, error: String(error) });
      }
    }
    app.get("/api/routines", async (c) => {
      const viewer = viewerOf(c);
      return c.json({ items: (await list(ctx)).map((doc) => doc.data).filter((routine) => mayManage(viewer, routine.createdBy)) });
    });
    app.post("/api/routines/describe-cron", async (c) => {
      const input = await readJson(c, z.object({ cron: z.string(), timezone: z.string().default("UTC") }));
      return c.json(describeCron(input.cron, input.timezone, ctx.now()));
    });
    app.post("/api/routines", async (c) => {
      const { idempotencyKey: bodyKey, ...input } = await readJson(c, CreateBody);
      const viewer = viewerOf(c);
      const userId = viewer.userId;
      const enabled = input.enabled ?? true;
      const { trigger: triggerInput, ...fields } = input;
      // A retry after a lost response, sent with the same key, gets the routine the first request made.
      // Without a key every request is a new routine, so two identical routines can still be made on purpose.
      const key = idempotencyKeyOf(c, bodyKey);
      const record = key === undefined
        ? undefined
        : { sk: createRecordKey(userId, key), requestSha256: fingerprint({ ...requestShape(input), enabled }) };
      /** The answer to a retry: the routine this key already made, or undefined if it made none. */
      const replay = async () => {
        if (!record) return undefined;
        const earlier = await ctx.docs.get<CreateRecord>(keys.workspace, record.sk);
        if (!earlier) return undefined;
        if (earlier.data.requestSha256 !== record.requestSha256) {
          throw new HttpError(409, "idempotency_key_conflict", "This idempotency key was already used to create a different routine.");
        }
        const created = await ctx.docs.get<Routine>(keys.workspace, keys.routine(earlier.data.routineId));
        if (!created) throw new HttpError(409, "idempotency_key_used", "The routine this request created has since been deleted.");
        c.header("Idempotent-Replayed", "true");
        return c.json(created.data, 201);
      };
      const wantsEndpoint = triggerInput.type === "webhook" && triggerInput.endpointId === undefined;
      // The id is chosen up front so a provisioned endpoint can point at the routine in the same transaction.
      const id = newId("rtn", ctx.now());
      for (let attempt = 0; ; attempt++) {
        const replayed = await replay();
        if (replayed) return replayed;
        const now = ctx.now();
        const { routine, botCheck } = await validate(ctx, {
          ...fields,
          trigger: storedTrigger(triggerInput),
          enabled,
          id,
          createdBy: userId,
          createdAt: now,
          updatedAt: now,
        });
        const quota = await ctx.docs.get(keys.workspace, quotaKey(userId));
        const owned = (await list(ctx)).filter((doc) => doc.data.createdBy === userId).length;
        if (owned >= maxPerPerson) {
          throw new HttpError(409, "too_many_routines", `You already have ${owned} routines, the most one person can have. Delete one you no longer need first.`);
        }
        const extraOps: TransactOp[] = [];
        let provisioned: Provisioned | undefined;
        if (wantsEndpoint) {
          const prepared = prepareProvisionEndpoint(ctx, routine, viewer, triggerInput);
          provisioned = prepared.endpoint;
          routine.trigger = { type: "webhook", endpointId: provisioned.id };
          extraOps.push(prepared.op);
        } else if (routine.trigger.type === "webhook" && ctx.services.webhooks?.prepareAttachForRoutine) {
          const attached = await ctx.services.webhooks.prepareAttachForRoutine(routine.trigger.endpointId, routine.id, viewer);
          if (attached.op) extraOps.push(attached.op);
        }
        try {
          await ctx.docs.transact(keys.workspace, [
            botCheck,
            { type: "put", sk: keys.routine(routine.id), data: routine, condition: "absent" },
            { type: "put", sk: quotaKey(userId), data: { at: now }, condition: quota ? { version: quota.version } : "absent", expiresAt: now + 3_600_000 },
            ...extraOps,
            ...(record
              ? [{
                type: "put" as const, sk: record.sk, condition: "absent" as const, expiresAt: now + IDEMPOTENCY_TTL_MS,
                data: { routineId: routine.id, requestSha256: record.requestSha256 } satisfies CreateRecord,
              }]
              : []),
          ]);
        } catch (error) {
          // Another create by the same person (perhaps this very request, sent twice at once), or
          // a change to the bot or attached endpoint, got in first: look for the key's record and try again.
          if (error instanceof ConditionFailedError && attempt < 5) continue;
          if (error instanceof ConditionFailedError) {
            const replayed = await replay();
            if (replayed) return replayed;
          }
          throw error;
        }
        changed(routine.id);
        if (provisioned) {
          const body: RoutineWithWebhook = { ...routine, webhook: provisioned };
          return c.json(body, 201);
        }
        return c.json(routine, 201);
      }
    });
    app.get("/api/routines/:id", async (c) => c.json((await ownedRoutine(ctx, c, c.req.param("id"))).data));
    app.patch("/api/routines/:id", async (c) => {
      // The create schema defaults enabled to true. PATCH must preserve an omitted value.
      const { trigger: triggerPatch, ...patch } = await readJson(c, RoutinePatch.extend({ enabled: z.boolean().optional() }));
      const viewer = viewerOf(c);
      const routineId = c.req.param("id");
      // Only the fields in the patch change. If the routine changed since it was read (another
      // editor saved, the scheduler started a run, its bot was archived), apply the patch again
      // to the newer version instead of overwriting that change with the old one.
      for (let attempt = 0; ; attempt++) {
        const doc = await ownedRoutine(ctx, c, routineId);
        const before = doc.data;
        const previousEndpoint = before.trigger.type === "webhook" ? before.trigger.endpointId : undefined;
        // A webhook trigger without an endpoint keeps the one the routine has, or gets its own.
        const needsEndpoint = triggerPatch?.type === "webhook" && triggerPatch.endpointId === undefined && !previousEndpoint;
        const trigger = triggerPatch && storedTrigger(triggerPatch, previousEndpoint);
        // updatedAt is the version Run now checks, so every change moves it forward (also within one ms or behind a skewed clock).
        const next: Routine = { ...before, ...patch, ...(trigger && { trigger }), updatedAt: Math.max(ctx.now(), before.updatedAt + 1) };
        // Someone switched it on or off themselves: restoring the bot no longer decides it.
        // (An unchanged value resent with a save is not a choice.)
        if (patch.enabled !== undefined && patch.enabled !== before.enabled) delete next.pausedByArchive;
        // The pause belongs to the bot that was archived. Moved to another bot, the routine stays off,
        // and restoring that other bot (archived later or not) must not turn it on.
        if (patch.botId !== undefined && patch.botId !== before.botId) delete next.pausedByArchive;
        const { routine, botCheck } = await validate(ctx, next, before);
        const extraOps: TransactOp[] = [];
        let provisioned: Provisioned | undefined;
        let revokedEndpoint: string | undefined;
        if (needsEndpoint) {
          const prepared = prepareProvisionEndpoint(ctx, routine, viewer, triggerPatch);
          provisioned = prepared.endpoint;
          routine.trigger = { type: "webhook", endpointId: provisioned.id };
          extraOps.push(prepared.op);
        } else if (
          routine.trigger.type === "webhook" &&
          routine.trigger.endpointId !== previousEndpoint &&
          ctx.services.webhooks?.prepareAttachForRoutine
        ) {
          const attached = await ctx.services.webhooks.prepareAttachForRoutine(routine.trigger.endpointId, routine.id, viewer);
          if (attached.op) extraOps.push(attached.op);
        }
        // Leaving a previously managed webhook trigger (switched to schedule/manual or to another endpoint) revokes it atomically.
        const leavingPrevious =
          previousEndpoint !== undefined &&
          (routine.trigger.type !== "webhook" || routine.trigger.endpointId !== previousEndpoint);
        if (leavingPrevious && ctx.services.webhooks?.prepareRevokeForRoutine) {
          const revoked = await ctx.services.webhooks.prepareRevokeForRoutine(previousEndpoint, routine.id);
          if (revoked.op) {
            extraOps.push(revoked.op);
            revokedEndpoint = previousEndpoint;
          }
        }
        try {
          await ctx.docs.transact(keys.workspace, [
            botCheck,
            { type: "put", sk: doc.sk, data: routine, condition: { version: doc.version } },
            ...extraOps,
          ]);
        } catch (error) {
          if (error instanceof ConditionFailedError && attempt < 5) continue;
          throw error;
        }
        changed(routine.id);
        if (revokedEndpoint) {
          try {
            await ctx.services.webhooks?.finalizeRemovedForRoutine?.(revokedEndpoint);
          } catch (error) {
            ctx.log("routines", "Could not finish cleaning up a replaced webhook endpoint.", { endpointId: revokedEndpoint, error: String(error) });
          }
        }
        if (provisioned) {
          const body: RoutineWithWebhook = { ...routine, webhook: provisioned };
          return c.json(body);
        }
        if (
          routine.trigger.type === "webhook" &&
          routine.trigger.endpointId === previousEndpoint &&
          (routine.name !== before.name || routine.enabled !== before.enabled)
        ) {
          await syncEndpoint(routine.trigger.endpointId, routine.id, { name: routine.name, enabled: routine.enabled, viewer });
        }
        return c.json(routine);
      }
    });
    app.delete("/api/routines/:id", async (c) => {
      const routineId = c.req.param("id");
      for (let attempt = 0; ; attempt++) {
        const doc = await ownedRoutine(ctx, c, routineId);
        const managedEndpoint = doc.data.trigger.type === "webhook" ? doc.data.trigger.endpointId : undefined;
        let revokedEndpoint: string | undefined;
        const ops: TransactOp[] = [{ type: "delete", sk: doc.sk, condition: { version: doc.version } }];
        if (managedEndpoint && ctx.services.webhooks?.prepareRevokeForRoutine) {
          const revoked = await ctx.services.webhooks.prepareRevokeForRoutine(managedEndpoint, doc.data.id);
          if (revoked.op) {
            ops.push(revoked.op);
            revokedEndpoint = managedEndpoint;
          }
        }
        try {
          await ctx.docs.transact(keys.workspace, ops);
        } catch (error) {
          if (error instanceof ConditionFailedError && attempt < 5) continue;
          throw error;
        }
        await ctx.services.approvals?.cancelForResource("routine", doc.data.id, "The routine was deleted.");
        changed(doc.data.id);
        if (revokedEndpoint) {
          try {
            await ctx.services.webhooks?.finalizeRemovedForRoutine?.(revokedEndpoint);
          } catch (error) {
            ctx.log("routines", "Could not finish cleaning up the webhook endpoint of a deleted routine.", { endpointId: revokedEndpoint, error: String(error) });
          }
        }
        return c.json({ ok: true });
      }
    });
    app.post("/api/routines/:id/run", async (c) => {
      const { data } = await ownedRoutine(ctx, c, c.req.param("id"));
      // The body may be absent (older clients). The header is accepted too, for same-origin and API callers;
      // cross-origin apps use the body because CORS preflight allows only authorization and content-type.
      // Read by content, not Content-Type: a key must never be dropped because of how the type was spelled.
      const body = (await c.req.text()).trim() ? await readJson(c, ManualRunBody) : {};
      const header = c.req.header("idempotency-key");
      if (body.idempotencyKey !== undefined && header !== undefined && header !== body.idempotencyKey) {
        throw new HttpError(400, "invalid_idempotency_key", "The idempotency key in the body and the Idempotency-Key header differ. Send one key.");
      }
      const dedupeKey = manualRunKey(viewerOf(c).userId, body.idempotencyKey ?? header, ctx.now());
      const { run, created } = await runs.submit(data, { trigger: "manual", dedupeKey }, { ifUpdatedAt: body.routineUpdatedAt });
      // A retry of the same press (lost response, double submit) gets the run it already queued.
      if (!created) c.header("Idempotent-Replayed", "true");
      return c.json(runView(viewerOf(c), data, run), 202);
    });
    app.get("/api/routines/:id/runs", async (c) => {
      const viewer = viewerOf(c);
      const { data } = await ownedRoutine(ctx, c, c.req.param("id"));
      const limit = c.req.query("limit");
      const page = await ctx.docs.query<StoredRun>(keys.routineRuns(data.id), {
        prefix: keys.routineRun(""), reverse: true, cursor: c.req.query("cursor"), limit: limit === undefined ? 100 : Number(limit),
      });
      // Repair runs whose job ended without an outcome, then show lagging ones as their job stands.
      const items = await Promise.all(
        page.items.map(async (doc) => {
          const reconciled = await runs.reconcile(doc);
          return runView(viewer, data, await runs.present(RoutineRun.parse(reconciled), reconciled.currentJobId));
        }),
      );
      return c.json({ items, cursor: page.cursor });
    });
  },
};
export default routines;
