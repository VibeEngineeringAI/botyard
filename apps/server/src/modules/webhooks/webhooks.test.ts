import { createHash } from "node:crypto";
import { keys, type PublicWebhookEndpoint, type RoutineRun, type WebhookInput } from "@botyard/core";
import { afterEach, expect, it, vi } from "vitest";
import { createTestApp } from "../../app.ts";
import queueModule from "../queue/index.ts";
import { reconcileRoutineDelivery, sweepPending, type Delivery } from "./deliveries.ts";
import webhooksModule from "./index.ts";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((close) => close()));
  vi.restoreAllMocks();
});

/**
 * An app with a routine-targeted endpoint that has `count` deliveries whose
 * routine runs are still queued, in pending-marker order.
 */
async function routineBacklog(count: number) {
  let time = 1_700_000_000_000;
  const { app, ctx, close } = await createTestApp({
    modules: [queueModule, webhooksModule],
    now: () => time,
    config: { apiToken: "admin", env: {} },
  });
  cleanup.push(close);
  const runs = new Map<string, RoutineRun>();
  ctx.services.routines = {
    trigger: vi.fn(async (routineId, request) => {
      const existing = [...runs.values()].find((r) => r.dedupeKey === request.dedupeKey);
      if (existing) return { run: existing, created: false };
      const run: RoutineRun = {
        id: `run_${runs.size}`, routineId, botId: "bot", status: "queued", queuedAt: ctx.now(), trigger: "webhook", dedupeKey: request.dedupeKey,
      };
      runs.set(run.id, run);
      return { run, created: true };
    }),
    waitFor: vi.fn(async () => {
      throw new Error("waitFor must not be called by the webhook worker");
    }),
    getRun: vi.fn(async (_routineId, runId) => runs.get(runId) ?? null),
  };
  const res = await app.request("/api/webhooks", {
    method: "POST",
    headers: { authorization: "Bearer admin", "content-type": "application/json" },
    body: JSON.stringify({ name: "Deploy", maxAttempts: 1, target: { type: "routine", routineId: "r_slow" } } satisfies Partial<WebhookInput>),
  });
  expect(res.status).toBe(201);
  const endpoint = await res.json() as PublicWebhookEndpoint;
  for (let i = 0; i < count; i++) {
    const sent = await app.request("/hooks/" + endpoint.id, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: `e${i}` }) });
    expect(sent.status).toBe(202);
  }
  expect(await ctx.services.queue!.drain("webhooks")).toBe(count);
  const pk = keys.hookPartition(endpoint.id);
  const markers = (await ctx.docs.query<{ deliveryId: string }>(pk, { prefix: keys.deliveryPending("") })).items;
  expect(markers).toHaveLength(count);
  // Deliveries in the order the sweep reads their markers.
  const deliveries = await Promise.all(markers.map(async (m) => (await ctx.docs.get<Delivery>(pk, keys.delivery(m.data.deliveryId)))!.data));
  for (const d of deliveries) expect(d).toMatchObject({ status: "processing", routineRun: { routineId: "r_slow" } });
  /** Finishes a delivery's routine run without publishing the routine.run event (as if it was dropped). */
  const finishSilently = (d: Delivery) => {
    const run = runs.get(d.routineRun!.runId)!;
    runs.set(run.id, { ...run, status: "succeeded", finishedAt: ctx.now() });
  };
  const status = async (d: Delivery) => (await ctx.docs.get<Delivery>(pk, keys.delivery(d.id)))!.data.status;
  const pending = async () => (await ctx.docs.query(pk, { prefix: keys.deliveryPending("") })).items.length;
  return { ctx, endpoint, deliveries, finishSilently, status, pending, advance: (ms: number) => void (time += ms) };
}

it("reaches a finished routine run behind a full page of unfinished ones", async () => {
  const { ctx, deliveries, finishSilently, status, pending, advance } = await routineBacklog(31);
  const last = deliveries.at(-1)!;
  finishSilently(last);
  advance(61_000);

  // The first sweep reads the 25 unfinished runs at the head of the index.
  expect(await sweepPending(ctx, { graceMs: 60_000 })).toBe(0);
  expect(await status(last)).toBe("processing");
  // The next sweep continues past them and reconciles the finished run.
  expect(await sweepPending(ctx, { graceMs: 60_000 })).toBe(1);
  expect(await status(last)).toBe("processed");
  expect(await pending()).toBe(30);

  // Having reached the end, the sweep wraps back to the front.
  const first = deliveries[0]!;
  finishSilently(first);
  expect(await sweepPending(ctx, { graceMs: 60_000 })).toBe(1);
  expect(await status(first)).toBe("processed");
  expect(await pending()).toBe(29);
});

it("starts again from the front when the markers after its saved cursor are gone", async () => {
  const { ctx, endpoint, deliveries, finishSilently, status, pending, advance } = await routineBacklog(26);
  advance(61_000);
  expect(await sweepPending(ctx, { graceMs: 60_000 })).toBe(0);

  // The only marker after the saved cursor is cleared by the event path in between sweeps.
  const last = deliveries.at(-1)!;
  finishSilently(last);
  expect(await reconcileRoutineDelivery(ctx, { endpointId: endpoint.id, deliveryId: last.id })).toBe(true);
  expect(await pending()).toBe(25);

  const first = deliveries[0]!;
  finishSilently(first);
  expect(await sweepPending(ctx, { graceMs: 60_000 })).toBe(1);
  expect(await status(first)).toBe("processed");
});

it.each([["recorded", "missing"], ["accepted", "missing"], ["accepted", "exhausted"], ["reserved", "exhausted"]])("follows a %s routine handoff when the webhook queue job is %s", async (source, jobState) => {
  const { ctx, deliveries, finishSilently, status, pending } = await routineBacklog(1);
  const d = deliveries[0]!;
  if (source !== "recorded") {
    // The routine committed its dedupe marker and run. The webhook worker died before storing their link.
    const { routineId, runId } = d.routineRun!;
    const dedupeKey = "dlv:" + d.jobId;
    if (source === "reserved") {
      const reservationId = "pending#" + createHash("sha256").update(dedupeKey).digest("hex");
      await ctx.docs.put(keys.routineRuns(routineId), reservationId, {
        id: runId, routineId, botId: "bot", trigger: "webhook", queuedAt: ctx.now(), status: "queued", dedupeKey,
      });
    } else {
      await ctx.docs.put(keys.routineRuns(routineId), keys.routineDedupe(dedupeKey), { runId });
    }
    await ctx.docs.put(keys.hookPartition(d.endpointId), keys.delivery(d.id), { ...d, routineRun: undefined });
  }
  const queuePk = keys.queue("webhooks");
  if (jobState === "exhausted") {
    const job = (await ctx.services.queue!.get("webhooks", d.jobId))!;
    await ctx.docs.transact(queuePk, [
      { type: "put", sk: keys.job(job.id), data: { ...job, status: "running", availableAt: ctx.now() } },
      { type: "put", sk: keys.jobDue(ctx.now(), job.id), data: { id: job.id } },
    ]);
    await ctx.services.queue!.drain("webhooks");
    expect((await ctx.services.queue!.get("webhooks", job.id))?.status).toBe("failed");
  } else {
    await ctx.docs.delete(queuePk, keys.job(d.jobId));
  }
  await sweepPending(ctx, { graceMs: 0 });
  expect(await status(d)).toBe("processing");
  expect(await pending()).toBe(1);

  finishSilently(d);
  await sweepPending(ctx, { graceMs: 0 });
  expect(await status(d)).toBe("processed");
  expect(await pending()).toBe(0);
  expect(ctx.services.routines!.trigger).toHaveBeenCalledTimes(1);
});
