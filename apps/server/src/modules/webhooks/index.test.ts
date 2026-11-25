import { createHash, createHmac } from "node:crypto";
import {
  keys,
  type PublicWebhookEndpoint,
  type RoutineRun,
  type WebhookAck,
  type WebhookDelivery,
  type WebhookInput,
} from "@botyard/core";
import { afterEach, expect, it, vi } from "vitest";
import { createTestApp } from "../../app.ts";
import queueModule from "../queue/index.ts";
import webhooksModule from "./index.ts";

const initial = 1_700_000_000_000;
const signingKey = "test-signing-key";
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((close) => close()));
  vi.restoreAllMocks();
});

async function setup() {
  let time = initial;
  const { app, ctx, close } = await createTestApp({
    modules: [queueModule, webhooksModule],
    now: () => time,
    config: { apiToken: "admin" },
  });
  cleanup.push(close);
  function api(path = "", method = "GET", data?: unknown) {
    return app.request("/api/webhooks" + path, {
      method,
      headers: { authorization: "Bearer admin", "content-type": "application/json" },
      body: JSON.stringify(data),
    });
  }
  async function create(input: Partial<WebhookInput> = {}) {
    const res = await api("", "POST", {
      name: "Deploy",
      target: { type: "bot", botId: "bot", promptTemplate: "Value {{payload.id}}" },
      ...input,
    });
    expect(res.status).toBe(201);
    return await res.json() as PublicWebhookEndpoint & { secret: string };
  }
  function send(id: string, body = '{"id":"first"}', headers: Record<string, string> = {}) {
    return app.request("/hooks/" + id, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body,
    });
  }
  async function delivery(endpoint: string, id: string) {
    return await (await api(`/${endpoint}/deliveries/${id}`)).json() as WebhookDelivery;
  }
  const run = vi.fn(async () => ({ conversationId: "conversation", messageId: "message", text: "Done" }));
  ctx.services.runner = { run };
  return {
    ctx,
    app,
    send,
    api,
    create,
    delivery,
    run,
    advance: (ms: number) => {
      time += ms;
    },
    drain: () => ctx.services.queue!.drain("webhooks"),
  };
}

it.each(["hmac-sha256", "github", "stripe"] as const)(
  "verifies %s over raw bytes before persisting anything",
  async (scheme) => {
    const { create, ctx, send, delivery } = await setup();
    const endpoint = await create({
      signature: { scheme, ...(scheme === "hmac-sha256" && { header: "X-Private-Mac" }) },
      secret: signingKey,
    });
    const body = ' { "id": "evt", "text": "é" }\n';
    const header =
      { "hmac-sha256": "x-private-mac", github: "x-hub-signature-256", stripe: "stripe-signature" }[scheme];
    const mac = (ts: number) =>
      createHmac("sha256", signingKey).update(scheme === "stripe" ? ts + "." + body : body).digest("hex");
    function signature(ts: number) {
      return scheme === "stripe" ? `t=${ts},v1=${"0".repeat(64)},v1=${mac(ts)}` : "sha256=" + mac(ts);
    }
    for (
      const headers of [
        {},
        { [header]: "sha256=00" },
        ...(scheme === "stripe"
          ? [{ [header]: signature(initial / 1000 - 301) }, { [header]: signature(initial / 1000 + 301) }]
          : []),
      ]
    ) {
      const res = await send(endpoint.id, body, headers as Record<string, string>);
      expect(res.status).toBe(401);
      expect(await res.json()).toMatchObject({ error: { code: "invalid_signature" } });
    }
    const signed = signature(initial / 1000);
    expect((await send(endpoint.id, body.trim(), { [header]: signed })).status).toBe(401);
    expect((await ctx.docs.query(keys.hookPartition(endpoint.id))).items).toHaveLength(0);
    expect((await ctx.objects.list("webhooks/")).items).toHaveLength(0);
    const valid = await send(endpoint.id, body, {
      [header]: signed,
      cookie: "private",
      authorization: "private",
      "x-github-delivery": "event",
    });
    expect(valid.status).toBe(202);
    const ack = await valid.json() as WebhookAck;
    if (scheme === "github") expect(ack.idempotencyKey).toBe("event");
    if (scheme === "stripe") expect(ack.idempotencyKey).toBe("evt");
    const d = await delivery(endpoint.id, ack.deliveryId);
    expect(d.request.headers).toMatchObject({
      [header]: "[redacted]",
      cookie: "[redacted]",
      authorization: "[redacted]",
    });
    expect(Buffer.from(await (await ctx.objects.get(d.request.bodyKey!))!.bytes()).toString()).toBe(body);
  },
);

it("accepts unprefixed hmac in the default header and unsigned payloads with none", async () => {
  const { create, send } = await setup();
  const e = await create({ signature: { scheme: "hmac-sha256" } });
  const signed = createHmac("sha256", e.secret).update("hello").digest("hex");
  expect((await send(e.id, "hello", { "x-signature": signed })).status).toBe(202);
  expect((await send((await create()).id)).status).toBe(202);
});

it("atomically accepts one of 50 identical requests and returns the stored outcome on replay", async () => {
  const { ctx, create, send, delivery, drain, run } = await setup();
  const e = await create();
  const events: string[] = [];
  ctx.events.subscribe((event) => {
    if (event.type === "webhook.delivery") events.push(event.status);
  });
  const post = () => send(e.id, undefined, { "idempotency-key": "same" });
  const all = await Promise.all(Array.from({ length: 50 }, post));
  expect(all.filter((r) => r.status === 202)).toHaveLength(1);
  expect(all.filter((r) => r.status === 200 && r.headers.get("Idempotent-Replayed") === "true")).toHaveLength(49);
  const acks = await Promise.all(all.map((r) => r.json() as Promise<WebhookAck>));
  const id = acks[0]!.deliveryId;
  expect(new Set(acks.map((a) => a.deliveryId)).size).toBe(1);
  expect((await delivery(e.id, id)).duplicateCount).toBe(49);
  expect((await ctx.docs.query(keys.queue("webhooks"), { prefix: "job#" })).items).toHaveLength(1);
  expect(await drain()).toBe(1);
  expect(run).toHaveBeenCalledExactlyOnceWith({
    botId: "bot",
    prompt: "Value first",
    trigger: { type: "webhook", ref: id },
    title: "Deploy",
  });
  expect(await (await post()).json()).toMatchObject({
    status: "duplicate",
    deliveryId: id,
    delivery: { status: "processed", attempts: 1, processedAt: initial },
  });
  expect(events.filter((s) => s === "duplicate")).toHaveLength(50);
  expect(events.filter((s) => s !== "duplicate")).toEqual(["received", "processing", "processed"]);
});

it("extracts configured keys and falls back to a hash for missing sources", async () => {
  const { create, send } = await setup();
  const body = '{"a":{"b":[123]}}';
  const digest = createHash("sha256").update(body).digest("hex");
  const cases = [
    [{ source: "header", header: "event" }, { event: "header-id" }, "header-id"],
    [{ source: "header" }, {}, digest],
    [{ source: "json-path", jsonPath: "a.b.0" }, {}, "123"],
    [{ source: "json-path", jsonPath: "a.missing" }, {}, digest],
    [{ source: "body-hash" }, { "idempotency-key": "ignored" }, digest],
  ] as const;
  for (const [idempotency, headers, expected] of cases) {
    const e = await create({ idempotency });
    expect(await (await send(e.id, body, { ...headers } as Record<string, string>)).json()).toMatchObject({
      idempotencyKey: expected,
    });
  }
});

it("isolates keys by endpoint and permits reuse at TTL expiry", async () => {
  const { create, send, advance, ctx } = await setup();
  const e = await create({ idempotency: { ttlSeconds: 60 } });
  const f = await create();
  const a = await (await send(e.id)).json() as WebhookAck;
  expect((await send(f.id)).status).toBe(202);
  advance(59_999);
  expect((await send(e.id)).status).toBe(200);
  advance(1);
  const b = await (await send(e.id)).json() as WebhookAck;
  expect(b.status).toBe("accepted");
  expect(b.deliveryId).not.toBe(a.deliveryId);
  advance(30 * 86_400_000 - 60_000);
  expect(await ctx.docs.get(keys.hookPartition(e.id), keys.delivery(a.deliveryId))).toBeNull();
});

it.each(["object", "enqueue"])("repairs a crash during %s using the first request's full body", async (phase) => {
  const { create, ctx, send, drain, run } = await setup();
  const e = await create();
  const bytes = "é".repeat(524288);
  const headers = { "content-type": "text/plain", "idempotency-key": "key" };
  if (phase === "object") vi.spyOn(ctx.objects, "put").mockRejectedValueOnce(Error("offline"));
  else vi.spyOn(ctx.services.queue!, "enqueue").mockRejectedValueOnce(Error("offline"));
  expect((await send(e.id, bytes, headers)).status).toBe(500);
  const replay = await send(e.id, "changed", headers);
  expect(replay.status).toBe(200);
  const ack = await replay.json() as WebhookAck;
  const object = await ctx.objects.get(`webhooks/${e.id}/${ack.deliveryId}/body`);
  expect(Buffer.from(await object!.bytes()).toString() === bytes).toBe(true);
  expect((await ctx.docs.query(keys.hookPartition(e.id), { prefix: "body#" })).items).toHaveLength(0);
  expect(await drain()).toBe(1);
  expect(run).toHaveBeenCalledTimes(1);
});

it("records retries, terminal failure and manual redelivery with a fresh job", async () => {
  const { create, send, delivery, drain, api, run, advance, ctx } = await setup();
  const e = await create({ maxAttempts: 2 });
  run.mockRejectedValueOnce(Error("Try later")).mockRejectedValueOnce(Error("Still unavailable"));
  const { deliveryId: id } = await (await send(e.id)).json() as WebhookAck;
  await drain();
  expect(await delivery(e.id, id)).toMatchObject({
    status: "retrying",
    nextAttemptAt: initial + 2000,
    attempts: 1,
    error: "Try later",
  });
  expect(await drain()).toBe(0);
  advance(2000);
  await drain();
  expect(await delivery(e.id, id)).toMatchObject({ status: "failed", attempts: 2, result: { ok: false } });
  const retry = await api(`/${e.id}/deliveries/${id}/retry`, "POST");
  expect(retry.status).toBe(200);
  await drain();
  expect(await delivery(e.id, id)).toMatchObject({ status: "processed", attempts: 3, result: { ok: true } });
  expect((await ctx.docs.query(keys.queue("webhooks"), { prefix: "job#" })).items).toHaveLength(2);
  expect((await api(`/${e.id}/deliveries/${id}/retry`, "POST")).status).toBe(409);
});

it.each(["bot", "routine"] as const)(
  "recovers a lost %s result write without a second target execution",
  async (target) => {
    const { create, send, ctx, drain, advance, delivery, run } = await setup();
    const e = await create({
      maxAttempts: 2,
      ...(target === "routine" && { target: { type: "routine", routineId: "r" } }),
    });
    const { deliveryId: id } = await (await send(e.id)).json() as WebhookAck;
    const completed: RoutineRun = {
      id: "run",
      routineId: "r",
      botId: "b",
      status: "succeeded",
      queuedAt: initial,
      trigger: "webhook",
      dedupeKey: "dlv:" + id,
    };
    const routineRuns = new Set<string>();
    ctx.services.routines = {
      trigger: vi.fn(async (_id, request) => {
        expect(request).toEqual({ trigger: "webhook", dedupeKey: "dlv:" + id, payload: { id: "first" } });
        const created = !routineRuns.has(request.dedupeKey);
        routineRuns.add(request.dedupeKey);
        return { run: completed, created };
      }),
      waitFor: vi.fn(async () => completed),
    };
    const put = ctx.docs.put.bind(ctx.docs);
    const fault = vi.spyOn(ctx.docs, "put").mockImplementation(async (pk, sk, data, options) => {
      if ((data as WebhookDelivery).status === "processed") throw Error("Lost result write");
      return put(pk, sk, data, options);
    });
    await drain();
    fault.mockRestore();
    advance(2000);
    await drain();
    if (target === "bot") {
      expect(run).toHaveBeenCalledTimes(1);
      expect(await delivery(e.id, id)).toMatchObject({
        status: "failed",
        error: "The previous bot run has an unknown outcome.",
      });
    } else {
      expect(routineRuns.size).toBe(1);
      expect(ctx.services.routines.waitFor).toHaveBeenCalledTimes(2);
      expect(await delivery(e.id, id)).toMatchObject({ status: "processed", result: { runId: "run" } });
    }
  },
);

it("supports management routes, validation, rotation, disable and deletion", async () => {
  const { create, app, api, send, ctx } = await setup();
  const e = await create({ secret: signingKey, maxAttempts: 2, enabled: false, signature: { scheme: "hmac-sha256" } });
  expect(e.secret).toBe(signingKey);
  expect((await app.request("/api/webhooks")).status).toBe(401);
  const encrypted = await ctx.docs.get(keys.workspace, keys.hook(e.id));
  expect(JSON.stringify(encrypted)).not.toContain(signingKey);
  expect((await send(e.id)).status).toBe(404);
  for (const response of [await api(), await api("/" + e.id), await api("/" + e.id, "PATCH", { name: "New" })]) {
    const text = await response.text();
    expect(text).not.toContain(signingKey);
    expect(text).not.toContain("secretEnc");
    expect(text).toContain('"enabled":false');
    expect(text).toContain('"maxAttempts":2');
  }
  const rotated = await (await api("/" + e.id + "/rotate-secret", "POST")).json() as { secret: string };
  expect(rotated.secret).toHaveLength(64);
  await api("/" + e.id, "PATCH", { enabled: true });
  expect(
    (await send(e.id, "body", { "x-signature": createHmac("sha256", signingKey).update("body").digest("hex") })).status,
  ).toBe(401);
  const ids = [];
  for (const body of ["one", "two"]) {
    const ack =
      await (await send(e.id, body, { "x-signature": createHmac("sha256", rotated.secret).update(body).digest("hex") }))
        .json() as WebhookAck;
    ids.push(ack.deliveryId);
  }
  const first = await (await api("/" + e.id + "/deliveries?limit=1")).json() as {
    items: WebhookDelivery[];
    cursor: string;
  };
  expect(first.items.map((d) => d.id)).toEqual([ids[1]]);
  expect(await (await api("/" + e.id + "/deliveries?limit=1&cursor=" + first.cursor)).json()).toMatchObject({
    items: [{ id: ids[0] }],
  });
  expect(await (await api("/" + e.id + "/deliveries/missing")).json()).toMatchObject({ error: { code: "not_found" } });
  expect((await api("", "POST", {})).status).toBe(400);
  expect((await api("/" + e.id, "PATCH", { secret: "short" })).status).toBe(400);
  expect(await (await api("/" + e.id, "DELETE")).json()).toEqual({ ok: true });
  expect((await send(e.id)).status).toBe(404);
  expect((await api("/" + e.id)).status).toBe(404);
  expect((await send("missing")).status).toBe(404);
});

it("enforces the byte limit while streaming before storing a delivery", async () => {
  const { create, send, ctx } = await setup();
  const e = await create();
  const res = await send(e.id, "é".repeat(524289));
  expect(res.status).toBe(413);
  expect(await res.json()).toMatchObject({ error: { code: "body_too_large" } });
  expect((await ctx.docs.query(keys.hookPartition(e.id))).items).toHaveLength(0);
});

it("fences a request that already read the endpoint when deletion commits", async () => {
  const { ctx, create, send, api } = await setup();
  const e = await create();
  const transact = ctx.docs.transact.bind(ctx.docs);
  let resume!: () => void, notify!: () => void;
  const pause = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const ready = new Promise<void>((resolve) => {
    notify = resolve;
  });
  vi.spyOn(ctx.docs, "transact").mockImplementationOnce(async (pk, ops) => {
    notify();
    await pause;
    await transact(pk, ops);
  });
  const pending = send(e.id);
  await ready;
  expect((await api("/" + e.id, "DELETE")).status).toBe(200);
  resume();
  expect((await pending).status).toBe(404);
  expect((await ctx.docs.query(keys.hookPartition(e.id), { prefix: "dlv#" })).items).toHaveLength(0);
});

it("repairs a maximum-size upload interrupted between its two staging transactions", async () => {
  const { create, send, ctx, drain, run } = await setup();
  const e = await create();
  const bytes = "x".repeat(1024 * 1024);
  const headers = { "content-type": "text/plain", "idempotency-key": "interrupted" };
  const write = ctx.docs.transact.bind(ctx.docs);
  const failure = vi.spyOn(ctx.docs, "transact").mockImplementation(async (pk, ops) => {
    if (ops.every((op) => op.type === "put" && op.sk.startsWith("body#"))) throw Error("Stopped before staging suffix");
    return write(pk, ops);
  });
  expect((await send(e.id, bytes, headers)).status).toBe(500);
  failure.mockRestore();
  const changed = await send(e.id, "different", headers);
  expect(changed.status).toBe(200);
  expect(await changed.json()).toMatchObject({ delivery: { status: "received" } });
  expect(await drain()).toBe(0);
  const restored = await send(e.id, bytes, headers);
  expect(restored.status).toBe(200);
  expect(await drain()).toBe(1);
  expect(run).toHaveBeenCalledTimes(1);
});

it("runs the routine again when a failed routine delivery is retried by hand", async () => {
  const { create, send, ctx, drain, api, delivery } = await setup();
  const e = await create({ maxAttempts: 1, target: { type: "routine", routineId: "r" } });
  const { deliveryId: id } = await (await send(e.id)).json() as WebhookAck;
  // A faithful fake: the same dedupe key returns the first run.
  const runs = new Map<string, RoutineRun>();
  let outcome: RoutineRun["status"] = "failed";
  ctx.services.routines = {
    trigger: vi.fn(async (_routineId, request) => {
      let run = runs.get(request.dedupeKey);
      const created = !run;
      run ??= {
        id: "run" + runs.size, routineId: "r", botId: "b", status: outcome, queuedAt: initial,
        trigger: "webhook", dedupeKey: request.dedupeKey,
      };
      runs.set(request.dedupeKey, run);
      return { run, created };
    }),
    waitFor: vi.fn(async (_routineId, runId) => [...runs.values()].find((run) => run.id === runId)!),
  };
  await drain();
  expect(await delivery(e.id, id)).toMatchObject({ status: "failed" });
  outcome = "succeeded";
  expect((await api(`/${e.id}/deliveries/${id}/retry`, "POST")).status).toBe(200);
  await drain();
  expect(runs.size).toBe(2);
  expect(await delivery(e.id, id)).toMatchObject({ status: "processed", result: { ok: true, runId: "run1" } });
});

it("deletes a raw body once its delivery is processed, and every body when the endpoint is deleted", async () => {
  const { create, send, ctx, drain, api, run } = await setup();
  const e = await create();
  const first = await (await send(e.id, '{"id":"a"}')).json() as WebhookAck;
  const bodyKey = (id: string) => `webhooks/${e.id}/${id}/body`;
  expect(await ctx.objects.head(bodyKey(first.deliveryId))).not.toBeNull();
  await drain();
  expect(run).toHaveBeenCalledTimes(1);
  expect(await ctx.objects.head(bodyKey(first.deliveryId))).toBeNull();

  const pending = await (await send(e.id, '{"id":"b"}')).json() as WebhookAck;
  expect(await ctx.objects.head(bodyKey(pending.deliveryId))).not.toBeNull();
  expect((await api("/" + e.id, "DELETE")).status).toBe(200);
  expect((await ctx.objects.list(`webhooks/${e.id}/`)).items).toEqual([]);
  // A queued job of a deleted endpoint does not run its target.
  await drain();
  expect(run).toHaveBeenCalledTimes(1);
});

it("sweeps bodies whose delivery expired or finished without cleanup", async () => {
  const { create, send, ctx, advance } = await setup();
  const { sweepBodies } = await import("./deliveries.ts");
  const e = await create();
  const ack = await (await send(e.id, '{"id":"a"}')).json() as WebhookAck;
  const orphan = `webhooks/${e.id}/dlv_orphan/body`;
  await ctx.objects.put(orphan, new Uint8Array([1]));
  await sweepBodies(ctx);
  expect(await ctx.objects.head(orphan)).toBeNull();
  expect(await ctx.objects.head(`webhooks/${e.id}/${ack.deliveryId}/body`)).not.toBeNull();
  advance(31 * 86_400_000);
  await sweepBodies(ctx);
  expect(await ctx.objects.head(`webhooks/${e.id}/${ack.deliveryId}/body`)).toBeNull();
});

it("enqueues an acknowledged delivery whose job was lost, once, after the grace period", async () => {
  const { sweepPending } = await import("./deliveries.ts");
  const { create, ctx, send, delivery, drain, run, advance } = await setup();
  const endpoint = await create();
  const queue = ctx.services.queue!;
  // The claim commits, then the process "crashes" before the job is enqueued.
  vi.spyOn(queue, "enqueue").mockRejectedValueOnce(new Error("crashed"));
  expect((await send(endpoint.id)).status).toBe(500);
  const [lost] = (await ctx.docs.query<WebhookDelivery>(keys.hookPartition(endpoint.id), { prefix: "dlv#" })).items;
  expect(lost!.data.status).toBe("received");
  expect(await queue.get("webhooks", lost!.data.id)).toBeNull();

  expect(await sweepPending(ctx, { graceMs: 60_000 })).toBe(0);
  advance(60_001);
  const [first, second] = await Promise.all([sweepPending(ctx, { graceMs: 60_000 }), sweepPending(ctx, { graceMs: 60_000 })]);
  expect(first + second).toBeGreaterThanOrEqual(1);
  expect(await queue.get("webhooks", lost!.data.id)).toMatchObject({ id: lost!.data.id });
  expect((await ctx.docs.query(keys.hookPartition(endpoint.id), { prefix: "pending#" })).items).toEqual([]);
  await drain();
  expect(run).toHaveBeenCalledTimes(1);
  expect(await delivery(endpoint.id, lost!.data.id)).toMatchObject({ status: "processed" });
  expect(await sweepPending(ctx, { graceMs: 0 })).toBe(0);
});

it("leaves no pending marker once a delivery is enqueued normally", async () => {
  const { create, ctx, send } = await setup();
  const endpoint = await create();
  expect((await send(endpoint.id)).status).toBe(202);
  expect((await ctx.docs.query(keys.hookPartition(endpoint.id), { prefix: "pending#" })).items).toEqual([]);
});
