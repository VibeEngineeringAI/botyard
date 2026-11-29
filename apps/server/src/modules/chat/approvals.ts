/**
 * Unified Durable Pause-and-Notify Protocol & Pending-Action Inbox.
 *
 * Architectural invariant (single-partition source of truth):
 * - The conversation partition (`conv#<conversationId>`, sort key `approval#state`) is the
 *   authoritative record for pause generation, pending status, decisions, and durable outboxes
 *   (`resumeOutbox`, `notifyOutbox`, `failOutbox`).
 * - `approvals#<userId>` (owner/participant inbox), `approvals#due` (expiry sweep index),
 *   `Conversation.awaitingApproval`, `RoutineRun`, and `WebhookDelivery` are idempotent,
 *   generation-fenced, repairable projections reconciled on read and sweep.
 * - Both tool approvals (`kind: "tool_approval"`) and future background browser human takeovers
 *   (`kind: "human_takeover"`) share this exact protocol, inbox, expiry sweep, and notification hook.
 */
import {
  ConditionFailedError,
  DEFAULT_APPROVAL_TTL_MS,
  MAX_APPROVAL_TTL_SECONDS,
  MIN_APPROVAL_TTL_SECONDS,
  keys,
  type ApprovalSource,
  type ApprovalTimeoutAction,
  type BackgroundRunContext,
  type Conversation,
  type Doc,
  type HumanTakeoverRequest,
  type Message,
  type PendingActionKind,
  type PendingActionService,
  type PendingApprovalCall,
  type PendingApprovalItem,
  type ResumeDispatchOutcome,
  type TransactOp,
  type Viewer,
} from "@botyard/core";
import type { AppContext } from "../../context.ts";
import { queryAll } from "../../lib/http.ts";
import {
  approvalHashOf,
  safeNotificationActionLabel,
  summarizeToolCall,
} from "./approval-policy.ts";
import { readers } from "./inbox.ts";
import {
  changeConversation,
  getBot,
  getConversation,
  getMessage,
  mayRead,
  recordMessage,
  tryLock,
  type TurnLock,
} from "./store.ts";

export const EXPIRY_DENIAL = "This approval request expired before anyone answered it.";
export const CANCEL_DENIAL = "This approval request was cancelled.";
export const APPROVAL_SWEEP_MS = 5 * 60_000;
const LOCK_LEASE_MS = 30_000;

export interface StoredApprovalState {
  generation: number;
  status: "pending" | "resuming" | "resolved" | "expired" | "cancelled";
  kind: PendingActionKind;
  conversationId: string;
  conversationKind: Conversation["kind"];
  conversationTitle: string;
  messageId: string;
  botId: string;
  botName: string;
  ownerId?: string;
  /** Users whose `approvals#<userId>` projection should show this pending action. */
  readers: string[];
  requestedAt: number;
  expiresAt?: number;
  timeoutAction?: ApprovalTimeoutAction;
  source?: ApprovalSource;
  backgroundRun?: BackgroundRunContext;
  calls: PendingApprovalCall[];
  takeover?: HumanTakeoverRequest;
  /** Durable outbox written atomically inside `conv#<id>` before releasing lock. */
  resumeOutbox?: { generation: number; conversationId: string; messageId: string };
  /** Durable outbox written atomically inside `conv#<id>` when paused. */
  notifyOutbox?: { generation: number };
  /** Durable outbox written atomically inside `conv#<id>` when expired/cancelled. */
  failOutbox?: { generation: number; error: string };
  updatedAt: number;
}

interface DueRow {
  conversationId: string;
  generation: number;
  botId: string;
  expiresAt: number;
  backgroundKind?: "routine" | "webhook";
  resourceId?: string;
}

type ExpiryJob = { conversationId: string; generation: number };

/** Reads configured approval TTL bounds from environment variables. */
export function resolveApprovalTtlMs(
  env: Record<string, string | undefined>,
  requestedSeconds?: number,
): number {
  const parseSec = (name: string, fallback: number): number => {
    const raw = env[name];
    if (raw === undefined || raw === "") return fallback;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < 1) return fallback;
    return value;
  };
  const minSec = parseSec("BOTYARD_APPROVAL_MIN_TTL_SECONDS", MIN_APPROVAL_TTL_SECONDS);
  const maxSec = Math.max(minSec, parseSec("BOTYARD_APPROVAL_MAX_TTL_SECONDS", MAX_APPROVAL_TTL_SECONDS));
  const defaultSec = Math.min(maxSec, Math.max(minSec, parseSec("BOTYARD_APPROVAL_DEFAULT_TTL_SECONDS", DEFAULT_APPROVAL_TTL_MS / 1000)));
  const chosen = requestedSeconds !== undefined ? Math.min(maxSec, Math.max(minSec, requestedSeconds)) : defaultSec;
  return chosen * 1000;
}

export function extractToolName(part: Record<string, unknown>): string | undefined {
  if (part.type === "dynamic-tool" && typeof part.toolName === "string") return part.toolName;
  if (typeof part.type === "string" && part.type.startsWith("tool-")) return part.type.slice(5);
  return undefined;
}

/** Builds sanitized `PendingApprovalCall[]` from a message's pending `approval-requested` parts. */
export function extractPendingCalls(parts: Record<string, unknown>[]): PendingApprovalCall[] {
  const calls: PendingApprovalCall[] = [];
  for (const part of parts) {
    if (part.state !== "approval-requested") continue;
    const toolName = extractToolName(part);
    if (!toolName || typeof part.toolCallId !== "string") continue;
    const approval = part.approval as { id?: string; reason?: string } | undefined;
    const approvalId = typeof approval?.id === "string" ? approval.id : part.toolCallId;
    const pin = typeof part.botyardApprovalPin === "string" ? part.botyardApprovalPin : "";
    const approvalHash = typeof part.botyardApprovalHash === "string"
      ? part.botyardApprovalHash
      : pin ? approvalHashOf(pin) : "";
    calls.push({
      toolCallId: part.toolCallId,
      approvalId,
      approvalHash,
      toolName,
      summary: summarizeToolCall(toolName, part.input),
      ...(typeof approval?.reason === "string" && approval.reason ? { requestReason: approval.reason.slice(0, 500) } : {}),
    });
  }
  return calls;
}

export function approvalSummaryFromState(state: StoredApprovalState): Conversation["awaitingApproval"] {
  if (state.status !== "pending") return undefined;
  const count = state.kind === "human_takeover" ? 1 : Math.max(1, state.calls.length);
  // Keep simple single-call interactive chat `awaitingApproval` compact for backwards compatibility.
  if (state.kind === "tool_approval" && !state.backgroundRun && !state.source && state.expiresAt === undefined) {
    return {
      botId: state.botId,
      since: state.requestedAt,
      ...(count > 1 ? { count } : {}),
    };
  }
  const summary = state.kind === "human_takeover"
    ? (state.takeover?.reason ?? "Waiting for human takeover").slice(0, 240)
    : (state.calls[0]?.summary ?? "Waiting for approval").slice(0, 240);
  return {
    botId: state.botId,
    since: state.requestedAt,
    kind: state.kind,
    generation: state.generation,
    ...(state.expiresAt !== undefined ? { expiresAt: state.expiresAt } : {}),
    count,
    summary,
    ...(state.source ? { source: state.source } : {}),
  };
}

export function toPendingItem(state: StoredApprovalState): PendingApprovalItem {
  return {
    kind: state.kind,
    generation: state.generation,
    conversationId: state.conversationId,
    conversationKind: state.conversationKind,
    conversationTitle: state.conversationTitle,
    messageId: state.messageId,
    botId: state.botId,
    botName: state.botName,
    requestedAt: state.requestedAt,
    ...(state.expiresAt !== undefined ? { expiresAt: state.expiresAt } : {}),
    ...(state.source ? { source: state.source } : {}),
    calls: state.calls,
    ...(state.takeover ? { takeover: state.takeover } : {}),
  };
}

/** Reads the authoritative `approval#state` doc inside `conv#<conversationId>`. */
export async function getApprovalState(ctx: AppContext, conversationId: string): Promise<Doc<StoredApprovalState> | null> {
  return ctx.docs.get<StoredApprovalState>(keys.messages(conversationId), keys.approvalState);
}

/** Computes who should see this conversation's pending action in their inbox projection. */
export async function approvalReaders(ctx: AppContext, conversation: Conversation): Promise<string[]> {
  if (conversation.kind === "run") {
    return conversation.ownerId ? [conversation.ownerId] : [];
  }
  const list = await readers(conversation, (id) => getConversation(ctx, id));
  return list.filter((id) => !id.startsWith("_"));
}

function hasPendingOutbox(state: StoredApprovalState): boolean {
  return Boolean(state.resumeOutbox || state.failOutbox || state.notifyOutbox);
}

function dueRowFor(state: StoredApprovalState, expiresAt: number): DueRow {
  return {
    conversationId: state.conversationId,
    generation: state.generation,
    botId: state.botId,
    expiresAt,
    ...(state.backgroundRun ? { backgroundKind: state.backgroundRun.kind, resourceId: state.backgroundRun.resourceId } : {}),
  };
}

/** `due#0` row: found by every sweep, so a stranded outbox is retried within one sweep interval. */
async function putRecoveryRow(ctx: AppContext, state: StoredApprovalState): Promise<void> {
  const sk = keys.approvalDue(0, state.conversationId, state.generation);
  await ctx.docs.put(keys.approvalsDue, sk, dueRowFor(state, 0)).catch((error) => {
    ctx.log("approvals", "Could not write approval outbox recovery row.", { conversationId: state.conversationId, error: String(error) });
  });
}

/**
 * Called once no outbox is pending: drops the recovery marker, and the expiry row once the
 * pause is no longer pending (a pending pause keeps its `due#<expiresAt>` row).
 */
async function deleteDueRows(ctx: AppContext, state: StoredApprovalState): Promise<void> {
  if (state.status !== "pending" && state.expiresAt !== undefined) {
    await ctx.docs.delete(keys.approvalsDue, keys.approvalDue(state.expiresAt, state.conversationId, state.generation)).catch(() => undefined);
  }
  await ctx.docs.delete(keys.approvalsDue, keys.approvalDue(0, state.conversationId, state.generation)).catch(() => undefined);
}

/**
 * Syncs idempotent cross-partition projections (`approvals#<userId>`, `approvals#due`,
 * `Conversation.awaitingApproval`) and publishes `approval.changed` from authoritative `state`.
 */
export async function syncApprovalProjections(
  ctx: AppContext,
  state: StoredApprovalState,
  options: { publishEvent?: boolean; enqueueExpiry?: boolean } = {},
): Promise<void> {
  const pending = state.status === "pending";
  const item = pending ? toPendingItem(state) : null;

  // 1. Expiry index (`approvals#due`) and outbox recovery marker first, so a failure in a later
  //    projection is still found by the sweep.
  if (pending && state.expiresAt !== undefined) {
    const dueSk = keys.approvalDue(state.expiresAt, state.conversationId, state.generation);
    await ctx.docs.put(keys.approvalsDue, dueSk, dueRowFor(state, state.expiresAt)).catch((error) => {
      ctx.log("approvals", "Could not update approvals due index.", { conversationId: state.conversationId, error: String(error) });
    });
    if (options.enqueueExpiry !== false && ctx.services.queue) {
      const delayMs = Math.max(0, state.expiresAt - ctx.now());
      await ctx.services.queue.enqueue<ExpiryJob>(
        "approvals",
        { conversationId: state.conversationId, generation: state.generation },
        { id: `expire:${state.conversationId}:${state.generation}`, delayMs, maxAttempts: 3 },
      ).catch((error) => {
        ctx.log("approvals", "Could not enqueue approval expiry job.", { conversationId: state.conversationId, error: String(error) });
      });
    }
  }
  if (hasPendingOutbox(state)) {
    await putRecoveryRow(ctx, state);
  } else {
    await deleteDueRows(ctx, state);
  }

  // 2. Per-user inbox projection (`approvals#<userId>`) — generation-fenced upsert/delete.
  for (const userId of state.readers) {
    const pk = keys.userApprovals(userId);
    const sk = keys.userApprovalConv(state.conversationId);
    for (let attempt = 0; attempt < 5; attempt++) {
      const existing = await ctx.docs.get<PendingApprovalItem>(pk, sk);
      if (existing && existing.data.generation > state.generation) break;
      try {
        if (pending && item) {
          await ctx.docs.put(pk, sk, item, { condition: existing ? { version: existing.version } : "absent" });
        } else if (existing) {
          await ctx.docs.delete(pk, sk, { condition: { version: existing.version } });
        }
        break;
      } catch (error) {
        if (!(error instanceof ConditionFailedError)) throw error;
      }
    }
  }

  // 3. Mirror paused count / summary onto `Conversation.awaitingApproval` and `RoutineRun` / `WebhookDelivery`.
  const awaiting = approvalSummaryFromState(state);
  await changeConversation(ctx, state.conversationId, (current) => {
    const currentGen = current.awaitingApproval?.generation ?? 0;
    if (currentGen > state.generation) return null;
    const next = { ...current };
    if (awaiting) next.awaitingApproval = awaiting;
    else delete next.awaitingApproval;
    return next;
  }).catch(() => undefined);

  if (pending && state.backgroundRun && state.expiresAt !== undefined) {
    const payload = {
      generation: state.generation,
      conversationId: state.conversationId,
      messageId: state.messageId,
      requestedAt: state.requestedAt,
      expiresAt: state.expiresAt,
      pendingCount: state.kind === "human_takeover" ? 1 : state.calls.length,
    };
    if (state.backgroundRun.kind === "routine") {
      await ctx.services.routines?.syncPausedRun?.(state.backgroundRun.resourceId, state.backgroundRun.executionId, payload).catch(() => undefined);
    } else {
      await ctx.services.webhooks?.syncPausedDelivery(state.backgroundRun.resourceId, state.backgroundRun.executionId, payload).catch(() => undefined);
    }
  }

  // 4. Publish live SSE event strictly scoped to `state.readers`.
  if (options.publishEvent !== false && state.readers.length > 0) {
    ctx.events.publish({
      type: "approval.changed",
      conversationId: state.conversationId,
      userIds: state.readers,
      pending,
    });
  }
}

/**
 * Flushes any durable outboxes committed inside `conv#<conversationId>` (`notifyOutbox`,
 * `resumeOutbox`, `failOutbox`). Safe to call repeatedly from request paths, sweeps, and recovery.
 */
export async function flushApprovalOutboxes(ctx: AppContext, conversationId: string): Promise<void> {
  const doc = await getApprovalState(ctx, conversationId);
  if (!doc) return;
  const state = doc.data;

  // Notify outbox (only while still pending at this generation).
  // Enqueue uses deterministic job IDs so repeated calls are idempotent; clear once enqueued.
  if (state.notifyOutbox && state.status === "pending" && state.notifyOutbox.generation === state.generation) {
    const notifications = ctx.services.notifications;
    if (notifications && state.readers.length > 0) {
      await notifications.notifyPendingAction({
        userIds: state.readers,
        kind: state.kind,
        conversationId: state.conversationId,
        messageId: state.messageId,
        generation: state.generation,
        botName: state.botName,
        actionLabel: safeNotificationActionLabel(state.kind, state.calls, state.takeover),
        ...(state.source ? { source: state.source } : {}),
        ...(state.expiresAt !== undefined ? { expiresAt: state.expiresAt } : {}),
      });
    }
    await clearOutboxField(ctx, conversationId, state.generation, "notifyOutbox");
  }

  // Resume outbox (background run whose approvals are all answered or timeoutAction="continue").
  if (state.resumeOutbox && state.status === "resuming" && state.backgroundRun) {
    const outbox = state.resumeOutbox;
    let outcome: ResumeDispatchOutcome | undefined;
    if (state.backgroundRun.kind === "routine" && ctx.services.routines?.resumeRun) {
      outcome = await ctx.services.routines.resumeRun(state.backgroundRun.resourceId, state.backgroundRun.executionId, outbox);
    } else if (state.backgroundRun.kind === "webhook" && ctx.services.webhooks?.resumeDelivery) {
      outcome = await ctx.services.webhooks.resumeDelivery(state.backgroundRun.resourceId, state.backgroundRun.executionId, outbox);
    }
    if (outcome === "dispatched" || outcome === "already_active") {
      // Never cancel an already-active resume on a concurrent flush; simply clear the outbox.
      await clearOutboxField(ctx, conversationId, outbox.generation, "resumeOutbox");
    } else if (outcome === "terminal") {
      // Target run/delivery is confirmed terminal or deleted; settle approval#state cleanly so it never stays stuck in "resuming".
      await settleResumingApproval(ctx, conversationId, outbox.generation);
    }
    // "retry": the run has not parked at this generation yet. The outbox and its `due#0` marker stay,
    // and the worker that parks it (or the next sweep) flushes again.
  }

  // Fail outbox (background run expired or cancelled).
  if (state.failOutbox && (state.status === "expired" || state.status === "cancelled") && state.backgroundRun) {
    const outbox = state.failOutbox;
    let attempted = false;
    if (state.backgroundRun.kind === "routine" && ctx.services.routines?.failPausedRun) {
      await ctx.services.routines.failPausedRun(state.backgroundRun.resourceId, state.backgroundRun.executionId, outbox);
      attempted = true;
    } else if (state.backgroundRun.kind === "webhook" && ctx.services.webhooks?.failPausedDelivery) {
      await ctx.services.webhooks.failPausedDelivery(state.backgroundRun.resourceId, state.backgroundRun.executionId, outbox);
      attempted = true;
    }
    if (attempted) {
      await clearOutboxField(ctx, conversationId, outbox.generation, "failOutbox");
    }
  }

  // Keep the recovery marker while any outbox is left; drop it (and a settled pause's expiry row) once all are flushed.
  const after = await getApprovalState(ctx, conversationId);
  if (!after) return;
  if (hasPendingOutbox(after.data)) await putRecoveryRow(ctx, after.data);
  else await deleteDueRows(ctx, after.data);
}

/**
 * Flushes a resume outbox left by an answer that arrived before the background run parked
 * (`resumeRun`/`resumeDelivery` said "retry"). Workers call it right after parking.
 */
export async function flushPendingResume(ctx: AppContext, conversationId: string): Promise<void> {
  const doc = await getApprovalState(ctx, conversationId);
  if (doc?.data.resumeOutbox) await flushApprovalOutboxes(ctx, conversationId);
}

/**
 * Settles `approval#state` to `resolved` if it is still `resuming` at `generation`: the resumed
 * run ended without finishing the turn (terminal target, permanent failure or refusal), so it
 * must not block later pauses or takeovers.
 */
export async function settleResumingApproval(ctx: AppContext, conversationId: string, generation: number): Promise<void> {
  const pk = keys.messages(conversationId);
  for (let attempt = 0; attempt < 5; attempt++) {
    const doc = await getApprovalState(ctx, conversationId);
    if (!doc || doc.data.generation !== generation || doc.data.status !== "resuming") return;
    const next: StoredApprovalState = { ...doc.data, status: "resolved", calls: [], updatedAt: ctx.now() };
    delete next.resumeOutbox;
    delete next.notifyOutbox;
    try {
      await ctx.docs.put(pk, keys.approvalState, next, { condition: { version: doc.version } });
      await syncApprovalProjections(ctx, next, { publishEvent: true, enqueueExpiry: false });
      return;
    } catch (error) {
      if (!(error instanceof ConditionFailedError)) throw error;
    }
  }
}

async function clearOutboxField(
  ctx: AppContext,
  conversationId: string,
  generation: number,
  field: "notifyOutbox" | "resumeOutbox" | "failOutbox",
): Promise<void> {
  const pk = keys.messages(conversationId);
  for (let attempt = 0; attempt < 5; attempt++) {
    const doc = await getApprovalState(ctx, conversationId);
    if (!doc || doc.data.generation !== generation || !doc.data[field]) return;
    const next: StoredApprovalState = { ...doc.data, updatedAt: ctx.now() };
    delete next[field];
    try {
      await ctx.docs.put(pk, keys.approvalState, next, { condition: { version: doc.version } });
      return;
    } catch (error) {
      if (!(error instanceof ConditionFailedError)) throw error;
    }
  }
}

/**
 * Transitions a pending message and `approval#state` atomically under `lock` when expired or cancelled.
 * Caller holds `lock` on `conversationId`.
 */
export async function settlePendingUnderLock(
  ctx: AppContext,
  lock: TurnLock,
  options: {
    kind: "expire" | "cancel";
    reason: string;
    expectedGeneration?: number;
  },
): Promise<{ settled: boolean; state?: StoredApprovalState }> {
  const conversationId = lock.conversationId;
  const doc = await getApprovalState(ctx, conversationId);
  if (!doc) return { settled: false };
  const state = doc.data;
  if (options.expectedGeneration !== undefined && state.generation !== options.expectedGeneration) {
    return { settled: false, state };
  }
  if (state.status !== "pending") return { settled: false, state };
  // A pause without a deadline never expires.
  if (options.kind === "expire" && (state.expiresAt === undefined || state.expiresAt > ctx.now())) {
    return { settled: false, state };
  }

  const now = ctx.now();
  const continueOnExpiry = options.kind === "expire" && state.timeoutAction === "continue" && Boolean(state.backgroundRun);
  const nextStatus: StoredApprovalState["status"] = continueOnExpiry
    ? "resuming"
    : options.kind === "expire"
      ? "expired"
      : "cancelled";

  const nextState: StoredApprovalState = {
    ...state,
    status: nextStatus,
    calls: [],
    updatedAt: now,
  };
  delete nextState.notifyOutbox;
  if (continueOnExpiry) {
    nextState.resumeOutbox = { generation: state.generation, conversationId, messageId: state.messageId };
  } else if (state.backgroundRun) {
    nextState.failOutbox = { generation: state.generation, error: options.reason };
  }

  const stateOp: TransactOp = {
    type: "put",
    sk: keys.approvalState,
    data: nextState,
    condition: { version: doc.version },
  };

  // Update the stored message's pending parts atomically in the SAME conversation partition transaction.
  const found = await getMessage(ctx, conversationId, state.messageId);
  if (found && state.kind === "tool_approval") {
    const updatedParts = found.message.parts.map((part) => {
      if (part.state !== "approval-requested") return part;
      return {
        ...part,
        state: continueOnExpiry ? "approval-responded" : "output-denied",
        approval: {
          ...(part.approval as object | undefined),
          approved: false,
          reason: options.reason,
        },
      };
    });
    const updatedMessage: Message = { ...found.message, parts: updatedParts };
    await recordMessage(ctx, updatedMessage, {
      lock,
      version: found.version,
      touch: false,
      updated: true,
      with: [stateOp],
    });
  } else {
    await ctx.docs.transact(keys.messages(conversationId), [
      { type: "check", sk: lock.holder, condition: "exists" },
      stateOp,
    ]);
  }

  return { settled: true, state: nextState };
}

/** Cleans up authoritative state, linked background runs, and projections when a conversation is deleted. */
export async function cleanupDeletedConversationApprovals(ctx: AppContext, conversationId: string): Promise<void> {
  const doc = await getApprovalState(ctx, conversationId);
  if (!doc) return;
  const state = doc.data;
  if (state.status === "pending") {
    const cancelled: StoredApprovalState = {
      ...state,
      status: "cancelled",
      calls: [],
      updatedAt: ctx.now(),
      ...(state.backgroundRun ? { failOutbox: { generation: state.generation, error: "The approval conversation was deleted." } } : {}),
    };
    delete cancelled.notifyOutbox;
    await ctx.docs.put(keys.messages(conversationId), keys.approvalState, cancelled, { condition: { version: doc.version } }).catch(() => undefined);
    if (state.backgroundRun) {
      await flushApprovalOutboxes(ctx, conversationId).catch(() => undefined);
    }
  }
  for (const userId of state.readers) {
    await ctx.docs.delete(keys.userApprovals(userId), keys.userApprovalConv(conversationId)).catch(() => undefined);
  }
  if (state.expiresAt !== undefined) {
    await ctx.docs.delete(keys.approvalsDue, keys.approvalDue(state.expiresAt, conversationId, state.generation)).catch(() => undefined);
  }
  await ctx.docs.delete(keys.approvalsDue, keys.approvalDue(0, conversationId, state.generation)).catch(() => undefined);
  if (state.readers.length > 0 && state.status === "pending") {
    ctx.events.publish({ type: "approval.changed", conversationId, userIds: state.readers, pending: false });
  }
}

/**
 * Starts the unified pending-action coordinator for the chat module:
 * - `"approvals"` delayed expiry queue worker
 * - 5-minute `approvals#due` safety-net sweep (1 cheap query when idle)
 * - `userDeletedHooks` cleanup for disabled/deleted accounts
 * - Returns `PendingActionService` (published on `ctx.services.approvals`) and `stop()`.
 */
export function createApprovalsManager(ctx: AppContext): {
  service: PendingActionService;
  sweepDue(): Promise<number>;
  expire(conversationId: string, generation: number): Promise<boolean>;
  stop(): Promise<void>;
} {
  let worker: { stop(): Promise<void> } | undefined;
  let sweeping: Promise<unknown> | undefined;

  async function expire(conversationId: string, generation: number): Promise<boolean> {
    const initial = await getApprovalState(ctx, conversationId);
    if (!initial) return false;
    if (initial.data.generation !== generation) {
      return false;
    }
    if (initial.data.status !== "pending") {
      await syncApprovalProjections(ctx, initial.data, { publishEvent: false, enqueueExpiry: false });
      await flushApprovalOutboxes(ctx, conversationId);
      return false;
    }
    if (initial.data.expiresAt === undefined || initial.data.expiresAt > ctx.now()) {
      return false;
    }

    const lock = await tryLock(ctx, conversationId, LOCK_LEASE_MS, "approval-expire");
    if (!lock) return false;
    let settledState: StoredApprovalState | undefined;
    try {
      const res = await settlePendingUnderLock(ctx, lock, {
        kind: "expire",
        reason: EXPIRY_DENIAL,
        expectedGeneration: generation,
      });
      if (res.settled) settledState = res.state;
    } finally {
      await lock.release();
    }
    if (!settledState) return false;
    await syncApprovalProjections(ctx, settledState, { publishEvent: true, enqueueExpiry: false });
    await flushApprovalOutboxes(ctx, conversationId);
    return true;
  }

  async function cancelConversation(
    conversationId: string,
    reason: string,
    options: { expectedGeneration?: number } = {},
  ): Promise<boolean> {
    const lock = await tryLock(ctx, conversationId, LOCK_LEASE_MS, "approval-cancel");
    if (!lock) return false;
    let settledState: StoredApprovalState | undefined;
    try {
      const res = await settlePendingUnderLock(ctx, lock, {
        kind: "cancel",
        reason,
        ...(options.expectedGeneration !== undefined ? { expectedGeneration: options.expectedGeneration } : {}),
      });
      if (res.settled) settledState = res.state;
    } finally {
      await lock.release();
    }
    if (!settledState) return false;
    await syncApprovalProjections(ctx, settledState, { publishEvent: true, enqueueExpiry: false });
    await flushApprovalOutboxes(ctx, conversationId);
    return true;
  }

  async function reconcileConversation(conversationId: string): Promise<void> {
    const doc = await getApprovalState(ctx, conversationId);
    if (!doc) return;
    const state = doc.data;
    if (state.status === "pending" && state.expiresAt !== undefined && state.expiresAt <= ctx.now()) {
      await expire(conversationId, state.generation);
      return;
    }
    await syncApprovalProjections(ctx, state, { publishEvent: false, enqueueExpiry: state.status === "pending" });
    await flushApprovalOutboxes(ctx, conversationId);
  }

  async function listForViewer(viewer: Viewer): Promise<PendingApprovalItem[]> {
    const pk = keys.userApprovals(viewer.userId);
    const docs = await queryAll<PendingApprovalItem>(ctx.docs, pk, { prefix: keys.userApprovalConv("") });
    const live: PendingApprovalItem[] = [];
    for (const doc of docs) {
      const convId = doc.data.conversationId;
      const [conv, authDoc] = await Promise.all([
        getConversation(ctx, convId),
        getApprovalState(ctx, convId),
      ]);
      const authorized = conv !== null && (
        conv.kind === "run"
          ? Boolean(conv.ownerId && conv.ownerId === viewer.userId)
          : await mayRead(conv, viewer, (id) => getConversation(ctx, id))
      );
      if (!authorized || !authDoc || authDoc.data.status !== "pending") {
        await ctx.docs.delete(pk, doc.sk, { condition: { version: doc.version } }).catch(() => undefined);
        if (authDoc) await flushApprovalOutboxes(ctx, convId).catch(() => undefined);
        continue;
      }
      const state = authDoc.data;
      if (state.expiresAt !== undefined && state.expiresAt <= ctx.now()) {
        await expire(convId, state.generation).catch(() => undefined);
        continue;
      }
      live.push(toPendingItem(state));
    }
    live.sort((a, b) => b.requestedAt - a.requestedAt);
    return live;
  }

  async function sweepDue(): Promise<number> {
    const now = ctx.now();
    const to = keys.approvalDue(now + 1, "", 0);
    const page = await ctx.docs.query<DueRow>(keys.approvalsDue, { prefix: "due#", to, limit: 100 });
    let processed = 0;
    for (const row of page.items) {
      const { conversationId, generation } = row.data;
      const recovery = row.data.expiresAt === 0;
      const state = await getApprovalState(ctx, conversationId);
      if (state && state.data.generation === generation) {
        try {
          const data = state.data;
          if (data.status === "pending" && data.expiresAt !== undefined && data.expiresAt <= now) {
            if (await expire(conversationId, generation)) processed++;
          } else if (!recovery && data.status === "pending") {
            continue;
          } else {
            // Repair projections a failed post-commit step left behind, then flush outboxes.
            await syncApprovalProjections(ctx, data, { publishEvent: false, enqueueExpiry: data.status === "pending" });
            await flushApprovalOutboxes(ctx, conversationId);
          }
        } catch (error) {
          ctx.log("approvals", "Could not recover a pending approval.", { conversationId, error: String(error) });
          continue;
        }
      }
      const after = state ? await getApprovalState(ctx, conversationId) : null;
      const done = !after || after.data.generation !== generation ||
        (!hasPendingOutbox(after.data) && (recovery || after.data.status !== "pending"));
      if (done) {
        await ctx.docs.delete(keys.approvalsDue, row.sk, { condition: { version: row.version } }).catch(() => undefined);
      }
    }
    return processed;
  }

  async function cancelForBot(botId: string, reason: string): Promise<number> {
    const rows = await queryAll<DueRow>(ctx.docs, keys.approvalsDue, { prefix: "due#" });
    let count = 0;
    for (const row of rows) {
      if (row.data.botId !== botId) continue;
      if (await cancelConversation(row.data.conversationId, reason, { expectedGeneration: row.data.generation })) {
        count++;
      }
    }
    return count;
  }

  async function cancelForResource(kind: "routine" | "webhook", resourceId: string, reason: string): Promise<number> {
    const rows = await queryAll<DueRow>(ctx.docs, keys.approvalsDue, { prefix: "due#" });
    let count = 0;
    for (const row of rows) {
      if (row.data.backgroundKind !== kind || row.data.resourceId !== resourceId) continue;
      if (await cancelConversation(row.data.conversationId, reason, { expectedGeneration: row.data.generation })) {
        count++;
      }
    }
    return count;
  }

  async function cancelForUser(userId: string): Promise<void> {
    const docs = await queryAll<PendingApprovalItem>(ctx.docs, keys.userApprovals(userId), { prefix: keys.userApprovalConv("") });
    for (const doc of docs) {
      if (doc.data.conversationKind !== "run") continue;
      await cancelConversation(doc.data.conversationId, "The owner's account was disabled or deleted.", {
        expectedGeneration: doc.data.generation,
      }).catch(() => undefined);
    }
  }

  async function pauseForHumanTakeover(input: {
    conversationId: string;
    messageId: string;
    botId: string;
    request: HumanTakeoverRequest;
    expiresAt?: number;
    backgroundRun?: BackgroundRunContext;
  }): Promise<{ generation: number }> {
    const lock = await tryLock(ctx, input.conversationId, LOCK_LEASE_MS, "takeover-pause");
    if (!lock) throw new Error("Conversation is busy; cannot pause for human takeover right now.");
    let state: StoredApprovalState;
    try {
      const [conversation, bot, prev] = await Promise.all([
        getConversation(ctx, input.conversationId),
        getBot(ctx, input.botId),
        getApprovalState(ctx, input.conversationId),
      ]);
      if (!conversation) throw new Error("Conversation not found.");
      if (prev && prev.data.status !== "resolved" && prev.data.status !== "expired" && prev.data.status !== "cancelled") {
        throw new Error("Conversation already has an active pending approval or takeover.");
      }
      const generation = (prev?.data.generation ?? 0) + 1;
      const readerIds = await approvalReaders(ctx, conversation);
      const now = ctx.now();
      const expiresAt =
        input.expiresAt !== undefined
          ? input.expiresAt
          : input.backgroundRun
            ? now + resolveApprovalTtlMs(ctx.config.env)
            : undefined;
      state = {
        generation,
        status: "pending",
        kind: "human_takeover",
        conversationId: conversation.id,
        conversationKind: conversation.kind,
        conversationTitle: conversation.title,
        messageId: input.messageId,
        botId: input.botId,
        botName: bot?.name ?? "Bot",
        ...(conversation.ownerId ? { ownerId: conversation.ownerId } : {}),
        readers: readerIds,
        requestedAt: input.request.requestedAt ?? now,
        ...(expiresAt !== undefined ? { expiresAt } : {}),
        ...(input.backgroundRun ? { timeoutAction: input.backgroundRun.timeoutAction, source: input.backgroundRun.source, backgroundRun: input.backgroundRun } : {}),
        calls: [],
        takeover: input.request,
        ...(readerIds.length > 0 ? { notifyOutbox: { generation } } : {}),
        updatedAt: now,
      };
      await ctx.docs.transact(keys.messages(conversation.id), [
        { type: "check", sk: lock.holder, condition: "exists" },
        {
          type: "put",
          sk: keys.approvalState,
          data: state,
          condition: prev ? { version: prev.version } : "absent",
        },
      ]);
    } finally {
      await lock.release();
    }
    try {
      await syncApprovalProjections(ctx, state, { publishEvent: true, enqueueExpiry: true });
      await flushApprovalOutboxes(ctx, input.conversationId);
    } catch (error) {
      ctx.log("approvals", "Post-commit human takeover sync or notification failed; recovery sweep will retry.", {
        conversationId: input.conversationId,
        generation: state.generation,
        error: String(error),
      });
    }
    return { generation: state.generation };
  }

  async function resolveHumanTakeover(input: {
    conversationId: string;
    generation: number;
    outcome: "completed" | "cancelled";
    note?: string;
  }): Promise<boolean> {
    if (input.outcome === "cancelled") {
      const existing = await getApprovalState(ctx, input.conversationId);
      if (!existing || existing.data.kind !== "human_takeover" || existing.data.generation !== input.generation) {
        return false;
      }
      return cancelConversation(input.conversationId, input.note ?? CANCEL_DENIAL, { expectedGeneration: input.generation });
    }
    const lock = await tryLock(ctx, input.conversationId, LOCK_LEASE_MS, "takeover-resolve");
    if (!lock) return false;
    let nextState: StoredApprovalState | undefined;
    try {
      const doc = await getApprovalState(ctx, input.conversationId);
      if (!doc || doc.data.kind !== "human_takeover" || doc.data.status !== "pending" || doc.data.generation !== input.generation) {
        return false;
      }
      const state = doc.data;
      nextState = {
        ...state,
        status: state.backgroundRun ? "resuming" : "resolved",
        calls: [],
        updatedAt: ctx.now(),
        ...(state.backgroundRun ? { resumeOutbox: { generation: state.generation, conversationId: state.conversationId, messageId: state.messageId } } : {}),
      };
      delete nextState.notifyOutbox;
      await ctx.docs.transact(keys.messages(input.conversationId), [
        { type: "check", sk: lock.holder, condition: "exists" },
        {
          type: "put",
          sk: keys.approvalState,
          data: nextState,
          condition: { version: doc.version },
        },
      ]);
    } finally {
      await lock.release();
    }
    await syncApprovalProjections(ctx, nextState, { publishEvent: true, enqueueExpiry: false });
    await flushApprovalOutboxes(ctx, input.conversationId);
    return true;
  }

  function startWorker() {
    if (worker || !ctx.services.queue) return;
    worker = ctx.services.queue.process<ExpiryJob>(
      "approvals",
      async (job) => {
        await expire(job.payload.conversationId, job.payload.generation);
      },
      { concurrency: 2, pollMs: 1000 },
    );
  }

  const startup = setImmediate(startWorker);
  const timer = setInterval(() => {
    startWorker();
    sweeping ??= sweepDue()
      .catch((error) => ctx.log("approvals", "Approval due sweep failed.", { error: String(error) }))
      .finally(() => { sweeping = undefined; });
  }, APPROVAL_SWEEP_MS).unref();

  ctx.userDeletedHooks.push(cancelForUser);

  const service: PendingActionService = {
    listForViewer,
    reconcileConversation,
    cancelConversation,
    cancelForBot,
    cancelForResource,
    pauseForHumanTakeover,
    resolveHumanTakeover,
  };

  return {
    service,
    sweepDue,
    expire,
    async stop() {
      clearImmediate(startup);
      clearInterval(timer);
      await Promise.all([worker?.stop(), sweeping]);
    },
  };
}
