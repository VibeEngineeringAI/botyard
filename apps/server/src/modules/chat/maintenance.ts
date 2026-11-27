import { ConditionFailedError, keys, RUN_CONVERSATION_RETENTION_MS, type Conversation, type Doc } from "@botyard/core";
import type { AppContext } from "../../context.ts";
import { flushInbox, inboxWork, indexExisting, syncInbox, workPrefix } from "./inbox.ts";
import { newestApproval, RETIREMENT, tryLock } from "./store.ts";

const LEASE_MS = 60_000;
const SWEEP_INTERVAL = 60 * 60_000;
const SWEEP = "inbox#run-sweep";
interface Progress { until: number; cursor?: string; done?: boolean }

// Both jobs checkpoint their cursor without expiring the document. Its version
// fences a worker that resumes after another server has taken over the lease.
async function scan(ctx: AppContext, key: string, visit: (doc: Doc<Conversation>) => Promise<void>, stopped: () => boolean) {
  const state = await ctx.docs.get<Progress>(keys.workspace, key);
  if (state?.data.done || (state && state.data.until > ctx.now())) return;
  try {
    let claim = await ctx.docs.put<Progress>(keys.workspace, key, { cursor: state?.data.cursor, until: ctx.now() + LEASE_MS }, {
      condition: state ? { version: state.version } : "absent",
    });
    for (;;) {
      const page = await ctx.docs.query<Conversation>(keys.workspace, { prefix: keys.conversation(""), cursor: claim.data.cursor, limit: 100 });
      for (const doc of page.items) {
        if (stopped()) return;
        if (ctx.now() >= claim.data.until - LEASE_MS / 2) {
          claim = await ctx.docs.put(keys.workspace, key, { ...claim.data, until: ctx.now() + LEASE_MS }, { condition: { version: claim.version } });
        }
        await visit(doc);
      }
      const next = page.cursor ? { cursor: page.cursor, until: ctx.now() + LEASE_MS }
        : key === keys.inboxBackfill ? { done: true, until: 0 } : { until: ctx.now() + SWEEP_INTERVAL };
      claim = await ctx.docs.put(keys.workspace, key, next, { condition: { version: claim.version } });
      if (!page.cursor) return;
    }
  } catch (error) {
    if (!(error instanceof ConditionFailedError)) throw error;
  }
}

export function backfillInbox(ctx: AppContext, stopped = () => false) {
  return scan(ctx, keys.inboxBackfill, async doc => {
    // Historical unattended turns auto-denied tools. Interactive transcripts
    // may already contain a request that was waiting at upgrade time.
    if ((doc.data.kind === "direct" || doc.data.kind === "group") && !doc.data.awaitingApproval) {
      const approval = await newestApproval(ctx, doc.data.id);
      if (approval) {
        doc = await ctx.docs.put(doc.pk, doc.sk, { ...doc.data, awaitingApproval: approval }, { condition: { version: doc.version } });
        ctx.events.publish({ type: "conversation.changed", conversationId: doc.data.id });
      }
    }
    await indexExisting(ctx, doc);
  }, stopped);
}

const expired = (ctx: AppContext, c: Conversation) => c.kind === "run" && (c.lastMessageAt ?? c.createdAt) <= ctx.now() - RUN_CONVERSATION_RETENTION_MS;

// Retire the conversation under its turn lock. The same transaction leaves
// durable cleanup work, so a crash between pages cannot strand its transcript.
async function purgeRun(ctx: AppContext, candidate: Conversation) {
  if (!expired(ctx, candidate)) return;
  const pk = keys.messages(candidate.id);
  if (!await ctx.docs.get(pk, RETIREMENT)) {
    const lock = await tryLock(ctx, candidate.id, LEASE_MS, "retention");
    if (!lock) return;
    try {
      const latest = await ctx.docs.get<Conversation>(keys.workspace, keys.conversation(candidate.id));
      if (!latest || !expired(ctx, latest.data)) return;
      // Convert the renewable lock to a durable deletion claim. Even a process
      // paused past its lease cannot race a new turn between checking and deleting.
      await ctx.docs.transact(pk, [
        { type: "delete", sk: lock.holder, condition: "exists" },
        { type: "put", sk: RETIREMENT, data: {}, condition: "absent" },
        { type: "put", sk: keys.turnLock, data: { owner: "retention" }, condition: "exists" },
      ]);
    } finally {
      await lock.release();
    }
  }
  const doc = await ctx.docs.get<Conversation>(keys.workspace, keys.conversation(candidate.id));
  if (!doc) return;
  await ctx.docs.transact(keys.workspace, [
    { type: "delete", sk: doc.sk, condition: { version: doc.version } },
    inboxWork(doc.version + 1, null, doc.data),
  ]);
  ctx.events.publish({ type: "conversation.changed", conversationId: candidate.id });
  await flushInbox(ctx, candidate.id);
}

export function sweepRuns(ctx: AppContext, stopped = () => false) {
  return scan(ctx, SWEEP, doc => purgeRun(ctx, doc.data), stopped);
}

async function retryDeliveries(ctx: AppContext, stopped: () => boolean) {
  let cursor: string | undefined;
  do {
    const page = await ctx.docs.query<{ id: string }>(keys.workspace, { prefix: workPrefix, limit: 100, cursor });
    for (const id of new Set(page.items.map(row => row.data.id))) {
      if (stopped()) return;
      await syncInbox(ctx, id);
    }
    cursor = page.cursor;
  } while (cursor);
}

export function startChatMaintenance(ctx: AppContext) {
  let stopped = false;
  let running: Promise<void> | undefined;
  const tick = () => {
    if (running || stopped) return;
    const cancelled = () => stopped;
    running = (async () => {
      for (const job of [backfillInbox, retryDeliveries, sweepRuns]) {
        if (stopped) return;
        try {
          await job(ctx, cancelled);
        } catch (error) {
          ctx.log("chat", "Chat maintenance will retry.", { job: job.name, error: String(error) });
        }
      }
    })().finally(() => { running = undefined; });
  };
  tick();
  const timer = setInterval(tick, LEASE_MS).unref();
  return { async stop() { stopped = true; clearInterval(timer); await running; } };
}
