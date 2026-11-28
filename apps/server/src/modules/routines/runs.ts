import { createHash } from "node:crypto";
import { z } from "zod";
import {
  ConditionFailedError, KEY_PATTERN, RoutineRun, expandTemplate, keys, newId,
  type Doc, type Job, type Routine, type RoutineTriggerRequest,
} from "@botyard/core";
import { HttpError, need, notFound, type AppContext } from "../../context.ts";
import { update } from "../../lib/http.ts";
import { creatorRefusal } from "../webhooks/owners.ts";

const retention = 90 * 86_400_000;
const WAIT_FALLBACK_POLL_MS = 2500;
export type StoredRun = RoutineRun & { name: string; prompt: string; payload?: unknown; payloadKey?: string; summaryPending?: boolean };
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
      // The queue retries this until it returns, so the run always ends up terminal.
      async onFailed(job, error) {
        let doc;
        try {
          doc = await admit(ctx, job.payload as RunJob);
        } catch (lookupError) {
          // The run expired: nothing is left to record, and retrying would never end.
          if (lookupError instanceof HttpError && lookupError.status === 404) return;
          throw lookupError;
        }
        if (terminal(doc.data)) await summarize(ctx, doc);
        else if (!(await recover(ctx, doc))) await finish(ctx, doc, { status: "failed", error: failureText(error) });
      },
    });
    return queue;
  }

  /**
   * `ifUpdatedAt`: the routine version the caller saw. A repeat of a dedupe key
   * still returns its run, but a new run of a routine that changed since then is
   * refused, so nobody runs a version they were not shown. The run copies its
   * settings from `routine`, the same read this compares.
   */
  async function submit(routine: Routine, request: RoutineTriggerRequest, opts: { ifUpdatedAt?: number } = {}) {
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
    if (opts.ifUpdatedAt !== undefined && opts.ifUpdatedAt !== routine.updatedAt) {
      // A reservation is an earlier request for this key that did not finish: completing it, with the
      // settings it was reserved with, is a retry. Nothing below may reserve this changed version for it.
      const pending = await ctx.docs.get<StoredRun>(pk, reservationId);
      // One about to expire could vanish before admission, leaving a job without a run: treat it as gone.
      if (pending && (pending.expiresAt === undefined || pending.expiresAt - ctx.now() > 60_000)) {
        const job = { routineId, runId: pending.data.id, reservationId };
        await queue.enqueue("routines", job, { id: job.runId, maxAttempts: 2 });
        return { run: RoutineRun.parse((await admit(ctx, job)).data), created: false };
      }
      // Admission deletes the reservation in the transaction that writes the marker, so reading
      // the reservation and then the marker again sees a press admitted meanwhile.
      const admitted = await existing();
      if (admitted) return { run: admitted, created: false };
      throw new HttpError(409, "routine_changed", "The routine changed after this page loaded it, so the run was not started. Check the current version and press Run now again.");
    }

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

  /**
   * The run as its queue job says it stands, for a run document that has not
   * caught up (old data, or a process that died between the queue's write and
   * the run's). Nothing is written; the next attempt or failure handler does that.
   * - The job went back to the queue: a failed attempt waits for its retry and nobody runs it.
   * - The lease of a running job expired: its worker stopped. With attempts left
   *   it waits for a worker; on its last attempt the queue fails it when it next looks.
   * - The job failed: so did the run.
   */
  async function present(run: RoutineRun): Promise<RoutineRun> {
    if (terminal(run)) return run;
    const job = await need(ctx, "queue").get("routines", run.id);
    if (!job) return run;
    const failed = (fallback: string): RoutineRun => ({ ...run, status: "failed", error: run.error ?? job.lastError ?? fallback });
    if (job.status === "failed") return failed("The run stopped without recording a result.");
    if (run.status !== "running") return run;
    if (job.status === "queued") return { ...run, status: "queued", ...(run.error ?? job.lastError ? { error: run.error ?? job.lastError } : {}) };
    if (job.status === "running" && job.availableAt <= ctx.now()) {
      return job.attempts >= job.maxAttempts ? failed("The worker stopped before the run finished.") : { ...run, status: "queued" };
    }
    return run;
  }

  /**
   * Ends a run whose queue job ended or expired without recording an outcome.
   * The queue now retries its failure handler, so this repairs runs left
   * running by older versions. A failed repair is logged and the run shown as it is.
   */
  async function reconcile(doc: Doc<StoredRun>): Promise<StoredRun> {
    try {
      if (terminal(doc.data)) {
        // Finish a summary whose write failed after the run was recorded (here or by a worker).
        if (doc.data.summaryPending) await summarize(ctx, doc);
        return doc.data;
      }
      const job = await need(ctx, "queue").get("routines", doc.data.id);
      if (job && (job.status === "queued" || job.status === "running")) return doc.data;
      if (!(await recover(ctx, doc))) {
        await finish(ctx, doc, { status: "failed", error: job?.lastError ?? "The run stopped without recording a result." });
      }
    } catch (error) {
      if (!(error instanceof ConditionFailedError)) {
        ctx.log("routines", "Could not repair a routine run.", { routineId: doc.data.routineId, runId: doc.data.id, error: String(error) });
      }
    }
    return (await getRun(ctx, doc.data.routineId, doc.data.id)).data;
  }

  return {
    submit, startWorker, present, reconcile, stop: async () => { await worker?.stop(); },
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

type Outcome = { status: "failed"; error: string } | { status: "succeeded"; conversationId: string; resultPreview: string };

/**
 * Where a bot's answer is kept when the run document could not record it. The
 * object store is a separate backend, so a document-store outage does not also
 * lose the answer, and the next attempt records it instead of asking the bot again.
 */
const answerKey = (run: RoutineRun) => `routines/${run.routineId}/${run.id}/answer.json`;
const SavedAnswer = z.object({ conversationId: z.string(), resultPreview: z.string(), finishedAt: z.number() });

async function record(ctx: AppContext, doc: Doc<StoredRun>, outcome: Outcome, finishedAt: number) {
  // A retry that succeeds drops the earlier attempt's error.
  const { error: _earlier, ...rest } = doc.data;
  const run = { ...(outcome.status === "succeeded" ? rest : doc.data), ...outcome, finishedAt, summaryPending: true };
  // A reclaimed job owns a newer version. Its predecessor cannot overwrite it.
  try {
    const finished = await ctx.docs.put(doc.pk, doc.sk, run, { condition: { version: doc.version }, expiresAt: doc.expiresAt });
    publish(ctx, run);
    return finished;
  } catch (error) {
    if (outcome.status === "succeeded" && !(error instanceof ConditionFailedError)) {
      const { conversationId, resultPreview } = outcome;
      const bytes = Buffer.from(JSON.stringify({ conversationId, resultPreview, finishedAt }));
      try {
        await ctx.objects.put(answerKey(run), bytes, { contentType: "application/json" });
      } catch (saveError) {
        // Without the answer saved, a retry runs the bot again (at least once).
        ctx.log("routines", "Could not save a routine run's answer for a retry.", { routineId: run.routineId, runId: run.id, error: String(saveError) });
      }
    }
    throw error;
  }
}

async function finish(ctx: AppContext, doc: Doc<StoredRun>, outcome: Outcome) {
  await summarize(ctx, await record(ctx, doc, outcome, ctx.now()));
}

/**
 * Records an answer an earlier attempt got from the bot but could not store.
 * False when there is none. When a saved answer may exist but cannot be read
 * now (the store is down, or its body read was cut off) this throws without
 * recording anything: the job is retried, and the bot is not asked again while
 * its answer may still be there.
 */
async function recover(ctx: AppContext, doc: Doc<StoredRun>) {
  // An answer exists only after the bot was called, which only a running run does.
  if (doc.data.status !== "running") return false;
  const key = answerKey(doc.data);
  const object = await ctx.objects.get(key);
  if (!object) return false;
  const bytes = await object.bytes();
  const answer = SavedAnswer.safeParse(parseJson(bytes));
  let outcome: Outcome;
  let finishedAt: number;
  if (answer.success) {
    ({ finishedAt } = answer.data);
    outcome = { status: "succeeded", conversationId: answer.data.conversationId, resultPreview: answer.data.resultPreview };
  } else {
    // The bot did answer; running it again would repeat that work. The answer is lost, so say so.
    ctx.log("routines", "A saved routine answer is unreadable; the run is marked failed.", { routineId: doc.data.routineId, runId: doc.data.id });
    finishedAt = ctx.now();
    outcome = { status: "failed", error: "The bot answered, but its answer could not be saved or read back. Check the bot's conversations for it." };
  }
  const finished = await record(ctx, doc, outcome, finishedAt);
  try {
    await ctx.objects.delete(key);
  } catch (error) {
    ctx.log("routines", "Could not remove a recovered routine answer.", { routineId: doc.data.routineId, runId: doc.data.id, error: String(error) });
  }
  await summarize(ctx, finished);
  return true;
}

function parseJson(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return undefined;
  }
}

/**
 * After a failed attempt the queue holds the job until its retry is due, and
 * no worker is running it: the run says so (queued again, with the attempt's
 * error) instead of "running" until a worker takes it again.
 */
async function awaitRetry(ctx: AppContext, doc: Doc<StoredRun>, error: unknown) {
  const run: StoredRun = { ...doc.data, status: "queued", error: failureText(error) };
  try {
    await ctx.docs.put(doc.pk, doc.sk, run, { condition: { version: doc.version }, expiresAt: doc.expiresAt });
  } catch (writeError) {
    // A reclaimed job owns a newer version. Otherwise the retry still happens; only the history is behind.
    if (writeError instanceof ConditionFailedError) return;
    ctx.log("routines", "Could not record a routine run's failed attempt.", { routineId: run.routineId, runId: run.id, error: String(writeError) });
    return;
  }
  publish(ctx, run);
}

async function execute(ctx: AppContext, job: Job<RunJob>, signal?: AbortSignal) {
  const doc = await admit(ctx, job.payload);
  if (terminal(doc.data)) return summarize(ctx, doc);
  if (await recover(ctx, doc)) return;
  // Otherwise redelivery of a running job repeats the bot call (at least once): the earlier attempt
  // failed, or stopped before the bot answered or before its answer was saved. Every attempt, a retry
  // or a reclaim after a worker died, starts now: startedAt is this attempt's start.
  const active = await ctx.docs.put(doc.pk, doc.sk, {
    ...doc.data, status: "running" as const, startedAt: ctx.now(),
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
    // A throw is retried by the queue; after the last attempt its failure handler fails the run.
    if (job.attempts < job.maxAttempts) await awaitRetry(ctx, active, error);
    throw error;
  }
  await finish(ctx, active, { status: "succeeded", conversationId: result.conversationId, resultPreview: result.text.slice(0, 500) });
}
