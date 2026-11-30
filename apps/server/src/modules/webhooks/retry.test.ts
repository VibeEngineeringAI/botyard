import { keys, MemoryDocumentStore, MemoryObjectStore, type WebhookAck, type WebhookDelivery } from "@botyard/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestApp } from "../../app.ts";
import queueModule from "../queue/index.ts";
import { sweepPending } from "./deliveries.ts";
import webhooksModule from "./index.ts";
import { decide, failureTag, parseIfMatch, recordRetry, RETRIED_FROM_LIMIT } from "./retry.ts";

const initial = 1_700_000_000_000;
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((close) => close()));
  vi.restoreAllMocks();
});

/** One or more server processes sharing one store, as in a multi-process deployment. */
async function setup(processes = 1) {
  let time = initial;
  const docs = new MemoryDocumentStore({ now: () => time });
  const objects = new MemoryObjectStore({ now: () => time });
  const run = vi.fn(async () => ({ conversationId: "conversation", messageId: "message", text: "Done" }));
  const apps = [];
  for (let i = 0; i < processes; i++) {
    const { app, ctx, close } = await createTestApp({
      modules: [queueModule, webhooksModule],
      now: () => time,
      docs,
      objects,
      config: { apiToken: "admin" },
    });
    cleanup.push(close);
    ctx.services.runner = { run };
    apps.push({ app, ctx });
  }
  const { app, ctx } = apps[0]!;
  const api = (path: string, method = "GET", headers: Record<string, string> = {}, via = app) =>
    via.request("/api/webhooks" + path, { method, headers: { authorization: "Bearer admin", ...headers } });
  const res = await app.request("/api/webhooks", {
    method: "POST",
    headers: { authorization: "Bearer admin", "content-type": "application/json" },
    body: JSON.stringify({ name: "Deploy", maxAttempts: 1, target: { type: "bot", botId: "bot", promptTemplate: "Value {{payload.id}}" } }),
  });
  const endpoint = await res.json() as { id: string };
  const ack = await (await app.request("/hooks/" + endpoint.id, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: '{"id":"first"}',
  })).json() as WebhookAck;
  const path = `/${endpoint.id}/deliveries/${ack.deliveryId}`;
  return {
    apps,
    ctx,
    run,
    advance: (ms: number) => {
      time += ms;
    },
    drain: () => ctx.services.queue!.drain("webhooks"),
    delivery: async () => await (await api(path)).json() as WebhookDelivery,
    retry: (tag?: string, via = app) => api(path + "/retry", "POST", tag === undefined ? {} : { "if-match": tag }, via),
    retryRoute: "/api/webhooks" + path + "/retry",
    marker: () => ctx.docs.get<{ jobId?: string }>(keys.hookPartition(endpoint.id), keys.deliveryPending(ack.deliveryId)),
    jobs: async () => (await ctx.docs.query(keys.queue("webhooks"), { prefix: "job#" })).items.length,
  };
}

/** A delivery that failed its one attempt. */
async function failed(processes = 1) {
  const s = await setup(processes);
  s.run.mockRejectedValueOnce(Error("Unavailable"));
  await s.drain();
  const d = await s.delivery();
  expect(d).toMatchObject({ status: "failed", attempts: 1 });
  return { ...s, seen: failureTag(d) };
}

describe("retry preconditions", () => {
  it("reads If-Match lists, ignores weak tags, refuses malformed values and treats * as no precondition", () => {
    expect(parseIfMatch(undefined)).toBeNull();
    expect(parseIfMatch(" * ")).toBeNull();
    expect(parseIfMatch(`"1-5", W/"2-6" ,"3-7"`)).toEqual([`"1-5"`, `"3-7"`]);
    for (const bad of ["garbage", `w/"1-5"`, `garbage"1-5"trailing`, `"1-5" "2-6"`, `"1"5"`, ""]) expect(parseIfMatch(bad)).toEqual([]);
  });

  it("counts a tag as retried only when this delivery recorded a retry from it", () => {
    const at = { status: "failed" as const, attempts: 2, processedAt: 50 };
    expect(decide(at, [`"2-50"`])).toBe("retry");
    expect(decide({ ...at, retriedFrom: [`"1-10"`] }, [`"1-10"`])).toBe("already-retried");
    expect(decide({ status: "received", attempts: 2, retriedFrom: [`"2-50"`] }, [`"2-50"`])).toBe("already-retried");
    expect(decide({ status: "processed", attempts: 3, retriedFrom: [`"2-50"`] }, [`"2-50"`])).toBe("already-retried");
    // Tags no failure of this delivery ever had.
    expect(decide(at, [`"1-10"`])).toBe("stale");
    expect(decide({ status: "processed", attempts: 1 }, [`"1-999"`])).toBe("stale");
    expect(decide(at, [`"2-49"`])).toBe("stale");
    expect(decide(at, [])).toBe("stale");
    expect(decide(at, null)).toBe("retry");
    expect(decide({ status: "processed", attempts: 3 }, null)).toBe("stale");
  });

  it("keeps a bounded history of retried-from tags", () => {
    let d = { status: "failed" as const, attempts: 1, processedAt: 1, retriedFrom: undefined as string[] | undefined };
    for (let i = 0; i < RETRIED_FROM_LIMIT + 5; i++) d = { ...d, retriedFrom: recordRetry(d), attempts: d.attempts + 1 };
    expect(d.retriedFrom).toHaveLength(RETRIED_FROM_LIMIT);
    expect(d.retriedFrom!.at(-1)).toBe(`"${RETRIED_FROM_LIMIT + 5}-1"`);
  });
});

describe("manual retry with If-Match", () => {
  it("answers a replay of a lost retry whose run already failed again without starting another run", async () => {
    const { retry, drain, delivery, run, jobs, seen } = await failed();
    run.mockRejectedValueOnce(Error("Still unavailable"));
    const first = await retry(seen);
    expect(first.status).toBe(200);
    expect(first.headers.get("idempotent-replayed")).toBeNull();
    // The response is lost; the retried run fails at once.
    expect(await drain()).toBe(1);
    const again = await delivery();
    expect(again).toMatchObject({ status: "failed", attempts: 2, error: "Still unavailable" });

    const replay = await retry(seen);
    expect(replay.status).toBe(200);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect(await replay.json()).toMatchObject({ status: "failed", attempts: 2 });
    expect(await drain()).toBe(0);
    expect(run).toHaveBeenCalledTimes(2);
    expect(await jobs()).toBe(2);

    // A retry of the failure the person now sees is a new, deliberate one.
    const deliberate = await retry(failureTag(again));
    expect(deliberate.status).toBe(200);
    expect(deliberate.headers.get("idempotent-replayed")).toBeNull();
    expect(await drain()).toBe(1);
    expect(run).toHaveBeenCalledTimes(3);
    expect(await delivery()).toMatchObject({ status: "processed", attempts: 3 });
    expect(await jobs()).toBe(3);
  });

  it("answers a replay after the retried run succeeded quickly", async () => {
    const { retry, drain, delivery, run, jobs, seen } = await failed();
    expect((await retry(seen)).status).toBe(200);
    await drain();
    const replay = await retry(seen);
    expect(replay.status).toBe(200);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect(await replay.json()).toMatchObject({ status: "processed", attempts: 2 });
    expect(await drain()).toBe(0);
    expect(run).toHaveBeenCalledTimes(2);
    expect(await jobs()).toBe(2);
    expect((await delivery()).status).toBe("processed");
  });

  it("finishes the enqueue when the first call stopped after committing the retry", async () => {
    const { retry, drain, ctx, run, jobs, seen } = await failed();
    const enqueue = vi.spyOn(ctx.services.queue!, "enqueue").mockRejectedValueOnce(Error("Connection reset"));
    expect((await retry(seen)).status).toBe(500);
    enqueue.mockRestore();
    expect(await jobs()).toBe(1);
    const replay = await retry(seen);
    expect(replay.status).toBe(200);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect(await replay.json()).toMatchObject({ status: "received" });
    expect(await jobs()).toBe(2);
    expect(await drain()).toBe(1);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("starts one run for concurrent retries of the same failure from clients on several processes", async () => {
    const { apps, retry, drain, delivery, run, jobs, seen } = await failed(3);
    const answers = await Promise.all(Array.from({ length: 12 }, (_, i) => retry(seen, apps[i % apps.length]!.app)));
    expect(answers.map((r) => r.status)).toEqual(Array(12).fill(200));
    expect(answers.filter((r) => r.headers.get("idempotent-replayed") === null)).toHaveLength(1);
    expect(await jobs()).toBe(2);
    // A live worker on one of the 3 processes may already have claimed and finished the job while contending retries backed off.
    expect(await drain()).toBeLessThanOrEqual(1);
    expect(run).toHaveBeenCalledTimes(2);
    expect((await delivery()).status).toBe("processed");
  });

  it("does not let a second client's retry of a failure re-run it after the first client's run failed fast", async () => {
    const { apps, retry, drain, delivery, run, jobs, seen } = await failed(2);
    run.mockRejectedValueOnce(Error("Still unavailable"));
    expect((await retry(seen, apps[0]!.app)).status).toBe(200);
    await drain();
    const late = await retry(seen, apps[1]!.app);
    expect(late.status).toBe(200);
    expect(late.headers.get("idempotent-replayed")).toBe("true");
    expect(await drain()).toBe(0);
    expect(run).toHaveBeenCalledTimes(2);
    expect(await jobs()).toBe(2);
    expect(await delivery()).toMatchObject({ status: "failed", attempts: 2 });
  });

  it("refuses a tag that names no failure of this delivery, and keeps history intact", async () => {
    const { retry, drain, delivery, run, jobs, seen } = await failed();
    for (const tag of [`"7-1"`, `W/${seen}`, "nonsense"]) {
      const res = await retry(tag);
      expect(res.status).toBe(412);
      expect(await res.json()).toMatchObject({ error: { code: "precondition_failed" } });
    }
    expect(await drain()).toBe(0);
    expect(run).toHaveBeenCalledTimes(1);
    expect(await jobs()).toBe(1);
    expect(await delivery()).toMatchObject({ status: "failed", attempts: 1, error: "Unavailable" });
  });

  it("lets a cross-origin app send If-Match, so its repeated retry is answered without another run", async () => {
    const { apps, retry, retryRoute: route, drain, run, jobs, seen } = await failed();
    for (const app of ["app://botyard", "capacitor://localhost"]) {
      const preflight = await apps[0]!.app.request(route, {
        method: "OPTIONS",
        headers: { origin: app, "access-control-request-method": "POST", "access-control-request-headers": "authorization, content-type, if-match" },
      });
      expect(preflight.headers.get("access-control-allow-origin")).toBe(app);
      const allowed = (preflight.headers.get("access-control-allow-headers") ?? "").split(",").map((h) => h.trim().toLowerCase());
      expect(allowed).toEqual(expect.arrayContaining(["authorization", "content-type", "if-match"]));
    }
    const origin = "capacitor://localhost";
    expect((await retry(seen)).status).toBe(200);

    // The first retry above was the app's; its answer was lost and the app repeats it.
    const replay = await apps[0]!.app.request(route, {
      method: "POST",
      headers: { origin, authorization: "Bearer admin", "if-match": seen },
    });
    expect(replay.status).toBe(200);
    expect(replay.headers.get("access-control-allow-origin")).toBe(origin);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect(await jobs()).toBe(2);
    expect(await drain()).toBe(1);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("keeps the original behaviour without If-Match or with If-Match: *", async () => {
    const { retry, drain, delivery, run, jobs } = await failed();
    expect((await retry()).status).toBe(200);
    expect((await retry()).status).toBe(200);
    expect(await jobs()).toBe(2);
    await drain();
    expect(await delivery()).toMatchObject({ status: "processed", attempts: 2 });
    expect((await retry()).status).toBe(409);
    expect((await retry("*")).status).toBe(409);
    expect(run).toHaveBeenCalledTimes(2);
  });
  it("refuses a tag for a delivery that never failed, and a header-less retry's tag counts as retried", async () => {
    const s = await setup();
    await s.drain();
    expect(await s.delivery()).toMatchObject({ status: "processed", attempts: 1 });
    expect((await s.retry(`"1-999999"`)).status).toBe(412);

    const { retry, drain, run, seen } = await failed();
    expect((await retry()).status).toBe(200);
    const tagged = await retry(seen);
    expect(tagged.status).toBe(200);
    expect(tagged.headers.get("idempotent-replayed")).toBe("true");
    expect(await drain()).toBe(1);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("does not let a slow repeat of an older retry erase the pending marker of a newer one", async () => {
    const { apps, retry, drain, delivery, ctx, run, jobs, seen } = await failed(2);
    run.mockRejectedValueOnce(Error("Still unavailable"));
    expect((await retry(seen)).status).toBe(200);
    // A repeat of that retry stops just before it enqueues, while the retried run fails fast.
    const queue = apps[1]!.ctx.services.queue!;
    const get = queue.get.bind(queue);
    let resume!: () => void;
    const paused = new Promise<void>((resolve) => (resume = resolve));
    let reached!: () => void;
    const atEnqueue = new Promise<void>((resolve) => (reached = resolve));
    vi.spyOn(queue, "get").mockImplementationOnce(async (...args) => {
      reached();
      await paused;
      return get(...args);
    });
    const slow = retry(seen, apps[1]!.app);
    await atEnqueue;
    await drain();
    const failedAgain = await delivery();
    expect(failedAgain).toMatchObject({ status: "failed", attempts: 2 });
    // A new retry commits, then its process stops before it enqueues.
    const enqueue = vi.spyOn(ctx.services.queue!, "enqueue").mockRejectedValueOnce(Error("Process stopped"));
    expect((await retry(failureTag(failedAgain))).status).toBe(500);
    enqueue.mockRestore();
    resume();
    expect((await slow).status).toBe(200);
    const marker = await ctx.docs.get(keys.hookPartition(failedAgain.endpointId), keys.deliveryPending(failedAgain.id));
    expect(marker).not.toBeNull();
    expect(await sweepPending(ctx, { graceMs: 0 })).toBe(1);
    expect(await jobs()).toBe(3);
    expect(await drain()).toBe(1);
    expect(run).toHaveBeenCalledTimes(3);
  });
});

describe("the pending marker of a manual retry", () => {
  it("is not written for a retry that is refused", async () => {
    const { retry, marker, jobs } = await setup();
    // Just received and queued by ingest, which removed its own marker.
    expect(await marker()).toBeNull();
    expect((await retry(`"1-999"`)).status).toBe(412);
    expect((await retry()).status).toBe(409);
    expect(await marker()).toBeNull();
    expect(await jobs()).toBe(1);
  });

  it("names the accepted retry's job, so the sweep recovers a stop before the enqueue", async () => {
    const { retry, ctx, drain, run, jobs, marker, seen, delivery } = await failed();
    const { id } = await delivery();
    vi.spyOn(ctx.services.queue!, "enqueue").mockRejectedValueOnce(Error("Process stopped"));
    expect((await retry(seen)).status).toBe(500);
    expect((await marker())?.data.jobId).toBe(id + ".1");
    expect(await sweepPending(ctx, { graceMs: 0 })).toBe(1);
    expect(await marker()).toBeNull();
    expect(await jobs()).toBe(2);
    expect(await drain()).toBe(1);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("is not replaced by a request that read the delivery before a newer retry committed", async () => {
    const { apps, retry, drain, delivery, ctx, run, jobs, marker, seen } = await failed(2);
    const { id, endpointId } = await delivery();
    run.mockRejectedValueOnce(Error("Still unavailable"));
    // The second process reads the failed delivery, then stalls before acting on what it read.
    const docs = apps[1]!.ctx.docs;
    const get = docs.get.bind(docs);
    let resume!: () => void;
    const paused = new Promise<void>((resolve) => (resume = resolve));
    let reached!: () => void;
    const read = new Promise<void>((resolve) => (reached = resolve));
    let stalled = false;
    vi.spyOn(docs, "get").mockImplementation(async (pk, sk) => {
      const doc = await get(pk, sk);
      if (!stalled && pk === keys.hookPartition(endpointId) && sk === keys.delivery(id)) {
        stalled = true;
        reached();
        await paused;
      }
      return doc as never;
    });
    const slow = retry(seen, apps[1]!.app);
    await read;
    // Meanwhile the first process retries that failure, the run fails again, and a retry of the new
    // failure commits but stops before its enqueue.
    expect((await retry(seen)).status).toBe(200);
    await drain();
    const failedAgain = await delivery();
    expect(failedAgain).toMatchObject({ status: "failed", attempts: 2 });
    vi.spyOn(ctx.services.queue!, "enqueue").mockRejectedValueOnce(Error("Process stopped"));
    expect((await retry(failureTag(failedAgain))).status).toBe(500);
    expect((await marker())?.data.jobId).toBe(id + ".2");
    resume();
    const late = await slow;
    expect(late.status).toBe(200);
    expect(late.headers.get("idempotent-replayed")).toBe("true");
    // The late request finished the newer retry's enqueue, and that retry's marker went with it.
    expect(await marker()).toBeNull();
    expect(await jobs()).toBe(3);
    expect(await drain()).toBe(1);
    expect(run).toHaveBeenCalledTimes(3);
  });
});
