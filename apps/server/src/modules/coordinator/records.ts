import { ConditionFailedError, keys, newId, type Computer, type ComputerEvent, type Doc, type TransactOp } from "@botyard/core";
import type { AppContext } from "../../context.ts";
import { queryAll } from "../../lib/http.ts";

export type EventNote = { type: ComputerEvent["type"]; detail?: string };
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

export function stagedEvents(ctx: AppContext) {
  return queryAll<ComputerEvent>(ctx.docs, keys.workspace, { prefix: pendingPrefix });
}

export async function retryEvents(ctx: AppContext) {
  const docs = await stagedEvents(ctx);
  if (!docs.length) return;
  const results = await Promise.allSettled(docs.map(doc => deliverEvent(ctx, doc.data)));
  if (results.some(r => r.status === "rejected")) {
    ctx.log("coordinator", "Computer event delivery will be retried.");
  }
}

export function sessionKey(session: string) { return "coordinator-session#" + session; }

// State and the event partition cannot share a transaction. Stage events with the
// state in the workspace, then deliver by unique event id and retry after a crash.
export async function transition<C extends Computer>(ctx: AppContext, session: string, doc: Doc<C>, patch: Partial<C>,
  notes: EventNote[], checks: TransactOp[] = []): Promise<Doc<C>> {
  const now = ctx.now();
  const data: C = { ...doc.data, ...patch, updatedAt: now };
  const events = notes.map(({ type, detail }): ComputerEvent => ({
    id: newId("evt", now), computerId: data.id, botId: data.botId, at: now, type, ...(detail ? { detail } : {}),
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

/**
 * A computer event as a member sees it. Details are server-written sentences
 * (stop reasons, recovery notes) or ids; only plain sentences are kept, so no
 * lease id, holder or conversation id reaches someone it does not belong to.
 */
export function forMemberComputerEvent(event: ComputerEvent): ComputerEvent {
  const { detail, ...rest } = event;
  return detail !== undefined && /^[A-Za-z][A-Za-z .,'-]*$/.test(detail) ? { ...rest, detail } : rest;
}
