import { keys, type BotRunRequest, type BotRunResult, type WebhookAck, type WebhookDelivery } from "@botyard/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestApp } from "../../app.ts";
import { HttpError } from "../../context.ts";
import { NotDeliveredError } from "../chat/engine.ts";
import { TurnInProgressError } from "../chat/store.ts";
import queueModule from "../queue/index.ts";
import { backlogKey, parkedKey, sweepPending, type Backlog, type Delivery } from "./deliveries.ts";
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

async function setup(maxAttempts = 3) {
  let time = initial;
  const { app, ctx, close } = await createTestApp({
    modules: [queueModule, webhooksModule],
    now: () => time,
    config: { apiToken: "admin" },
  });
  cleanup.push(close);
  /** What the bot did to the outside world, one entry per execution that got that far. */
  const effects: string[] = [];
  const run = vi.fn(async (_request: BotRunRequest): Promise<BotRunResult> => ({ conversationId: "conversation", messageId: "message", text: "Done" }));
  ctx.services.runner = { run };
  const api = (path: string, method = "GET", body?: unknown) =>
    app.request("/api/webhooks" + path, {
      method,
      headers: { authorization: "Bearer admin", "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const endpoint = await (await api("", "POST", {
    name: "Deploy",
    maxAttempts,
    target: { type: "bot", botId: "bot", promptTemplate: "Value {{payload.id}}" },
  })).json() as { id: string };
  const ack = await (await app.request("/hooks/" + endpoint.id, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: '{"id":"first"}',
  })).json() as WebhookAck;
  const pk = keys.hookPartition(endpoint.id);
  const ref = { endpointId: endpoint.id, deliveryId: ack.deliveryId };
  return {
    ctx,
    run,
    effects,
    ref,
    advance: (ms: number) => {
      time += ms;
    },
    drain: () => ctx.services.queue!.drain("webhooks"),
    delivery: async () => await (await api(`/${endpoint.id}/deliveries/${ack.deliveryId}`)).json() as WebhookDelivery,
    stored: async () => (await ctx.docs.get<Delivery>(pk, keys.delivery(ack.deliveryId)))!.data,
    retry: () => api(`/${endpoint.id}/deliveries/${ack.deliveryId}/retry`, "POST"),
    counters: async () => ({
      backlog: (await ctx.docs.get<Backlog>(pk, backlogKey))?.data.count ?? 0,
      parked: (await ctx.docs.get<Backlog>(pk, parkedKey))?.data.count ?? 0,
    }),
    /** Parks the delivery at `generation` (as the first run pausing would) and hands it its approval. */
    async resume(generation = 1, conversationId = "conversation-a") {
      const result = await ctx.services.webhooks!.resumeDelivery(endpoint.id, ack.deliveryId, {
        generation,
        conversationId,
        messageId: "message",
      });
      expect(result).toBe("dispatched");
    },
  };
}

/** A runner failure after the bot already acted: a tool ran, then the turn died. */
function failsAfterActing(s: { run: ReturnType<typeof vi.fn>; effects: string[] }, error: Error = Error("The model provider stopped answering.")) {
  s.run.mockImplementationOnce(async () => {
    s.effects.push("deployed");
    throw error;
  });
}

describe("initial dispatch", () => {
  it("does not retry automatically once the bot may have acted, and keeps the fence up", async () => {
    const s = await setup(3);
    failsAfterActing(s);
    await s.drain();
    expect(await s.delivery()).toMatchObject({
      status: "failed",
      attempts: 1,
      result: { ok: false },
      error: "The model provider stopped answering. It was not retried automatically because the bot may already have acted.",
    });
    expect((await s.stored()).botStarted).toBe(true);
    s.advance(600_000);
    expect(await s.drain()).toBe(0);
    expect(s.run).toHaveBeenCalledTimes(1);
    expect(s.effects).toEqual(["deployed"]);
    expect(await s.counters()).toEqual({ backlog: 0, parked: 0 });
  });

  it("treats a generic not-found or forbidden from inside the turn as an unknown outcome", async () => {
    for (const error of [new HttpError(404, "not_found", "Conversation not found."), new HttpError(403, "forbidden", "Not allowed.")]) {
      const s = await setup(3);
      failsAfterActing(s, error);
      await s.drain();
      s.advance(600_000);
      await s.drain();
      expect(await s.delivery()).toMatchObject({ status: "failed", attempts: 1 });
      expect(s.effects).toEqual(["deployed"]);
    }
  });

  it.each([
    ["stopped before delivery", () => new NotDeliveredError("The message was not sent: it was stopped first.")],
    ["conversation busy", () => new TurnInProgressError()],
    ["over budget", () => new HttpError(429, "budget_exceeded", "Bot cannot answer more today.")],
    ["bot archived", () => new HttpError(409, "bot_archived", "Bot is archived and can't answer.")],
  ])("retries a run the runner refused before the turn started (%s)", async (_name, error) => {
    const s = await setup(3);
    s.run.mockRejectedValueOnce(error());
    await s.drain();
    const retrying = await s.delivery();
    expect(retrying).toMatchObject({ status: "retrying", attempts: 1, error: error().message });
    expect((await s.stored()).botStarted).toBe(false);
    s.advance(600_000);
    await s.drain();
    expect(await s.delivery()).toMatchObject({ status: "processed", attempts: 2, result: { ok: true } });
    expect(s.run).toHaveBeenCalledTimes(2);
    expect(await s.counters()).toEqual({ backlog: 0, parked: 0 });
  });

  it("refuses at once, without running, a job that finds the fence raised by a run that never reported back", async () => {
    const s = await setup(3);
    // As a worker that stopped mid-run leaves it.
    const pk = keys.hookPartition(s.ref.endpointId);
    const doc = (await s.ctx.docs.get<Delivery>(pk, keys.delivery(s.ref.deliveryId)))!;
    await s.ctx.docs.put(pk, doc.sk, { ...doc.data, botStarted: true }, { condition: { version: doc.version } });
    await s.drain();
    expect(await s.delivery()).toMatchObject({ status: "failed", attempts: 1, error: "The previous bot run has an unknown outcome." });
    s.advance(600_000);
    expect(await s.drain()).toBe(0);
    expect(s.run).not.toHaveBeenCalled();
    expect(await s.counters()).toEqual({ backlog: 0, parked: 0 });
  });

  it("runs again when a person retries the unknown-outcome failure by hand", async () => {
    const s = await setup(3);
    failsAfterActing(s);
    await s.drain();
    expect((await s.retry()).status).toBe(200);
    expect((await s.stored()).botStarted).toBeUndefined();
    await s.drain();
    expect(await s.delivery()).toMatchObject({ status: "processed", attempts: 2, result: { ok: true } });
    expect(s.run).toHaveBeenCalledTimes(2);
    expect(await s.counters()).toEqual({ backlog: 0, parked: 0 });
  });
});

describe("resumed runs", () => {
  it.each(["current", "legacy"])("recovers the stored %s resume job after a crash before enqueue", async (format) => {
    const s = await setup();
    s.run.mockResolvedValueOnce(paused());
    await s.drain();
    const resume = { generation: 1, conversationId: "conversation-a", messageId: "message" };
    const webhooks = s.ctx.services.webhooks!;
    vi.spyOn(s.ctx.services.queue!, "enqueue").mockRejectedValueOnce(new Error("Stopped before enqueue"));
    await expect(webhooks.resumeDelivery(s.ref.endpointId, s.ref.deliveryId, resume)).rejects.toThrow("Stopped before enqueue");
    if (format === "legacy") {
      const pk = keys.hookPartition(s.ref.endpointId);
      const doc = (await s.ctx.docs.get<Delivery>(pk, keys.delivery(s.ref.deliveryId)))!;
      await s.ctx.docs.put(pk, doc.sk, { ...doc.data, jobId: s.ref.deliveryId + ".resume.1" }, { condition: { version: doc.version } });
      expect(await webhooks.resumeDelivery(s.ref.endpointId, s.ref.deliveryId, resume)).toBe("dispatched");
    } else {
      await sweepPending(s.ctx, { graceMs: 0 });
    }
    expect(await s.drain()).toBe(1);
    expect(s.run).toHaveBeenLastCalledWith(expect.objectContaining({ conversationId: resume.conversationId, expectedGeneration: 1 }));
    expect(await s.delivery()).toMatchObject({ status: "processed" });
  });

  it("does not retry a resumed run that may have acted, and releases its approval", async () => {
    const s = await setup(3);
    s.run.mockResolvedValueOnce(paused(1));
    await s.drain();
    expect(await s.delivery()).toMatchObject({ status: "awaiting_approval" });
    expect(await s.counters()).toEqual({ backlog: 0, parked: 1 });
    await s.resume(1);
    failsAfterActing(s);
    await s.drain();
    expect(s.run).toHaveBeenLastCalledWith(expect.objectContaining({ conversationId: "conversation-a", expectedGeneration: 1 }));
    expect(await s.delivery()).toMatchObject({
      status: "failed",
      error: "The model provider stopped answering. It was not retried automatically because the bot may already have acted.",
    });
    expect((await s.stored()).botResumeStartedGen).toBe(1);
    s.advance(600_000);
    expect(await s.drain()).toBe(0);
    expect(s.effects).toEqual(["deployed"]);
    expect(await s.counters()).toEqual({ backlog: 0, parked: 0 });
    // A late resume of the failed delivery is not dispatched.
    expect(await s.ctx.services.webhooks!.resumeDelivery(s.ref.endpointId, s.ref.deliveryId, {
      generation: 1,
      conversationId: "conversation-a",
      messageId: "message",
    })).toBe("terminal");
  });

  it("retries a resumed run the runner refused before the turn started, reopening only that generation", async () => {
    const s = await setup(3);
    s.run.mockResolvedValueOnce(paused(1));
    await s.drain();
    await s.resume(1);
    s.run.mockRejectedValueOnce(new HttpError(429, "budget_exceeded", "Bot cannot answer more today."));
    await s.drain();
    expect(await s.delivery()).toMatchObject({ status: "retrying" });
    expect((await s.stored()).botResumeStartedGen).toBeUndefined();
    s.advance(600_000);
    await s.drain();
    expect(s.run).toHaveBeenCalledTimes(3);
    expect(s.run).toHaveBeenLastCalledWith(expect.objectContaining({ expectedGeneration: 1 }));
    expect(await s.delivery()).toMatchObject({ status: "processed", result: { ok: true } });
    expect(await s.stored()).toMatchObject({ botStarted: true, botResumeStartedGen: 1 });
    expect(await s.counters()).toEqual({ backlog: 0, parked: 0 });
  });

  it("restores an earlier generation's fence when a later resume is refused before starting", async () => {
    const s = await setup(3);
    s.run.mockResolvedValueOnce(paused(1));
    await s.drain();
    await s.resume(1);
    s.run.mockResolvedValueOnce(paused(2));
    await s.drain();
    expect(await s.delivery()).toMatchObject({ status: "awaiting_approval" });
    await s.resume(2);
    s.run.mockRejectedValueOnce(new TurnInProgressError());
    await s.drain();
    expect(await s.stored()).toMatchObject({ status: "retrying", botResumeStartedGen: 1 });
  });

  it("lets a person retry a failed resumed delivery from scratch, and the fresh run can pause and resume", async () => {
    const s = await setup(3);
    s.run.mockResolvedValueOnce(paused(1));
    await s.drain();
    await s.resume(1);
    failsAfterActing(s);
    await s.drain();
    expect((await s.delivery()).status).toBe("failed");

    // The fresh run is a new conversation whose generations start again at 1.
    s.run.mockResolvedValueOnce(paused(1, "conversation-b"));
    expect((await s.retry()).status).toBe(200);
    await s.drain();
    expect(s.run).toHaveBeenLastCalledWith(expect.not.objectContaining({ expectedGeneration: expect.anything() }));
    expect(await s.delivery()).toMatchObject({ status: "awaiting_approval" });
    expect(await s.counters()).toEqual({ backlog: 0, parked: 1 });
    // A late answer in the old conversation does not resume the new run.
    expect(await s.ctx.services.webhooks!.resumeDelivery(s.ref.endpointId, s.ref.deliveryId, {
      generation: 1,
      conversationId: "conversation-a",
      messageId: "message",
    })).toBe("terminal");
    await s.resume(1, "conversation-b");
    await s.drain();
    expect(s.run).toHaveBeenLastCalledWith(expect.objectContaining({ conversationId: "conversation-b", expectedGeneration: 1 }));
    expect(await s.delivery()).toMatchObject({ status: "processed", result: { ok: true } });
    expect(await s.counters()).toEqual({ backlog: 0, parked: 0 });
  });
});
