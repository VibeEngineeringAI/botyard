import { ConditionFailedError, KEY_PATTERN, keys, type Doc, type TransactOp, type WebhookDelivery, type WebhookTarget } from "@botyard/core";
import { type AppContext, need, notFound } from "../../context.ts";
import { queryAll } from "../../lib/http.ts";

export type Delivery = WebhookDelivery & {
  target: WebhookTarget;
  title: string;
  jobId: string;
  jobAttempt: number;
  botStarted?: boolean;
  /** Failure tags (see retry.ts) a manual retry started from, newest last. */
  retriedFrom?: string[];
};
export type Reference = { endpointId: string; deliveryId: string };
export const retention = 30 * 86_400_000;

export function publish(ctx: AppContext, d: Delivery, status: WebhookDelivery["status"] | "duplicate" = d.status) {
  ctx.events.publish({ type: "webhook.delivery", endpointId: d.endpointId, deliveryId: d.id, status });
}

/**
 * How many of an endpoint's deliveries wait to be processed, kept in the
 * endpoint's partition and changed in the same transaction as each status
 * change, so ingest can refuse new deliveries when the backlog is full.
 */
export const backlogKey = "backlog";
export type Backlog = { count: number };
export const isWaiting = (status: WebhookDelivery["status"]) => status === "received" || status === "processing" || status === "retrying";

/** The write that moves the backlog by `delta` (conditional on the version read). */
export function backlogOp(backlog: Doc<Backlog> | null, delta: number): TransactOp {
  return {
    type: "put", sk: backlogKey, data: { count: Math.max(0, (backlog?.data.count ?? 0) + delta) } satisfies Backlog,
    condition: backlog ? { version: backlog.version } : "absent",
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
  for (;;) {
    const doc = await ctx.docs.get<Delivery>(pk, keys.delivery(ref.deliveryId));
    if (!doc) return null;
    const next = edit(doc.data);
    if (!next) return doc.data;
    const delta = Number(isWaiting(next.status)) - Number(isWaiting(doc.data.status));
    try {
      const write: TransactOp = { type: "put", sk: doc.sk, data: next, condition: { version: doc.version }, ...(doc.expiresAt ? { expiresAt: doc.expiresAt } : {}) };
      const also = alongside?.(next) ?? [];
      if (delta) also.push(backlogOp(await ctx.docs.get<Backlog>(pk, backlogKey), delta));
      if (also.length) await ctx.docs.transact(pk, [write, ...also]);
      else await ctx.docs.put(pk, doc.sk, next, { condition: { version: doc.version }, expiresAt: doc.expiresAt });
      if (next.status !== doc.data.status) publish(ctx, next);
      return next;
    } catch (error) {
      if (!(error instanceof ConditionFailedError)) throw error;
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
type PendingMarker = { deliveryId: string; at: number; jobId?: string };

/**
 * Removes the marker once `d.jobId` is queued. A marker written for a newer
 * retry's job is left for that retry (or the sweep): a slow repeat of an older
 * retry must not erase it.
 */
async function clearPending(ctx: AppContext, d: Delivery) {
  const pk = keys.hookPartition(d.endpointId);
  const marker = await ctx.docs.get<PendingMarker>(pk, keys.deliveryPending(d.id));
  if (!marker || (marker.data.jobId !== undefined && marker.data.jobId !== d.jobId)) return;
  await ctx.docs.delete(pk, marker.sk, { condition: { version: marker.version } }).catch((error) => {
    if (!(error instanceof ConditionFailedError)) throw error;
  });
}

export async function enqueueDelivery(ctx: AppContext, d: Delivery, replay?: { body: Buffer; digest: string }) {
  const queue = need(ctx, "queue");
  if (await queue.get("webhooks", d.jobId)) {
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
 * Enqueues deliveries that were acknowledged but never enqueued (the process
 * stopped between the two), once they are older than `graceMs`. It reads the
 * endpoint list and, per endpoint, at most `limit` pending markers: a prefix
 * query that normally returns nothing, never a scan of the deliveries. The job
 * id is the delivery's job id, so a delivery enqueued twice runs once.
 */
export async function sweepPending(ctx: AppContext, options: { graceMs?: number; limit?: number } = {}) {
  const graceMs = options.graceMs ?? 60_000;
  const limit = options.limit ?? 25;
  const endpoints = await queryAll<{ id: string }>(ctx.docs, keys.workspace, { prefix: keys.hook("") });
  let enqueued = 0;
  for (const { data: endpoint } of endpoints) {
    const pk = keys.hookPartition(endpoint.id);
    const { items } = await ctx.docs.query<{ deliveryId: string; at: number }>(pk, { prefix: keys.deliveryPending(""), limit });
    for (const marker of items) {
      if (marker.data.at > ctx.now() - graceMs) continue;
      const doc = await ctx.docs.get<Delivery>(pk, keys.delivery(marker.data.deliveryId));
      if (!doc || doc.data.status !== "received" || await ctx.docs.get(pk, "deleted")) {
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
    }
    cursor = page.cursor;
  } while (cursor);
  return removed;
}
