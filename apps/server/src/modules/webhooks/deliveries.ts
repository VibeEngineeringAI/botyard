import { ConditionFailedError, KEY_PATTERN, keys, type WebhookDelivery, type WebhookTarget } from "@botyard/core";
import { type AppContext, need, notFound } from "../../context.ts";

export type Delivery = WebhookDelivery & {
  target: WebhookTarget;
  title: string;
  jobId: string;
  jobAttempt: number;
  botStarted?: boolean;
};
export type Reference = { endpointId: string; deliveryId: string };
export const retention = 30 * 86_400_000;

export function publish(ctx: AppContext, d: Delivery, status: WebhookDelivery["status"] | "duplicate" = d.status) {
  ctx.events.publish({ type: "webhook.delivery", endpointId: d.endpointId, deliveryId: d.id, status });
}

export async function change(ctx: AppContext, ref: Reference, edit: (d: Delivery) => Delivery | null) {
  const pk = keys.hookPartition(ref.endpointId);
  for (;;) {
    const doc = await ctx.docs.get<Delivery>(pk, keys.delivery(ref.deliveryId));
    if (!doc) throw notFound("Webhook delivery");
    const next = edit(doc.data);
    if (!next) return doc.data;
    try {
      await ctx.docs.put(pk, doc.sk, next, { condition: { version: doc.version }, expiresAt: doc.expiresAt });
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

export async function enqueueDelivery(ctx: AppContext, d: Delivery, replay?: { body: Buffer; digest: string }) {
  const queue = need(ctx, "queue");
  if (await queue.get("webhooks", d.jobId)) return;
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
        throw new Error("The webhook body is unavailable.");
      }
    }
    if (bytes) await ctx.objects.put(key, bytes, { contentType: d.request.contentType });
  }
  if (chunks.length) await ctx.docs.transact(pk, chunks.map((sk) => ({ type: "delete", sk })));
  await queue.enqueue<Reference>("webhooks", { endpointId: d.endpointId, deliveryId: d.id }, {
    id: d.jobId,
    maxAttempts: d.maxAttempts,
  });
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
