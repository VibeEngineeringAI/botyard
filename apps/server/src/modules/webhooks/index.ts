import { randomBytes } from "node:crypto";
import {
  ConditionFailedError,
  KEY_PATTERN,
  keys,
  mayManage,
  newId,
  type PublicWebhookEndpoint,
  type Routine,
  type Viewer,
  WebhookDelivery,
  WebhookEndpoint,
  WebhookInput,
  WebhookPatch,
} from "@botyard/core";
import type { Context } from "hono";
import type { z } from "zod";
import { HttpError, need, notFound, type ServerModule } from "../../context.ts";
import { viewerOf } from "../../lib/auth.ts";
import { queryAll } from "../../lib/http.ts";
import {
  change,
  type Delivery,
  enqueueDelivery,
  type Reference,
  pendingMarker,
  reconcileRoutineDelivery,
  sweepBodies,
  sweepPending,
} from "./deliveries.ts";
import { createIngest } from "./ingest.ts";
import { deliveryView, mayTarget } from "./owners.ts";
import { backoff, processDelivery } from "./worker.ts";

async function readJsonWithRaw<S extends z.ZodType>(c: Context, schema: S): Promise<{ data: z.output<S>; raw: Record<string, unknown> }> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new HttpError(400, "invalid_json", "Request body is not valid JSON");
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.length ? `${issue.path.join(".")}: ` : "";
    throw new HttpError(400, "invalid_request", `${where}${issue?.message ?? "Invalid request"}`);
  }
  return { data: parsed.data, raw: (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown> };
}

type Endpoint = WebhookEndpoint & { defaultKeySource?: boolean };
const secret = () => randomBytes(32).toString("hex");
const base = "/api/webhooks";
const route = `${base}/:id` as const;
const deliveries = `${route}/deliveries` as const;
const detail = `${deliveries}/:deliveryId` as const;
/**
 * How often acknowledged deliveries whose enqueue was lost (the process
 * stopped in between) are looked for. Each pass costs a query per endpoint.
 * A sender that got an error retries and is enqueued by that retry, so this
 * only covers a crash after the answer, where five minutes' delay is fine.
 */
export const RECOVERY_SWEEP_MS = 5 * 60_000;

export default {
  name: "webhooks",
  setup(app, ctx) {
    let worker: { stop(): Promise<void> } | undefined;
    const waitingRuns = new Map<string, Map<string, Reference>>();
    const reconciling = new Set<Promise<void>>();
    const runKey = (routineId: string, runId: string) => `${routineId}#${runId}`;
    function trackRoutineRun(routineId: string, runId: string, ref: Reference) {
      const key = runKey(routineId, runId);
      let refs = waitingRuns.get(key);
      if (!refs) {
        refs = new Map();
        waitingRuns.set(key, refs);
      }
      refs.set(`${ref.endpointId}#${ref.deliveryId}`, ref);
    }
    const unsubscribeRuns = ctx.events.subscribe((event) => {
      if (event.type !== "routine.run" || (event.status !== "succeeded" && event.status !== "failed")) return;
      const key = runKey(event.routineId, event.runId);
      const refs = waitingRuns.get(key);
      if (!refs) return;
      waitingRuns.delete(key);
      for (const ref of refs.values()) {
        const task = reconcileRoutineDelivery(ctx, ref)
          .then(() => undefined, (error) => {
            ctx.log("webhooks", "Could not reconcile routine webhook delivery.", {
              endpointId: ref.endpointId,
              deliveryId: ref.deliveryId,
              error: String(error),
            });
          })
          .finally(() => {
            reconciling.delete(task);
          });
        reconciling.add(task);
      }
    });
    function start() {
      if (worker || !ctx.services.queue) return;
      worker = need(ctx, "queue").process<Reference>(
        "webhooks",
        (job, jobContext) => processDelivery(ctx, job, { signal: jobContext?.signal, onRoutineRun: trackRoutineRun }),
        {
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
                  routineRun: undefined,
                  attempts: d.attempts + Math.max(0, job.attempts - d.jobAttempt),
                  jobAttempt: job.attempts,
                }
                : null);
          },
        },
      );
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
      recovering ??= sweepPending(ctx, { onRoutineRun: trackRoutineRun })
        .catch((error) => ctx.log("webhooks", "Could not enqueue pending webhook deliveries.", { error: String(error) }))
        .finally(() => {
          recovering = undefined;
        });
    }, RECOVERY_SWEEP_MS).unref();
    ctx.onShutdown(async () => {
      clearImmediate(startup);
      clearInterval(sweeper);
      clearInterval(recovery);
      unsubscribeRuns();
      waitingRuns.clear();
      await Promise.all([worker?.stop(), sweeping, recovering, ...reconciling]);
    }, "drain");

    function view({ secretEnc, defaultKeySource: _defaultKeySource, ...endpoint }: Endpoint): PublicWebhookEndpoint {
      return { ...endpoint, hasSecret: Boolean(secretEnc), url: ctx.config.publicUrl + "/hooks/" + endpoint.id };
    }
    async function endpoint(id: string) {
      if (!KEY_PATTERN.test(keys.hook(id))) throw notFound("Webhook endpoint");
      const doc = await ctx.docs.get<Endpoint>(keys.workspace, keys.hook(id));
      if (!doc) throw notFound("Webhook endpoint");
      return doc;
    }
    /** An endpoint the caller may see: its creator's, or any for an admin (no creator: admins only). Others get 404. */
    async function owned(c: Context, id: string) {
      const doc = await endpoint(id);
      if (!mayManage(viewerOf(c), doc.data.createdBy)) throw notFound("Webhook endpoint");
      return doc;
    }
    async function modify(c: Context, id: string, edit: (e: Endpoint) => Endpoint) {
      const doc = await owned(c, id);
      const data = edit(doc.data);
      await ctx.docs.put(doc.pk, doc.sk, data, { condition: { version: doc.version } });
      return data;
    }
    function requireSigned(viewer: Viewer, scheme: string) {
      if (scheme === "none" && viewer.role !== "admin") {
        throw new HttpError(403, "forbidden_field", "Only an admin can set up a webhook that accepts requests without a signature.");
      }
    }
    /** A routine target must be one the caller may see (and so run). */
    async function validateTarget(viewer: Viewer, target: Endpoint["target"] | undefined) {
      // Admins may point at any routine id; the worker reports a missing one.
      if (target?.type !== "routine" || viewer.role === "admin") return;
      const routine = KEY_PATTERN.test(keys.routine(target.routineId)) ? await ctx.docs.get<Routine>(keys.workspace, keys.routine(target.routineId)) : null;
      if (!routine || !mayTarget(viewer, routine.data)) throw new HttpError(400, "invalid_routine", "The selected routine does not exist.");
    }
    function validateHeader(name?: string) {
      if (name !== undefined && !/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(name)) {
        throw new HttpError(400, "invalid_request", "The header name is invalid.");
      }
    }
    app.get(
      base,
      async (c) => {
        const viewer = viewerOf(c);
        return c.json({
          items: (await queryAll<Endpoint>(ctx.docs, keys.workspace, { prefix: "hook#" }))
            .filter((d) => mayManage(viewer, d.data.createdBy))
            .map((d) => view(d.data)),
        });
      },
    );
    app.post(base, async (c) => {
      const viewer = viewerOf(c);
      const { data: parsed, raw } = await readJsonWithRaw(c, WebhookInput);
      const { secret: supplied, ...input } = parsed;
      validateHeader(input.signature?.header);
      validateHeader(input.idempotency?.header);
      requireSigned(viewer, input.signature?.scheme ?? "none");
      await validateTarget(viewer, input.target);
      const plain = supplied ?? secret();
      const time = ctx.now();
      const rawIdempotency = raw.idempotency && typeof raw.idempotency === "object"
        ? (raw.idempotency as Record<string, unknown>)
        : undefined;
      const defaultKeySource = rawIdempotency?.source === undefined;
      const data = WebhookEndpoint.parse({
        ...input,
        id: newId("hook", time),
        createdBy: viewer.userId,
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
    app.get(route, async (c) => c.json(view((await owned(c, c.req.param("id"))).data)));
    app.patch(route, async (c) => {
      const viewer = viewerOf(c);
      const { data: parsed, raw } = await readJsonWithRaw(c, WebhookPatch);
      const { secret: plain, ...patch } = parsed;
      validateHeader(patch.signature?.header);
      validateHeader(patch.idempotency?.header);
      const current = (await owned(c, c.req.param("id"))).data;
      if (patch.signature && current.signature.scheme !== "none") requireSigned(viewer, patch.signature.scheme);
      await validateTarget(viewer, patch.target);
      const rawIdempotency = raw.idempotency && typeof raw.idempotency === "object"
        ? (raw.idempotency as Record<string, unknown>)
        : undefined;
      // Zod applies field defaults even inside the partial schema.
      if (!Object.hasOwn(raw, "enabled")) delete patch.enabled;
      if (!Object.hasOwn(raw, "maxAttempts")) delete patch.maxAttempts;
      return c.json(view(
        await modify(c, c.req.param("id"), (d) => {
          const scheme = patch.signature?.scheme ?? d.signature.scheme;
          const defaultKeySource = patch.idempotency ? rawIdempotency?.source === undefined : d.defaultKeySource;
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
      const doc = await owned(c, c.req.param("id"));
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
      await modify(c, c.req.param("id"), (d) => ({ ...d, updatedAt: ctx.now(), secretEnc: ctx.secrets.encrypt(plain) }));
      return c.json({ secret: plain });
    });
    app.get(deliveries, async (c) => {
      const hook = (await owned(c, c.req.param("id"))).data;
      const pk = keys.hookPartition(hook.id);
      const page = await ctx.docs.query<Delivery>(pk, {
        prefix: "dlv#",
        reverse: true,
        cursor: c.req.query("cursor"),
        limit: Number(c.req.query("limit") ?? 100),
      });
      return c.json({ items: page.items.map((d) => deliveryView(viewerOf(c), hook, WebhookDelivery.parse(d.data))), cursor: page.cursor });
    });
    app.get(detail, async (c) => {
      const hook = (await owned(c, c.req.param("id"))).data;
      const d = await ctx.docs.get<Delivery>(keys.hookPartition(hook.id), keys.delivery(c.req.param("deliveryId")));
      if (!d) throw notFound("Webhook delivery");
      return c.json(deliveryView(viewerOf(c), hook, WebhookDelivery.parse(d.data)));
    });
    app.post(`${detail}/retry`, async (c) => {
      const hook = (await owned(c, c.req.param("id"))).data;
      const endpointId = hook.id;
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
          routineRun: undefined,
        };
      });
      start();
      await enqueueDelivery(ctx, d);
      return c.json(deliveryView(viewerOf(c), hook, WebhookDelivery.parse(d)));
    });

    app.post("/hooks/:endpointId", createIngest(ctx, start));
  },
} satisfies ServerModule;
