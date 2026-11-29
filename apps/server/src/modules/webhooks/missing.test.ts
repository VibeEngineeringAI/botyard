import { type Job, keys, type WebhookAck } from "@botyard/core";
import { afterEach, expect, it, vi } from "vitest";
import { createTestApp } from "../../app.ts";
import queueModule from "../queue/index.ts";
import webhooksModule from "./index.ts";
import { backoff } from "./worker.ts";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((close) => close()));
  vi.restoreAllMocks();
});

/** One queued delivery whose record can be removed, as expiry or a lost partition would. */
async function setup(maxAttempts: number) {
  let time = 1_700_000_000_000;
  const { app, ctx, close } = await createTestApp({ modules: [queueModule, webhooksModule], now: () => time, config: { apiToken: "admin" } });
  cleanup.push(close);
  const run = vi.fn(async () => ({ conversationId: "conversation", messageId: "message", text: "Done" }));
  ctx.services.runner = { run };
  const endpoint = await (await app.request("/api/webhooks", {
    method: "POST",
    headers: { authorization: "Bearer admin", "content-type": "application/json" },
    body: JSON.stringify({ name: "Deploy", maxAttempts, target: { type: "bot", botId: "bot", promptTemplate: "Value {{payload.id}}" } }),
  })).json() as { id: string };
  const ack = await (await app.request("/hooks/" + endpoint.id, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: '{"id":"first"}',
  })).json() as WebhookAck;
  return {
    run,
    advance: (ms: number) => {
      time += ms;
    },
    drain: () => ctx.services.queue!.drain("webhooks"),
    removeDelivery: () => ctx.docs.delete(keys.hookPartition(endpoint.id), keys.delivery(ack.deliveryId)),
    jobs: async () => (await ctx.docs.query<Job>(keys.queue("webhooks"), { prefix: "job#" })).items.map((item) => item.data),
  };
}

it("ends a job whose delivery record disappeared during its last attempt", async () => {
  const { run, advance, drain, removeDelivery, jobs } = await setup(1);
  run.mockImplementationOnce(async () => {
    await removeDelivery();
    throw Error("Unavailable");
  });
  // onFailed finds no delivery to mark failed. It must return rather than throw, or the queue cannot settle the job.
  await expect(drain()).resolves.toBe(1);
  expect((await jobs()).map((job) => job.status)).toEqual(["failed"]);
  // Past any claim a throwing handler would leave behind, nothing is offered again.
  advance(60 * 60_000);
  await expect(drain()).resolves.toBe(0);
  expect(run).toHaveBeenCalledTimes(1);
});

it("ends a queued job whose delivery record is gone once its attempts are used, without running anything", async () => {
  const { run, advance, drain, removeDelivery, jobs } = await setup(2);
  await removeDelivery();
  await expect(drain()).resolves.toBe(1);
  // backoff() applies +/-25% jitter, so advance past the upper bound of attempt 1's delay.
  advance(Math.ceil(backoff(1) * 2));
  await expect(drain()).resolves.toBe(1);
  expect((await jobs()).map((job) => [job.status, job.attempts])).toEqual([["failed", 2]]);
  advance(60 * 60_000);
  await expect(drain()).resolves.toBe(0);
  expect(run).not.toHaveBeenCalled();
});

it("ends a job whose endpoint and delivery are both gone after one attempt", async () => {
  let time = 1_700_000_000_000;
  const { ctx, close } = await createTestApp({ modules: [queueModule, webhooksModule], now: () => time });
  cleanup.push(close);
  // The webhooks worker starts on the next turn of the event loop.
  await new Promise((resolve) => setImmediate(resolve));
  const queue = ctx.services.queue!;
  const { id } = await queue.enqueue("webhooks", { endpointId: "hook_gone", deliveryId: "dlv_gone" }, { maxAttempts: 1 });
  await expect(queue.drain("webhooks")).resolves.toBe(1);
  expect(await queue.get("webhooks", id)).toMatchObject({ status: "failed" });
  // Past the claim a throwing failure handler would leave behind: nothing is offered again.
  time += 60 * 60_000;
  await expect(queue.drain("webhooks")).resolves.toBe(0);
});
