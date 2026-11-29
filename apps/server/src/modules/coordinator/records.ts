import { ConditionFailedError, keys, newId, type Computer, type ComputerEvent, type Doc, type TransactOp } from "@botyard/core";
import type { AppContext } from "../../context.ts";
import { queryAll } from "../../lib/http.ts";

export type EventNote = { type: ComputerEvent["type"]; detail?: string; durationMs?: number };
const pendingPrefix = "coordinator-event#";
const retentionMs = 7 * 86_400_000;

/** Writes the event if it is not there yet; false when it already was. */
async function append(ctx: AppContext, pk: string, event: ComputerEvent) {
  try {
    await ctx.docs.put(pk, keys.computerEvent(event.id), event, { condition: "absent", expiresAt: event.at + retentionMs });
    return true;
  } catch (error) {
    if (!(error instanceof ConditionFailedError)) throw error;
    return false;
  }
}

// Each event goes to the workspace log and to its computer's own log, so one
// computer's events are read without scanning everyone's.
export async function deliverEvent(ctx: AppContext, event: ComputerEvent) {
  const fresh = await append(ctx, keys.computerEvents, event);
  await append(ctx, keys.computerEventsOf(event.computerId), event);
  if (fresh) ctx.events.publish({ type: "computer.event", event });
  await ctx.docs.delete(keys.workspace, pendingPrefix + event.id);
}

/** Deliveries tried this many times are set aside, so one event that cannot be written never holds up the rest. */
const maxDeliveryAttempts = 20;
const failedPrefix = "coordinator-event-failed#";
export type PendingEvent = ComputerEvent & { deliveryAttempts?: number };

export function stagedEvents(ctx: AppContext) {
  return queryAll<PendingEvent>(ctx.docs, keys.workspace, { prefix: pendingPrefix });
}

export async function deliverStagedEvent(ctx: AppContext, doc: Doc<PendingEvent>) {
  const { deliveryAttempts = 0, ...event } = doc.data;
  try {
    await deliverEvent(ctx, event);
  } catch (error) {
    const attempts = deliveryAttempts + 1;
    const details = { eventId: event.id, computerId: event.computerId, attempts, error: error instanceof Error ? error.message : String(error) };
    try {
      if (attempts >= maxDeliveryAttempts) {
        await ctx.docs.transact(keys.workspace, [
          { type: "put", sk: failedPrefix + event.id, data: { ...event, deliveryAttempts: attempts }, expiresAt: event.at + retentionMs },
          { type: "delete", sk: doc.sk, condition: { version: doc.version } },
        ]);
        ctx.log("coordinator", "Gave up delivering a computer event; it is kept aside under coordinator-event-failed#.", details);
      } else {
        await ctx.docs.put(keys.workspace, doc.sk, { ...event, deliveryAttempts: attempts },
          { condition: { version: doc.version }, expiresAt: event.at + retentionMs });
        ctx.log("coordinator", "Computer event delivery will be retried.", details);
      }
    } catch (bookkeeping) {
      // Another process delivered or counted it meanwhile.
      if (!(bookkeeping instanceof ConditionFailedError)) {
        ctx.log("coordinator", "Could not record a failed computer event delivery.", { ...details, cause: String(bookkeeping) });
      }
    }
  }
}

export async function retryEvents(ctx: AppContext) {
  const docs = await stagedEvents(ctx);
  if (!docs.length) return;
  await Promise.allSettled(docs.map(doc => deliverStagedEvent(ctx, doc)));
}

export function sessionKey(session: string) { return "coordinator-session#" + session; }

// State and the event partition cannot share a transaction. Stage events with the
// state in the workspace, then deliver by unique event id and retry after a crash.
export async function transition<C extends Computer>(ctx: AppContext, session: string, doc: Doc<C>, patch: Partial<C>,
  notes: EventNote[], checks: TransactOp[] = []): Promise<Doc<C>> {
  const now = ctx.now();
  const data: C = { ...doc.data, ...patch, updatedAt: now };
  const events = notes.map(({ type, detail, durationMs }): ComputerEvent => ({
    id: newId("evt", now), computerId: data.id, botId: data.botId, at: now, type, hostId: ctx.config.hostId,
    ...(detail ? { detail } : {}), ...(durationMs !== undefined ? { durationMs } : {}),
  }));
  await ctx.docs.transact(keys.workspace, [
    { type: "check", sk: sessionKey(session), condition: "exists" },
    ...checks,
    { type: "put", sk: doc.sk, data, condition: { version: doc.version } },
    ...events.map((event): TransactOp => ({
      type: "put", sk: pendingPrefix + event.id, data: event, condition: "absent", expiresAt: now + retentionMs,
    })),
  ]);
  // Clients reload the computer list on this event: only say so when something they show changed.
  if (data.state !== doc.data.state || data.leases.length !== doc.data.leases.length || data.lastSnapshot?.key !== doc.data.lastSnapshot?.key) {
    ctx.events.publish({ type: "computer.changed", computerId: data.id, state: data.state });
  }
  for (const event of events) {
    try { await deliverEvent(ctx, event); }
    catch { ctx.log("coordinator", "Computer event delivery will be retried."); }
  }
  return { ...doc, data, version: doc.version + 1, updatedAt: now };
}

/** Stop reasons the coordinator and other modules record as a bare word, in the words a member reads. */
const memberStopReasons: Record<string, string> = {
  evicted: "Stopped to make room for another computer.",
  restart: "Stopping for a restart.",
  update: "Stopping for an update to a newer base image.",
  "bot-archived": "The bot was archived.",
  "bot-deleted": "The bot was deleted.",
};

/**
 * A computer event as a member sees it. Details are server-written sentences
 * (recovery notes), bare stop reasons or ids. Known stop reasons become plain
 * sentences and only plain sentences are kept, so no lease id, holder, host,
 * conversation id or coordinator term reaches someone it does not belong to.
 */
export function forMemberComputerEvent(event: ComputerEvent): ComputerEvent {
  const { detail: raw, hostId: _host, ...rest } = event;
  const detail = raw !== undefined && Object.hasOwn(memberStopReasons, raw) ? memberStopReasons[raw] : raw;
  return detail !== undefined && /^[A-Za-z][A-Za-z .,'-]*\.$/.test(detail) ? { ...rest, detail } : rest;
}
