import { createHmac } from "node:crypto";
import { keys, type PublicWebhookEndpoint, type Routine, type RoutineRun, type RoutineWithWebhook, type WebhookAck, type WebhookEndpoint } from "@botyard/core";
import { afterEach, expect, it, vi } from "vitest";
import { createTestApp } from "../../app.ts";
import queueModule from "../queue/index.ts";
import webhooksModule from "../webhooks/index.ts";
import routinesModule from "./index.ts";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((close) => close()));
  vi.restoreAllMocks();
});

async function setup() {
  let time = 1_700_000_000_000;
  const { app, ctx, close } = await createTestApp({
    modules: [queueModule, routinesModule, webhooksModule],
    now: () => time,
    config: { apiToken: "admin" },
  });
  cleanup.push(close);
  await ctx.docs.put(keys.workspace, keys.bot("bot"), { id: "bot", name: "Bot" });
  const runner = vi.fn(async () => ({ conversationId: "conversation", messageId: "message", text: "Handled" }));
  ctx.services.runner = { run: runner };
  const request = (path: string, method = "GET", data?: unknown, headers: Record<string, string> = {}) =>
    app.request(path, {
      method,
      headers: { authorization: "Bearer admin", "content-type": "application/json", ...headers },
      ...(data !== undefined && { body: JSON.stringify(data) }),
    });
  function sendSigned(endpointId: string, secret: string, body: string, id = "msg_1") {
    const ts = Math.floor(time / 1000);
    const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
    const signature = "v1," + createHmac("sha256", key).update(`${id}.${ts}.${body}`).digest("base64");
    return app.request("/hooks/" + endpointId, {
      method: "POST",
      headers: { "content-type": "application/json", "webhook-id": id, "webhook-timestamp": String(ts), "webhook-signature": signature },
      body,
    });
  }
  const endpoint = async (id: string) => (await ctx.docs.get<WebhookEndpoint>(keys.workspace, keys.hook(id)))?.data;
  async function drain() {
    // A delivery starts a routine run, whose completion the delivery then waits for.
    for (let i = 0; i < 3; i++) {
      await ctx.services.queue!.drain("webhooks");
      await ctx.services.queue!.drain("routines");
    }
  }
  return { ctx, request, sendSigned, endpoint, runner, drain, advance: (ms: number) => void (time += ms) };
}

const base = { name: "On push", botId: "bot", prompt: "Summarise {{payload.ref}}" };

it("creates a routine with its own Standard Webhooks trigger in one step, runs it, and removes the endpoint with it", async () => {
  const { request, sendSigned, endpoint, runner, drain } = await setup();
  const res = await request("/api/routines", "POST", { ...base, trigger: { type: "webhook" } });
  expect(res.status).toBe(201);
  const routine = await res.json() as RoutineWithWebhook;
  const webhook = routine.webhook!;
  expect(routine.trigger).toEqual({ type: "webhook", endpointId: webhook.id });
  expect(webhook).toMatchObject({
    name: "On push",
    enabled: true,
    secretShown: true,
    target: { type: "routine", routineId: routine.id },
    signature: { scheme: "standard-webhooks" },
  });
  expect(webhook.secret).toMatch(/^whsec_/);
  expect(webhook.url).toContain(`/hooks/${webhook.id}`);
  // The stored routine carries only the endpoint id.
  const stored = await (await request(`/api/routines/${routine.id}`)).json() as Routine;
  expect(stored.trigger).toEqual({ type: "webhook", endpointId: webhook.id });

  const ack = await sendSigned(webhook.id, webhook.secret!, '{"ref":"main"}');
  expect(ack.status).toBe(202);
  expect((await ack.json() as WebhookAck).idempotencyKey).toBe("msg_1");
  await drain();
  expect(runner).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(runner.mock.calls[0])).toContain("Summarise main");
  const runs = await (await request(`/api/routines/${routine.id}/runs`)).json() as { items: RoutineRun[] };
  expect(runs.items).toHaveLength(1);
  expect(runs.items[0]).toMatchObject({ trigger: "webhook", status: "succeeded" });

  // Renaming and switching off follow onto the endpoint.
  const patched = await request(`/api/routines/${routine.id}`, "PATCH", { name: "On main push", enabled: false });
  expect(patched.status).toBe(200);
  expect(await endpoint(webhook.id)).toMatchObject({ name: "On main push", enabled: false });

  expect((await request(`/api/routines/${routine.id}`, "DELETE")).status).toBe(200);
  expect(await endpoint(webhook.id)).toBeUndefined();
  expect((await sendSigned(webhook.id, webhook.secret!, '{"ref":"main"}', "msg_2")).status).toBe(404);
});

it("uses inline signing config, and points an attached endpoint at the routine", async () => {
  const { request, endpoint } = await setup();
  const routine = await (await request("/api/routines", "POST", {
    ...base,
    trigger: { type: "webhook", webhook: { signature: { scheme: "github" }, maxAttempts: 2 } },
  })).json() as RoutineWithWebhook;
  expect(routine.webhook).toMatchObject({ signature: { scheme: "github" }, maxAttempts: 2 });
  expect(routine.webhook!.secret).toMatch(/^[a-f\d]{64}$/);

  // An existing endpoint aimed at a bot is retargeted when a routine attaches it.
  const existing = await (await request("/api/webhooks", "POST", {
    name: "Existing", signature: { scheme: "standard-webhooks" }, target: { type: "bot", botId: "bot", promptTemplate: "x" },
  })).json() as PublicWebhookEndpoint;
  const attached = await (await request("/api/routines", "POST", { ...base, trigger: { type: "webhook", endpointId: existing.id } })).json() as RoutineWithWebhook;
  expect(attached.webhook).toBeUndefined();
  expect(attached.trigger).toEqual({ type: "webhook", endpointId: existing.id });
  expect(await endpoint(existing.id)).toMatchObject({ name: "Existing", target: { type: "routine", routineId: attached.id } });

  // A routine whose endpoint was pointed elsewhere since does not take it down when deleted.
  await request(`/api/webhooks/${existing.id}`, "PATCH", { target: { type: "routine", routineId: routine.id } });
  await request(`/api/routines/${attached.id}`, "DELETE");
  expect(await endpoint(existing.id)).toMatchObject({ target: { type: "routine", routineId: routine.id } });
});

it("provisions an endpoint when an existing routine switches to a webhook trigger, and keeps it on later saves", async () => {
  const { request, endpoint } = await setup();
  const routine = await (await request("/api/routines", "POST", { ...base, trigger: { type: "manual" } })).json() as Routine;
  const switched = await (await request(`/api/routines/${routine.id}`, "PATCH", { trigger: { type: "webhook" } })).json() as RoutineWithWebhook;
  expect(switched.webhook?.secret).toMatch(/^whsec_/);
  expect(switched.trigger).toEqual({ type: "webhook", endpointId: switched.webhook!.id });
  expect(await endpoint(switched.webhook!.id)).toMatchObject({ target: { type: "routine", routineId: routine.id } });
  // Saving the editor again with a bare webhook trigger keeps the same endpoint and shows no secret.
  const again = await (await request(`/api/routines/${routine.id}`, "PATCH", { prompt: "Other", trigger: { type: "webhook" } })).json() as RoutineWithWebhook;
  expect(again.webhook).toBeUndefined();
  expect(again.trigger).toEqual(switched.trigger);
});

it("leaves no endpoint behind when the routine cannot be stored, and replays an idempotent create without a second endpoint", async () => {
  const { ctx, request } = await setup();
  const hooks = async () => (await ctx.docs.query(keys.workspace, { prefix: "hook#" })).items;
  // A missing bot is refused before anything is provisioned.
  expect((await request("/api/routines", "POST", { ...base, botId: "missing", trigger: { type: "webhook" } })).status).toBe(400);
  expect(await hooks()).toHaveLength(0);
  // A failure while storing removes the endpoint provisioned for it.
  const transact = vi.spyOn(ctx.docs, "transact").mockRejectedValueOnce(new Error("store down"));
  expect((await request("/api/routines", "POST", { ...base, trigger: { type: "webhook" } })).status).toBe(500);
  transact.mockRestore();
  expect(await hooks()).toHaveLength(0);

  const input = { ...base, trigger: { type: "webhook" } };
  const first = await request("/api/routines", "POST", input, { "idempotency-key": "create-1" });
  const created = await first.json() as RoutineWithWebhook;
  expect(created.webhook?.secret).toBeDefined();
  const second = await request("/api/routines", "POST", input, { "idempotency-key": "create-1" });
  expect(second.status).toBe(201);
  expect(second.headers.get("idempotent-replayed")).toBe("true");
  const replayed = await second.json() as RoutineWithWebhook;
  expect(replayed.id).toBe(created.id);
  expect(replayed.webhook).toBeUndefined();
  expect(await hooks()).toHaveLength(1);
});

it("revokes old managed endpoints when switching triggers, preserves standalone endpoints on delete, rejects missing endpoints, and preserves member ownership", async () => {
  let time = 1_700_000_000_000;
  const { app, ctx, close } = await createTestApp({
    modules: [queueModule, routinesModule, webhooksModule],
    now: () => time,
    testViewers: true,
  });
  cleanup.push(close);
  await ctx.docs.put(keys.workspace, keys.bot("bot"), { id: "bot", name: "Bot" });
  const admin = { userId: "usr_admin", role: "admin" as const, name: "Admin", email: "admin@example.com", via: "session" as const };
  const member = { userId: "usr_member", role: "member" as const, name: "Member", email: "member@example.com", via: "session" as const };
  const as = (viewer: typeof admin | typeof member, path: string, method = "GET", data?: unknown) =>
    app.request(path, {
      method,
      headers: { "x-botyard-test-viewer": JSON.stringify(viewer), "content-type": "application/json" },
      ...(data !== undefined && { body: JSON.stringify(data) }),
    });

  // 1. Missing or inaccessible endpoint is rejected with 400.
  expect((await as(member, "/api/routines", "POST", { ...base, trigger: { type: "webhook", endpointId: "hook_missing" } })).status).toBe(400);

  // 2. Member creates a manual routine; admin switches it to a webhook -> endpoint is owned by the member and rotatable by them.
  const memberRoutine = await (await as(member, "/api/routines", "POST", { ...base, trigger: { type: "manual" } })).json() as Routine;
  const switched = await (await as(admin, `/api/routines/${memberRoutine.id}`, "PATCH", { trigger: { type: "webhook" } })).json() as RoutineWithWebhook;
  expect(switched.webhook?.createdBy).toBe(member.userId);
  expect((await as(member, `/api/webhooks/${switched.webhook!.id}/rotate-secret`, "POST")).status).toBe(200);

  // 3. Switching the routine back to manual atomically revokes its managed webhook endpoint.
  const toManual = await as(member, `/api/routines/${memberRoutine.id}`, "PATCH", { trigger: { type: "manual" } });
  expect(toManual.status).toBe(200);
  expect(await ctx.docs.get(keys.workspace, keys.hook(switched.webhook!.id))).toBeNull();
  const ts = Math.floor(time / 1000);
  const key = Buffer.from(switched.webhook!.secret!.replace(/^whsec_/, ""), "base64");
  const sig = "v1," + createHmac("sha256", key).update(`msg_after.${ts}.{}`).digest("base64");
  expect((await app.request(`/hooks/${switched.webhook!.id}`, {
    method: "POST",
    headers: { "content-type": "application/json", "webhook-id": "msg_after", "webhook-timestamp": String(ts), "webhook-signature": sig },
    body: "{}",
  })).status).toBe(404);

  // 4. Standalone endpoint attached to a routine is NOT deleted when the routine is deleted.
  const standalone = await (await as(member, "/api/webhooks", "POST", {
    name: "Standalone",
    signature: { scheme: "standard-webhooks" },
    target: { type: "bot", botId: "bot", promptTemplate: "x" },
  })).json() as PublicWebhookEndpoint;
  const attached = await (await as(member, "/api/routines", "POST", { ...base, trigger: { type: "webhook", endpointId: standalone.id } })).json() as Routine;
  expect((await as(member, `/api/routines/${attached.id}`, "DELETE")).status).toBe(200);
  expect(await ctx.docs.get(keys.workspace, keys.hook(standalone.id))).not.toBeNull();
  void time;
});
