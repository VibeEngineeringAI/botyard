import { expandTemplate, type Job, keys, type Routine, type WebhookDelivery, type WebhookEndpoint } from "@botyard/core";
import { type AppContext, need } from "../../context.ts";
import { changeIfPresent, type Delivery, type Reference } from "./deliveries.ts";
import { creatorRefusal, mayTriggerRoutine, ROUTINE_NOT_ALLOWED } from "./owners.ts";

/** A delivery that must not run at all (who may run what): it fails at once instead of being retried. */
class Refused extends Error {}

export const backoff = (attempt: number) => Math.min(300_000, 2000 * 2 ** (attempt - 1));

export async function processDelivery(ctx: AppContext, job: Job<Reference>) {
  const ref = job.payload;
  // A deleted endpoint's queued deliveries must not reach their target.
  if (await ctx.docs.get(keys.hookPartition(ref.endpointId), "deleted")) return;
  const delivery = await changeIfPresent(ctx, ref, (d) => {
    if (d.jobId !== job.id || d.jobAttempt >= job.attempts || d.status === "processed" || d.status === "failed") {
      return null;
    }
    return { ...d, status: "processing", jobAttempt: job.attempts, attempts: d.attempts + 1, nextAttemptAt: undefined };
  });
  // The delivery expired or went with its endpoint: there is nothing to run, now or on a later attempt.
  if (!delivery) return;
  const owns = (d: Delivery) => d.jobId === job.id && d.jobAttempt === job.attempts && d.status === "processing";
  if (!owns(delivery)) return;
  let result: WebhookDelivery["result"];
  let runnerRejected = false;
  try {
    const object = await ctx.objects.get(delivery.request.bodyKey!);
    if (!object) throw new Error("The webhook body is unavailable.");
    const text = new TextDecoder().decode(await object.bytes());
    const mime = delivery.request.contentType?.split(";")[0]?.trim().toLowerCase() ?? "";
    const payload: unknown = mime.endsWith("/json") || mime.endsWith("+json") ? JSON.parse(text) : text;
    const target = delivery.target;
    // Read at processing time, so a deleted account or a changed role counts.
    const creatorId = (await ctx.docs.get<WebhookEndpoint>(keys.workspace, keys.hook(ref.endpointId)))?.data.createdBy;
    const refusal = await creatorRefusal(ctx, creatorId, "webhook");
    if (refusal) throw new Refused(refusal);
    if (target.type === "routine") {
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
      });
      const finished = await routines.waitFor(target.routineId, run.id);
      if (finished.status !== "succeeded") {
        throw new Error((sameOwner && finished.error) || "The routine did not finish successfully.");
      }
      result = sameOwner ? { ok: true, runId: run.id, conversationId: finished.conversationId, summary: finished.resultPreview } : { ok: true, runId: run.id };
    } else {
      const runner = need(ctx, "runner");
      const prompt = expandTemplate(target.promptTemplate, payload);
      // BotRunner has no idempotency token. An unresolved marker survives even a
      // manual retry, so an uncertain dispatch can never start a second bot.
      const marked = await changeIfPresent(ctx, ref, (d) => {
        if (!owns(d)) return null;
        if (d.botStarted) throw new Error("The previous bot run has an unknown outcome.");
        return { ...d, botStarted: true };
      });
      if (!marked || !owns(marked)) return;
      try {
        const run = await runner.run({
          botId: target.botId,
          prompt,
          trigger: { type: "webhook", ref: delivery.id },
          title: delivery.title,
          // The run conversation belongs to the endpoint's creator.
          ...(creatorId ? { ownerId: creatorId } : {}),
        });
        result = { ok: true, conversationId: run.conversationId, summary: run.text.slice(0, 500) };
      } catch (error) {
        runnerRejected = true;
        throw error;
      }
    }
  } catch (error) {
    const message = (error instanceof Error ? error.message : String(error)).slice(0, 2000);
    const refused = error instanceof Refused;
    const failed = refused || job.attempts >= job.maxAttempts;
    await changeIfPresent(ctx, ref, (d) =>
      owns(d)
        ? {
          ...d,
          status: failed ? "failed" : "retrying",
          error: message,
          botStarted: runnerRejected ? undefined : d.botStarted,
          nextAttemptAt: failed ? undefined : ctx.now() + backoff(job.attempts),
          ...(failed && { processedAt: ctx.now(), result: { ok: false } }),
        }
        : null);
    if (refused) return;
    throw new Error(message);
  }
  const done = await changeIfPresent(ctx, ref, (d) =>
    owns(d)
      ? {
        ...d,
        status: "processed",
        processedAt: ctx.now(),
        result,
        error: undefined,
      }
      : null);
  // Only failed deliveries can be retried, so a processed body is no longer needed.
  // If this delete is lost, the periodic sweep removes it.
  if (done?.status === "processed") await ctx.objects.delete(delivery.request.bodyKey!);
}
