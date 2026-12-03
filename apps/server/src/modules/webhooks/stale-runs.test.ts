import { createHash } from "node:crypto";
import {
  ConditionFailedError, keys, type BotRunRequest, type BotRunResult, type RoutineRun, type WebhookAck, type WebhookDelivery, type WebhookInput,
} from "@botyard/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestApp } from "../../app.ts";
import { HttpError } from "../../context.ts";
import { CANCEL_DENIAL, EXPIRY_DENIAL, type StoredApprovalState } from "../chat/approvals.ts";
import queueModule from "../queue/index.ts";
import { backlogKey, enqueueDelivery, parkedKey, pendingMarker, sweepBodies, sweepPending, type Backlog, type Delivery } from "./deliveries.ts";
import webhooksModule from "./index.ts";

const initial = 1_700_000_000_000;
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((close) => close()));
  vi.restoreAllMocks();
});

const paused = (generation = 1, conversationId = "conversation-a"): BotRunResult => ({
  conversationId,
  messageId: "message",
  text: "",
  pendingApproval: { messageId: "message", requestedAt: initial, expiresAt: initial + 3_600_000, generation, requests: [] },
});
const pending = (generation: number, conversationId: string) => ({
  generation, conversationId, messageId: "message", requestedAt: initial, expiresAt: initial + 3_600_000, pendingCount: 1,
});

async function setup(target: WebhookInput["target"] = { type: "bot", botId: "bot", promptTemplate: "Value {{payload.id}}" }) {
  let time = initial;
  const { app, ctx, close } = await createTestApp({
    modules: [queueModule, webhooksModule],
    now: () => time,
    config: { apiToken: "admin" },
  });
  cleanup.push(close);
  const run = vi.fn(async (_request: BotRunRequest): Promise<BotRunResult> => ({ conversationId: "conversation", messageId: "message", text: "Done" }));
  ctx.services.runner = { run };
  const api = (path: string, method = "GET", body?: unknown) =>
    app.request("/api/webhooks" + path, {
      method,
      headers: { authorization: "Bearer admin", "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const endpoint = await (await api("", "POST", { name: "Deploy", maxAttempts: 3, target })).json() as { id: string };
  const ack = await (await app.request("/hooks/" + endpoint.id, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: '{"id":"first"}',
  })).json() as WebhookAck;
  const pk = keys.hookPartition(endpoint.id);
  const ref = { endpointId: endpoint.id, deliveryId: ack.deliveryId };
  const webhooks = () => ctx.services.webhooks!;
  return {
    ctx,
    run,
    ref,
    webhooks,
    advance: (ms: number) => {
      time += ms;
    },
    drain: () => ctx.services.queue!.drain("webhooks"),
    delivery: async () => await (await api(`/${endpoint.id}/deliveries/${ack.deliveryId}`)).json() as WebhookDelivery,
    stored: async () => (await ctx.docs.get<Delivery>(pk, keys.delivery(ack.deliveryId)))!.data,
    /** Rewrites the stored delivery, as an earlier version or a crash would have left it. */
    async rewrite(edit: (d: Delivery) => Delivery) {
      const doc = (await ctx.docs.get<Delivery>(pk, keys.delivery(ack.deliveryId)))!;
      await ctx.docs.put(pk, doc.sk, edit(doc.data), { condition: { version: doc.version } });
    },
    deleteEndpoint: () => api("/" + endpoint.id, "DELETE"),
    retry: () => api(`/${endpoint.id}/deliveries/${ack.deliveryId}/retry`, "POST"),
    counters: async () => ({
      backlog: (await ctx.docs.get<Backlog>(pk, backlogKey))?.data.count ?? 0,
      parked: (await ctx.docs.get<Backlog>(pk, parkedKey))?.data.count ?? 0,
    }),
    /** Writes a conversation's authoritative approval state, as the chat module keeps it. */
    async approval(conversationId: string, generation: number, status: StoredApprovalState["status"], extra: Partial<StoredApprovalState> = {}) {
      const state: StoredApprovalState = {
        generation, status, kind: "tool_approval", conversationId, conversationKind: "run", conversationTitle: "Run",
        messageId: "message", botId: "bot", botName: "Bot", readers: [], requestedAt: initial, calls: [], updatedAt: initial,
        backgroundRun: {
          kind: "webhook", resourceId: endpoint.id, executionId: ack.deliveryId, timeoutAction: "fail",
          source: { kind: "webhook", endpointId: endpoint.id, deliveryId: ack.deliveryId, name: "Deploy", signatureScheme: "none" },
        },
        ...extra,
      };
      await ctx.docs.put(keys.messages(conversationId), keys.approvalState, state);
    },
    approvalStatus: async (conversationId: string) =>
      (await ctx.docs.get<StoredApprovalState>(keys.messages(conversationId), keys.approvalState))?.data.status,
    async resume(generation: number, conversationId: string) {
      expect(await webhooks().resumeDelivery(endpoint.id, ack.deliveryId, { generation, conversationId, messageId: "message" })).toBe("dispatched");
    },
  };
}

/** Fails a run after a person retried it, leaving the delivery ready for a fresh run in a new conversation. */
async function failAndRetry(s: Awaited<ReturnType<typeof setup>>) {
  s.run.mockResolvedValueOnce(paused(1, "conversation-a"));
  await s.drain();
  await s.approval("conversation-a", 1, "cancelled", { failOutbox: { generation: 1, error: CANCEL_DENIAL } });
  expect(await s.webhooks().failPausedDelivery(s.ref.endpointId, s.ref.deliveryId, { generation: 1, error: CANCEL_DENIAL })).toBe(true);
  expect((await s.retry()).status).toBe(200);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("resume jobs attempted by an earlier version", () => {
  it("refuses a retried resume whose earlier attempt this version did not claim, and releases its approval", async () => {
    const s = await setup();
    s.run.mockResolvedValueOnce(paused(1));
    await s.drain();
    await s.approval("conversation-a", 1, "resuming");
    await s.resume(1, "conversation-a");
    // The first attempt was refused before the turn started: a retry of it is safe under this version.
    s.run.mockRejectedValueOnce(new HttpError(429, "budget_exceeded", "Bot cannot answer more today."));
    await s.drain();
    expect(await s.stored()).toMatchObject({ status: "retrying", botResumeClaimedGen: 1 });
    // As an earlier version leaves it after any runner error, including one from inside the turn.
    await s.rewrite(({ botResumeClaimedGen: _, ...d }) => ({ ...d, botResumeStartedGen: 0 }));
    s.advance(600_000);
    await s.drain();
    expect(s.run).toHaveBeenCalledTimes(2);
    expect(await s.delivery()).toMatchObject({ status: "failed", error: "The previous resumed bot run has an unknown outcome." });
    expect((await s.stored()).botResumeStartedGen).toBe(1);
    expect(await s.approvalStatus("conversation-a")).toBe("resolved");
    expect(await s.counters()).toEqual({ backlog: 0, parked: 0 });
  });
});

describe("routine retry jobs queued by an earlier version", () => {
  async function routineSetup() {
    const s = await setup({ type: "routine", routineId: "r_old" });
    const runs = new Map<string, RoutineRun>();
    const trigger = vi.fn(async (_routineId: string, request: { dedupeKey: string }) => {
      const run: RoutineRun = {
        id: "run_" + runs.size, routineId: "r_old", botId: "bot", status: "failed", error: "transient",
        queuedAt: s.ctx.now(), finishedAt: s.ctx.now(), trigger: "webhook", dedupeKey: request.dedupeKey,
      };
      runs.set(run.id, run);
      return { run, created: true };
    });
    s.ctx.services.routines = {
      trigger,
      waitFor: vi.fn(async () => {
        throw new Error("not used");
      }),
      getRun: vi.fn(async (_routineId: string, runId: string) => runs.get(runId) ?? null),
    };
    await s.drain();
    expect(trigger).toHaveBeenCalledTimes(1);
    const jobId = s.ref.deliveryId + ".r1";
    // What an earlier version did after the routine run failed: queue a replacement job that triggers a fresh run.
    await s.rewrite((d) => ({
      ...d, status: "retrying", jobId, jobAttempt: 0, attempts: 1, error: "transient", result: undefined, processedAt: undefined,
      nextAttemptAt: s.ctx.now() + 5000,
    }));
    return { ...s, runs, trigger, jobId };
  }

  it("starts no new routine run for a queued replacement job", async () => {
    const s = await routineSetup();
    await s.ctx.services.queue!.enqueue("webhooks", s.ref, { id: s.jobId, delayMs: 5000, maxAttempts: 1 });
    s.advance(10_000);
    expect(await s.drain()).toBe(1);
    expect(s.trigger).toHaveBeenCalledTimes(1);
    expect(await s.delivery()).toMatchObject({
      status: "failed",
      error: "transient It was not retried automatically because the routine may already have acted.",
    });
    expect(await s.counters()).toEqual({ backlog: 0, parked: 0 });
  });

  it.each([false, true])("reconciles a legacy reservation only when its routine job was queued (%s)", async queued => {
    const s = await routineSetup();
    const dedupeKey = "dlv:" + s.jobId;
    const run: RoutineRun = {
      id: "run_reserved", routineId: "r_old", botId: "bot", status: "queued", queuedAt: s.ctx.now(), trigger: "webhook", dedupeKey,
    };
    const pk = keys.routineRuns(run.routineId);
    const reservationId = "pending#" + createHash("sha256").update(dedupeKey).digest("hex");
    await s.ctx.docs.put(pk, reservationId, run);
    if (queued) {
      await s.ctx.services.queue!.enqueue("routines", { routineId: run.routineId, runId: run.id, reservationId }, { id: run.id });
      s.runs.set(run.id, run);
    }
    await s.ctx.services.queue!.enqueue("webhooks", s.ref, { id: s.jobId, maxAttempts: 1 });
    await s.drain();
    expect(await s.ctx.docs.get(pk, reservationId)).toBeNull();
    expect((await s.stored()).status).toBe(queued ? "processing" : "failed");
    expect(Boolean(await s.ctx.services.queue!.get("routines", run.id))).toBe(queued);
    expect(Boolean(await s.ctx.docs.get(pk, keys.routineRun(run.id)))).toBe(queued);
    expect(s.trigger).toHaveBeenCalledTimes(1);
  });

  it("follows the routine run an earlier attempt of the replacement job already started", async () => {
    const s = await routineSetup();
    s.runs.set("run_started", {
      id: "run_started", routineId: "r_old", botId: "bot", status: "succeeded", queuedAt: s.ctx.now(), finishedAt: s.ctx.now(),
      trigger: "webhook", dedupeKey: "dlv:" + s.jobId,
    });
    await s.ctx.docs.put(keys.routineRuns("r_old"), keys.routineDedupe("dlv:" + s.jobId), { runId: "run_started" });
    await s.ctx.services.queue!.enqueue("webhooks", s.ref, { id: s.jobId, maxAttempts: 1 });
    s.advance(10_000);
    await s.drain();
    expect(s.trigger).toHaveBeenCalledTimes(1);
    expect(await s.delivery()).toMatchObject({ status: "processed", result: { ok: true, runId: "run_started" } });
  });

  it("does not recreate a lost replacement job from the pending sweep", async () => {
    const s = await routineSetup();
    const marker = pendingMarker(await s.stored(), s.ctx.now(), s.jobId);
    await s.ctx.docs.put(keys.hookPartition(s.ref.endpointId), marker.sk, marker.data, { expiresAt: marker.expiresAt });
    s.advance(120_000);
    await sweepPending(s.ctx, { graceMs: 60_000 });
    expect(await s.ctx.services.queue!.get("webhooks", s.jobId)).toBeNull();
    expect(await s.delivery()).toMatchObject({ status: "failed" });
    expect(await s.drain()).toBe(0);
    expect(s.trigger).toHaveBeenCalledTimes(1);
    expect(await s.counters()).toEqual({ backlog: 0, parked: 0 });
  });
});

describe("a manually retried delivery follows only its own conversation", () => {
  it("ignores late pauses and failures from the earlier conversation, and projections before the worker binds", async () => {
    const s = await setup();
    await failAndRetry(s);
    const fresh = deferred<BotRunResult>();
    s.run.mockImplementationOnce(() => fresh.promise);
    const draining = s.drain();
    await vi.waitFor(() => expect(s.run).toHaveBeenCalledTimes(2));
    const { endpointId, deliveryId } = s.ref;
    // A late pause of the earlier conversation, and the new run's own pause seen before its worker bound it.
    expect(await s.webhooks().syncPausedDelivery(endpointId, deliveryId, pending(2, "conversation-a"))).toBe(false);
    expect(await s.webhooks().syncPausedDelivery(endpointId, deliveryId, pending(1, "conversation-b"))).toBe(false);
    expect(await s.webhooks().failPausedDelivery(endpointId, deliveryId, { generation: 1, error: CANCEL_DENIAL })).toBe(false);
    const unbound = await s.stored();
    expect(unbound.status).toBe("processing");
    expect(unbound.botRun).toBeUndefined();

    await s.approval("conversation-b", 1, "pending");
    fresh.resolve(paused(1, "conversation-b"));
    await draining;
    expect(await s.stored()).toMatchObject({ status: "awaiting_approval", botRun: { conversationId: "conversation-b", generation: 1 } });
    // The earlier conversation can neither repark nor fail it; nor can a failure of a pause still pending.
    expect(await s.webhooks().syncPausedDelivery(endpointId, deliveryId, pending(3, "conversation-a"))).toBe(false);
    expect(await s.webhooks().failPausedDelivery(endpointId, deliveryId, { generation: 1, error: CANCEL_DENIAL })).toBe(false);
    expect(await s.stored()).toMatchObject({ status: "awaiting_approval", botRun: { conversationId: "conversation-b" } });
    // Its own conversation still projects onto it.
    expect(await s.webhooks().syncPausedDelivery(endpointId, deliveryId, pending(1, "conversation-b"))).toBe(true);

    await s.approval("conversation-b", 1, "expired", { failOutbox: { generation: 1, error: EXPIRY_DENIAL } });
    expect(await s.webhooks().failPausedDelivery(endpointId, deliveryId, { generation: 1, error: EXPIRY_DENIAL })).toBe(true);
    expect(await s.delivery()).toMatchObject({ status: "failed", error: EXPIRY_DENIAL });
    expect(await s.counters()).toEqual({ backlog: 0, parked: 0 });
  });

  it.each([1, 2])("recovers the retry's committed pause when its first %i park writes fail", async failures => {
    const s = await setup();
    await failAndRetry(s);
    let conversationId = "";
    s.run.mockImplementationOnce(async request => {
      conversationId = request.conversationId!;
      expect((await s.stored()).botConversationId).toBe(conversationId);
      await s.approval(conversationId, 1, "pending", { expiresAt: initial + 3_600_000 });
      return paused(1, conversationId);
    });
    const transact = s.ctx.docs.transact.bind(s.ctx.docs);
    let rejected = 0;
    vi.spyOn(s.ctx.docs, "transact").mockImplementation((pk, ops) => {
      if (rejected < failures && ops.some(op => op.type === "put" && (op.data as Delivery).status === "awaiting_approval")) {
        rejected++;
        throw new Error("Could not commit the parked delivery.");
      }
      return transact(pk, ops);
    });
    await s.drain();
    expect(rejected).toBe(failures);
    if (failures === 2) {
      expect((await s.stored()).status).toBe("processing");
      expect(await s.webhooks().syncPausedDelivery(s.ref.endpointId, s.ref.deliveryId, pending(2, "conversation-a"))).toBe(false);
      s.advance(600_000);
      expect(await s.drain()).toBe(1);
    }
    expect(await s.stored()).toMatchObject({ status: "awaiting_approval", botRun: { conversationId, generation: 1 } });
    expect(await s.counters()).toEqual({ backlog: 0, parked: 1 });
    expect(s.run).toHaveBeenCalledTimes(2);
  });

  it("recovers an answered pause from the bound conversation before the lost worker returns", async () => {
    const s = await setup();
    await failAndRetry(s);
    const committed = deferred<string>();
    const finish = deferred<BotRunResult>();
    s.run.mockImplementationOnce(async ({ conversationId }) => {
      const id = conversationId!;
      const resume = { generation: 1, conversationId: id, messageId: "message" };
      await s.approval(id, 1, "resuming", { expiresAt: initial + 3_600_000, resumeOutbox: resume });
      committed.resolve(id);
      return finish.promise;
    });
    const draining = s.drain();
    const id = await committed.promise;
    try {
      const { jobId } = await s.stored();
      await s.ctx.docs.delete(keys.queue("webhooks"), keys.job(jobId));
      await sweepPending(s.ctx, { graceMs: 0 });
      const next = await s.stored();
      expect(next.jobId).toBe(s.ref.deliveryId + ".resume." + id + ".1");
      expect(await s.ctx.services.queue!.get("webhooks", next.jobId)).toMatchObject({
        payload: { resume: { generation: 1, conversationId: id } },
      });
      expect(s.run).toHaveBeenCalledTimes(2);
    } finally {
      finish.resolve(paused(1, id));
      await draining;
    }
    await s.drain();
    expect(s.run).toHaveBeenCalledTimes(3);
    expect(s.run).toHaveBeenLastCalledWith(expect.objectContaining({ expectedGeneration: 1, conversationId: id }));
    expect((await s.stored()).status).toBe("processed");
    expect(await s.counters()).toEqual({ backlog: 0, parked: 0 });
  });

  it("fails the delivery when its pause ended before the worker parked it", async () => {
    const s = await setup();
    await failAndRetry(s);
    s.run.mockResolvedValueOnce(paused(1, "conversation-b"));
    // The failure callback ran while the delivery was still processing and found nothing to fail.
    await s.approval("conversation-b", 1, "cancelled");
    await s.drain();
    expect(await s.delivery()).toMatchObject({ status: "failed", error: CANCEL_DENIAL });
    expect(await s.counters()).toEqual({ backlog: 0, parked: 0 });
  });

  it("lets the pending sweep fail a parked delivery whose pause ended unseen", async () => {
    const s = await setup();
    await failAndRetry(s);
    s.run.mockResolvedValueOnce(paused(1, "conversation-b"));
    await s.approval("conversation-b", 1, "pending");
    await s.drain();
    expect((await s.delivery()).status).toBe("awaiting_approval");
    await s.approval("conversation-b", 1, "expired");
    s.advance(120_000);
    await sweepPending(s.ctx, { graceMs: 60_000 });
    expect(await s.delivery()).toMatchObject({ status: "failed", error: EXPIRY_DENIAL });
    expect(await s.counters()).toEqual({ backlog: 0, parked: 0 });
  });

  it("keeps a new pause when an older sweep finishes checking a deleted conversation", async () => {
    const s = await setup();
    s.run.mockResolvedValueOnce(paused(1));
    await s.drain();
    s.advance(120_000);
    const observed = deferred<void>();
    const release = deferred<void>();
    const get = s.ctx.docs.get.bind(s.ctx.docs);
    let delay = true;
    vi.spyOn(s.ctx.docs, "get").mockImplementation(async <T>(pk: string, sk: string) => {
      const doc = await get<T>(pk, sk);
      if (delay && pk === keys.messages("conversation-a") && sk === keys.approvalState) {
        delay = false;
        observed.resolve();
        await release.promise;
      }
      return doc;
    });
    const sweep = sweepPending(s.ctx, { graceMs: 60_000 });
    await observed.promise;
    try {
      await s.approval("conversation-a", 1, "cancelled");
      await s.webhooks().failPausedDelivery(s.ref.endpointId, s.ref.deliveryId, { generation: 1, error: CANCEL_DENIAL });
      expect((await s.retry()).status).toBe(200);
      s.run.mockResolvedValueOnce(paused(1, "conversation-b"));
      await s.approval("conversation-b", 1, "pending");
      await s.drain();
    } finally {
      release.resolve();
      await sweep;
    }
    expect(await s.stored()).toMatchObject({ status: "awaiting_approval", botRun: { conversationId: "conversation-b" } });
    expect(await s.counters()).toEqual({ backlog: 0, parked: 1 });
  });
});

describe("settling a resumed run that failed for good", () => {
  async function failedResume(settleFailures: number) {
    const s = await setup();
    s.run.mockResolvedValueOnce(paused(1));
    await s.drain();
    await s.approval("conversation-a", 1, "resuming");
    await s.resume(1, "conversation-a");
    const put = s.ctx.docs.put.bind(s.ctx.docs);
    let failures = settleFailures;
    vi.spyOn(s.ctx.docs, "put").mockImplementation(async (pk, sk, data, options) => {
      if (sk === keys.approvalState && (data as StoredApprovalState).status === "resolved" && failures-- > 0) {
        throw new Error("The store is unavailable.");
      }
      return put(pk, sk, data, options);
    });
    // Runs after acting, so the delivery fails for good on its first attempt.
    s.run.mockRejectedValueOnce(new Error("The model provider stopped answering."));
    await s.drain();
    expect((await s.delivery()).status).toBe("failed");
    expect(await s.approvalStatus("conversation-a")).toBe("resuming");
    return s;
  }

  it("finishes the settlement on the job's redelivery", async () => {
    const s = await failedResume(1);
    s.advance(600_000);
    await s.drain();
    expect(await s.approvalStatus("conversation-a")).toBe("resolved");
    expect(s.run).toHaveBeenCalledTimes(2);
  });

  it("settles the old generation after a manual retry has started another conversation", async () => {
    const s = await failedResume(1);
    expect((await s.retry()).status).toBe(200);
    s.run.mockResolvedValueOnce(paused(1, "conversation-b"));
    await s.drain();
    await s.approval("conversation-b", 1, "resuming");
    s.advance(600_000);
    await s.drain();
    expect(await s.approvalStatus("conversation-a")).toBe("resolved");
    expect(await s.approvalStatus("conversation-b")).toBe("resuming");
    expect(await s.stored()).toMatchObject({ status: "awaiting_approval", botRun: { conversationId: "conversation-b" } });
    expect(s.run).toHaveBeenCalledTimes(3);
  });

  it.each(["delivery", "endpoint"])("settles from the old job payload after deletion of the %s", async removed => {
    const s = await failedResume(1);
    const pk = keys.hookPartition(s.ref.endpointId);
    if (removed === "endpoint") await s.ctx.docs.put(pk, "deleted", {});
    await s.ctx.docs.delete(pk, keys.delivery(s.ref.deliveryId));
    s.advance(600_000);
    await s.drain();
    expect(await s.approvalStatus("conversation-a")).toBe("resolved");
    expect(s.run).toHaveBeenCalledTimes(2);
  });

  it("drains the settlement before endpoint deletion removes sweep discovery", async () => {
    const s = await failedResume(1);
    await s.ctx.docs.delete(keys.queue("webhooks"), keys.job((await s.stored()).jobId));
    expect((await s.deleteEndpoint()).status).toBe(200);
    expect(await s.approvalStatus("conversation-a")).toBe("resolved");
  });

  it("returns a retryable response if endpoint deletion cannot settle a resume yet", async () => {
    const s = await failedResume(2);
    const response = await s.deleteEndpoint();
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: { code: "webhook_settlement_pending" } });
    expect((await s.deleteEndpoint()).status).toBe(200);
    expect(await s.approvalStatus("conversation-a")).toBe("resolved");
  });

  it("leaves a newer generation in the old conversation alone", async () => {
    const s = await failedResume(1);
    await s.approval("conversation-a", 2, "resuming");
    s.advance(600_000);
    await s.drain();
    await sweepPending(s.ctx, { graceMs: 0 });
    expect(await s.approvalStatus("conversation-a")).toBe("resuming");
    expect(s.run).toHaveBeenCalledTimes(2);
  });

  it("retains the settlement through contention even when both the failed job and delivery disappear", async () => {
    const s = await failedResume(1);
    const pk = keys.hookPartition(s.ref.endpointId);
    await s.ctx.docs.delete(keys.queue("webhooks"), keys.job((await s.stored()).jobId));
    await s.ctx.docs.delete(pk, keys.delivery(s.ref.deliveryId));
    vi.mocked(s.ctx.docs.put).mockRestore();
    const put = s.ctx.docs.put.bind(s.ctx.docs);
    let conflicts = 5;
    vi.spyOn(s.ctx.docs, "put").mockImplementation((pk, sk, data, options) => {
      if (pk === keys.messages("conversation-a") && sk === keys.approvalState && conflicts > 0) {
        conflicts--;
        throw new ConditionFailedError();
      }
      return put(pk, sk, data, options);
    });
    // A different endpoint later in this sweep still gets its own settlement.
    const later = s.ref.endpointId + "-later";
    const other = { generation: 1, conversationId: "other", messageId: "message" };
    await s.approval("other", 1, "resuming");
    await s.ctx.docs.put(keys.workspace, keys.hook(later), { id: later });
    await s.ctx.docs.put(keys.hookPartition(later), "pending-settlement#other#1", {
      at: 0, deliveryId: "other-delivery", settle: other,
    });
    await sweepPending(s.ctx, { graceMs: 0 });
    expect(await s.approvalStatus("other")).toBe("resolved");
    expect(await s.approvalStatus("conversation-a")).toBe("resuming");
    await sweepPending(s.ctx, { graceMs: 0 });
    expect(await s.approvalStatus("conversation-a")).toBe("resolved");
    expect((await s.ctx.docs.query(pk, { prefix: "pending" })).items).toEqual([]);
    expect(s.run).toHaveBeenCalledTimes(2);
  });

  it("finishes the settlement in the queue's failure handler once the job has no attempts left", async () => {
    const s = await failedResume(2);
    s.advance(600_000);
    await s.drain();
    expect(await s.approvalStatus("conversation-a")).toBe("resolved");
    expect(s.run).toHaveBeenCalledTimes(2);
    expect(await s.delivery()).toMatchObject({ status: "failed" });
  });
});

describe("a processing delivery whose queue job disappeared", () => {
  it.each(["claimed", "legacy", "resumed", "done", "failed"])("finds the %s execution and releases backlog without replay", async format => {
    const s = await setup();
    if (format === "resumed") {
      s.run.mockResolvedValueOnce(paused());
      await s.drain();
      await s.approval("conversation-a", 1, "resuming");
      await s.resume(1, "conversation-a");
    }
    const received = await s.stored();
    const entered = deferred<void>();
    const finish = deferred<BotRunResult>();
    s.run.mockImplementationOnce(() => {
      entered.resolve();
      return finish.promise;
    });
    const draining = s.drain();
    await entered.promise;
    try {
      // A delayed enqueue cleanup sees a running job. The processing marker must survive it.
      await enqueueDelivery(s.ctx, received);
      await sweepPending(s.ctx, { graceMs: 0 });
      expect(await s.counters()).toEqual({ backlog: 1, parked: 0 });
      const pk = keys.hookPartition(s.ref.endpointId);
      if (format === "legacy") {
        await s.ctx.docs.delete(pk, keys.deliveryPending(received.id));
        await sweepBodies(s.ctx);
      }
      const terminalJob = format === "done" || format === "failed";
      if (terminalJob) {
        const job = await s.ctx.services.queue!.get("webhooks", received.jobId);
        await s.ctx.docs.put(keys.queue("webhooks"), keys.job(received.jobId), { ...job, status: format });
      } else {
        await s.ctx.docs.delete(keys.queue("webhooks"), keys.job(received.jobId));
      }
      await sweepPending(s.ctx, { graceMs: 0 });
      expect(await s.stored()).toMatchObject({ status: "failed", result: { ok: false } });
      expect(await s.counters()).toEqual({ backlog: 0, parked: 0 });
      expect((await s.ctx.services.queue!.get("webhooks", received.jobId))?.status).toBe(terminalJob ? format : undefined);
    } finally {
      finish.resolve({ conversationId: "ended", messageId: "message", text: "late" });
      await draining;
    }
    expect((await s.stored()).status).toBe("failed");
    if (format === "resumed") expect(await s.approvalStatus("conversation-a")).toBe("resolved");
    expect(s.run).toHaveBeenCalledTimes(format === "resumed" ? 2 : 1);
  });
});
