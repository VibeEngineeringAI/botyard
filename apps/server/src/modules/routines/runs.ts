import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import {
  ConditionFailedError, KEY_PATTERN, RoutineRun, expandTemplate, keys, newId,
  type ApprovalSource, type BotRunRequest, type Doc, type Job, type ResumeDispatchOutcome, type Routine, type RoutineTriggerRequest, type TransactOp,
} from "@botyard/core";
import { HttpError, need, notFound, type AppContext } from "../../context.ts";
import { update } from "../../lib/http.ts";
import { flushPendingResume, resolveApprovalTtlMs, settleResumingApproval } from "../chat/approvals.ts";
import { rejectedBeforeExecution } from "../webhooks/execution.ts";
import { creatorRefusal } from "../webhooks/owners.ts";
import {
  PAYLOAD_OBJECT_METADATA,
  PAYLOAD_UPLOAD_CLAIM_TTL_MS,
  RUN_RETENTION_MS,
  deletePayload,
  payloadKey,
  payloadOwnerKey,
  type PayloadOwnerDoc,
} from "./retention.ts";

const retention = RUN_RETENTION_MS;
const WAIT_FALLBACK_POLL_MS = 2500;
export type StoredRun = RoutineRun & {
  name: string;
  prompt: string;
  payload?: unknown;
  payloadKey?: string;
  summaryPending?: boolean;
  currentJobId?: string;
  lastGeneration?: number;
  /** Generation of the latest resumed execution attempt, preventing silent replay of approved side effects on retry. */
  resumeStartedGen?: number;
  /** Whether initial webhook execution could already have called a tool. */
  webhookStarted?: boolean;
  webhookSource?: Extract<ApprovalSource, { kind: "webhook" }>;
};
type RunJob = {
  routineId: string;
  runId: string;
  reservationId: string;
  resume?: { generation: number; conversationId: string; messageId: string };
};
export type ActiveRunEntry = { runId: string; status: "queued" | "running" | "awaiting_approval"; queuedAt: number };
export type ActiveRunsDoc = { runs: ActiveRunEntry[] };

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

/** Tracks every non-terminal run of a routine inside `routine#<routineId>` `sk: "active"`. */
async function syncActiveRun(ctx: AppContext, routineId: string, run: Pick<RoutineRun, "id" | "status" | "queuedAt">): Promise<void> {
  const pk = keys.routineRuns(routineId);
  for (let attempt = 0; attempt < 8; attempt++) {
    const doc = await ctx.docs.get<ActiveRunsDoc>(pk, keys.routineActive);
    const current = doc?.data.runs ?? [];
    const filtered = current.filter((entry) => entry.runId !== run.id);
    const nextRuns: ActiveRunEntry[] = terminal(run)
      ? filtered
      : [...filtered, { runId: run.id, status: run.status as ActiveRunEntry["status"], queuedAt: run.queuedAt }];
    try {
      await ctx.docs.put(pk, keys.routineActive, { runs: nextRuns } satisfies ActiveRunsDoc, {
        condition: doc ? { version: doc.version } : "absent",
      });
      return;
    } catch (error) {
      if (!(error instanceof ConditionFailedError)) throw error;
    }
  }
}

/** Reads and prunes live (non-terminal) active runs for `routineId` for overlap policy decisions. */
export async function listActiveRuns(ctx: AppContext, routineId: string): Promise<StoredRun[]> {
  const pk = keys.routineRuns(routineId);
  const doc = await ctx.docs.get<ActiveRunsDoc>(pk, keys.routineActive);
  if (!doc?.data.runs.length) return [];
  const live: StoredRun[] = [];
  const pruned: ActiveRunEntry[] = [];
  let dirty = false;
  for (const entry of doc.data.runs) {
    const runDoc = await ctx.docs.get<StoredRun>(pk, keys.routineRun(entry.runId));
    if (!runDoc || terminal(runDoc.data)) {
      dirty = true;
      continue;
    }
    live.push(runDoc.data);
    pruned.push({
      runId: runDoc.data.id,
      status: runDoc.data.status as ActiveRunEntry["status"],
      queuedAt: runDoc.data.queuedAt,
    });
    if (runDoc.data.status !== entry.status) dirty = true;
  }
  if (dirty) {
    await ctx.docs.put(pk, keys.routineActive, { runs: pruned } satisfies ActiveRunsDoc, {
      condition: { version: doc.version },
    }).catch(() => undefined);
  }
  return live;
}

async function releaseUploadClaim(ctx: AppContext, pk: string, claim: Doc<PayloadOwnerDoc>): Promise<boolean> {
  try {
    return await ctx.docs.delete(pk, claim.sk, { condition: { version: claim.version } });
  } catch (error) {
    if (error instanceof ConditionFailedError) return false;
    ctx.log("routines", "Could not release a routine payload upload claim; it will expire automatically.", {
      pk,
      sk: claim.sk,
      error: error instanceof Error ? `${error.name}: ${error.message}`.slice(0, 300) : String(error),
    });
    return false;
  }
}

export const ADMIT_MAX_ATTEMPTS = 12;
const ADMIT_BASE_BACKOFF_MS = 5;
const ADMIT_MAX_BACKOFF_MS = 100;

function throwIfAdmitAborted(ctx: AppContext, signal?: AbortSignal): void {
  if (ctx.shutdownSignal.aborted) {
    throw new HttpError(503, "shutting_down", "The server is shutting down.");
  }
  if (signal?.aborted) {
    throw signal.reason ?? new DOMException("Aborted", "AbortError");
  }
}

// Both the caller and a worker can finish admission. A visible run therefore
// always has a durable queue job, even if the caller dies between stores.
async function admit(ctx: AppContext, job: RunJob, signal?: AbortSignal) {
  const pk = keys.routineRuns(job.routineId);
  let lastConflict: ConditionFailedError | undefined;
  for (let attempt = 0; attempt < ADMIT_MAX_ATTEMPTS; attempt++) {
    throwIfAdmitAborted(ctx, signal);
    const reservation = await ctx.docs.get<StoredRun>(pk, job.reservationId);
    if (reservation?.data.id !== job.runId) return getRun(ctx, job.routineId, job.runId);
    const run = reservation.data;
    const digest = job.reservationId.slice("pending#".length);
    const expiresAt = run.queuedAt + retention;
    try {
      const activeDoc = await ctx.docs.get<ActiveRunsDoc>(pk, keys.routineActive);
      const nextActive: ActiveRunEntry[] = [
        ...(activeDoc?.data.runs ?? []).filter((e) => e.runId !== run.id),
        { runId: run.id, status: "queued", queuedAt: run.queuedAt },
      ];
      const ops: TransactOp[] = [
        { type: "put", sk: marker(run.dedupeKey, digest), data: { runId: run.id }, condition: "absent", expiresAt },
        { type: "put", sk: keys.routineRun(run.id), data: run, condition: "absent", expiresAt },
        { type: "delete", sk: reservation.sk, condition: { version: reservation.version } },
        { type: "put", sk: keys.routineActive, data: { runs: nextActive } satisfies ActiveRunsDoc, condition: activeDoc ? { version: activeDoc.version } : "absent" },
        ...(run.payloadKey ? [{ type: "delete" as const, sk: payloadOwnerKey(run.id) }] : []),
      ];
      await ctx.docs.transact(pk, ops);
      publish(ctx, run);
      return getRun(ctx, job.routineId, job.runId);
    } catch (error) {
      if (!(error instanceof ConditionFailedError)) throw error;
      lastConflict = error;
      // If another caller or worker already admitted this run, return it immediately without backing off.
      const existing = await ctx.docs.get<StoredRun>(pk, keys.routineRun(job.runId));
      if (existing) return existing;
      // Another admission can change the active list while this reservation still needs its own run.
      if (attempt + 1 < ADMIT_MAX_ATTEMPTS) {
        const cap = Math.min(ADMIT_MAX_BACKOFF_MS, ADMIT_BASE_BACKOFF_MS * 2 ** attempt);
        const delayMs = Math.max(1, Math.round(cap * (0.5 + Math.random() / 2)));
        const abort = signal ? AbortSignal.any([ctx.shutdownSignal, signal]) : ctx.shutdownSignal;
        try {
          await delay(delayMs, undefined, { signal: abort, ref: false });
        } catch (error) {
          throwIfAdmitAborted(ctx, signal);
          throw error;
        }
      }
    }
  }
  throwIfAdmitAborted(ctx, signal);
  // Contention exhausted the retry budget. Never fall through to a false 404 while the reservation is still pending.
  const remaining = await ctx.docs.get<StoredRun>(pk, job.reservationId);
  if (remaining?.data.id !== job.runId) return getRun(ctx, job.routineId, job.runId);
  throw lastConflict ?? new ConditionFailedError("Routine run admission contended.");
}

/** Finish only a previously reserved submission. Recovery never allocates a new run id. */
export async function recoverSubmittedRunId(ctx: AppContext, routineId: string, dedupeKey: string, allowEnqueue: boolean) {
  const pk = keys.routineRuns(routineId);
  const digest = createHash("sha256").update(dedupeKey).digest("hex");
  const reservationId = "pending#" + digest;
  // Admission consumes the reservation and writes the marker atomically. Read in handoff order.
  const pending = await ctx.docs.get<StoredRun>(pk, reservationId);
  if (pending) {
    const run = pending.data;
    const job = { routineId, runId: run.id, reservationId };
    const queue = need(ctx, "queue");
    if (allowEnqueue || await queue.get("routines", run.id)) {
      if (allowEnqueue) await queue.enqueue("routines", job, { id: run.id, maxAttempts: 2 });
      return (await admit(ctx, job)).data.id;
    }
    // An obsolete automatic replacement was reserved but never queued. Withdraw its reservation
    // so a delayed submit cannot subsequently admit it after the delivery reports failure.
    try {
      const ops: TransactOp[] = [{ type: "delete", sk: pending.sk, condition: { version: pending.version } }];
      if (run.payloadKey) ops.push({ type: "delete", sk: payloadOwnerKey(run.id) });
      await ctx.docs.transact(pk, ops);
      if (run.payloadKey) await deletePayload(ctx, run.payloadKey, routineId, run.id);
      return null;
    } catch (error) {
      if (!(error instanceof ConditionFailedError)) throw error;
    }
  }
  const admitted = await ctx.docs.get<{ runId: string }>(pk, marker(dedupeKey, digest));
  return admitted?.data.runId ?? null;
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
        if (doc.data.status === "awaiting_approval" || (doc.data.currentJobId && doc.data.currentJobId !== job.id)) return;
        if (terminal(doc.data)) await summarize(ctx, doc);
        else if (!(await recover(ctx, doc))) await finish(ctx, doc, { status: "failed", error: failureText(error) });
        const resume = (job.payload as RunJob).resume;
        if (resume) await settleResumingApproval(ctx, resume.conversationId, resume.generation);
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
      currentJobId: id,
      ...(request.webhookSource ? { webhookSource: request.webhookSource } : {}),
    };
    let payloadClaim: Doc<PayloadOwnerDoc> | undefined;
    if (request.trigger === "webhook" && request.payload !== undefined) {
      const bytes = Buffer.from(JSON.stringify(request.payload));
      if (bytes.length > 4096) {
        candidate.payloadKey = payloadKey(routineId, id);
        payloadClaim = await ctx.docs.put<PayloadOwnerDoc>(
          pk,
          payloadOwnerKey(id),
          { state: "uploading", key: candidate.payloadKey },
          { condition: "absent", expiresAt: queuedAt + PAYLOAD_UPLOAD_CLAIM_TTL_MS },
        );
        try {
          await ctx.objects.put(candidate.payloadKey, bytes, {
            contentType: "application/json",
            metadata: PAYLOAD_OBJECT_METADATA,
          });
        } catch (error) {
          await releaseUploadClaim(ctx, pk, payloadClaim);
          await deletePayload(ctx, candidate.payloadKey, routineId, id);
          throw error;
        }
      } else candidate.payload = request.payload;
    }
    let runId = id;
    try {
      const ops: TransactOp[] = [
        { type: "check", sk: markerKey, condition: "absent" },
        { type: "put", sk: reservationId, data: candidate, condition: "absent", expiresAt: queuedAt + retention },
      ];
      if (payloadClaim) {
        ops.push({
          type: "put",
          sk: payloadClaim.sk,
          data: { state: "reserved", key: candidate.payloadKey!, reservationId } satisfies PayloadOwnerDoc,
          condition: { version: payloadClaim.version },
          expiresAt: queuedAt + retention,
        });
      }
      await ctx.docs.transact(pk, ops);
    } catch (error) {
      if (!(error instanceof ConditionFailedError)) {
        // The transaction outcome may be ambiguous (e.g. timeout after commit). Only remove the
        // object if we prove the upload claim is still at its pre-reservation version and delete it.
        if (payloadClaim && candidate.payloadKey) {
          if (await releaseUploadClaim(ctx, pk, payloadClaim)) {
            await deletePayload(ctx, candidate.payloadKey, routineId, id);
          }
        }
        throw error;
      }
      if (payloadClaim) await releaseUploadClaim(ctx, pk, payloadClaim);
      if (candidate.payloadKey) await deletePayload(ctx, candidate.payloadKey, routineId, id);
      const pending = await ctx.docs.get<StoredRun>(pk, reservationId);
      if (!pending) {
        const first = await existing();
        if (!first) {
          if (payloadClaim) {
            throw new ConditionFailedError("The routine payload upload claim expired before reservation.");
          }
          throw error;
        }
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
  async function present(run: RoutineRun, currentJobId?: string): Promise<RoutineRun> {
    if (terminal(run) || run.status === "awaiting_approval") return run;
    const job = await need(ctx, "queue").get("routines", currentJobId ?? run.id);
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
   * Ends a run whose queue job ended or expired without recording an outcome,
   * and reconciles paused `awaiting_approval` runs against their authoritative conversation state.
   */
  async function reconcile(doc: Doc<StoredRun>): Promise<StoredRun> {
    try {
      if (terminal(doc.data)) {
        // Finish a summary whose write failed after the run was recorded (here or by a worker).
        if (doc.data.summaryPending) await summarize(ctx, doc);
        return doc.data;
      }
      if (doc.data.status === "awaiting_approval") {
        // Intentionally parked with no active routine job: reconcile against conv#<id> approval#state
        // (flushes stuck resume/fail outboxes and expires overdue approvals).
        if (doc.data.conversationId) {
          await ctx.services.approvals?.reconcileConversation(doc.data.conversationId);
        }
        return (await getRun(ctx, doc.data.routineId, doc.data.id)).data;
      }
      const jobId = doc.data.currentJobId ?? doc.data.id;
      const job = await need(ctx, "queue").get("routines", jobId);
      if (job && (job.status === "queued" || job.status === "running")) return doc.data;
      // Check whether the conversation already paused before the run status caught up.
      if (doc.data.conversationId) {
        await ctx.services.approvals?.reconcileConversation(doc.data.conversationId);
        const latest = await getRun(ctx, doc.data.routineId, doc.data.id);
        if (latest.data.status === "awaiting_approval" || terminal(latest.data)) return latest.data;
        doc = latest;
      }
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

  /** Idempotently queues a deterministic resume job for a paused run at `generation`. */
  async function resumeRun(
    routineId: string,
    runId: string,
    resume: { generation: number; conversationId: string; messageId: string },
  ): Promise<ResumeDispatchOutcome> {
    const queue = startWorker();
    const pk = keys.routineRuns(routineId);
    const sk = keys.routineRun(runId);
    const jobId = `${runId}.resume.${resume.generation}`;
    let shouldEnqueue = false;
    let reservationId = "";
    for (let attempt = 0; attempt < 8; attempt++) {
      const doc = await ctx.docs.get<StoredRun>(pk, sk);
      if (!doc || terminal(doc.data)) return "terminal";
      const currentGen = doc.data.approval?.generation ?? doc.data.lastGeneration ?? 0;
      if (doc.data.status === "queued" && doc.data.currentJobId === jobId) {
        shouldEnqueue = true;
        reservationId = `pending#${createHash("sha256").update(doc.data.dedupeKey).digest("hex")}`;
        break;
      }
      if (
        (doc.data.status === "running" && (doc.data.currentJobId === jobId || (doc.data.resumeStartedGen ?? 0) >= resume.generation)) ||
        currentGen > resume.generation
      ) {
        return "already_active";
      }
      // The job that paused has not parked the run at this generation yet: ask the caller to keep its outbox.
      if (doc.data.status !== "awaiting_approval" || currentGen !== resume.generation) return "retry";
      const next: StoredRun = {
        ...doc.data,
        status: "queued",
        conversationId: resume.conversationId,
        currentJobId: jobId,
        lastGeneration: resume.generation,
      };
      delete next.approval;
      delete next.error;
      try {
        await ctx.docs.put(pk, sk, next, { condition: { version: doc.version }, expiresAt: doc.expiresAt });
        await syncActiveRun(ctx, routineId, next);
        publish(ctx, next);
        shouldEnqueue = true;
        reservationId = `pending#${createHash("sha256").update(doc.data.dedupeKey).digest("hex")}`;
        break;
      } catch (error) {
        if (!(error instanceof ConditionFailedError)) throw error;
      }
    }
    // Contention exhausted the loop without confirming a worker owns this generation.
    if (!shouldEnqueue) return "retry";
    await queue.enqueue<RunJob>(
      "routines",
      { routineId, runId, reservationId, resume },
      { id: jobId, maxAttempts: 2 },
    );
    return "dispatched";
  }

  /** Idempotently fails a paused run at `generation` (expiry, cancel, or resource deletion). */
  async function failPausedRun(
    routineId: string,
    runId: string,
    failure: { generation: number; error: string },
  ): Promise<boolean> {
    const pk = keys.routineRuns(routineId);
    const sk = keys.routineRun(runId);
    for (let attempt = 0; attempt < 8; attempt++) {
      const doc = await ctx.docs.get<StoredRun>(pk, sk);
      if (!doc || terminal(doc.data)) return false;
      if (doc.data.status !== "awaiting_approval") return false;
      const currentGen = doc.data.approval?.generation ?? doc.data.lastGeneration ?? 0;
      if (currentGen > failure.generation) return false;
      const next: StoredRun = {
        ...doc.data,
        status: "failed",
        error: failure.error.slice(0, 2000),
        finishedAt: ctx.now(),
        lastGeneration: Math.max(currentGen, failure.generation),
        summaryPending: true,
      };
      delete next.approval;
      delete next.currentJobId;
      try {
        const finished = await ctx.docs.put(pk, sk, next, { condition: { version: doc.version }, expiresAt: doc.expiresAt });
        await syncActiveRun(ctx, routineId, next);
        publish(ctx, next);
        if (next.payloadKey) await deletePayload(ctx, next.payloadKey, routineId, runId);
        await summarize(ctx, finished);
        return true;
      } catch (error) {
        if (!(error instanceof ConditionFailedError)) throw error;
      }
    }
    return false;
  }

  /** Idempotently repairs the `awaiting_approval` projection on a routine run. */
  async function syncPausedRun(
    routineId: string,
    runId: string,
    pending: { generation: number; conversationId: string; messageId: string; requestedAt: number; expiresAt: number; pendingCount: number },
  ): Promise<boolean> {
    const pk = keys.routineRuns(routineId);
    const sk = keys.routineRun(runId);
    const resumeJobId = `${runId}.resume.${pending.generation}`;
    for (let attempt = 0; attempt < 8; attempt++) {
      const doc = await ctx.docs.get<StoredRun>(pk, sk);
      if (!doc || terminal(doc.data)) return false;
      const currentGen = doc.data.approval?.generation ?? doc.data.lastGeneration ?? 0;
      if (currentGen > pending.generation) return false;
      // Never repark a run that already accepted or started resuming this generation (in any status).
      if (doc.data.currentJobId === resumeJobId || (doc.data.resumeStartedGen ?? 0) >= pending.generation) return false;
      const next: StoredRun = {
        ...doc.data,
        status: "awaiting_approval",
        conversationId: pending.conversationId,
        lastGeneration: pending.generation,
        approval: {
          messageId: pending.messageId,
          requestedAt: pending.requestedAt,
          expiresAt: pending.expiresAt,
          pendingCount: pending.pendingCount,
          generation: pending.generation,
        },
      };
      delete next.currentJobId;
      delete next.error;
      try {
        await ctx.docs.put(pk, sk, next, { condition: { version: doc.version }, expiresAt: doc.expiresAt });
        await syncActiveRun(ctx, routineId, next);
        if (doc.data.status !== "awaiting_approval" || doc.data.approval?.pendingCount !== pending.pendingCount) {
          publish(ctx, next);
        }
        return true;
      } catch (error) {
        if (!(error instanceof ConditionFailedError)) throw error;
      }
    }
    return false;
  }

  return {
    submit, startWorker, present, reconcile, resumeRun, failPausedRun, syncPausedRun,
    stop: async () => { await worker?.stop(); },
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
    async waitFor(id: string, runId: string, timeoutMs = 600_000, signal?: AbortSignal, options?: { stopOnApproval?: boolean }) {
      const stopOnApproval = Boolean(options?.stopOnApproval);
      const isDone = (status: RoutineRun["status"]) =>
        status === "succeeded" || status === "failed" || (stopOnApproval && status === "awaiting_approval");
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
          isDone(event.status)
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
          if (isDone(data.status)) return RoutineRun.parse(data);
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

function terminal(run: Pick<RoutineRun, "status">) {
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
  const { error: _earlier, approval: _approval, currentJobId: _jobId, ...rest } = doc.data;
  const run: StoredRun = { ...(outcome.status === "succeeded" ? rest : { ...doc.data, approval: undefined, currentJobId: undefined }), ...outcome, finishedAt, summaryPending: true };
  // A reclaimed job owns a newer version. Its predecessor cannot overwrite it.
  try {
    const finished = await ctx.docs.put(doc.pk, doc.sk, run, { condition: { version: doc.version }, expiresAt: doc.expiresAt });
    await syncActiveRun(ctx, run.routineId, run);
    publish(ctx, run);
    if (run.payloadKey) await deletePayload(ctx, run.payloadKey, run.routineId, run.id);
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

/** Fails the run; a resumed run also releases its `resuming` approval so later pauses are not blocked. */
async function failResumed(ctx: AppContext, doc: Doc<StoredRun>, resume: RunJob["resume"], error: string) {
  await finish(ctx, doc, { status: "failed", error });
  if (resume) await settleResumingApproval(ctx, resume.conversationId, resume.generation);
}

async function execute(ctx: AppContext, job: Job<RunJob>, signal?: AbortSignal) {
  let doc = await admit(ctx, job.payload, signal);
  const resume = job.payload.resume;
  if (terminal(doc.data)) {
    await summarize(ctx, doc);
    if (resume) await settleResumingApproval(ctx, resume.conversationId, resume.generation);
    return;
  }
  const webhook = doc.data.trigger === "webhook" || Boolean(doc.data.webhookSource);
  if (doc.data.currentJobId && doc.data.currentJobId !== job.id) return;
  // Stale resume redelivery fencing: exit cleanly if the run has already moved past this generation,
  // or fail closed with unknown outcome if this resume generation already started executing tools.
  if (resume) {
    const currentGen = doc.data.approval?.generation ?? doc.data.lastGeneration ?? 0;
    if (currentGen > resume.generation) return;
    if (doc.data.status === "awaiting_approval" && currentGen === resume.generation) return;
  } else if (doc.data.status === "awaiting_approval") {
    // Already parked on a pending approval from an earlier delivery.
    return;
  } else if (doc.data.conversationId) {
    // Crash recovery: if an earlier attempt paused in conv#<id> before updating StoredRun, reconcile instead of re-running.
    await ctx.services.approvals?.reconcileConversation(doc.data.conversationId);
    doc = await getRun(ctx, doc.data.routineId, doc.data.id);
    if (terminal(doc.data) || doc.data.status === "awaiting_approval" || (doc.data.currentJobId && doc.data.currentJobId !== job.id)) return;
  }
  if (await recover(ctx, doc)) {
    if (resume) await settleResumingApproval(ctx, resume.conversationId, resume.generation);
    return;
  }
  if (resume && (doc.data.resumeStartedGen ?? 0) >= resume.generation) {
    return failResumed(ctx, doc, resume, "The previous resumed routine run has an unknown outcome.");
  }
  // Older running webhook records have no execution marker. Treat those as unknown as well.
  if (webhook && !resume && (doc.data.webhookStarted ?? (doc.data.status === "running" || doc.data.startedAt !== undefined))) {
    return failResumed(ctx, doc, resume, "The previous webhook routine run has an unknown outcome.");
  }
  let active = await ctx.docs.put(doc.pk, doc.sk, {
    ...doc.data,
    status: "running" as const,
    startedAt: resume ? (doc.data.startedAt ?? ctx.now()) : ctx.now(),
    currentJobId: job.id,
    ...(webhook && !resume ? { webhookStarted: false } : {}),
    approval: undefined,
  }, { condition: { version: doc.version }, expiresAt: doc.expiresAt });
  const run = active.data;
  await syncActiveRun(ctx, run.routineId, run);
  publish(ctx, run);
  const routine = (await ctx.docs.get<Routine>(keys.workspace, keys.routine(run.routineId)))?.data;
  if (!routine) {
    return failResumed(ctx, active, resume, "The routine was deleted before it ran.");
  }
  // The run belongs to the routine's creator; it never runs for someone whose account is deleted or disabled.
  const refusal = await creatorRefusal(ctx, routine.createdBy, "routine");
  if (refusal) return failResumed(ctx, active, resume, refusal);
  const canPause = (routine.approvalMode ?? "pause") === "pause" && Boolean(routine.createdBy);
  const source: ApprovalSource = run.webhookSource ?? {
    kind: "routine",
    routineId: routine.id,
    runId: run.id,
    name: routine.name,
    trigger: run.trigger,
  };
  const timeoutAction = routine.approvalTimeoutAction ?? "fail";
  const approvalTtlMs = resolveApprovalTtlMs(ctx.config.env, routine.approvalTtlSeconds);
  const approvalProfile = routine.approvalProfile;
  let result;
  let called = false;
  try {
    let payload = run.payload;
    if (!resume && run.payloadKey) {
      const object = await ctx.objects.get(run.payloadKey);
      if (!object) throw new Error("The routine payload is missing.");
      payload = JSON.parse(new TextDecoder().decode(await object.bytes()));
    }
    const runner = need(ctx, "runner");
    const request: BotRunRequest = {
      botId: run.botId,
      ...(resume ? { conversationId: resume.conversationId, continueMessageId: resume.messageId, expectedGeneration: resume.generation } : {}),
      prompt: resume ? "" : expandTemplate(run.prompt, payload),
      trigger: { type: "routine", ref: run.id },
      title: `${run.name} — ${new Date(run.queuedAt).toISOString().slice(0, 10)}`,
      ...(routine.createdBy ? { ownerId: routine.createdBy } : {}),
      approvalMode: canPause ? "pause" : "deny",
      approvalTtlMs,
      ...(approvalProfile ? { approvalProfile } : {}),
      ...(webhook ? { webhookTriggered: true } : {}),
      ...(canPause
        ? {
            backgroundRun: {
              kind: "routine" as const,
              resourceId: run.routineId,
              executionId: run.id,
              source,
              timeoutAction,
              ...(approvalProfile ? { approvalProfile } : {}),
            },
          }
        : {}),
      ...(signal ? { signal } : {}),
    };
    if (webhook || resume) {
      active = await ctx.docs.put(active.pk, active.sk, {
        ...active.data, ...(resume ? { resumeStartedGen: resume.generation } : { webhookStarted: true }),
      }, { condition: { version: active.version }, expiresAt: active.expiresAt });
    }
    called = true;
    result = await runner.run(request);
  } catch (error) {
    const preTurnRefusal = rejectedBeforeExecution(error);
    if (webhook && called && !preTurnRefusal) {
      return failResumed(ctx, active, resume, "The webhook routine stopped after the bot may already have acted.");
    }
    if (job.attempts < job.maxAttempts) {
      let retry: Doc<StoredRun> = active;
      if ((webhook || resume) && called && preTurnRefusal) {
        const data: StoredRun = { ...active.data };
        if (resume) {
          if (doc.data.resumeStartedGen === undefined) delete data.resumeStartedGen;
          else data.resumeStartedGen = doc.data.resumeStartedGen;
        } else {
          data.webhookStarted = false;
        }
        retry = { ...active, data };
      }
      await awaitRetry(ctx, retry, error);
    }
    throw error;
  }
  if (result.pendingApproval) {
    const p = result.pendingApproval;
    // Delegate to the generation- and resume-fenced projection helper so a fast concurrent approval is never clobbered.
    await ctx.services.routines?.syncPausedRun?.(run.routineId, run.id, {
      generation: p.generation,
      conversationId: result.conversationId,
      messageId: p.messageId,
      requestedAt: p.requestedAt,
      expiresAt: p.expiresAt,
      pendingCount: p.requests.length,
    });
    // An answer that arrived before the run parked left its resume outbox ("retry"): dispatch it now.
    await flushPendingResume(ctx, result.conversationId);
    return;
  }
  // If a resumed job exited cleanly as a fenced no-op, reconcile the conversation so this run never stays stuck in "running".
  if (result.fenced) {
    if (resume) await ctx.services.approvals?.reconcileConversation(resume.conversationId).catch(() => undefined);
    const current = await ctx.docs.get<StoredRun>(active.pk, active.sk);
    if (current && current.data.status === "running" && current.data.currentJobId === job.id) {
      await finish(ctx, current, { status: "failed", error: "The approval request was cancelled or superseded before resuming." });
    }
    return;
  }
  const latest = await ctx.docs.get<StoredRun>(active.pk, active.sk);
  if (!latest || latest.data.status !== "running" || latest.data.currentJobId !== job.id) return;
  await finish(ctx, latest, { status: "succeeded", conversationId: result.conversationId, resultPreview: result.text.slice(0, 500) });
}
