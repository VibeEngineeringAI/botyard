import { createHmac } from "node:crypto";
import { keys, type PublicWebhookEndpoint, type Viewer, type WebhookAck, type WebhookDelivery, type WebhookInput } from "@botyard/core";
import { afterEach, expect, it, vi } from "vitest";
import { createTestApp } from "../../app.ts";
import { SERVICE_VIEWER } from "../../lib/auth.ts";
import queueModule from "../queue/index.ts";
import webhooksModule from "./index.ts";
import { standardKey } from "./requests.ts";

const initial = 1_700_000_000_000;
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((close) => close()));
  vi.restoreAllMocks();
});

// The service viewer is an admin whose endpoints ingest without a stored user record.
const admin: Viewer = SERVICE_VIEWER;
const member: Viewer = { userId: "member-user", role: "member", name: "Member", email: "member@example.com", via: "session" };

function sign(secret: string, id: string, ts: number, body: string) {
  return "v1," + createHmac("sha256", standardKey(secret)!).update(`${id}.${ts}.${body}`).digest("base64");
}

async function setup() {
  let time = initial;
  const { app, ctx, close } = await createTestApp({
    modules: [queueModule, webhooksModule],
    now: () => time,
    config: { apiToken: "admin" },
  });
  cleanup.push(close);
  const api = (path = "", method = "GET", data?: unknown) =>
    app.request("/api/webhooks" + path, {
      method,
      headers: { authorization: "Bearer admin", "content-type": "application/json" },
      body: JSON.stringify(data),
    });
  async function create(input: Partial<WebhookInput> = {}) {
    const res = await api("", "POST", {
      name: "Standard",
      signature: { scheme: "standard-webhooks" },
      target: { type: "bot", botId: "bot", promptTemplate: "Value {{payload.id}}" },
      ...input,
    });
    expect(res.status).toBe(201);
    return await res.json() as PublicWebhookEndpoint & { secret: string };
  }
  const nowSeconds = () => Math.floor(time / 1000);
  function send(
    endpointId: string,
    secret: string,
    body = '{"id":"first"}',
    options: { id?: string; ts?: number; signature?: string; headers?: Record<string, string> } = {},
  ) {
    const id = options.id ?? "msg_1";
    const ts = options.ts ?? nowSeconds();
    return app.request("/hooks/" + endpointId, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "webhook-id": id,
        "webhook-timestamp": String(ts),
        "webhook-signature": options.signature ?? sign(secret, id, ts, body),
        ...options.headers,
      },
      body,
    });
  }
  const run = vi.fn(async () => ({ conversationId: "conversation", messageId: "message", text: "Done" }));
  ctx.services.runner = { run };
  return {
    ctx,
    api,
    create,
    send,
    run,
    nowSeconds,
    advance: (ms: number) => {
      time += ms;
    },
    drain: () => ctx.services.queue!.drain("webhooks"),
  };
}

it("generates a whsec_ secret and accepts a Standard Webhooks v1 signature", async () => {
  const { create, send, drain, run, api } = await setup();
  const hook = await create();
  expect(hook.secret).toMatch(/^whsec_[A-Za-z0-9+/]{43}=$/);
  expect(standardKey(hook.secret)).toHaveLength(32);
  const res = await send(hook.id, hook.secret);
  expect(res.status).toBe(202);
  const ack = await res.json() as WebhookAck;
  // Keyed by the signed webhook-id.
  expect(ack.idempotencyKey).toBe("msg_1");
  await drain();
  expect(run).toHaveBeenCalledTimes(1);
  const delivery = await (await api(`/${hook.id}/deliveries/${ack.deliveryId}`)).json() as WebhookDelivery;
  expect(delivery.request.headers).toMatchObject({ "webhook-id": "msg_1", "webhook-signature": "[redacted]" });
  expect(delivery.request.headers["webhook-timestamp"]).toMatch(/^\d+$/);
});

it("rejects a bad signature, a missing header and a timestamp outside the tolerance", async () => {
  const { create, send, nowSeconds } = await setup();
  const hook = await create();
  const other = "whsec_" + Buffer.alloc(32, 7).toString("base64");
  expect((await send(hook.id, other)).status).toBe(401);
  expect((await send(hook.id, hook.secret, '{"id":"first"}', { signature: "v1,not base64!" })).status).toBe(401);
  // Signed for another body.
  const forged = sign(hook.secret, "msg_1", nowSeconds(), '{"id":"other"}');
  expect((await send(hook.id, hook.secret, '{"id":"first"}', { signature: forged })).status).toBe(401);
  // A truncated signature has another length and is refused before comparing.
  expect((await send(hook.id, hook.secret, '{"id":"first"}', { signature: "v1,AAAA" })).status).toBe(401);
  expect((await send(hook.id, hook.secret, '{"id":"first"}', { ts: nowSeconds() - 301 })).status).toBe(401);
  expect((await send(hook.id, hook.secret, '{"id":"first"}', { ts: nowSeconds() + 301 })).status).toBe(401);
  expect((await send(hook.id, hook.secret, '{"id":"first"}', { ts: nowSeconds() - 300 })).status).toBe(202);
  expect((await send(hook.id, hook.secret, '{"id":"x"}', { id: "" })).status).toBe(401);
});

it("accepts any of several space-separated v1 signatures during a secret rotation", async () => {
  const { create, send, api, nowSeconds } = await setup();
  const hook = await create();
  const rotated = await (await api(`/${hook.id}/rotate-secret`, "POST")).json() as { secret: string };
  expect(rotated.secret).toMatch(/^whsec_/);
  const body = '{"id":"rotating"}';
  const ts = nowSeconds();
  const header = [
    "v1a,ignored",
    sign(hook.secret, "msg_rot", ts, body),
    sign(rotated.secret, "msg_rot", ts, body),
  ].join(" ");
  expect((await send(hook.id, rotated.secret, body, { id: "msg_rot", ts, signature: header })).status).toBe(202);
  // The old secret alone no longer verifies.
  expect((await send(hook.id, hook.secret, body, { id: "msg_old" })).status).toBe(401);
});

it("answers a repeated webhook-id as a duplicate and runs once", async () => {
  const { create, send, drain, run, advance } = await setup();
  const hook = await create();
  const first = await send(hook.id, hook.secret, '{"id":"a"}', { id: "msg_dupe" });
  expect(first.status).toBe(202);
  advance(10_000);
  // The sender retries later: a new timestamp and signature, the same id and body.
  const second = await send(hook.id, hook.secret, '{"id":"a"}', { id: "msg_dupe" });
  expect(second.status).toBe(200);
  expect(await second.json()).toMatchObject({ status: "duplicate" });
  // Another event with the same body but its own id is new (not body-deduplicated).
  expect((await send(hook.id, hook.secret, '{"id":"a"}', { id: "msg_new" })).status).toBe(202);
  await drain();
  expect(run).toHaveBeenCalledTimes(2);
});

it("accepts a supplied Standard Webhooks secret with or without whsec_ and refuses one that is not base64", async () => {
  const { create, send, api } = await setup();
  const raw = Buffer.alloc(24, 3).toString("base64");
  const hook = await create({ secret: raw });
  expect((await send(hook.id, raw)).status).toBe(202);
  const res = await api("", "POST", {
    name: "Bad",
    signature: { scheme: "standard-webhooks" },
    target: { type: "bot", botId: "bot", promptTemplate: "x" },
    secret: "not-base64-secret!",
  });
  expect(res.status).toBe(400);
  expect(await res.json()).toMatchObject({ error: { code: "invalid_secret" } });
  // Other schemes keep hex secrets.
  const hmac = await create({ signature: { scheme: "hmac-sha256" } });
  expect(hmac.secret).toMatch(/^[a-f\d]{64}$/);
});

it("provisions, syncs and removes a routine's own endpoint", async () => {
  const { ctx, send, drain, api } = await setup();
  const service = ctx.services.webhooks!;
  const endpoint = await service.provisionForRoutine!({ routineId: "rtn_1", name: "Nightly", enabled: true, viewer: admin });
  expect(endpoint).toMatchObject({
    name: "Nightly",
    enabled: true,
    target: { type: "routine", routineId: "rtn_1" },
    signature: { scheme: "standard-webhooks", toleranceSeconds: 300 },
    idempotency: { source: "header", header: "webhook-id", ttlSeconds: 86_400 },
    managedByRoutineId: "rtn_1",
    createdBy: SERVICE_VIEWER.userId,
    secretShown: true,
    hasSecret: true,
  });
  expect(endpoint.url).toMatch(new RegExp(`/hooks/${endpoint.id}$`));
  expect(endpoint.secret).toMatch(/^whsec_/);
  // Owner can be explicitly assigned (e.g. when an admin provisions a trigger for a member's routine).
  const memberOwned = await service.provisionForRoutine!({
    routineId: "rtn_member", name: "Member Hook", enabled: true, viewer: admin, ownerId: member.userId,
  });
  expect(memberOwned.createdBy).toBe(member.userId);
  expect(memberOwned.managedByRoutineId).toBe("rtn_member");
  // Overrides are respected.
  const github = await service.provisionForRoutine!({
    routineId: "rtn_1", name: "Push", enabled: false, viewer: admin, signature: { scheme: "github" }, maxAttempts: 2,
  });
  expect(github).toMatchObject({ enabled: false, maxAttempts: 2, signature: { scheme: "github" }, idempotency: { source: "header" } });
  expect(github.secret).toMatch(/^[a-f\d]{64}$/);
  // Unsigned endpoints are for admins only.
  await expect(service.provisionForRoutine!({ routineId: "rtn_2", name: "Open", enabled: true, viewer: member, signature: { scheme: "none" } }))
    .rejects.toMatchObject({ status: 403 });

  await service.syncForRoutine!(endpoint.id, "rtn_1", { name: "Renamed", enabled: false, viewer: admin });
  let doc = (await ctx.docs.get<{ name: string; enabled: boolean }>(keys.workspace, keys.hook(endpoint.id)))!.data;
  expect(doc).toMatchObject({ name: "Renamed", enabled: false });
  // Someone who may not manage it cannot change it.
  await service.syncForRoutine!(endpoint.id, "rtn_1", { enabled: true, viewer: member });
  expect((await ctx.docs.get<{ enabled: boolean }>(keys.workspace, keys.hook(endpoint.id)))!.data.enabled).toBe(false);
  // Another routine does not change it unless it claims it.
  await service.syncForRoutine!(endpoint.id, "rtn_other", { enabled: true, viewer: admin });
  expect((await ctx.docs.get<{ enabled: boolean }>(keys.workspace, keys.hook(endpoint.id)))!.data.enabled).toBe(false);
  // Deleting the routine that owns a managed endpoint removes it; an independently created endpoint targeting a routine is never cascade-deleted.
  const standalone = await (await api("", "POST", {
    name: "Standalone",
    signature: { scheme: "standard-webhooks" },
    target: { type: "routine", routineId: "rtn_standalone" },
  })).json() as PublicWebhookEndpoint;
  await service.removeForRoutine!(standalone.id, "rtn_standalone");
  expect(await ctx.docs.get(keys.workspace, keys.hook(standalone.id))).not.toBeNull();

  // Retargeted elsewhere: removing it for the first routine leaves it alone.
  await service.syncForRoutine!(endpoint.id, "rtn_other", { ensureTarget: true, viewer: admin });
  doc = (await ctx.docs.get<{ name: string; enabled: boolean; target: unknown }>(keys.workspace, keys.hook(endpoint.id)))!.data;
  expect(doc).toMatchObject({ target: { type: "routine", routineId: "rtn_other" } });
  await service.removeForRoutine!(endpoint.id, "rtn_1");
  expect(await ctx.docs.get(keys.workspace, keys.hook(endpoint.id))).not.toBeNull();
  expect(await ctx.docs.get(keys.hookPartition(endpoint.id), "deleted")).toBeNull();

  // A managed endpoint still targeting its owning routine is deleted cleanly.
  await service.removeForRoutine!(memberOwned.id, "rtn_member");
  expect(await ctx.docs.get(keys.workspace, keys.hook(memberOwned.id))).toBeNull();
  expect((await send(memberOwned.id, memberOwned.secret!)).status).toBe(404);
  await drain();
  // Missing endpoints are fine.
  await service.removeForRoutine!("hook_missing", "rtn_other");
  await service.syncForRoutine!("hook_missing", "rtn_other", { enabled: true, viewer: admin });
});

it("blocks Standard Webhooks replay by signed webhook-id even when a custom unsigned idempotency header is configured", async () => {
  const { create, send, drain, run, nowSeconds } = await setup();
  const hook = await create({
    idempotency: { source: "header", header: "x-custom-id", ttlSeconds: 3600 },
  });
  const body = '{"id":"order_1"}';
  const ts = nowSeconds();
  const sig = sign(hook.secret, "msg_signed_unique", ts, body);
  const first = await send(hook.id, hook.secret, body, { id: "msg_signed_unique", ts, signature: sig, headers: { "x-custom-id": "custom-1" } });
  expect(first.status).toBe(202);
  // Replaying the exact same signed message with a different unsigned custom idempotency header must still deduplicate.
  const replay = await send(hook.id, hook.secret, body, { id: "msg_signed_unique", ts, signature: sig, headers: { "x-custom-id": "custom-2" } });
  expect(replay.status).toBe(200);
  expect(replay.headers.get("idempotent-replayed")).toBe("true");
  expect(await replay.json()).toMatchObject({ status: "duplicate" });
  await drain();
  expect(run).toHaveBeenCalledTimes(1);
});
