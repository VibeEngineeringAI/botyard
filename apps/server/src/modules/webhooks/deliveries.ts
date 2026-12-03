import { recoverSubmittedRunId } from "../routines/runs.ts";
import {
  ConditionFailedError, KEY_PATTERN, RoutineRun, StorageError, keys,
  type Doc, type Routine, type TransactOp, type WebhookDelivery, type WebhookEndpoint, type WebhookTarget,
} from "@botyard/core";
import { type AppContext, need, notFound } from "../../context.ts";
import { queryAll } from "../../lib/http.ts";

import { CANCEL_DENIAL, EXPIRY_DENIAL, flushPendingResume, getApprovalState, settleResumingApproval } from "../chat/approvals.ts";
import { postChatResult, type ChatResult, type PostChatResult } from "./chat-result.ts";

export type PendingRoutineRun = {
  routineId: string;
  runId: string;
  sameOwner: boolean;
};

export type Delivery = WebhookDelivery & {
  target: WebhookTarget;
  title: string;
  jobId: string;
  jobAttempt: number;
  botStarted?: boolean;
  /** Written with the execution fence before a pausable runner starts. */
  botConversationId?: string;
  /** Generation of the latest resumed bot execution attempt, guarding against unknown-outcome replay. */
  botResumeStartedGen?: number;
  /**
   * The resumed generation a current worker last claimed. Earlier versions lowered
   * `botResumeStartedGen` after errors that could come from inside the turn, so a retried resume
   * job trusts that fence only when this shows the previous attempt was made by this version.
   */
  botResumeClaimedGen?: number;
  /** The pause the current job follows. A manual retry clears this and binds a fresh conversation. */
  botRun?: { conversationId: string; messageId: string; generation: number };
  routineRun?: PendingRoutineRun;
  /** Failure tags (see retry.ts) a manual retry started from, newest last. */
  retriedFrom?: string[];
};
export type Reference = {
  endpointId: string;
  deliveryId: string;
  resume?: { generation: number; conversationId: string; messageId: string };
};
export const retention = 30 * 86_400_000;

type PausedRun = { conversationId: string; generation: number };

/**
 * The queue job that resumes a paused bot run. Generations count per conversation, and a manual
 * retry starts a new conversation whose generations begin again at 1, so the id names both: an
 * id with the generation alone would match the earlier conversation's finished job, which the
 * queue keeps, and the resume would never be queued.
 */
export const resumeJobId = (deliveryId: string, run: PausedRun) => `${deliveryId}.resume.${run.conversationId}.${run.generation}`;

/** Whether `jobId` resumes `run`, counting the generation-only id that jobs queued before the change still carry. */
export const isResumeJob = (deliveryId: string, jobId: string, run: PausedRun) =>
  jobId === resumeJobId(deliveryId, run) || jobId === `${deliveryId}.resume.${run.generation}`;

/**
 * Earlier versions answered a routine run's failure by queueing `<deliveryId>.r<attempts>`, a job
 * that triggered a fresh routine run. A failed routine may already have acted, so such a job now
 * only picks up a run an earlier attempt of it started, and never starts one.
 */
export const isLegacyRoutineRetryJob = (deliveryId: string, jobId: string) =>
  jobId.startsWith(deliveryId + ".r") && /^\d+$/.test(jobId.slice(deliveryId.length + 2));
export const legacyRoutineRetryError = (routineError = "The routine did not finish successfully.") =>
  `${routineError} It was not retried automatically because the routine may already have acted.`.slice(0, 2000);

/** Whether a person retried this delivery by hand: its runs may then span several conversations. */
export const wasRetried = (d: Pick<Delivery, "retriedFrom">) => (d.retriedFrom?.length ?? 0) > 0;

const MAX_CHANGE_ATTEMPTS = 25;

export const backoff = (attempt: number) =>
  Math.min(300_000, Math.round(2000 * 2 ** Math.min(8, attempt - 1) * (0.75 + Math.random() * 0.5)));

export function publish(ctx: AppContext, d: Delivery, status: WebhookDelivery["status"] | "duplicate" = d.status) {
  ctx.events.publish({ type: "webhook.delivery", endpointId: d.endpointId, deliveryId: d.id, status });
}

/**
 * How many of an endpoint's deliveries wait to be processed, kept in the
 * endpoint's partition and changed in the same transaction as each status
 * change, so ingest can refuse new deliveries when the backlog is full.
 */
export const backlogKey = "backlog";
export const parkedKey = keys.hookParked;
export type Backlog = { count: number };
/** Active processing backlog (kept strictly separate from parked `awaiting_approval` deliveries so pauses cannot DoS ingest). */
export const isWaiting = (status: WebhookDelivery["status"]) => status === "received" || status === "processing" || status === "retrying";
export const isParked = (status: WebhookDelivery["status"]) => status === "awaiting_approval";

/** The write that moves the backlog by `delta` (conditional on the version read). */
export function backlogOp(backlog: Doc<Backlog> | null, delta: number): TransactOp {
  return {
    type: "put", sk: backlogKey, data: { count: Math.max(0, (backlog?.data.count ?? 0) + delta) } satisfies Backlog,
    condition: backlog ? { version: backlog.version } : "absent",
  };
}

/** The write that moves the parked `awaiting_approval` counter by `delta` (separate from active `backlog`). */
export function parkedOp(parked: Doc<Backlog> | null, delta: number): TransactOp {
  return {
    type: "put", sk: parkedKey, data: { count: Math.max(0, (parked?.data.count ?? 0) + delta) } satisfies Backlog,
    condition: parked ? { version: parked.version } : "absent",
  };
}

/**
 * Applies `edit` to the delivery with a conditional write, retrying on a
 * concurrent change; null from `edit` leaves it as is. `alongside` returns
 * writes to the same partition that commit only together with the edited
 * delivery.
 */
export async function change(ctx: AppContext, ref: Reference, edit: (d: Delivery) => Delivery | null, alongside?: (next: Delivery) => TransactOp[]) {
  const d = await changeIfPresent(ctx, ref, edit, alongside);
  if (!d) throw notFound("Webhook delivery");
  return d;
}

/**
 * `change`, for a queue job's failure handler whose delivery may be gone
 * (expired, or removed with its endpoint): null instead of a 404, so the
 * handler ends instead of throwing with nothing left to record.
 */
export async function changeIfPresent(
  ctx: AppContext,
  ref: Reference,
  edit: (d: Delivery) => Delivery | null,
  alongside?: (next: Delivery) => TransactOp[],
): Promise<Delivery | null> {
  const pk = keys.hookPartition(ref.endpointId);
  for (let attempt = 0; ; attempt++) {
    const doc = await ctx.docs.get<Delivery>(pk, keys.delivery(ref.deliveryId));
    if (!doc) return null;
    const next = edit(doc.data);
    if (!next) return doc.data;
    const delta = Number(isWaiting(next.status)) - Number(isWaiting(doc.data.status));
    const parkedDelta = Number(isParked(next.status)) - Number(isParked(doc.data.status));
    try {
      const write: TransactOp = { type: "put", sk: doc.sk, data: next, condition: { version: doc.version }, ...(doc.expiresAt ? { expiresAt: doc.expiresAt } : {}) };
      const also = alongside?.(next) ?? [];
      const run = doc.data.botRun;
      if (next.status === "failed" && doc.data.status !== "failed" && run && isResumeJob(next.id, next.jobId, run)) {
        // This work belongs to the old conversation even after a manual retry replaces the delivery's job.
        also.push({ type: "put", sk: settlementKey(run), data: { deliveryId: next.id, at: ctx.now(), settle: run } });
      }
      if (delta) also.push(backlogOp(await ctx.docs.get<Backlog>(pk, backlogKey), delta));
      if (parkedDelta) also.push(parkedOp(await ctx.docs.get<Backlog>(pk, parkedKey), parkedDelta));
      if (also.length) await ctx.docs.transact(pk, [write, ...also]);
      else await ctx.docs.put(pk, doc.sk, next, { condition: { version: doc.version }, expiresAt: doc.expiresAt });
      if (next.status !== doc.data.status) publish(ctx, next);
      return next;
    } catch (error) {
      if (!(error instanceof ConditionFailedError) || attempt + 1 >= MAX_CHANGE_ATTEMPTS) throw error;
      const delay = Math.min(100, Math.round(2 * 2 ** Math.min(6, attempt) * Math.random()));
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

// Claim the key, delivery, and first body chunks together. The largest bodies
// need a second staging transaction to fit the store's 1 MiB transaction cap.
// Only a matching replay can supply that suffix. Once staged, any replay can
// finish writing the original object and enqueuing its stable job ID.
const chunkBytes = 144 * 1024;
const firstBytes = 3 * chunkBytes;
const chunkKey = (id: string, offset: number) => `body#${id}#${offset}`;

function chunksInRange(id: string, bytes: Buffer, expiresAt: number, from: number, to: number) {
  const ops = [];
  for (let offset = from; offset < Math.min(bytes.length, to); offset += chunkBytes) {
    ops.push({
      type: "put" as const,
      sk: chunkKey(id, offset),
      data: { bytes: bytes.subarray(offset, offset + chunkBytes).toString("base64") },
      expiresAt,
    });
  }
  return ops;
}

export function stage(id: string, bytes: Buffer, expiresAt: number) {
  return chunksInRange(id, bytes, expiresAt, 0, firstBytes);
}

export class BodyUnavailableError extends Error {
  constructor() {
    super("The webhook body is unavailable.");
    this.name = "BodyUnavailableError";
  }
}

/**
 * The marker written in the claim transaction (and before a manual retry), so
 * a crash between acknowledging a delivery and enqueuing its job is found by
 * `sweepPending` without scanning deliveries.
 */
export function pendingMarker(d: Pick<Delivery, "id" | "receivedAt">, at: number, jobId?: string) {
  return {
    type: "put" as const,
    sk: keys.deliveryPending(d.id),
    data: { deliveryId: d.id, at, ...(jobId && { jobId }) } satisfies PendingMarker,
    expiresAt: d.receivedAt + retention,
  };
}
type PendingMarker = { deliveryId: string; at: number; jobId?: string; watching?: boolean; chatResult?: ChatResult; settle?: PausedRun };

export function watchJob(d: Delivery, at: number) {
  const marker = pendingMarker(d, at, d.jobId);
  return { ...marker, data: { ...marker.data, watching: true } };
}

// Older servers sweep only pending# records and discard markers for terminal deliveries.
const settlementPrefix = "pending-settlement#";
const settlementKey = (run: PausedRun) => settlementPrefix + run.conversationId + "#" + run.generation;

/** A queue retry carries the identity even if the delivery or its endpoint disappeared. */
export async function settleResume(ctx: AppContext, endpointId: string, run: PausedRun) {
  await settleResumingApproval(ctx, run.conversationId, run.generation);
  const state = (await getApprovalState(ctx, run.conversationId))?.data;
  if (state?.generation === run.generation && state.status === "resuming") {
    // The chat helper returns after five conditional conflicts. Keep the outbox and retry it.
    throw new Error("The approval changed while its settlement was being recorded. Try again.");
  }
  // This key names an immutable generation. Once settled it can never become resuming again.
  await ctx.docs.delete(keys.hookPartition(endpointId), settlementKey(run));
}

/** After deletion the sweeper can no longer discover this partition through the endpoint directory. */
export async function settleEndpointResumes(ctx: AppContext, endpointId: string) {
  const markers = await queryAll<{ settle: PausedRun }>(ctx.docs, keys.hookPartition(endpointId), { prefix: settlementPrefix });
  for (const marker of markers) await settleResume(ctx, endpointId, marker.data.settle);
}

const SAFE_ERROR_TOKEN = /^[A-Za-z0-9._-]{1,64}$/;

/** Structured, secret-free error details for webhook chat-result flush logs. */
export function chatFlushErrorMeta(
  delivery: Pick<Delivery, "id" | "endpointId"> & Partial<Pick<Delivery, "target" | "result">>,
  error: unknown,
): Record<string, unknown> {
  const meta: Record<string, unknown> = {
    endpointId: delivery.endpointId,
    deliveryId: delivery.id,
    ...(delivery.target?.type === "bot" ? { botId: delivery.target.botId } : {}),
    ...(delivery.result?.conversationId ? { runConversationId: delivery.result.conversationId } : {}),
  };
  if (!(error instanceof Error)) {
    meta.errorName = typeof error;
    return meta;
  }
  meta.errorName = SAFE_ERROR_TOKEN.test(error.name) ? error.name : "Error";
  if ("code" in error) {
    const code = error.code;
    if (typeof code === "number" || (typeof code === "string" && SAFE_ERROR_TOKEN.test(code))) {
      meta.errorCode = code;
    }
  }
  if ("status" in error && typeof error.status === "number") {
    meta.errorStatus = error.status;
  }
  if (error.cause instanceof Error && SAFE_ERROR_TOKEN.test(error.cause.name)) {
    meta.causeName = error.cause.name;
  }
  return meta;
}

export async function flushChatResult(ctx: AppContext, delivery: Delivery): Promise<PostChatResult> {
  const pk = keys.hookPartition(delivery.endpointId);
  const marker = await ctx.docs.get<PendingMarker>(pk, keys.deliveryPending(delivery.id));
  if (!marker?.data.chatResult) return { posted: true };
  const outcome = await postChatResult(ctx, delivery, marker.data.chatResult);
  if (!outcome.posted) return outcome;
  await ctx.docs.delete(pk, marker.sk, { condition: { version: marker.version } }).catch(error => {
    if (!(error instanceof ConditionFailedError)) throw error;
  });
  return { posted: true };
}

export async function flushPendingChatResult(ctx: AppContext, ref: Reference): Promise<PostChatResult> {
  const pk = keys.hookPartition(ref.endpointId);
  const doc = await ctx.docs.get<Delivery>(pk, keys.delivery(ref.deliveryId));
  if (!doc || await ctx.docs.get(pk, "deleted")) {
    const marker = await ctx.docs.get<PendingMarker>(pk, keys.deliveryPending(ref.deliveryId));
    if (marker?.data.chatResult) {
      await ctx.docs.delete(pk, marker.sk, { condition: { version: marker.version } }).catch(error => {
        if (!(error instanceof ConditionFailedError)) throw error;
      });
    }
    return { posted: true };
  }
  if (doc.data.status !== "processed") return { posted: true };
  return flushChatResult(ctx, doc.data);
}

/**
 * Enqueue cleanup may remove only enqueue work. A worker claim replaces it with a watch marker
 * for the same job, which stays until completion. A newer job's marker belongs to that retry.
 */
export async function clearPending(ctx: AppContext, d: Pick<Delivery, "endpointId" | "id" | "jobId" | "status">) {
  const pk = keys.hookPartition(d.endpointId);
  const marker = await ctx.docs.get<PendingMarker>(pk, keys.deliveryPending(d.id));
  if (!marker || (marker.data.watching && isWaiting(d.status)) || marker.data.chatResult || (marker.data.jobId !== undefined && marker.data.jobId !== d.jobId)) return;
  await ctx.docs.delete(pk, marker.sk, { condition: { version: marker.version } }).catch((error) => {
    if (!(error instanceof ConditionFailedError)) throw error;
  });
}

export async function readRoutineRun(ctx: AppContext, routineId: string, runId: string): Promise<RoutineRun | null> {
  const routines = ctx.services.routines;
  if (routines?.getRun) return routines.getRun(routineId, runId);
  const runDoc = await ctx.docs.get<RoutineRun>(keys.routineRuns(routineId), keys.routineRun(runId));
  return runDoc ? RoutineRun.parse(runDoc.data) : null;
}

export async function routineRunForJob(ctx: AppContext, routineId: string, deliveryId: string, jobId: string): Promise<RoutineRun | null> {
  const runId = await recoverSubmittedRunId(ctx, routineId, "dlv:" + jobId, !isLegacyRoutineRetryJob(deliveryId, jobId));
  return runId ? readRoutineRun(ctx, routineId, runId) : null;
}

/** A routine may have accepted the handoff just before the webhook worker disappeared. */
export async function recoverRoutineHandoff(ctx: AppContext, observed: Delivery, endpoint: WebhookEndpoint) {
  if (observed.target.type !== "routine" || observed.jobAttempt === 0) return false;
  const { routineId } = observed.target;
  const run = await routineRunForJob(ctx, routineId, observed.id, observed.jobId);
  if (!run) return false;
  const routine = await ctx.docs.get<Routine>(keys.workspace, keys.routine(routineId));
  const sameOwner = routine !== null && routine.data.createdBy === endpoint.createdBy;
  const ref = { endpointId: observed.endpointId, deliveryId: observed.id };
  await changeIfPresent(ctx, ref, d =>
    d.jobId === observed.jobId && d.jobAttempt === observed.jobAttempt && d.status === observed.status && !d.routineRun
      ? { ...d, status: "processing", routineRun: { routineId, runId: run.id, sameOwner } }
      : null, next => [watchJob(next, ctx.now())]);
  await reconcileRoutineDelivery(ctx, ref);
  return true;
}

export type PausedBotRun = {
  generation: number; conversationId: string; messageId: string; requestedAt: number; expiresAt: number; pendingCount: number;
};

/**
 * Parks the delivery at `pending`. `accept` decides who may: the approvals projection, or the worker
 * that owns the job whose run paused. Never reparks a generation the delivery already accepted or
 * started resuming. Returns whether the delivery changed.
 */
export async function parkDelivery(ctx: AppContext, ref: Reference, pending: PausedBotRun, accept: (d: Delivery) => boolean) {
  let changed = false;
  await changeIfPresent(ctx, ref, (d) => {
    changed = false;
    if (d.status === "processed" || d.status === "failed" || !accept(d)) return null;
    const gen = d.botRun?.generation ?? d.approval?.generation ?? 0;
    if (gen > pending.generation) return null;
    if (isResumeJob(d.id, d.jobId, pending) || (d.botResumeStartedGen ?? 0) >= pending.generation) return null;
    changed = true;
    return {
      ...d,
      status: "awaiting_approval",
      botRun: { conversationId: pending.conversationId, messageId: pending.messageId, generation: pending.generation },
      approval: {
        conversationId: pending.conversationId,
        messageId: pending.messageId,
        requestedAt: pending.requestedAt,
        expiresAt: pending.expiresAt,
        pendingCount: pending.pendingCount,
        generation: pending.generation,
      },
    };
  }, (next) => [watchJob(next, ctx.now())]);
  return changed;
}

/** Finish the accounting for a runner that paused, including an answer or cancellation racing the park. */
export async function recordBotPause(ctx: AppContext, d: Delivery, pending: PausedBotRun) {
  const ref = { endpointId: d.endpointId, deliveryId: d.id };
  await parkDelivery(ctx, ref, pending, current =>
    current.jobId === d.jobId && current.jobAttempt === d.jobAttempt &&
    (current.status === "processing" || current.status === "awaiting_approval") &&
    (!current.botRun || current.botRun.conversationId === pending.conversationId));
  await failEndedPause(ctx, ref);
  await flushPendingResume(ctx, pending.conversationId);
}

/** Reconstruct a committed pause after losing the worker, including an answer received before parking. */
export async function recoverBotPause(ctx: AppContext, d: Delivery) {
  const conversationId = d.botRun?.conversationId ?? d.botConversationId;
  if (!conversationId || d.status !== "processing") return false;
  const state = (await getApprovalState(ctx, conversationId))?.data;
  if (!state || state.status === "resolved" || state.expiresAt === undefined ||
      state.backgroundRun?.kind !== "webhook" || state.backgroundRun.resourceId !== d.endpointId ||
      state.backgroundRun.executionId !== d.id || state.generation <= (d.botResumeStartedGen ?? 0) ||
      (d.botRun && isResumeJob(d.id, d.jobId, d.botRun) && state.generation <= d.botRun.generation)) return false;
  await recordBotPause(ctx, d, {
    conversationId, generation: state.generation, messageId: state.messageId,
    requestedAt: state.requestedAt, expiresAt: state.expiresAt, pendingCount: state.kind === "human_takeover" ? 1 : state.calls.length,
  });
  return true;
}

/**
 * Fails a parked delivery whose bound conversation's authoritative approval state says that very
 * pause expired or was cancelled. It covers a failure that arrived before the delivery parked
 * (the failure callback found nothing to fail), and stands in for the failure callback's own
 * generation, which names no conversation. Returns whether the delivery failed.
 */
export async function failEndedPause(ctx: AppContext, ref: Reference): Promise<boolean> {
  const doc = await ctx.docs.get<Delivery>(keys.hookPartition(ref.endpointId), keys.delivery(ref.deliveryId));
  const bound = doc?.data.status === "awaiting_approval" ? doc.data.botRun : undefined;
  if (!bound) return false;
  const state = (await getApprovalState(ctx, bound.conversationId))?.data;
  if (!state || state.generation !== bound.generation || (state.status !== "expired" && state.status !== "cancelled")) return false;
  const error = state.failOutbox?.generation === bound.generation
    ? state.failOutbox.error
    : state.status === "expired" ? EXPIRY_DENIAL : CANCEL_DENIAL;
  let failed = false;
  const updated = await changeIfPresent(ctx, ref, (d) => {
    failed = false;
    if (d.status !== "awaiting_approval" || d.botRun?.conversationId !== bound.conversationId || d.botRun.generation !== bound.generation) {
      return null;
    }
    failed = true;
    return {
      ...d, status: "failed", error: error.slice(0, 2000), processedAt: ctx.now(), result: { ok: false }, approval: undefined, botRun: undefined,
    };
  });
  if (updated && failed) await clearPending(ctx, updated);
  return failed;
}

/**
 * Reconciles a routine-targeted delivery that handed off execution to the
 * routines queue. Returns true if the delivery transitioned out of processing.
 */
export async function reconcileRoutineDelivery(ctx: AppContext, ref: Reference): Promise<boolean> {
  const pk = keys.hookPartition(ref.endpointId);
  const doc = await ctx.docs.get<Delivery>(pk, keys.delivery(ref.deliveryId));
  if (!doc) return false;
  const current = doc.data;
  if ((current.status !== "processing" && current.status !== "awaiting_approval") || !current.routineRun) {
    if (current.status === "processed" || current.status === "failed") await clearPending(ctx, current);
    return false;
  }
  const { routineId, runId, sameOwner } = current.routineRun;
  const run = await readRoutineRun(ctx, routineId, runId);
  if (run && run.status === "awaiting_approval" && run.approval) {
    const nextApproval = {
      ...(sameOwner && run.conversationId ? { conversationId: run.conversationId } : {}),
      ...(sameOwner && run.approval.messageId ? { messageId: run.approval.messageId } : {}),
      requestedAt: run.approval.requestedAt,
      expiresAt: run.approval.expiresAt,
      pendingCount: run.approval.pendingCount,
      generation: run.approval.generation,
    };
    await change(ctx, ref, (d) =>
      (d.status === "processing" || d.status === "awaiting_approval") && d.routineRun?.runId === runId
        ? { ...d, status: "awaiting_approval", approval: nextApproval }
        : null);
    return false;
  }
  if (run && (run.status === "running" || run.status === "queued")) {
    if (current.status === "awaiting_approval") {
      await change(ctx, ref, (d) =>
        d.status === "awaiting_approval" && d.routineRun?.runId === runId
          ? { ...d, status: "processing", approval: undefined }
          : null);
    }
    return false;
  }
  if (run && run.status === "succeeded") {
    const result: WebhookDelivery["result"] = sameOwner
      ? { ok: true, runId: run.id, conversationId: run.conversationId, summary: run.resultPreview }
      : { ok: true, runId: run.id };
    const done = await change(ctx, ref, (d) =>
      (d.status === "processing" || d.status === "awaiting_approval") && d.routineRun?.runId === runId
        ? {
          ...d,
          status: "processed",
          processedAt: ctx.now(),
          result,
          error: undefined,
          approval: undefined,
          routineRun: undefined,
        }
        : null);
    if (done.status === "processed") {
      await clearPending(ctx, done);
      if (done.request.bodyKey) await ctx.objects.delete(done.request.bodyKey);
      return true;
    }
    return false;
  }
  const message = !run
    ? "The routine run could not be found."
    : ((sameOwner && run.error) || "The routine did not finish successfully.").slice(0, 2000);
  // The routine may have acted before its final failure. A new routine run needs an explicit retry.
  const updated = await change(ctx, ref, (d) =>
    (d.status === "processing" || d.status === "awaiting_approval") && d.routineRun?.runId === runId
      ? { ...d, status: "failed", error: message, nextAttemptAt: undefined, processedAt: ctx.now(),
          result: { ok: false }, approval: undefined, routineRun: undefined }
      : null);
  if (updated.status !== "failed") return false;
  await clearPending(ctx, updated);
  return true;
}

export async function enqueueDelivery(ctx: AppContext, d: Delivery, replay?: { body: Buffer; digest: string }) {
  const queue = need(ctx, "queue");
  if (await queue.get("webhooks", d.jobId)) {
    await clearPending(ctx, d);
    return;
  }
  if (d.botRun && isResumeJob(d.id, d.jobId, d.botRun)) {
    await queue.enqueue<Reference>("webhooks", { endpointId: d.endpointId, deliveryId: d.id, resume: d.botRun },
      { id: d.jobId, maxAttempts: 2 });
    await clearPending(ctx, d);
    return;
  }
  const key = d.request.bodyKey!;
  const pk = keys.hookPartition(d.endpointId);
  const chunks = [];
  for (let offset = 0; offset < d.request.bodyBytes; offset += chunkBytes) chunks.push(chunkKey(d.id, offset));
  if (!await ctx.objects.head(key)) {
    let bytes: Buffer | undefined;
    if (replay?.digest === d.request.bodySha256) {
      bytes = replay.body;
      const tail = chunksInRange(d.id, bytes, d.receivedAt + retention, firstBytes, bytes.length);
      if (tail.length) await ctx.docs.transact(pk, tail);
    } else {
      const docs = await Promise.all(chunks.map((sk) => ctx.docs.get<{ bytes: string }>(pk, sk)));
      if (docs.every((doc) => doc !== null)) {
        bytes = Buffer.concat(docs.map((doc) => Buffer.from(doc.data.bytes, "base64")));
      } else if (!await ctx.objects.head(key)) {
        // A different payload reused the key before the first uploader staged its
        // suffix. Acknowledge that original delivery; its matching replay repairs it.
        if (replay) return;
        throw new BodyUnavailableError();
      }
    }
    if (bytes) await ctx.objects.put(key, bytes, { contentType: d.request.contentType });
  }
  if (chunks.length) await ctx.docs.transact(pk, chunks.map((sk) => ({ type: "delete", sk })));
  await queue.enqueue<Reference>("webhooks", { endpointId: d.endpointId, deliveryId: d.id }, {
    id: d.jobId,
    maxAttempts: d.maxAttempts,
  });
  await clearPending(ctx, d);
}

/**
 * Where the next sweep resumes reading each endpoint's pending markers, per
 * app context. Markers for routine runs that are still going stay in the index,
 * so without a cursor a full first page of them would hide every marker behind
 * it from every sweep.
 */
const sweepCursors = new WeakMap<AppContext, Map<string, string>>();

/** One page of an endpoint's pending markers, starting where the last sweep stopped and wrapping at the end. */
async function pendingPage(ctx: AppContext, endpointId: string, limit: number, cursors: Map<string, string>) {
  const pk = keys.hookPartition(endpointId);
  const options = { prefix: "pending", limit };
  const cursor = cursors.get(endpointId);
  let page = cursor
    ? await ctx.docs.query<PendingMarker>(pk, { ...options, cursor }).catch((error) => {
      if (error instanceof StorageError && error.code === "invalid_cursor") return null;
      throw error;
    })
    : null;
  // No saved cursor, or one that is no longer valid or runs past the end
  // because the markers after it are gone: read from the front.
  if (!page?.items.length) page = await ctx.docs.query<PendingMarker>(pk, options);
  if (page.cursor) cursors.set(endpointId, page.cursor);
  else cursors.delete(endpointId);
  return page.items;
}

/**
 * Enqueues deliveries that were acknowledged but never enqueued (the process
 * stopped between the two), once they are older than `graceMs`. It reads the
 * endpoint list and, per endpoint, one page of at most `limit` pending markers:
 * a prefix query that normally returns nothing, never a scan of the deliveries.
 * Each sweep continues from the page after the previous sweep's, so every
 * marker is visited within ceil(markers / limit) sweeps. The job id is the
 * delivery's job id, so a delivery enqueued twice runs once.
 */
export async function sweepPending(
  ctx: AppContext,
  options: {
    graceMs?: number;
    limit?: number;
    onRoutineRun?: (routineId: string, runId: string, ref: Reference) => void;
    onBusyChat?: (conversationId: string, ref: Reference) => void;
  } = {},
) {
  const graceMs = options.graceMs ?? 60_000;
  const limit = options.limit ?? 25;
  const endpoints = await queryAll<WebhookEndpoint>(ctx.docs, keys.workspace, { prefix: keys.hook("") });
  let cursors = sweepCursors.get(ctx);
  if (!cursors) sweepCursors.set(ctx, cursors = new Map());
  const live = new Set(endpoints.map(({ data }) => data.id));
  for (const id of cursors.keys()) if (!live.has(id)) cursors.delete(id);
  let enqueued = 0;
  for (const { data: endpoint } of endpoints) {
    const pk = keys.hookPartition(endpoint.id);
    const items = await pendingPage(ctx, endpoint.id, limit, cursors);
    for (const marker of items) {
      if (marker.data.settle) {
        try {
          await settleResume(ctx, endpoint.id, marker.data.settle);
        } catch {
          ctx.log("webhooks", "Could not settle a webhook approval. The next sweep will retry.", {
            endpointId: endpoint.id, deliveryId: marker.data.deliveryId,
          });
        }
        continue;
      }
      // Chat-result posts are idempotent via their per-delivery receipt, so do not hold them behind ingest's grace window.
      if (!marker.data.chatResult && marker.data.at > ctx.now() - graceMs) continue;
      const doc = await ctx.docs.get<Delivery>(pk, keys.delivery(marker.data.deliveryId));
      if (!doc || await ctx.docs.get(pk, "deleted")) {
        await ctx.docs.delete(pk, marker.sk, { condition: { version: marker.version } }).catch((error) => {
          if (!(error instanceof ConditionFailedError)) throw error;
        });
        continue;
      }
      if (marker.data.chatResult && doc.data.status === "processed") {
        try {
          const outcome = await flushChatResult(ctx, doc.data);
          if (!outcome.posted) options.onBusyChat?.(outcome.conversationId, { endpointId: endpoint.id, deliveryId: doc.data.id });
        } catch (error) {
          ctx.log("webhooks", "Could not post the webhook result to chat. The pending sweep will retry.", chatFlushErrorMeta(doc.data, error));
        }
        continue;
      }
      if ((doc.data.status === "processing" || doc.data.status === "awaiting_approval") && doc.data.routineRun) {
        const ref = { endpointId: endpoint.id, deliveryId: doc.data.id };
        const finished = await reconcileRoutineDelivery(ctx, ref);
        if (finished) enqueued++;
        else options.onRoutineRun?.(doc.data.routineRun.routineId, doc.data.routineRun.runId, ref);
        continue;
      }
      if (doc.data.status === "awaiting_approval" && doc.data.botRun) {
        const bound = doc.data.botRun;
        const approvalState = await ctx.docs.get(keys.messages(bound.conversationId), keys.approvalState);
        if (!approvalState) {
          // Conversation/approval state was deleted; fail the delivery so `hookParked` decrements cleanly.
          const failed = await changeIfPresent(ctx, { endpointId: endpoint.id, deliveryId: doc.data.id }, (d) =>
            d.status === "awaiting_approval" && d.botRun?.conversationId === bound.conversationId && d.botRun.generation === bound.generation
              ? {
                  ...d,
                  status: "failed",
                  error: "The approval conversation was deleted.",
                  processedAt: ctx.now(),
                  result: { ok: false },
                  approval: undefined,
                  botRun: undefined,
                }
              : null,
          );
          if (failed?.status === "failed") await clearPending(ctx, failed);
          continue;
        }
        // A pause that ended before the delivery parked found nothing to fail at the time.
        if (await failEndedPause(ctx, { endpointId: endpoint.id, deliveryId: doc.data.id })) continue;
        await ctx.services.approvals?.reconcileConversation(doc.data.botRun.conversationId);
        continue;
      }
      if (doc.data.status === "processing" || doc.data.status === "retrying") {
        const queue = need(ctx, "queue");
        const job = await queue.get("webhooks", doc.data.jobId);
        if (!job || job.status === "failed" || job.status === "done") {
          const observed = doc.data;
          const ref = { endpointId: endpoint.id, deliveryId: observed.id };
          if (await recoverBotPause(ctx, observed) || await recoverRoutineHandoff(ctx, observed, endpoint)) continue;
          const legacy = isLegacyRoutineRetryJob(observed.id, observed.jobId) && observed.jobAttempt === 0;
          if (job || observed.status === "processing" || observed.jobAttempt > 0 || legacy) {
            // A missing attempted job cannot reproduce the old attempt numbers or prove the bot did not act.
            const failed = await changeIfPresent(ctx, ref, d =>
              d.jobId === observed.jobId && d.status === observed.status && d.jobAttempt === observed.jobAttempt && !d.routineRun
                ? { ...d, status: "failed", error: legacy ? legacyRoutineRetryError(d.error) : job ?
                    "The webhook job ended without recording its outcome. Check the previous run before retrying." :
                    "The webhook job is missing. Check the previous run before retrying.",
                    result: { ok: false }, processedAt: ctx.now(), nextAttemptAt: undefined }
                : null);
            if (failed?.jobId === observed.jobId && failed.status === "failed") {
              if (failed.botRun && isResumeJob(failed.id, failed.jobId, failed.botRun)) await settleResume(ctx, endpoint.id, failed.botRun);
              await clearPending(ctx, failed);
            }
            continue;
          }
          await queue.enqueue<Reference>("webhooks", { endpointId: endpoint.id, deliveryId: doc.data.id }, {
            id: doc.data.jobId,
            delayMs: Math.max(0, (doc.data.nextAttemptAt ?? ctx.now()) - ctx.now()),
            maxAttempts: Math.max(1, doc.data.maxAttempts - doc.data.attempts),
          });
          enqueued++;
        }
        // Keep watching attempted jobs until completion, including after a routine handoff.
        continue;
      }
      if (doc.data.status !== "received") {
        await ctx.docs.delete(pk, marker.sk, { condition: { version: marker.version } }).catch((error) => {
          if (!(error instanceof ConditionFailedError)) throw error;
        });
        continue;
      }
      try {
        await enqueueDelivery(ctx, doc.data);
        enqueued++;
        ctx.log("webhooks", "enqueued a delivery that was acknowledged but not queued", { endpointId: endpoint.id, deliveryId: doc.data.id });
      } catch (error) {
        if (!(error instanceof BodyUnavailableError)) throw error;
        // Only the sender's matching replay can supply the rest of this body; that path enqueues it.
        ctx.log("webhooks", "a pending delivery's body is incomplete; waiting for the sender to replay it", { endpointId: endpoint.id, deliveryId: doc.data.id });
        await clearPending(ctx, doc.data);
      }
    }
  }
  return enqueued;
}

/**
 * Deletes raw bodies that are no longer needed: their delivery expired, was
 * processed, or belongs to a deleted endpoint. Covers deletes lost to a crash.
 * A delivery document is written before its body, so a body without one is
 * never in flight. Pass `endpointId` to sweep one endpoint.
 */
export async function sweepBodies(ctx: AppContext, endpointId?: string) {
  const prefix = endpointId ? `webhooks/${endpointId}/` : "webhooks/";
  let cursor: string | undefined;
  let removed = 0;
  do {
    const page = await ctx.objects.list(prefix, { cursor, limit: 100 });
    for (const { key } of page.items) {
      const [, endpoint, deliveryId, name] = key.split("/");
      if (!endpoint || !deliveryId || name !== "body") continue;
      const pk = keys.hookPartition(endpoint);
      const sk = keys.delivery(deliveryId);
      if (!KEY_PATTERN.test(pk) || !KEY_PATTERN.test(sk)) continue;
      const doc = endpointId ? null : await ctx.docs.get<Delivery>(pk, sk);
      const gone = !doc || doc.data.status === "processed" || await ctx.docs.get(pk, "deleted");
      if (gone && await ctx.objects.delete(key)) removed++;
      // Older workers removed the enqueue marker before claiming the job. Re-index those active
      // deliveries during the existing body walk, without scanning the delivery history.
      if (!gone && doc && (doc.data.status === "processing" || doc.data.status === "retrying")) {
        const marker = watchJob(doc.data, ctx.now());
        if (!await ctx.docs.get(pk, marker.sk)) {
          await ctx.docs.transact(pk, [
            { type: "check", sk: doc.sk, condition: { version: doc.version } },
            { ...marker, condition: "absent" },
          ]).catch(error => { if (!(error instanceof ConditionFailedError)) throw error; });
        }
      }
    }
    cursor = page.cursor;
  } while (cursor);
  return removed;
}
