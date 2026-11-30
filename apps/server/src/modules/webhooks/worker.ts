import { expandTemplate, type ApprovalSource, type Job, keys, type Routine, type WebhookDelivery, type WebhookEndpoint } from "@botyard/core";
import { HttpError, type AppContext, need } from "../../context.ts";
import { flushPendingResume, resolveApprovalTtlMs, settleResumingApproval } from "../chat/approvals.ts";
import { NotDeliveredError } from "../chat/engine.ts";
import { TurnInProgressError } from "../chat/store.ts";
import {
  backoff, change, chatFlushErrorMeta, clearPending, flushChatResult, parkedKey, pendingMarker, reconcileRoutineDelivery,
  type Backlog, type Delivery, type Reference,
} from "./deliveries.ts";
import type { ChatResult } from "./chat-result.ts";
import { ingestLimits } from "./ingest.ts";
import { creatorRefusal, mayTriggerRoutine, ROUTINE_NOT_ALLOWED } from "./owners.ts";

/** A delivery that must not run at all (who may run what): it fails at once instead of being retried. */
class Refused extends Error {}

export { backoff };
export type RoutineTracker = (routineId: string, runId: string, ref: Reference) => void;
export type BusyChatTracker = (conversationId: string, ref: Reference) => void;

/** Extracts a safe, non-secret event hint from stored webhook headers (e.g. `x-github-event`). */
function safeSenderSummary(headers: Record<string, string>): string | undefined {
  const gh = headers["x-github-event"];
  if (gh) return `GitHub event: ${gh.slice(0, 80)}`;
  const gl = headers["x-gitlab-event"];
  if (gl) return `GitLab event: ${gl.slice(0, 80)}`;
  const stripe = headers["stripe-signature"] ? "Stripe event" : undefined;
  return stripe;
}

export async function processDelivery(
  ctx: AppContext,
  job: Job<Reference>,
  options: { signal?: AbortSignal; onRoutineRun?: RoutineTracker; onBusyChat?: BusyChatTracker } = {},
) {
  const ref = job.payload;
  const resume = ref.resume;
  // A deleted endpoint's queued deliveries must not reach their target.
  if (await ctx.docs.get(keys.hookPartition(ref.endpointId), "deleted")) return;
  const delivery = await change(ctx, ref, (d) => {
    if (d.jobId !== job.id || d.jobAttempt >= job.attempts || d.status === "processed" || d.status === "failed") {
      return null;
    }
    return { ...d, status: "processing", jobAttempt: job.attempts, attempts: d.attempts + 1, nextAttemptAt: undefined };
  });
  const owns = (d: Delivery) => d.jobId === job.id && d.jobAttempt === job.attempts && d.status === "processing";
  if (!owns(delivery)) return;
  let result: WebhookDelivery["result"];
  let chatResult: ChatResult | undefined;
  let runnerRejected = false;
  try {
    const endpoint = (await ctx.docs.get<WebhookEndpoint>(keys.workspace, keys.hook(ref.endpointId)))?.data;
    if (!endpoint) throw new Refused("The webhook endpoint was deleted.");
    // Read at processing time, so a deleted account or a changed role counts.
    const creatorId = endpoint.createdBy;
    const refusal = await creatorRefusal(ctx, creatorId, "webhook");
    if (refusal) throw new Refused(refusal);
    const senderSummary = safeSenderSummary(delivery.request.headers);
    const webhookSource: Extract<ApprovalSource, { kind: "webhook" }> = {
      kind: "webhook",
      endpointId: endpoint.id,
      deliveryId: delivery.id,
      name: endpoint.name,
      signatureScheme: endpoint.signature.scheme,
      ...(senderSummary ? { senderSummary } : {}),
    };

    const target = delivery.target;
    if (target.type === "routine") {
      const object = await ctx.objects.get(delivery.request.bodyKey!);
      if (!object) throw new Error("The webhook body is unavailable.");
      const text = new TextDecoder().decode(await object.bytes());
      const mime = delivery.request.contentType?.split(";")[0]?.trim().toLowerCase() ?? "";
      const payload: unknown = mime.endsWith("/json") || mime.endsWith("+json") ? JSON.parse(text) : text;
      const routine = (await ctx.docs.get<Routine>(keys.workspace, keys.routine(target.routineId)))?.data;
      if (routine && !(await mayTriggerRoutine(ctx, creatorId, routine))) throw new Refused(ROUTINE_NOT_ALLOWED);
      // The delivery is shown to the endpoint's creator. An admin's endpoint pointed at someone
      // else's routine keeps run metadata only, as the routine's own run history shows them.
      const sameOwner = routine !== undefined && routine.createdBy === creatorId;
      const routines = need(ctx, "routines");
      const { run } = await routines.trigger(target.routineId, {
        trigger: "webhook",
        // One key per job: queue redeliveries share the run, a manual retry starts a new one.
        dedupeKey: "dlv:" + job.id,
        payload,
        webhookSource,
      });
      if (run.status === "succeeded") {
        result = sameOwner
          ? { ok: true, runId: run.id, conversationId: run.conversationId, summary: run.resultPreview }
          : { ok: true, runId: run.id };
      } else if (run.status === "failed") {
        throw new Error((sameOwner && run.error) || "The routine did not finish successfully.");
      } else {
        // Record the in-flight run and free this webhook worker slot immediately;
        // completion (and awaiting_approval transitions) are reconciled via routine.run events and sweepPending.
        const marker = pendingMarker(delivery, ctx.now());
        await ctx.docs.put(keys.hookPartition(ref.endpointId), marker.sk, marker.data, { expiresAt: marker.expiresAt });
        const recorded = await change(ctx, ref, (d) =>
          owns(d) ? { ...d, routineRun: { routineId: target.routineId, runId: run.id, sameOwner } } : null);
        if (!owns(recorded)) return;
        options.onRoutineRun?.(target.routineId, run.id, ref);
        // Catch a run that already completed or paused before the listener was registered.
        await reconcileRoutineDelivery(ctx, ref);
        return;
      }
    } else {
      const runner = need(ctx, "runner");
      let prompt = "";
      if (!resume) {
        const object = await ctx.objects.get(delivery.request.bodyKey!);
        if (!object) throw new Error("The webhook body is unavailable.");
        const text = new TextDecoder().decode(await object.bytes());
        const mime = delivery.request.contentType?.split(";")[0]?.trim().toLowerCase() ?? "";
        const payload: unknown = mime.endsWith("/json") || mime.endsWith("+json") ? JSON.parse(text) : text;
        prompt = expandTemplate(target.promptTemplate, payload);
      }

      // Preserve unknown-outcome protection for both initial dispatch and resumed generations:
      // never silently replay external side effects after a worker crash mid-execution.
      const marked = await change(ctx, ref, (d) => {
        if (!owns(d)) return null;
        if (resume) {
          if (d.botResumeStartedGen !== undefined && d.botResumeStartedGen >= resume.generation) {
            throw new Refused("The previous resumed bot run has an unknown outcome.");
          }
          return { ...d, botResumeStartedGen: resume.generation };
        }
        if (d.botStarted) throw new Error("The previous bot run has an unknown outcome.");
        return { ...d, botStarted: true };
      });
      if (!owns(marked)) return;

      // Separate parked-approval capacity from active webhook backlog so paused deliveries cannot DoS ingest.
      const limits = ingestLimits(ctx.config.env);
      const parked = (await ctx.docs.get<Backlog>(keys.hookPartition(ref.endpointId), parkedKey))?.data.count ?? 0;
      const canPause =
        (endpoint.approvalMode ?? "pause") === "pause" &&
        Boolean(creatorId) &&
        parked < limits.maxParked;
      const approvalTtlMs = resolveApprovalTtlMs(ctx.config.env, endpoint.approvalTtlSeconds);
      const timeoutAction = endpoint.approvalTimeoutAction ?? "fail";
      const approvalProfile = endpoint.approvalProfile;

      try {
        const run = await runner.run({
          botId: target.botId,
          ...(resume
            ? {
                conversationId: resume.conversationId,
                continueMessageId: resume.messageId,
                expectedGeneration: resume.generation,
              }
            : {}),
          prompt,
          trigger: { type: "webhook", ref: delivery.id },
          title: delivery.title,
          // The run conversation belongs to the endpoint's creator.
          ...(creatorId ? { ownerId: creatorId } : {}),
          approvalMode: canPause ? "pause" : "deny",
          approvalTtlMs,
          ...(approvalProfile ? { approvalProfile } : {}),
          ...(canPause
            ? {
                backgroundRun: {
                  kind: "webhook" as const,
                  resourceId: endpoint.id,
                  executionId: delivery.id,
                  source: webhookSource,
                  timeoutAction,
                  ...(approvalProfile ? { approvalProfile } : {}),
                },
              }
            : {}),
          ...(options.signal ? { signal: options.signal } : {}),
        });

        if (run.pendingApproval) {
          const p = run.pendingApproval;
          await ctx.services.webhooks?.syncPausedDelivery(endpoint.id, delivery.id, {
            generation: p.generation,
            conversationId: run.conversationId,
            messageId: p.messageId,
            requestedAt: p.requestedAt,
            expiresAt: p.expiresAt,
            pendingCount: p.requests.length,
          });
          // An answer that arrived before the delivery parked left its resume outbox ("retry"): dispatch it now.
          await flushPendingResume(ctx, run.conversationId);
          // Return normally so the webhook queue job finishes and releases the worker slot immediately.
          return;
        }
        // If a resumed job exited as a fenced no-op, reconcile so the delivery never stays stuck in "processing" leaking backlog.
        if (run.fenced) {
          if (resume) await ctx.services.approvals?.reconcileConversation(resume.conversationId).catch(() => undefined);
          await change(ctx, ref, (d) =>
            owns(d) && d.status === "processing"
              ? {
                  ...d,
                  status: "failed",
                  error: "The approval request was cancelled or superseded before resuming.",
                  processedAt: ctx.now(),
                  result: { ok: false },
                  approval: undefined,
                  botRun: undefined,
                }
              : null,
          ).catch(() => undefined);
          return;
        }
        if (creatorId && endpoint.postToChat !== false) chatResult = { ownerId: creatorId, sourceMessageId: run.messageId };
        result = { ok: true, conversationId: run.conversationId, summary: run.text.slice(0, 500) };
      } catch (error) {
        // For resumed runs, only clear the unknown-outcome fence on explicit pre-execution refusals (before tools could run).
        const preExecutionHttp =
          error instanceof HttpError &&
          ["bot_not_found", "bot_archived", "budget_exceeded", "not_found", "forbidden"].includes(error.code);
        if (!resume || error instanceof NotDeliveredError || error instanceof TurnInProgressError || preExecutionHttp) {
          runnerRejected = true;
        }
        throw error;
      }
    }
  } catch (error) {
    const message = (error instanceof Error ? error.message : String(error)).slice(0, 2000);
    const refused = error instanceof Refused;
    const failed = refused || job.attempts >= job.maxAttempts;
    await change(ctx, ref, (d) =>
      owns(d)
        ? {
          ...d,
          status: failed ? "failed" : "retrying",
          error: message,
          botStarted: !resume && runnerRejected ? undefined : d.botStarted,
          botResumeStartedGen: resume && runnerRejected ? (resume.generation - 1) : d.botResumeStartedGen,
          routineRun: undefined,
          approval: undefined,
          nextAttemptAt: failed ? undefined : ctx.now() + backoff(job.attempts),
          ...(failed && { processedAt: ctx.now(), result: { ok: false } }),
        }
        : null);
    // A resumed delivery that will not run again releases its `resuming` approval so later pauses are not blocked.
    if (failed && resume) {
      await settleResumingApproval(ctx, resume.conversationId, resume.generation).catch((settleError) => {
        ctx.log("webhooks", "Could not release a resumed delivery's approval.", { deliveryId: ref.deliveryId, error: String(settleError) });
      });
    }
    if (refused) return;
    throw new Error(message);
  }
  const done = await change(ctx, ref, (d) =>
    owns(d)
      ? {
        ...d,
        status: "processed",
        processedAt: ctx.now(),
        result,
        error: undefined,
        approval: undefined,
        botRun: undefined,
        routineRun: undefined,
      }
      : null, (next) => {
        if (!chatResult) return [];
        const marker = pendingMarker(next, ctx.now());
        return [{ ...marker, data: { ...marker.data, chatResult } }];
      });
  // Only failed deliveries can be retried, so a processed body is no longer needed.
  // If this delete is lost, the periodic sweep removes it.
  if (done.status === "processed") {
    if (chatResult) {
      try {
        const outcome = await flushChatResult(ctx, done);
        if (!outcome.posted) options.onBusyChat?.(outcome.conversationId, { endpointId: done.endpointId, deliveryId: done.id });
      } catch (error) {
        ctx.log("webhooks", "Could not post the webhook result to chat. The pending sweep will retry.", chatFlushErrorMeta(done, error));
      }
    } else {
      await clearPending(ctx, done);
    }
    if (delivery.request.bodyKey) await ctx.objects.delete(delivery.request.bodyKey);
  }
}
