import { createHash } from "node:crypto";
import {
  ConditionFailedError, KEY_PATTERN, RoutineRun, expandTemplate, keys, newId,
  type Doc, type Job, type Routine, type RoutineTriggerRequest,
} from "@botyard/core";
import { HttpError, need, notFound, type AppContext } from "../../context.ts";
import { update } from "../../lib/http.ts";
import { creatorRefusal } from "../webhooks/owners.ts";

const retention = 90 * 86_400_000;
const WAIT_FALLBACK_POLL_MS = 2500;
type StoredRun = RoutineRun & { name: string; prompt: string; payload?: unknown; payloadKey?: string; summaryPending?: boolean };
type RunJob = { routineId: string; runId: string; reservationId: string };

function marker(key: string, digest: string) {
  // Keep ordinary occurrence keys readable, including scheduler and delivery keys.
  const raw = keys.routineDedupe(key);
  return KEY_PATTERN.test(raw) && !key.startsWith("sha256:") ? raw : keys.routineDedupe(`sha256:${digest}`);
}

function publish(ctx: AppContext, run: RoutineRun) {
  ctx.events.publish({ type: "routine.run", routineId: run.routineId, runId: run.id, status: run.status });
}

export async function getRoutine(ctx: AppContext, id: string) {
  const routine = await ctx.docs.get<Routine>(keys.workspace, keys.routine(id));
  if (!routine) throw notFound("Routine");
  return routine;
}

async function getRun(ctx: AppContext, routineId: string, runId: string) {
  const doc = await ctx.docs.get<StoredRun>(keys.routineRuns(routineId), keys.routineRun(runId));
  if (!doc) throw notFound("Routine run");
  return doc;
}

// Both the caller and a worker can finish admission. A visible run therefore
// always has a durable queue job, even if the caller dies between stores.
async function admit(ctx: AppContext, job: RunJob) {
  const pk = keys.routineRuns(job.routineId);
  const reservation = await ctx.docs.get<StoredRun>(pk, job.reservationId);
  if (reservation?.data.id === job.runId) {
    const run = reservation.data;
    const digest = job.reservationId.slice("pending#".length);
    const expiresAt = run.queuedAt + retention;
    try {
      await ctx.docs.transact(pk, [
        { type: "put", sk: marker(run.dedupeKey, digest), data: { runId: run.id }, condition: "absent", expiresAt },
        { type: "put", sk: keys.routineRun(run.id), data: run, condition: "absent", expiresAt },
        { type: "delete", sk: reservation.sk, condition: { version: reservation.version } },
      ]);
      publish(ctx, run);
    } catch (error) {
      if (!(error instanceof ConditionFailedError)) throw error;
    }
  }
  return getRun(ctx, job.routineId, job.runId);
}

export function createRuns(ctx: AppContext) {
  let worker: { stop(): Promise<void> } | undefined;
  function startWorker() {
    const queue = need(ctx, "queue");
    worker ??= queue.process<RunJob>("routines", (job, jobContext) => execute(ctx, job, jobContext?.signal), {
      async onFailed(job, error) {
        const doc = await admit(ctx, job.payload as RunJob);
        if (terminal(doc.data)) await summarize(ctx, doc);
        else await finish(ctx, doc, { status: "failed", error: failureText(error) });
      },
    });
    return queue;
  }

  async function submit(routine: Routine, request: RoutineTriggerRequest) {
    const queue = startWorker();
    const routineId = routine.id;
    const pk = keys.routineRuns(routineId);
    const digest = createHash("sha256").update(request.dedupeKey).digest("hex");
    const reservationId = `pending#${digest}`;
    const markerKey = marker(request.dedupeKey, digest);
    async function existing() {
      const prior = await ctx.docs.get<{ runId: string }>(pk, markerKey);
      if (prior) return RoutineRun.parse((await getRun(ctx, routineId, prior.data.runId)).data);
    }
    const prior = await existing();
    if (prior) return { run: prior, created: false };

    const queuedAt = ctx.now();
    const id = newId("run", queuedAt);
    const candidate: StoredRun = {
      id, routineId, botId: routine.botId, status: "queued", trigger: request.trigger,
      dedupeKey: request.dedupeKey, queuedAt, name: routine.name, prompt: routine.prompt,
    };
    if (request.trigger === "webhook" && request.payload !== undefined) {
      const bytes = Buffer.from(JSON.stringify(request.payload));
      if (bytes.length > 4096) {
        candidate.payloadKey = `routines/${routineId}/${id}/payload.json`;
        await ctx.objects.put(candidate.payloadKey, bytes, { contentType: "application/json" });
      } else candidate.payload = request.payload;
    }
    let runId = id;
    try {
      await ctx.docs.transact(pk, [
        { type: "check", sk: markerKey, condition: "absent" },
        { type: "put", sk: reservationId, data: candidate, condition: "absent", expiresAt: queuedAt + retention },
      ]);
    } catch (error) {
      if (!(error instanceof ConditionFailedError)) throw error;
      if (candidate.payloadKey) await ctx.objects.delete(candidate.payloadKey);
      const pending = await ctx.docs.get<StoredRun>(pk, reservationId);
      if (!pending) {
        const first = await existing();
        if (!first) throw error;
        return { run: first, created: false };
      }
      runId = pending.data.id;
    }
    const job = { routineId, runId, reservationId };
    await queue.enqueue("routines", job, { id: runId, maxAttempts: 2 });
    const doc = await admit(ctx, job);
    return { run: RoutineRun.parse(doc.data), created: runId === id };
  }

  return {
    submit, startWorker, stop: async () => { await worker?.stop(); },
    async trigger(id: string, request: RoutineTriggerRequest, scheduledVersion?: number) {
      const { data, version } = await getRoutine(ctx, id);
      if (scheduledVersion !== undefined && scheduledVersion !== version) throw new ConditionFailedError();
      if (!data.enabled) throw new HttpError(409, "routine_disabled", "The routine is disabled.");
      return submit(data, request);
    },
    async getRun(id: string, runId: string): Promise<RoutineRun | null> {
      const doc = await ctx.docs.get<StoredRun>(keys.routineRuns(id), keys.routineRun(runId));
      return doc ? RoutineRun.parse(doc.data) : null;
    },
    async waitFor(id: string, runId: string, timeoutMs = 600_000, signal?: AbortSignal) {
      const throwIfAborted = () => {
        if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
        if (ctx.shutdownSignal.aborted) {
          throw ctx.shutdownSignal.reason ?? new HttpError(503, "shutting_down", "The server is shutting down.");
        }
      };
      throwIfAborted();
      let woke: (() => void) | undefined;
      let pendingEvent = false;
      const unsubscribe = ctx.events.subscribe((event) => {
        if (
          event.type === "routine.run" &&
          event.routineId === id &&
          event.runId === runId &&
          (event.status === "succeeded" || event.status === "failed")
        ) {
          pendingEvent = true;
          const notify = woke;
          woke = undefined;
          notify?.();
        }
      });
      const deadline = performance.now() + timeoutMs;
      try {
        for (;;) {
          throwIfAborted();
          pendingEvent = false;
          const { data } = await getRun(ctx, id, runId);
          if (terminal(data)) return RoutineRun.parse(data);
          const remaining = deadline - performance.now();
          if (remaining <= 0) throw new HttpError(504, "timeout", "Timed out waiting for the routine run.");
          if (pendingEvent) continue;
          await new Promise<void>((resolve, reject) => {
            const onAbort = () => {
              cleanup();
              try {
                throwIfAborted();
              } catch (error) {
                reject(error);
              }
            };
            const onWake = () => {
              cleanup();
              resolve();
            };
            const timer = setTimeout(onWake, Math.min(WAIT_FALLBACK_POLL_MS, remaining));
            timer.unref();
            const cleanup = () => {
              clearTimeout(timer);
              if (woke === onWake) woke = undefined;
              signal?.removeEventListener("abort", onAbort);
              ctx.shutdownSignal.removeEventListener("abort", onAbort);
            };
            woke = onWake;
            signal?.addEventListener("abort", onAbort, { once: true });
            ctx.shutdownSignal.addEventListener("abort", onAbort, { once: true });
            if (signal?.aborted || ctx.shutdownSignal.aborted) onAbort();
            else if (pendingEvent) onWake();
          });
        }
      } finally {
        unsubscribe();
      }
    },
  };
}

function terminal(run: RoutineRun) {
  return run.status === "succeeded" || run.status === "failed";
}

function failureText(error: unknown) {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return message.slice(0, 2000) || "The bot run failed.";
}

async function summarize(ctx: AppContext, doc: Doc<StoredRun>) {
  const run = doc.data;
  // Repair the cross-partition summary if a worker died after writing the terminal run.
  if (!run.summaryPending) return;
  const at = run.finishedAt;
  const status = run.status;
  if (at === undefined || (status !== "succeeded" && status !== "failed")) return;
  let changed = false;
  await update<Routine>(ctx.docs, keys.workspace, keys.routine(run.routineId), (routine) => {
    changed = false;
    if (!routine || (routine.lastRunAt ?? -Infinity) > at) return null;
    if (routine.lastRunAt === at && routine.lastRunStatus === status) return null;
    changed = true;
    return { ...routine, lastRunAt: at, lastRunStatus: status };
  });
  if (changed) ctx.events.publish({ type: "routine.changed", routineId: run.routineId });
  try {
    await ctx.docs.put(doc.pk, doc.sk, { ...run, summaryPending: false }, { condition: { version: doc.version }, expiresAt: doc.expiresAt });
  } catch (error) {
    if (!(error instanceof ConditionFailedError)) throw error;
  }
}

async function finish(ctx: AppContext, doc: Doc<StoredRun>, outcome:
  { status: "failed"; error: string } | { status: "succeeded"; conversationId: string; resultPreview: string }) {
  const run = { ...doc.data, ...outcome, finishedAt: ctx.now(), summaryPending: true };
  // A reclaimed job owns a newer version. Its predecessor cannot overwrite it.
  const finished = await ctx.docs.put(doc.pk, doc.sk, run, { condition: { version: doc.version }, expiresAt: doc.expiresAt });
  publish(ctx, run);
  await summarize(ctx, finished);
}

async function execute(ctx: AppContext, job: Job<RunJob>, signal?: AbortSignal) {
  const doc = await admit(ctx, job.payload);
  if (terminal(doc.data)) return summarize(ctx, doc);
  // Redelivery of a running job repeats the bot call (at least once).
  const active = await ctx.docs.put(doc.pk, doc.sk, {
    ...doc.data, status: "running" as const, startedAt: doc.data.startedAt ?? ctx.now(),
  }, { condition: { version: doc.version }, expiresAt: doc.expiresAt });
  const run = active.data;
  publish(ctx, run);
  const routine = (await ctx.docs.get<Routine>(keys.workspace, keys.routine(run.routineId)))?.data;
  if (!routine) {
    return finish(ctx, active, { status: "failed", error: "The routine was deleted before it ran." });
  }
  // The run belongs to the routine's creator; it never runs for someone whose account is deleted or disabled.
  const refusal = await creatorRefusal(ctx, routine.createdBy, "routine");
  if (refusal) return finish(ctx, active, { status: "failed", error: refusal });
  let result;
  try {
    let payload = run.payload;
    if (run.payloadKey) {
      const object = await ctx.objects.get(run.payloadKey);
      if (!object) throw new Error("The routine payload is missing.");
      payload = JSON.parse(new TextDecoder().decode(await object.bytes()));
    }
    result = await need(ctx, "runner").run({
      botId: run.botId, prompt: expandTemplate(run.prompt, payload),
      trigger: { type: "routine", ref: run.id }, title: `${run.name} — ${new Date(run.queuedAt).toISOString().slice(0, 10)}`,
      ...(routine.createdBy ? { ownerId: routine.createdBy } : {}),
      ...(signal ? { signal } : {}),
    });
  } catch (error) {
    if (job.attempts >= job.maxAttempts) {
      await finish(ctx, active, { status: "failed", error: failureText(error) });
    }
    throw error;
  }
  await finish(ctx, active, { status: "succeeded", conversationId: result.conversationId, resultPreview: result.text.slice(0, 500) });
}
