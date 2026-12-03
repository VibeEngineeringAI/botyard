import { expandTemplate, type ApprovalSource, type Job, keys, type Routine, type RoutineRun, type WebhookDelivery, type WebhookEndpoint } from "@botyard/core";
import { type AppContext, need } from "../../context.ts";
import { flushPendingResume, resolveApprovalTtlMs, settleResumingApproval } from "../chat/approvals.ts";
import { rejectedBeforeExecution } from "./execution.ts";
import {
  backoff, change, chatFlushErrorMeta, clearPending, failEndedPause, flushChatResult, isLegacyRoutineRetryJob, legacyRoutineRetryError,
  legacyRoutineRun, parkDelivery, parkedKey, pendingMarker, reconcileRoutineDelivery,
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
    if (d.jobId !== job.id || d.jobAttempt >= job.attempts || d.status === "processed" || d.status === "failed" || d.status === "awaiting_approval") {
      return null;
    }
    const claimed = { ...d, status: "processing" as const, jobAttempt: job.attempts, attempts: d.attempts + 1, nextAttemptAt: undefined };
    if (resume) {
      // Older workers lowered the resume fence even after an ambiguous runner error. A job attempted
      // before has proof it is safe to run only if this version claimed that attempt; otherwise the
      // fence goes up and the run is refused as having an unknown outcome until a person retries it.
      const unproven = d.jobAttempt > 0 && d.botResumeClaimedGen !== resume.generation;
      return {
        ...claimed,
        botResumeClaimedGen: resume.generation,
        ...(unproven && { botResumeStartedGen: Math.max(d.botResumeStartedGen ?? 0, resume.generation) }),
      };
    }
    // Older workers cleared this marker even after an ambiguous runner error. On upgrade we
    // cannot prove a previously attempted bot job safe to replay until a person retries it.
    const legacyRetry = d.target.type === "bot" && d.jobAttempt > 0 && d.botStarted === undefined;
    return {
      ...claimed,
      ...(d.botStarted === undefined && { botStarted: legacyRetry }),
      // A fresh run starts a new conversation: a paused run an earlier attempt left behind belongs to another one.
      botRun: undefined,
      approval: undefined,
    };
  });
  const owns = (d: Delivery) => d.jobId === job.id && d.jobAttempt === job.attempts && d.status === "processing";
  if (!owns(delivery)) {
    // A resumed run that failed for good, whose approval release failed with it: finish that here.
    if (resume && delivery.jobId === job.id && delivery.status === "failed") {
      await settleResumingApproval(ctx, resume.conversationId, resume.generation);
    }
    return;
  }
  let result: WebhookDelivery["result"];
  let chatResult: ChatResult | undefined;
  /**
   * Where the bot run got to when an error reached the catch below: "before" while the runner
   * was not called or refused before the turn started (the fence is reopened and the job may be
   * retried); "unknown" once it may have acted (the fence stays and nothing retries it automatically).
   */
  let execution: "before" | "unknown" = "before";
  /** The resume fence as it was before this job raised it, restored when the runner proves it did not start. */
  let priorResumeGen: number | undefined;
  let fenceRaised = false;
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
      const routine = (await ctx.docs.get<Routine>(keys.workspace, keys.routine(target.routineId)))?.data;
      if (routine && !(await mayTriggerRoutine(ctx, creatorId, routine))) throw new Refused(ROUTINE_NOT_ALLOWED);
      // The delivery is shown to the endpoint's creator. An admin's endpoint pointed at someone
      // else's routine keeps run metadata only, as the routine's own run history shows them.
      const sameOwner = routine !== undefined && routine.createdBy === creatorId;
      let run: RoutineRun | null;
      if (isLegacyRoutineRetryJob(delivery.id, job.id)) {
        // Queued by an earlier version after a routine run failed. It starts no new run; it only
        // follows one an earlier attempt of this job already started.
        run = await legacyRoutineRun(ctx, target.routineId, job.id);
        if (!run) throw new Refused(legacyRoutineRetryError(delivery.error));
      } else {
        const object = await ctx.objects.get(delivery.request.bodyKey!);
        if (!object) throw new Error("The webhook body is unavailable.");
        const text = new TextDecoder().decode(await object.bytes());
        const mime = delivery.request.contentType?.split(";")[0]?.trim().toLowerCase() ?? "";
        const payload: unknown = mime.endsWith("/json") || mime.endsWith("+json") ? JSON.parse(text) : text;
        ({ run } = await need(ctx, "routines").trigger(target.routineId, {
          trigger: "webhook",
          // One key per job: queue redeliveries share the run, a manual retry starts a new one.
          dedupeKey: "dlv:" + job.id,
          payload,
          webhookSource,
        }));
      }
      if (run.status === "succeeded") {
        result = sameOwner
          ? { ok: true, runId: run.id, conversationId: run.conversationId, summary: run.resultPreview }
          : { ok: true, runId: run.id };
      } else if (run.status === "failed") {
        throw new Refused((sameOwner && run.error) || "The routine did not finish successfully.");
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

      // The execution fence, raised last before the runner is called: a job that finds it raised
      // (a worker stopped mid-run, or an earlier attempt's outcome is unknown) must not run the bot
      // again, for initial dispatch and for each resumed generation alike. Only a manual retry lowers it.
      const marked = await change(ctx, ref, (d) => {
        if (!owns(d)) return null;
        if (resume) {
          if (d.botResumeStartedGen !== undefined && d.botResumeStartedGen >= resume.generation) {
            throw new Refused("The previous resumed bot run has an unknown outcome.");
          }
          priorResumeGen = d.botResumeStartedGen;
          return { ...d, botResumeStartedGen: resume.generation };
        }
        if (d.botStarted) throw new Refused("The previous bot run has an unknown outcome.");
        return { ...d, botStarted: true };
      });
      if (!owns(marked)) return;
      fenceRaised = true;

      execution = "unknown";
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
      }).catch((error: unknown) => {
        if (rejectedBeforeExecution(error)) execution = "before";
        throw error;
      });

      if (run.pendingApproval) {
        const p = run.pendingApproval;
        // Binds the delivery to the conversation this job's run paused in, fenced on the job, so
        // after a manual retry nothing from an earlier attempt's conversation can (see `syncPausedDelivery`).
        await parkDelivery(ctx, ref, {
          generation: p.generation,
          conversationId: run.conversationId,
          messageId: p.messageId,
          requestedAt: p.requestedAt,
          expiresAt: p.expiresAt,
          pendingCount: p.requests.length,
        }, (d) =>
          d.jobId === job.id && d.jobAttempt === job.attempts &&
          (d.status === "processing" || d.status === "awaiting_approval") &&
          (!d.botRun || d.botRun.conversationId === run.conversationId));
        // The pause may have expired or been cancelled before the delivery parked.
        await failEndedPause(ctx, ref);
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
        );
        return;
      }
      if (creatorId && endpoint.postToChat !== false) chatResult = { ownerId: creatorId, sourceMessageId: run.messageId };
      result = { ok: true, conversationId: run.conversationId, summary: run.text.slice(0, 500) };
    }
  } catch (error) {
    let message = (error instanceof Error ? error.message : String(error)).slice(0, 2000);
    const refused = error instanceof Refused;
    const unknownOutcome = execution === "unknown";
    const exhausted = job.attempts >= job.maxAttempts;
    // A bot that may already have acted is never run again automatically: a retry could repeat its side effects.
    const failed = refused || unknownOutcome || exhausted;
    if (unknownOutcome && !exhausted) {
      message = `${message} It was not retried automatically because the bot may already have acted.`.slice(0, 2000);
    }
    const reopen = fenceRaised && !unknownOutcome;
    await change(ctx, ref, (d) =>
      owns(d)
        ? {
          ...d,
          status: failed ? "failed" : "retrying",
          error: message,
          ...(reopen && !resume && { botStarted: false }),
          ...(reopen && resume && { botResumeStartedGen: priorResumeGen }),
          routineRun: undefined,
          approval: undefined,
          nextAttemptAt: failed ? undefined : ctx.now() + backoff(job.attempts),
          ...(failed && { processedAt: ctx.now(), result: { ok: false } }),
        }
        : null);
    // A resumed delivery that will not run again releases its `resuming` approval so later pauses are not blocked.
    // A failure here fails the job: its redelivery (or the queue's onFailed) finds the delivery failed and settles again.
    if (failed && resume) await settleResumingApproval(ctx, resume.conversationId, resume.generation);
    // Settled for good: a throw would only have the queue offer the job again for nothing.
    if (refused || unknownOutcome) return;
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
