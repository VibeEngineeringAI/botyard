/**
 * POST /hooks/:endpointId, the public webhook URL.
 *
 * Order matters: the endpoint must exist and be enabled (and its creator's
 * account too), then the caller is rate limited (per endpoint and per client
 * address, before the body is read), then the signature is checked, and only
 * then is anything stored.
 */
import type { Context } from "hono";
import { ConditionFailedError, KEY_PATTERN, keys, newId, type WebhookAck, type WebhookEndpoint } from "@botyard/core";
import { HttpError, notFound, type AppContext } from "../../context.ts";
import { limitRate, tooMany } from "../../lib/ratelimit.ts";
import { clientBucket, loadAuthSettings } from "../../lib/security.ts";
import { backlogKey, backlogOp, change, enqueueDelivery, pendingMarker, publish, retention, stage, type Backlog, type Delivery } from "./deliveries.ts";
import { creatorRefusal } from "./owners.ts";
import { deliveryKey, hash, rawBody, storedHeaders, verify } from "./requests.ts";

/** The idempotency record: which delivery a key belongs to, and the body it was first sent with. */
type IdempotencyRecord = { deliveryId: string; bodySha256?: string };

/**
 * GitHub and plain HMAC signatures cover the body only, not a time, and the
 * idempotency key comes from an unsigned header. Someone who captured one
 * request could replay it with a fresh key and run the bot again. So for
 * these schemes a body accepted once is a duplicate for as long as deliveries
 * are kept, whatever key it comes with. Stripe signs a timestamp and keeps
 * its tolerance instead; Standard Webhooks signs both the timestamp and the
 * `webhook-id` it is deduplicated by, so a replay cannot pick a fresh key.
 */
const replayable = (endpoint: WebhookEndpoint) => endpoint.signature.scheme === "hmac-sha256" || endpoint.signature.scheme === "github";
/** Endpoint partition: marker of a body accepted by a `replayable` endpoint -> its delivery. */
const bodySeenKey = (digest: string) => `seen#${digest}`;
/** Endpoint partition: signed `webhook-id` uniqueness marker for Standard Webhooks, independent of custom idempotency headers. */
const standardMsgKey = (webhookId: string) => `sw#${hash(webhookId)}`;

export interface IngestLimits {
  /** Requests per minute to one endpoint, from everyone together. */
  perEndpoint: number;
  /** Requests per minute to one endpoint from one client address. */
  perAddress: number;
  /** Deliveries of one endpoint that may wait to be processed at once (excludes parked approvals). */
  backlog: number;
  /** Deliveries of one endpoint that may be parked awaiting approval at once (separate from active backlog). */
  maxParked: number;
}

function limit(env: Record<string, string | undefined>, name: string, fallback: number) {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) throw new Error(`${name} must be a positive whole number.`);
  return value;
}

export function ingestLimits(env: Record<string, string | undefined>): IngestLimits {
  return {
    perEndpoint: limit(env, "BOTYARD_WEBHOOK_RATE_PER_MINUTE", 120),
    perAddress: limit(env, "BOTYARD_WEBHOOK_RATE_PER_ADDRESS_PER_MINUTE", 60),
    backlog: limit(env, "BOTYARD_WEBHOOK_MAX_BACKLOG", 100),
    maxParked: limit(env, "BOTYARD_WEBHOOK_MAX_PARKED_APPROVALS", 50),
  };
}

const MINUTE = 60_000;

export function createIngest(ctx: AppContext, start: () => void) {
  const limits = ingestLimits(ctx.config.env);
  const settings = loadAuthSettings(ctx.config);
  return async (c: Context) => {
    const endpointId = c.req.param("endpointId")!;
    const pk = keys.hookPartition(endpointId);
    if (!KEY_PATTERN.test(keys.hook(endpointId))) throw notFound("Webhook endpoint");
    const e = (await ctx.docs.get<WebhookEndpoint>(keys.workspace, keys.hook(endpointId)))?.data;
    // A deleted or disabled creator's endpoints answer as if they did not exist.
    if (!e || !e.enabled || (await creatorRefusal(ctx, e.createdBy, "webhook"))) throw notFound("Webhook endpoint");
    const limited = (seconds: number) => tooMany("rate_limited", `Too many requests to this webhook. Try again in ${Math.ceil(seconds)} seconds.`, seconds);
    // Before the signature is checked, only the caller's own address is counted. The budget the
    // endpoint shares between all senders is charged after verification, so someone who knows
    // the URL but not the secret cannot use it up and shut out the real sender.
    await limitRate(ctx, pk, [{ key: `rate#address#${hash(clientBucket(c, settings))}`, max: limits.perAddress }], MINUTE, limited);
    const req = c.req.raw;
    const body = await rawBody(req);
    verify(ctx, e, req.headers, body);
    await limitRate(ctx, pk, [{ key: "rate#endpoint", max: limits.perEndpoint }], MINUTE, limited);
    const digest = hash(body);
    const { display: key, keyHash } = deliveryKey(e, req.headers, body, digest);
    const idem = keys.idempotency(keyHash);
    const time = ctx.now();
    const id = newId("dlv", time);
    const data: Delivery = {
      id,
      endpointId,
      idempotencyKey: key,
      receivedAt: time,
      attempts: 0,
      maxAttempts: e.maxAttempts,
      duplicateCount: 0,
      status: "received",
      jobId: id,
      jobAttempt: 0,
      title: e.name,
      target: e.target,
      request: {
        headers: storedHeaders(req.headers, e),
        contentType: req.headers.get("content-type") ?? undefined,
        bodyBytes: body.length,
        bodySha256: digest,
        bodyPreview: body.toString().slice(0, 2000),
        bodyKey: `webhooks/${endpointId}/${id}/body`,
      },
    };
    const expiresAt = time + retention;
    let current: Delivery | undefined;
    let duplicate = false;
    const guardBody = replayable(e);
    const seenKey = bodySeenKey(digest);
    const signedWebhookId = e.signature.scheme === "standard-webhooks" ? (req.headers.get("webhook-id") ?? undefined) : undefined;
    const swKey = signedWebhookId ? standardMsgKey(signedWebhookId) : undefined;
    // Standard Webhooks accepts timestamps within ±toleranceSeconds; keep the signed message id at least past that window.
    const swTtlMs = Math.max((e.signature.toleranceSeconds * 2 + 60) * 1000, e.idempotency.ttlSeconds * 1000);
    /** Counts a repeat of a delivery. Null when that delivery has expired. */
    const repeat = async (deliveryId: string) => {
      try {
        return await change(ctx, { endpointId, deliveryId }, (d) => ({ ...d, duplicateCount: d.duplicateCount + 1, lastDuplicateAt: ctx.now() }));
      } catch (error) {
        if (!(error instanceof HttpError && error.status === 404)) throw error;
        return null;
      }
    };
    /** Removes a marker whose delivery expired before it did, so this request can take its place. */
    const free = async (sk: string, version: number) => {
      await ctx.docs.delete(pk, sk, { condition: { version } }).catch((reason) => {
        if (!(reason instanceof ConditionFailedError)) throw reason;
      });
    };
    for (let attempt = 0; !current; attempt++) {
      if (attempt >= 20) throw new HttpError(503, "busy", "The webhook is busy. Try again.");
      const marker = await ctx.docs.get<IdempotencyRecord>(pk, idem);
      const swSeen = !marker && swKey ? await ctx.docs.get<IdempotencyRecord>(pk, swKey) : null;
      const seen = !marker && !swSeen && guardBody ? await ctx.docs.get<{ deliveryId: string }>(pk, seenKey) : null;
      if (swSeen) {
        const original = swSeen.data.bodySha256
          ?? (await ctx.docs.get<Delivery>(pk, keys.delivery(swSeen.data.deliveryId)))?.data.request.bodySha256;
        if (original !== digest) {
          return c.json({
            error: { code: "idempotency_key_conflict", message: "This webhook-id was already used with a different request body." },
            deliveryId: swSeen.data.deliveryId,
          }, 409);
        }
        const earlier = await repeat(swSeen.data.deliveryId);
        if (!earlier) {
          await free(swKey!, swSeen.version);
          continue;
        }
        current = earlier;
        duplicate = true;
        publish(ctx, current, "duplicate");
        c.header("Idempotent-Replayed", "true");
        break;
      }
      if (seen) {
        const earlier = await repeat(seen.data.deliveryId);
        if (!earlier) {
          await free(seenKey, seen.version);
          continue;
        }
        current = earlier;
        duplicate = true;
        publish(ctx, current, "duplicate");
        c.header("Idempotent-Replayed", "true");
        break;
      }
      if (marker) {
        // Records from before body hashes were stored: compare with the delivery's own.
        const original = marker.data.bodySha256
          ?? (await ctx.docs.get<Delivery>(pk, keys.delivery(marker.data.deliveryId)))?.data.request.bodySha256;
        if (original !== digest) {
          // The same key with another body is a client error, not a duplicate. Nothing about
          // the first delivery beyond its id is revealed, and nothing is processed.
          return c.json({
            error: { code: "idempotency_key_conflict", message: "This idempotency key was already used with a different request body." },
            deliveryId: marker.data.deliveryId,
          }, 409);
        }
        const earlier = await repeat(marker.data.deliveryId);
        if (!earlier) {
          await free(idem, marker.version);
          continue;
        }
        current = earlier;
        duplicate = true;
        publish(ctx, current, "duplicate");
        c.header("Idempotent-Replayed", "true");
        break;
      }
      const backlog = await ctx.docs.get<Backlog>(pk, backlogKey);
      if ((backlog?.data.count ?? 0) >= limits.backlog) {
        throw tooMany("backlog_full", "This webhook has too many deliveries waiting to be processed. Try again later.", 60);
      }
      try {
        await ctx.docs.transact(pk, [
          { type: "check", sk: "deleted", condition: "absent" },
          {
            type: "put",
            sk: idem,
            condition: "absent",
            expiresAt: time + e.idempotency.ttlSeconds * 1000,
            data: { deliveryId: id, bodySha256: digest } satisfies IdempotencyRecord,
          },
          { type: "put", sk: keys.delivery(id), condition: "absent", expiresAt, data },
          ...(swKey
            ? [{
              type: "put" as const,
              sk: swKey,
              condition: "absent" as const,
              expiresAt: time + swTtlMs,
              data: { deliveryId: id, bodySha256: digest } satisfies IdempotencyRecord,
            }]
            : []),
          // The body is remembered for the endpoint's duplicate window, like keys: a sender that posts the same signed
          // body for separate events (a fixed "deploy" payload) chooses how soon a repeat counts as new.
          ...(guardBody
            ? [{ type: "put" as const, sk: seenKey, condition: "absent" as const, expiresAt: time + e.idempotency.ttlSeconds * 1000, data: { deliveryId: id } }]
            : []),
          pendingMarker(data, time),
          backlogOp(backlog, 1),
          ...stage(id, body, expiresAt),
        ]);
        current = data;
        publish(ctx, data);
      } catch (error) {
        if (!(error instanceof ConditionFailedError)) throw error;
        if (await ctx.docs.get(pk, "deleted")) throw notFound("Webhook endpoint");
        // Another request claimed the key or the body, or changed the backlog first: look again.
      }
    }
    start();
    if (current.status === "received") await enqueueDelivery(ctx, current, { body, digest });
    const ack: WebhookAck = {
      status: duplicate ? "duplicate" : "accepted",
      deliveryId: current.id,
      idempotencyKey: current.idempotencyKey,
      delivery: {
        status: current.status,
        receivedAt: current.receivedAt,
        processedAt: current.processedAt,
        attempts: current.attempts,
      },
    };
    return c.json(ack, duplicate ? 200 : 202);
  };
}
