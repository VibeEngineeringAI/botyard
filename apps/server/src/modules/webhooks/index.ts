import { randomBytes } from "node:crypto";
import {
  ConditionFailedError,
  KEY_PATTERN,
  keys,
  newId,
  type PublicWebhookEndpoint,
  type WebhookAck,
  WebhookDelivery,
  WebhookEndpoint,
  WebhookInput,
  WebhookPatch,
} from "@botyard/core";
import { HttpError, need, notFound, type ServerModule } from "../../context.ts";
import { queryAll, readJson } from "../../lib/http.ts";
import {
  change,
  type Delivery,
  enqueueDelivery,
  publish,
  type Reference,
  retention,
  pendingMarker,
  stage,
  sweepBodies,
  sweepPending,
} from "./deliveries.ts";
import { deliveryKey, hash, rawBody, redacted, verify } from "./requests.ts";
import { backoff, processDelivery } from "./worker.ts";

type Endpoint = WebhookEndpoint & { defaultKeySource?: boolean };
const secret = () => randomBytes(32).toString("hex");
const base = "/api/webhooks";
const route = `${base}/:id` as const;
const deliveries = `${route}/deliveries` as const;
const detail = `${deliveries}/:deliveryId` as const;

export default {
  name: "webhooks",
  setup(app, ctx) {
    let worker: { stop(): Promise<void> } | undefined;
    function start() {
      if (worker || !ctx.services.queue) return;
      worker = need(ctx, "queue").process<Reference>("webhooks", (job) => processDelivery(ctx, job), {
        backoffMs: backoff,
        async onFailed(job) {
          const ref = job.payload as Reference;
          await change(ctx, ref, (d) =>
            d.jobId === job.id && d.status !== "processed" && d.status !== "failed"
              ? {
                ...d,
                status: "failed",
                error: job.lastError,
                nextAttemptAt: undefined,
                processedAt: ctx.now(),
                result: { ok: false },
                attempts: d.attempts + Math.max(0, job.attempts - d.jobAttempt),
                jobAttempt: job.attempts,
              }
              : null);
        },
      });
    }
    const startup = setImmediate(start);
    let sweeping: Promise<unknown> | undefined;
    const sweeper = setInterval(() => {
      sweeping ??= sweepBodies(ctx)
        .catch(() => ctx.log("webhooks", "Could not remove unused webhook bodies."))
        .finally(() => {
          sweeping = undefined;
        });
    }, 3_600_000).unref();
    let recovering: Promise<unknown> | undefined;
    const recovery = setInterval(() => {
      if (!ctx.services.queue) return;
      start();
      recovering ??= sweepPending(ctx)
        .catch((error) => ctx.log("webhooks", "Could not enqueue pending webhook deliveries.", { error: String(error) }))
        .finally(() => {
          recovering = undefined;
        });
    }, 30_000).unref();
    ctx.onShutdown(async () => {
      clearImmediate(startup);
      clearInterval(sweeper);
      clearInterval(recovery);
      await Promise.all([worker?.stop(), sweeping, recovering]);
    });

    function view({ secretEnc, defaultKeySource: _defaultKeySource, ...endpoint }: Endpoint): PublicWebhookEndpoint {
      return { ...endpoint, hasSecret: Boolean(secretEnc), url: ctx.config.publicUrl + "/hooks/" + endpoint.id };
    }
    async function endpoint(id: string) {
      if (!KEY_PATTERN.test(keys.hook(id))) throw notFound("Webhook endpoint");
      const doc = await ctx.docs.get<Endpoint>(keys.workspace, keys.hook(id));
      if (!doc) throw notFound("Webhook endpoint");
      return doc;
    }
    async function modify(id: string, edit: (e: Endpoint) => Endpoint) {
      const doc = await endpoint(id);
      const data = edit(doc.data);
      await ctx.docs.put(doc.pk, doc.sk, data, { condition: { version: doc.version } });
      return data;
    }
    function validateHeader(name?: string) {
      if (name !== undefined && !/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(name)) {
        throw new HttpError(400, "invalid_request", "The header name is invalid.");
      }
    }
    app.get(
      base,
      async (c) =>
        c.json({
          items: (await queryAll<Endpoint>(ctx.docs, keys.workspace, { prefix: "hook#" })).map((d) => view(d.data)),
        }),
    );
    app.post(base, async (c) => {
      const { secret: supplied, ...input } = await readJson(c, WebhookInput);
      validateHeader(input.signature?.header);
      validateHeader(input.idempotency?.header);
      const plain = supplied ?? secret();
      const time = ctx.now();
      const raw = await c.req.json<WebhookInput>();
      const defaultKeySource = raw.idempotency?.source === undefined;
      const data = WebhookEndpoint.parse({
        ...input,
        id: newId("hook", time),
        createdAt: time,
        updatedAt: time,
        secretEnc: ctx.secrets.encrypt(plain),
        signature: input.signature ?? { scheme: "none" },
        idempotency: {
          ...input.idempotency,
          source: defaultKeySource && input.signature?.scheme === "stripe"
            ? "json-path"
            : input.idempotency?.source ?? "header",
        },
      });
      await ctx.docs.put(keys.workspace, keys.hook(data.id), { ...data, defaultKeySource }, { condition: "absent" });
      return c.json({ ...view(data), secret: plain }, 201);
    });
    app.get(route, async (c) => c.json(view((await endpoint(c.req.param("id"))).data)));
    app.patch(route, async (c) => {
      const { secret: plain, ...patch } = await readJson(c, WebhookPatch);
      validateHeader(patch.signature?.header);
      validateHeader(patch.idempotency?.header);
      const raw = await c.req.json<WebhookPatch>();
      // Zod applies field defaults even inside the partial schema.
      if (!Object.hasOwn(raw, "enabled")) delete patch.enabled;
      if (!Object.hasOwn(raw, "maxAttempts")) delete patch.maxAttempts;
      return c.json(view(
        await modify(c.req.param("id"), (d) => {
          const scheme = patch.signature?.scheme ?? d.signature.scheme;
          const defaultKeySource = patch.idempotency ? raw.idempotency?.source === undefined : d.defaultKeySource;
          const config = patch.idempotency ?? d.idempotency;
          return {
            ...d,
            ...patch,
            updatedAt: ctx.now(),
            defaultKeySource,
            idempotency: {
              ...config,
              source: defaultKeySource ? (scheme === "stripe" ? "json-path" : "header") : config.source,
            },
            ...(plain && { secretEnc: ctx.secrets.encrypt(plain) }),
          };
        }),
      ));
    });
    app.delete(route, async (c) => {
      const doc = await endpoint(c.req.param("id"));
      // Fence in-flight ingests in their own partition before removing the directory entry.
      try {
        await ctx.docs.put(keys.hookPartition(doc.data.id), "deleted", {}, { condition: "absent" });
      } catch (error) {
        if (!(error instanceof ConditionFailedError)) throw error;
      }
      await ctx.docs.delete(doc.pk, doc.sk, { condition: "exists" });
      // Bodies written by ingests that committed before the fence are caught by the periodic sweep.
      await sweepBodies(ctx, doc.data.id);
      return c.json({ ok: true });
    });
    app.post(`${route}/rotate-secret`, async (c) => {
      const plain = secret();
      await modify(c.req.param("id"), (d) => ({ ...d, updatedAt: ctx.now(), secretEnc: ctx.secrets.encrypt(plain) }));
      return c.json({ secret: plain });
    });
    app.get(deliveries, async (c) => {
      const pk = keys.hookPartition((await endpoint(c.req.param("id"))).data.id);
      const page = await ctx.docs.query<Delivery>(pk, {
        prefix: "dlv#",
        reverse: true,
        cursor: c.req.query("cursor"),
        limit: Number(c.req.query("limit") ?? 100),
      });
      return c.json({ items: page.items.map((d) => WebhookDelivery.parse(d.data)), cursor: page.cursor });
    });
    app.get(detail, async (c) => {
      const pk = keys.hookPartition((await endpoint(c.req.param("id"))).data.id);
      const d = await ctx.docs.get<Delivery>(pk, keys.delivery(c.req.param("deliveryId")));
      if (!d) throw notFound("Webhook delivery");
      return c.json(WebhookDelivery.parse(d.data));
    });
    app.post(`${detail}/retry`, async (c) => {
      const endpointId = (await endpoint(c.req.param("id"))).data.id;
      const deliveryId = c.req.param("deliveryId");
      const existing = await ctx.docs.get<Delivery>(keys.hookPartition(endpointId), keys.delivery(deliveryId));
      if (!existing) throw notFound("Webhook delivery");
      // Written first so a crash between the status change and the enqueue is recovered by the sweep.
      if (existing.data.status === "failed" || existing.data.status === "received") {
        const marker = pendingMarker(existing.data, ctx.now());
        await ctx.docs.put(keys.hookPartition(endpointId), marker.sk, marker.data, { expiresAt: marker.expiresAt });
      }
      const d = await change(ctx, { endpointId, deliveryId }, (current) => {
        const jobId = deliveryId + "." + current.attempts;
        if (current.status === "received" && current.jobId === jobId) return null;
        if (current.status !== "failed") throw new HttpError(409, "conflict", "Only failed deliveries can be retried.");
        return {
          ...current,
          status: "received",
          jobId,
          jobAttempt: 0,
          error: undefined,
          result: undefined,
          processedAt: undefined,
        };
      });
      start();
      await enqueueDelivery(ctx, d);
      return c.json(WebhookDelivery.parse(d));
    });

    app.post("/hooks/:endpointId", async (c) => {
      const endpointId = c.req.param("endpointId");
      const req = c.req.raw;
      const body = await rawBody(req);
      const e = (await endpoint(endpointId)).data;
      if (!e.enabled) throw notFound("Webhook endpoint");
      verify(ctx, e, req.headers, body);
      const digest = hash(body);
      const { display: key, keyHash } = deliveryKey(e, req.headers, body, digest);
      const idem = keys.idempotency(keyHash);
      const pk = keys.hookPartition(endpointId);
      const time = ctx.now();
      const id = newId("dlv", time);
      const headers = Object.fromEntries(Array.from(req.headers, ([k, v]) => [k, redacted(k, e) ? "[redacted]" : v]));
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
          headers,
          contentType: req.headers.get("content-type") ?? undefined,
          bodyBytes: body.length,
          bodySha256: digest,
          bodyPreview: body.toString().slice(0, 2000),
          bodyKey: `webhooks/${endpointId}/${id}/body`,
        },
      };
      const expiresAt = time + retention;
      let current = data;
      let duplicate = false;
      for (;;) {
        try {
          await ctx.docs.transact(pk, [
            { type: "check", sk: "deleted", condition: "absent" },
            {
              type: "put",
              sk: idem,
              condition: "absent",
              expiresAt: time + e.idempotency.ttlSeconds * 1000,
              data: { deliveryId: id },
            },
            { type: "put", sk: keys.delivery(id), condition: "absent", expiresAt, data },
            pendingMarker(data, time),
            ...stage(id, body, expiresAt),
          ]);
          publish(ctx, data);
          break;
        } catch (error) {
          if (!(error instanceof ConditionFailedError)) throw error;
          if (await ctx.docs.get(pk, "deleted")) throw notFound("Webhook endpoint");
          const marker = await ctx.docs.get<{ deliveryId: string }>(pk, idem);
          if (!marker) continue; // The old key expired between the transaction and this read.
          current = await change(ctx, { endpointId, deliveryId: marker.data.deliveryId }, (d) => ({
            ...d,
            duplicateCount: d.duplicateCount + 1,
            lastDuplicateAt: ctx.now(),
          }));
          duplicate = true;
          publish(ctx, current, "duplicate");
          c.header("Idempotent-Replayed", "true");
          break;
        }
      }
      start();
      if (current.status === "received") await enqueueDelivery(ctx, current, { body, digest });
      const ack: WebhookAck = {
        status: duplicate ? "duplicate" : "accepted",
        deliveryId: current.id,
        idempotencyKey: key,
        delivery: {
          status: current.status,
          receivedAt: current.receivedAt,
          processedAt: current.processedAt,
          attempts: current.attempts,
        },
      };
      return c.json(ack, duplicate ? 200 : 202);
    });
  },
} satisfies ServerModule;
