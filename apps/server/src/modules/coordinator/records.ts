import { ConditionFailedError, keys, newId, type Computer, type ComputerEvent, type Doc, type TransactOp } from "@botyard/core";
import type { AppContext } from "../../context.ts";
import { queryAll } from "../../lib/http.ts";

export type EventNote = { type: ComputerEvent["type"]; detail?: string };
const pendingPrefix = "coordinator-event#";
const retentionMs = 7 * 86_400_000;

async function deliver(ctx: AppContext, event: ComputerEvent) {
  try {
    await ctx.docs.put(keys.computerEvents, keys.computerEvent(event.id), event, {
      condition: "absent", expiresAt: event.at + retentionMs,
    });
    ctx.events.publish({ type: "computer.event", event });
  } catch (error) {
    if (!(error instanceof ConditionFailedError)) throw error;
  }
  await ctx.docs.delete(keys.workspace, pendingPrefix + event.id);
}

export async function retryEvents(ctx: AppContext) {
  for (const doc of await queryAll<ComputerEvent>(ctx.docs, keys.workspace, { prefix: pendingPrefix })) {
    try { await deliver(ctx, doc.data); }
    catch {
      ctx.log("coordinator", "Computer event delivery will be retried.");
      return;
    }
  }
}

export function sessionKey(session: string) { return "coordinator-session#" + session; }

// State and the event partition cannot share a transaction. Stage events with the
// state in the workspace, then deliver by unique event id and retry after a crash.
export async function transition(ctx: AppContext, session: string, doc: Doc<Computer>, patch: Partial<Computer>,
  notes: EventNote[], checks: TransactOp[] = []): Promise<Doc<Computer>> {
  const now = ctx.now();
  const data: Computer = { ...doc.data, ...patch, updatedAt: now };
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
  ctx.events.publish({ type: "computer.changed", computerId: data.id, state: data.state });
  for (const event of events) {
    try { await deliver(ctx, event); }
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
