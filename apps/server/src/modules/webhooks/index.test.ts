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
import { MemoryDocumentStore, type DocumentStore } from "@botyard/core";
import { createTestApp } from "../../app.ts";
import queueModule from "../queue/index.ts";
import { SERVICE_VIEWER } from "../../lib/auth.ts";
import { findDirect, findOrCreateDirect, recentMessages, tryLock } from "../chat/store.ts";
import { sweepPending } from "./deliveries.ts";
import webhooksModule from "./index.ts";

const initial = 1_700_000_000_000;
/** What an endpoint's partition holds, leaving out the rate-limit counters every request writes. */
async function stored(ctx: { docs: DocumentStore }, endpointId: string) {
  return (await ctx.docs.query(keys.hookPartition(endpointId))).items.filter((item) => !item.sk.startsWith("rate#"));
}
const signingKey = "test-signing-key";
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((close) => close()));
  vi.restoreAllMocks();
});

async function setup(env: Record<string, string> = {}, docs?: MemoryDocumentStore) {
  let time = initial;
  const { app, ctx, close } = await createTestApp({
    modules: [queueModule, webhooksModule],
    now: () => time,
    ...(docs ? { docs } : {}),
    config: { apiToken: "admin", env },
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
  /** An endpoint with an HMAC signature, so caller-chosen idempotency keys count. */
  const signed = (input: Partial<WebhookInput> = {}) => create({ signature: { scheme: "hmac-sha256" }, secret: signingKey, ...input });
  function sendSigned(id: string, body = '{"id":"first"}', headers: Record<string, string> = {}) {
    return send(id, body, { "x-signature": createHmac("sha256", signingKey).update(body).digest("hex"), ...headers });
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
    signed,
    sendSigned,
    delivery,
    run,
    advance: (ms: number) => {
      time += ms;
    },
    drain: () => ctx.services.queue!.drain("webhooks"),
  };
}

it("posts a completed bot result once after a busy direct chat becomes available", async () => {
  const { create, ctx, send, run, drain, delivery, advance } = await setup();
  const hook = await create();
  const { conversation } = await findOrCreateDirect(ctx, SERVICE_VIEWER, "bot");
  const lock = await tryLock(ctx, conversation.id, 60_000, "interactive-test");
  expect(lock).toBeTruthy();
  const ack = await (await send(hook.id)).json() as WebhookAck;
  await drain();
  expect((await delivery(hook.id, ack.deliveryId)).status).toBe("processed");
  expect(await recentMessages(ctx, conversation.id)).toHaveLength(0);
  await lock!.release();
  advance(61_000);
  await Promise.all([sweepPending(ctx), sweepPending(ctx)]);
  await send(hook.id);
  await drain();
  const messages = await recentMessages(ctx, conversation.id);
  expect(messages).toHaveLength(1);
  expect(messages[0]).toMatchObject({ author: { type: "bot", botId: "bot" }, parts: [
    { type: "text", text: "Deploy\n\nDone\n\n[Open webhook run](/chats/conversation)" },
    { type: "data-webhook-run", data: { conversationId: "conversation", messageId: "message" } },
  ] });
  expect(run).toHaveBeenCalledTimes(1);
});

it("preserves an explicit chat opt-out across unrelated endpoint edits", async () => {
  const { create, ctx, api, send, drain, run } = await setup();
  const hook = await create();
  expect(await (await api("/" + hook.id, "PATCH", { postToChat: false })).json()).toMatchObject({ postToChat: false });
  expect(await (await api("/" + hook.id, "PATCH", { name: "Renamed" })).json()).toMatchObject({ postToChat: false });
  await send(hook.id);
  await drain();
  expect(run).toHaveBeenCalledTimes(1);
  expect(await findDirect(ctx, SERVICE_VIEWER, "bot")).toBeNull();
});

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
    expect(await stored(ctx, endpoint.id)).toHaveLength(0);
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
  expect(run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    botId: "bot",
    prompt: "Value first",
    trigger: { type: "webhook", ref: id },
    title: "Deploy",
    ownerId: "service",
    signal: expect.any(AbortSignal),
  }));
  expect(await (await post()).json()).toMatchObject({
    status: "duplicate",
    deliveryId: id,
    delivery: { status: "processed", attempts: 1, processedAt: initial },
  });
  expect(events.filter((s) => s === "duplicate")).toHaveLength(50);
  expect(events.filter((s) => s !== "duplicate")).toEqual(["received", "processing", "processed"]);
});

it("extracts configured keys and falls back to a hash for missing sources", async () => {
  const { signed: create, sendSigned: send } = await setup();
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
  const { signed: create, ctx, sendSigned: send, drain, run } = await setup();
  const e = await create();
  const bytes = "é".repeat(524288);
  const headers = { "content-type": "text/plain", "idempotency-key": "key" };
  if (phase === "object") vi.spyOn(ctx.objects, "put").mockRejectedValueOnce(Error("offline"));
  else vi.spyOn(ctx.services.queue!, "enqueue").mockRejectedValueOnce(Error("offline"));
  expect((await send(e.id, bytes, headers)).status).toBe(500);
  // Another body under the same key is refused; only the sender's own replay repairs it.
  expect((await send(e.id, "changed", headers)).status).toBe(409);
  const replay = await send(e.id, bytes, headers);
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
  const retrying = await delivery(e.id, id);
  expect(retrying).toMatchObject({
    status: "retrying",
    attempts: 1,
    error: "Try later",
  });
  expect(retrying.nextAttemptAt).toBeGreaterThanOrEqual(initial + 1500);
  expect(retrying.nextAttemptAt).toBeLessThanOrEqual(initial + 2500);
  expect(await drain()).toBe(0);
  advance(3000);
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
        expect(request).toMatchObject({ trigger: "webhook", dedupeKey: "dlv:" + id, payload: { id: "first" } });
        const created = !routineRuns.has(request.dedupeKey);
        routineRuns.add(request.dedupeKey);
        return { run: completed, created };
      }),
      waitFor: vi.fn(async () => completed),
    };
    const put = ctx.docs.put.bind(ctx.docs);
    const transact = ctx.docs.transact.bind(ctx.docs);
    const fault = vi.spyOn(ctx.docs, "put").mockImplementation(async (pk, sk, data, options) => {
      if ((data as WebhookDelivery).status === "processed") throw Error("Lost result write");
      return put(pk, sk, data, options);
    });
    // Finishing a delivery also moves the endpoint's backlog, in one transaction.
    const faultTx = vi.spyOn(ctx.docs, "transact").mockImplementation(async (pk, ops) => {
      if (ops.some((op) => op.type === "put" && (op.data as WebhookDelivery).status === "processed")) throw Error("Lost result write");
      return transact(pk, ops);
    });
    await drain();
    fault.mockRestore();
    faultTx.mockRestore();
    advance(3000);
    await drain();
    if (target === "bot") {
      expect(run).toHaveBeenCalledTimes(1);
      expect(await delivery(e.id, id)).toMatchObject({
        status: "failed",
        error: "The previous bot run has an unknown outcome.",
      });
    } else {
      expect(routineRuns.size).toBe(1);
      expect(ctx.services.routines.trigger).toHaveBeenCalledTimes(2);
      expect(ctx.services.routines.waitFor).not.toHaveBeenCalled();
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
  expect(await stored(ctx, e.id)).toHaveLength(0);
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
  const { signed: create, sendSigned: send, ctx, drain, run } = await setup();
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
  expect(changed.status).toBe(409);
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

it("rate limits each client address and each endpoint, across processes, with Retry-After", async () => {
  const docs = new MemoryDocumentStore({ now: () => initial });
  const env = { BOTYARD_TRUST_PROXY: "1", BOTYARD_WEBHOOK_RATE_PER_ADDRESS_PER_MINUTE: "3", BOTYARD_WEBHOOK_RATE_PER_MINUTE: "5" };
  const one = await setup(env, docs);
  const two = await setup(env, docs);
  const e = await one.create();
  const from = (address: string, n: number) => ({ "x-forwarded-for": address, "x-n": String(n) });
  // Three from one address, spread over two server processes, then refused.
  for (const [i, server] of [one, two, one].entries()) {
    expect((await server.send(e.id, `{"id":"a${i}"}`, from("203.0.113.1", i))).status).toBe(202);
  }
  const limited = await two.send(e.id, '{"id":"a3"}', from("203.0.113.1", 3));
  expect(limited.status).toBe(429);
  // The minute windows are aligned to the clock: 40 s are left of this one.
  expect(limited.headers.get("retry-after")).toBe("40");
  expect(await limited.json()).toMatchObject({ error: { code: "rate_limited" } });
  // Other addresses still get in until the endpoint's own limit is reached: 5 accepted requests.
  // The request refused above was stopped at its address limit and did not count against the endpoint.
  expect((await one.send(e.id, '{"id":"b0"}', from("203.0.113.2", 0))).status).toBe(202);
  expect((await one.send(e.id, '{"id":"b1"}', from("203.0.113.3", 1))).status).toBe(202);
  expect((await one.send(e.id, '{"id":"b2"}', from("203.0.113.4", 2))).status).toBe(429);
  expect((await stored(one.ctx, e.id)).filter((item) => item.sk.startsWith("dlv#"))).toHaveLength(5);
  // The next minute is a new window.
  one.advance(60_000);
  expect((await one.send(e.id, '{"id":"c0"}', from("203.0.113.1", 9))).status).toBe(202);
});

it("does not let callers without the secret use up a signed endpoint's shared budget", async () => {
  const env = { BOTYARD_TRUST_PROXY: "1", BOTYARD_WEBHOOK_RATE_PER_ADDRESS_PER_MINUTE: "50", BOTYARD_WEBHOOK_RATE_PER_MINUTE: "3" };
  const { signed, send, sendSigned } = await setup(env);
  const e = await signed();
  // Ten unsigned requests from ten addresses: all refused for their signature, none charged to the endpoint.
  for (let n = 0; n < 10; n++) {
    expect((await send(e.id, `{"id":"x${n}"}`, { "x-forwarded-for": `198.51.100.${n}` })).status).toBe(401);
  }
  // The real sender still has the whole budget of three.
  for (let n = 0; n < 3; n++) {
    expect((await sendSigned(e.id, `{"id":"ok${n}"}`, { "x-forwarded-for": "203.0.113.9", "idempotency-key": `k${n}` })).status).toBe(202);
  }
  expect((await sendSigned(e.id, '{"id":"ok3"}', { "x-forwarded-for": "203.0.113.9", "idempotency-key": "k3" })).status).toBe(429);
});

it("refuses new deliveries while an endpoint's backlog is full, and accepts again once it drains", async () => {
  const { create, send, drain, ctx } = await setup({ BOTYARD_WEBHOOK_MAX_BACKLOG: "2" });
  const e = await create();
  expect((await send(e.id, '{"id":"1"}')).status).toBe(202);
  expect((await send(e.id, '{"id":"2"}')).status).toBe(202);
  const full = await send(e.id, '{"id":"3"}');
  expect(full.status).toBe(429);
  expect(full.headers.get("retry-after")).toBe("60");
  expect(await full.json()).toMatchObject({ error: { code: "backlog_full" } });
  // A duplicate of a waiting delivery is still answered as one.
  expect((await send(e.id, '{"id":"2"}')).status).toBe(200);
  expect(await drain()).toBe(2);
  expect((await ctx.docs.get(keys.hookPartition(e.id), "backlog"))?.data).toEqual({ count: 0 });
  expect((await send(e.id, '{"id":"3"}')).status).toBe(202);
});

it("answers 409 for a reused idempotency key with a different body, and reveals only the delivery id", async () => {
  const { signed, sendSigned, drain, run, ctx } = await setup();
  const e = await signed();
  const headers = { "idempotency-key": "order-7" };
  const first = await (await sendSigned(e.id, '{"id":"real"}', headers)).json() as WebhookAck;
  const conflict = await sendSigned(e.id, '{"id":"forged"}', headers);
  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toEqual({
    error: { code: "idempotency_key_conflict", message: "This idempotency key was already used with a different request body." },
    deliveryId: first.deliveryId,
  });
  const replay = await sendSigned(e.id, '{"id":"real"}', headers);
  expect(replay.status).toBe(200);
  expect((await stored(ctx, e.id)).filter((item) => item.sk.startsWith("dlv#"))).toHaveLength(1);
  expect(await drain()).toBe(1);
  expect(run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ prompt: "Value real" }));
});

it("ignores caller-supplied keys on endpoints with no signature and keys on the body instead", async () => {
  const { create, send, drain, run } = await setup();
  const e = await create({ idempotency: { source: "header", header: "x-event-id" } });
  const json = await create({ idempotency: { source: "json-path", jsonPath: "id" } });
  // Someone who knows only the URL cannot claim the real sender's key first.
  const squat = await (await send(e.id, '{"id":"squat"}', { "x-event-id": "evt_1" })).json() as WebhookAck;
  const real = await send(e.id, '{"id":"real"}', { "x-event-id": "evt_1" });
  expect(real.status).toBe(202);
  expect((await real.json() as WebhookAck).idempotencyKey).toBe(createHash("sha256").update('{"id":"real"}').digest("hex"));
  expect(squat.idempotencyKey).not.toBe("evt_1");
  expect((await send(json.id, '{"id":"same","n":1}')).status).toBe(202);
  expect((await send(json.id, '{"id":"same","n":2}')).status).toBe(202);
  // The identical body is still a duplicate.
  expect((await send(e.id, '{"id":"real"}', { "x-event-id": "other" })).status).toBe(200);
  expect(await drain()).toBe(4);
  expect(run).toHaveBeenCalledTimes(4);
});

it("stores only allow-listed headers and redacts anything that looks like a credential", async () => {
  const { create, send, delivery } = await setup();
  const e = await create();
  const ack = await (await send(e.id, '{"id":"h"}', {
    "user-agent": "GitHub-Hookshot/1",
    "x-github-event": "push",
    "x-api-key": "k-secret-1",
    "x-auth-token": "k-secret-2",
    "x-session-id": "k-secret-3",
    "x-db-password": "k-secret-4",
    "x-client-credential": "k-secret-5",
    "x-custom-trace": "k-dropped",
    "x-forwarded-for": "198.51.100.7",
  })).json() as WebhookAck;
  const { request } = await delivery(e.id, ack.deliveryId);
  expect(request.headers).toEqual({
    "content-type": "application/json",
    "user-agent": "GitHub-Hookshot/1",
    "x-github-event": "push",
    "x-api-key": "[redacted]",
    "x-auth-token": "[redacted]",
    "x-session-id": "[redacted]",
    "x-db-password": "[redacted]",
    "x-client-credential": "[redacted]",
  });
  expect(JSON.stringify(request)).not.toContain("k-secret");
  expect(JSON.stringify(request)).not.toContain("k-dropped");
});

it.each(["hmac-sha256", "github"] as const)("refuses a captured %s request replayed with a fresh key within the duplicate window", async (scheme) => {
  const { create, send, drain, run, advance } = await setup();
  const endpoint = await create({ signature: { scheme }, secret: signingKey });
  const body = '{"action":"deploy production"}';
  const mac = createHmac("sha256", signingKey).update(body).digest("hex");
  const signature: Record<string, string> = scheme === "github" ? { "x-hub-signature-256": `sha256=${mac}` } : { "x-signature": mac };
  const keyHeader = scheme === "github" ? "x-github-delivery" : "idempotency-key";
  const first = await send(endpoint.id, body, { ...signature, [keyHeader]: "original" });
  expect(first.status).toBe(202);
  const original = await first.json() as WebhookAck;
  for (const key of ["replay-1", "replay-2"]) {
    const replay = await send(endpoint.id, body, { ...signature, [keyHeader]: key });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({ status: "duplicate", deliveryId: original.deliveryId, idempotencyKey: "original" });
  }
  expect((await send(endpoint.id, body, signature)).status).toBe(200);
  await drain();
  expect(run).toHaveBeenCalledTimes(1);
  // A different event is accepted as usual.
  const other = '{"action":"deploy staging"}';
  const otherMac = createHmac("sha256", signingKey).update(other).digest("hex");
  expect((await send(endpoint.id, other, scheme === "github" ? { "x-hub-signature-256": `sha256=${otherMac}`, [keyHeader]: "next" } : { "x-signature": otherMac, [keyHeader]: "next" })).status).toBe(202);
  // After the endpoint's duplicate window (a day by default), the same body is a new event: a sender that posts a
  // fixed signed body for each deploy keeps working.
  advance(25 * 3_600_000);
  expect((await send(endpoint.id, body, { ...signature, [keyHeader]: "next-day" })).status).toBe(202);
});

it("remembers a signed body for as long as the endpoint's duplicate window says", async () => {
  const { create, send, advance } = await setup();
  const endpoint = await create({ signature: { scheme: "hmac-sha256" }, secret: signingKey, idempotency: { source: "header", ttlSeconds: 30 * 86_400 } });
  const body = '{"action":"deploy production"}';
  const signature = { "x-signature": createHmac("sha256", signingKey).update(body).digest("hex") };
  expect((await send(endpoint.id, body, { ...signature, "idempotency-key": "original" })).status).toBe(202);
  advance(25 * 86_400_000);
  expect((await send(endpoint.id, body, { ...signature, "idempotency-key": "replay" })).status).toBe(200);
});

it("accepts one of several concurrent replays of a signed body with different keys", async () => {
  const { signed, sendSigned, drain, run } = await setup();
  const endpoint = await signed();
  const answers = await Promise.all(Array.from({ length: 8 }, (_, i) => sendSigned(endpoint.id, '{"id":"same"}', { "idempotency-key": `key-${i}` })));
  const statuses = answers.map((res) => res.status).sort();
  expect(statuses).toEqual([200, 200, 200, 200, 200, 200, 200, 202]);
  const ids = new Set(await Promise.all(answers.map(async (res) => (await res.json() as WebhookAck).deliveryId)));
  expect(ids.size).toBe(1);
  await drain();
  expect(run).toHaveBeenCalledTimes(1);
});

it("answers 404 for an endpoint whose creator is disabled or deleted, and refuses its queued deliveries", async () => {
  const { ctx, signed, sendSigned, drain, run, delivery } = await setup();
  const now = ctx.now();
  const member = (disabled: boolean) => ({ id: "usr_m", email: "m@example.test", name: "M", role: "member", disabled, createdAt: now, updatedAt: now });
  await ctx.docs.put(keys.workspace, keys.user("usr_m"), member(false));
  const endpoint = await signed();
  // Owned by the member, as if they had created it.
  const doc = await ctx.docs.get<Record<string, unknown>>(keys.workspace, keys.hook(endpoint.id));
  await ctx.docs.put(keys.workspace, keys.hook(endpoint.id), { ...doc!.data, createdBy: "usr_m" });
  const queued = await sendSigned(endpoint.id, '{"id":"queued"}');
  expect(queued.status).toBe(202);
  const { deliveryId } = await queued.json() as WebhookAck;
  await ctx.docs.put(keys.workspace, keys.user("usr_m"), member(true));
  expect((await sendSigned(endpoint.id, '{"id":"later"}')).status).toBe(404);
  await drain();
  expect(run).not.toHaveBeenCalled();
  expect(await delivery(endpoint.id, deliveryId)).toMatchObject({ status: "failed", error: "The account of the person who created this webhook is disabled." });
  await ctx.docs.delete(keys.workspace, keys.user("usr_m"));
  expect((await sendSigned(endpoint.id, '{"id":"gone"}')).status).toBe(404);
});

it("looks for lost enqueues every five minutes, not every thirty seconds", async () => {
  vi.useFakeTimers();
  try {
    const { ctx, signed } = await setup();
    await signed();
    let queries = 0;
    const query = ctx.docs.query.bind(ctx.docs);
    // Only the webhook module's own reads (the event bus and the queue poll the store too).
    ctx.docs.query = ((...args: Parameters<typeof query>) => {
      if (args[0].startsWith("hook#") || args[1]?.prefix === keys.hook("")) queries++;
      return query(...args);
    }) as typeof ctx.docs.query;
    await vi.advanceTimersByTimeAsync(3_600_000);
    // One endpoint: the endpoint list plus its pending markers, 12 times an hour (was 120 times).
    expect(queries).toBe(24);
  } finally {
    vi.useRealTimers();
  }
});

it("frees the webhook worker slot immediately for routine targets and reconciles via events or sweepPending", async () => {
  const { sweepPending } = await import("./deliveries.ts");
  const { create, send, ctx, drain, delivery, run, advance } = await setup();
  const routineHook = await create({ maxAttempts: 2, target: { type: "routine", routineId: "r_async" } });
  const botHook = await create();
  const runs = new Map<string, RoutineRun>();
  ctx.services.routines = {
    trigger: vi.fn(async (_routineId, request) => {
      let current = runs.get(request.dedupeKey);
      const created = !current;
      current ??= {
        id: "run_" + runs.size,
        routineId: "r_async",
        botId: "bot",
        status: "queued",
        queuedAt: ctx.now(),
        trigger: "webhook",
        dedupeKey: request.dedupeKey,
      };
      runs.set(request.dedupeKey, current);
      return { run: current, created };
    }),
    waitFor: vi.fn(async () => {
      throw new Error("waitFor must not be called by the webhook worker");
    }),
    getRun: vi.fn(async (_routineId, runId) => [...runs.values()].find((r) => r.id === runId) ?? null),
  };

  // Enqueue a routine-targeted webhook and a bot-targeted webhook together.
  const firstAck = await (await send(routineHook.id, '{"id":"slow"}')).json() as WebhookAck;
  const secondAck = await (await send(botHook.id, '{"id":"fast"}')).json() as WebhookAck;
  // drain() finishes BOTH jobs immediately without waiting for the routine to finish.
  expect(await drain()).toBe(2);
  expect(run).toHaveBeenCalledTimes(1);
  expect(await delivery(botHook.id, secondAck.deliveryId)).toMatchObject({ status: "processed" });
  expect(await delivery(routineHook.id, firstAck.deliveryId)).toMatchObject({ status: "processing" });
  expect(ctx.services.routines.waitFor).not.toHaveBeenCalled();

  // Complete the routine and publish routine.run -> delivery transitions asynchronously.
  const firstRun = [...runs.values()][0]!;
  runs.set(firstRun.dedupeKey, { ...firstRun, status: "succeeded", finishedAt: ctx.now() });
  ctx.events.publish({ type: "routine.run", routineId: "r_async", runId: firstRun.id, status: "succeeded" });
  await vi.waitFor(async () => {
    expect(await delivery(routineHook.id, firstAck.deliveryId)).toMatchObject({
      status: "processed",
      result: { ok: true, runId: firstRun.id },
    });
  });

  // Also test sweepPending reconciliation when an event was missed and the routine failed -> retries & succeeds.
  const missedAck = await (await send(routineHook.id, '{"id":"missed"}')).json() as WebhookAck;
  expect(await drain()).toBe(1);
  const secondRun = [...runs.values()].at(-1)!;
  runs.set(secondRun.dedupeKey, { ...secondRun, status: "failed", error: "transient", finishedAt: ctx.now() });
  advance(61_000);
  expect(await sweepPending(ctx, { graceMs: 60_000 })).toBe(1);
  expect(await delivery(routineHook.id, missedAck.deliveryId)).toMatchObject({ status: "retrying", attempts: 1 });
  advance(5000);
  expect(await drain()).toBe(1);
  const retryRun = [...runs.values()].at(-1)!;
  runs.set(retryRun.dedupeKey, { ...retryRun, status: "succeeded", finishedAt: ctx.now() });
  ctx.events.publish({ type: "routine.run", routineId: "r_async", runId: retryRun.id, status: "succeeded" });
  await vi.waitFor(async () => {
    expect(await delivery(routineHook.id, missedAck.deliveryId)).toMatchObject({
      status: "processed",
      attempts: 2,
      result: { ok: true, runId: retryRun.id },
    });
  });
});
