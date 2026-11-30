import { ConditionFailedError, keys, newId, type Checkpoint, type CompactOptions, type Conversation } from "@botyard/core";
import { HttpError, need, type AppContext } from "../../context.ts";
import { acquire } from "./lease.ts";
import { context, conversationDoc, messages } from "./store.ts";
import { chooseCut, contextTokens, entryFor, summaryBudget, safeCuts, speakerNames, summarize } from "./summary.ts";

const RETRY = keys.compactionRetry;
const MAX_DELAY = 15 * 60_000;

type Options = CompactOptions & { reason: Checkpoint["reason"]; force?: boolean; signal?: AbortSignal };

export async function compact(ctx: AppContext, id: string, options: Options, invocation?: "manual" | "rebuild" | { expectedPointer: string | null }) {
  const lease = await acquire(ctx, id);
  if (!lease) {
    if (typeof invocation === "string") throw new HttpError(409, "busy", "A compaction is already running for this conversation.");
    return null;
  }
  const pk = keys.messages(id);
  let delay = 0;
  try {
    const retry = await ctx.docs.get<{ retryAt: number; delay: number }>(pk, RETRY);
    if (retry) {
      if (typeof invocation !== "string" && ctx.now() < retry.data.retryAt) return null;
      delay = retry.data.delay;
    }
    const doc = await conversationDoc(ctx, id);
    if (typeof invocation === "object" && invocation.expectedPointer !== (doc.data.latestCheckpointId ?? null)) return null;
    const history = await context(ctx, doc.data);
    const previous = history.checkpoint;
    const rebuilding = invocation === "rebuild";
    if (rebuilding && !previous) return null;
    const model = need(ctx, "text");
    const names = await speakerNames(ctx, doc.data.botIds);
    const estimate = (summary: string, visible: typeof history.messages) =>
      contextTokens(model, summary, visible, names, options.botId);
    const before = estimate(previous?.summary ?? "", [...history.pinned, ...history.messages]);
    if (!options.force && before <= options.budgetTokens) return null;
    const cuts = rebuilding ? [] : safeCuts(history.messages, options.settings.keepRecentMessages);
    if (!rebuilding && !cuts.length) return null;
    const { allowance, maxOutputTokens } = await summaryBudget(ctx, options);
    const eligible = rebuilding ? await messages(ctx, id, undefined, previous!.coversThrough) : history.messages.slice(0, cuts.at(-1));
    if (rebuilding && (eligible.length !== previous!.messagesCovered || eligible.at(-1)?.id !== previous!.coversThrough)) {
      throw new HttpError(409, "incomplete_transcript", "The original transcript is incomplete.");
    }
    const source = eligible.map(m => entryFor(m, names, options.settings.toolOutputChars));
    const count = rebuilding ? eligible.length : chooseCut(model, cuts, source, previous?.summary ?? "", allowance, maxOutputTokens);
    const covered = eligible.slice(0, count);
    const material = source.slice(0, count);
    if (previous && !rebuilding) material.unshift({ speaker: "Previous summary", text: previous.summary });
    const signal = options.signal ? AbortSignal.any([lease.signal, options.signal]) : lease.signal;
    const generated = await summarize(ctx, id, options, material, allowance, maxOutputTokens, signal, rebuilding);
    signal.throwIfAborted();
    const pinned = rebuilding ? history.pinned : [...history.pinned, ...covered.filter(m => m.pinned)];
    const item: Checkpoint = {
      id: newId("ckpt", ctx.now()), conversationId: id, reason: options.reason, createdAt: ctx.now(),
      coversThrough: covered.at(-1)!.id, messagesCovered: covered.length + (rebuilding ? 0 : previous?.messagesCovered ?? 0),
      ...(previous && { previousId: previous.id }), summary: generated.text, model: generated.choice,
      tokensBefore: before, tokensAfter: estimate(generated.text, [...pinned, ...history.messages.slice(rebuilding ? 0 : count)]),
    };
    try {
      await ctx.docs.transact(pk, [
        { type: "check", sk: lease.holder, condition: "exists" },
        { type: "put", sk: keys.checkpoint(item.id), data: item, condition: "absent" },
      ]);
    } catch (error) {
      if (error instanceof ConditionFailedError) return null;
      throw error;
    }
    const MAX_LINK_RETRIES = 5;
    const expectedPointer = doc.data.latestCheckpointId;
    let linked = false;
    let current = doc;
    for (let attempt = 0; attempt <= MAX_LINK_RETRIES; attempt++) {
      if (attempt > 0) {
        if (lease.signal.aborted) break;
        const latest = await ctx.docs.get<Conversation>(doc.pk, doc.sk);
        if (!latest || latest.data.latestCheckpointId !== expectedPointer) break;
        current = latest;
      }
      try {
        await ctx.docs.put(current.pk, current.sk, { ...current.data, latestCheckpointId: item.id }, {
          condition: { version: current.version }, expiresAt: current.expiresAt,
        });
        linked = true;
        break;
      } catch (error) {
        // Only a definite CAS failure proves this checkpoint was not linked by this attempt.
        if (!(error instanceof ConditionFailedError)) throw error;
      }
    }
    if (!linked) {
      await ctx.docs.delete(pk, keys.checkpoint(item.id), { condition: { version: 1 } });
      return null;
    }
    if (retry) {
      try {
        await ctx.docs.transact(pk, [
          { type: "check", sk: lease.holder, condition: "exists" },
          { type: "delete", sk: RETRY, condition: { version: retry.version } },
        ]);
      } catch (error) {
        if (!(error instanceof ConditionFailedError)) ctx.log("compaction", "Could not clear retry delay.", { conversationId: id, error: String(error) });
      }
    }
    ctx.events.publish({ type: "checkpoint.created", conversationId: id, checkpointId: item.id });
    return item;
  } catch (error) {
    if (!options.signal?.aborted && !lease.signal.aborted) {
      const nextDelay = Math.min(MAX_DELAY, Math.max(60_000, delay * 2));
      const retryAt = ctx.now() + nextDelay;
      try {
        await ctx.docs.transact(pk, [
          { type: "check", sk: lease.holder, condition: "exists" },
          { type: "put", sk: RETRY, data: { retryAt, delay: nextDelay }, expiresAt: retryAt + MAX_DELAY },
        ]);
      } catch (writeError) {
        if (!(writeError instanceof ConditionFailedError)) ctx.log("compaction", "Could not save retry delay.", { conversationId: id, error: String(writeError) });
      }
    }
    throw error;
  } finally {
    await lease.release();
  }
}

export function rebuildCheckpoint(ctx: AppContext, id: string, options: CompactOptions, signal?: AbortSignal) {
  return compact(ctx, id, { ...options, reason: "manual", force: true, signal }, "rebuild");
}
