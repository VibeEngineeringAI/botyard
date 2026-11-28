/**
 * Routines and webhooks belong to their creator: the matrix of creator, another
 * member, an admin who is not the creator and an anonymous caller, through the
 * HTTP routes, with the real queue and chat runner.
 */
import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { Bot, ComputerSpec, keys, type Routine, type RoutineRun, type Viewer, type WebhookDelivery } from "@botyard/core";
import { createTestApp, type BotyardApp } from "../../app.ts";
import { TEST_VIEWER_HEADER } from "../../lib/auth.ts";
import { createChatModule } from "../chat/index.ts";
import queue from "../queue/index.ts";
import webhooks from "../webhooks/index.ts";
import { disableOwnedBy } from "./index.ts";
import routines from "./index.ts";

const viewer = (userId: string, role: Viewer["role"] = "member"): Viewer => ({ userId, role, name: userId, email: `${userId}@example.test`, via: "session" });
const alice = viewer("alice");
const bob = viewer("bob");
const admin = viewer("boss", "admin");
const KEY = "alice-signing-key";

let app: BotyardApp | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function setup() {
  const chat = createChatModule({ demoDelayMs: 0 });
  app = await createTestApp({ modules: [queue, chat, routines, webhooks], testViewers: true, testDefaultViewer: null });
  const { ctx } = app;
  const now = ctx.now();
  for (const v of [alice, bob, admin]) {
    await ctx.docs.put(keys.workspace, keys.user(v.userId), { id: v.userId, email: v.email, name: v.userId, role: v.role, disabled: false, createdAt: now, updatedAt: now });
  }
  await ctx.docs.put(keys.workspace, keys.provider("prv_demo"), { id: "prv_demo", kind: "mock", name: "Demo", headers: {}, createdAt: now, updatedAt: now });
  for (const name of ["Atlas", "Juno"]) {
    await ctx.docs.put(keys.workspace, keys.bot(`bot_${name.toLowerCase()}`), Bot.parse({
      id: `bot_${name.toLowerCase()}`, name, role: "", color: "#336699", glyph: "circle",
      routing: { primary: { provider: "prv_demo", model: "demo" } }, computer: ComputerSpec.parse({ enabled: false }), createdAt: now, updatedAt: now,
    }));
  }
  const local = app;
  async function call(method: string, path: string, body?: unknown, as?: Viewer) {
    const res = await local.app.request(path.startsWith("/") ? path : `/api/${path}`, {
      method,
      headers: { ...(as ? { [TEST_VIEWER_HEADER]: JSON.stringify(as) } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : undefined };
  }
  async function ok(method: string, path: string, body: unknown, as: Viewer, status = 200) {
    const res = await call(method, path, body, as);
    expect(res.status, JSON.stringify(res.body)).toBe(status);
    return res.body;
  }
  async function drain() {
    for (let i = 0; i < 20; i++) {
      const n = (await ctx.services.queue!.drain("webhooks")) + (await ctx.services.queue!.drain("routines"));
      await chat.idle();
      if (n === 0) return;
    }
  }
  function hook(endpointId: string, payload: unknown, key = KEY) {
    const body = JSON.stringify(payload);
    return local.app.request(`/hooks/${endpointId}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-signature": createHmac("sha256", key).update(body).digest("hex"), "x-api-key": "SENDER-HEADER-SECRET" },
      body,
    });
  }
  return { ctx, call, ok, drain, hook };
}

const routineInput = { name: "Daily", botId: "bot_atlas", prompt: "ALICE-ROUTINE-PROMPT {{payload.id}}", trigger: { type: "manual" } };

describe("routines", () => {
  it("are visible and changeable only by their creator and admins", async () => {
    const t = await setup();
    const routine: Routine = await t.ok("POST", "routines", routineInput, alice, 201);
    expect(routine.createdBy).toBe("alice");
    const path = `routines/${routine.id}`;

    expect((await t.ok("GET", "routines", undefined, alice)).items.map((r: Routine) => r.id)).toEqual([routine.id]);
    expect((await t.ok("GET", "routines", undefined, admin)).items.map((r: Routine) => r.id)).toEqual([routine.id]);
    expect((await t.ok("GET", "routines", undefined, bob)).items).toEqual([]);
    expect((await t.call("GET", "routines")).status).toBe(401);

    for (const [method, suffix, body] of [["GET", "", undefined], ["PATCH", "", { name: "Bob's now" }], ["POST", "/run", undefined], ["GET", "/runs", undefined], ["DELETE", "", undefined]] as const) {
      expect((await t.call(method, path + suffix, body, bob)).status, `${method} ${suffix}`).toBe(404);
      expect((await t.call(method, path + suffix, body)).status, `${method} ${suffix}`).toBe(401);
    }
    expect((await t.ok("GET", path, undefined, admin)).prompt).toContain("ALICE-ROUTINE-PROMPT");
    expect((await t.ok("PATCH", path, { name: "Renamed by admin" }, admin)).createdBy).toBe("alice");
    // A patch cannot hand the routine to someone else.
    expect((await t.ok("PATCH", path, { name: "Mine", createdBy: "bob" }, alice)).createdBy).toBe("alice");
  });

  it("run in a conversation the creator owns; an admin sees run metadata only", async () => {
    const t = await setup();
    const routine: Routine = await t.ok("POST", "routines", routineInput, alice, 201);
    await t.ok("POST", `routines/${routine.id}/run`, undefined, alice, 202);
    await t.drain();
    const [run]: RoutineRun[] = (await t.ok("GET", `routines/${routine.id}/runs`, undefined, alice)).items;
    expect(run).toMatchObject({ status: "succeeded" });
    expect(run!.resultPreview).toBeTruthy();
    const conversation = await t.ok("GET", `conversations/${run!.conversationId}`, undefined, alice);
    expect(conversation.ownerId).toBe("alice");
    expect(JSON.stringify(await t.ok("GET", `conversations/${run!.conversationId}/messages`, undefined, alice))).toContain("ALICE-ROUTINE-PROMPT");

    // Reviewer proof: another member reading the run, its conversation and the prompt.
    expect((await t.call("GET", `routines/${routine.id}/runs`, undefined, bob)).status).toBe(404);
    expect((await t.call("GET", `conversations/${run!.conversationId}/messages`, undefined, bob)).status).toBe(404);
    expect((await t.call("GET", `conversations/${run!.conversationId}/messages`, undefined, admin)).status).toBe(404);
    expect((await t.ok("GET", "conversations?kind=run", undefined, bob)).items).toEqual([]);

    const [seen] = (await t.ok("GET", `routines/${routine.id}/runs`, undefined, admin)).items;
    expect(seen).toMatchObject({ id: run!.id, status: "succeeded" });
    expect(seen).not.toHaveProperty("resultPreview");
    expect(seen).not.toHaveProperty("conversationId");
  });

  it("with no creator (older data) are for admins only", async () => {
    const t = await setup();
    const now = t.ctx.now();
    await t.ctx.docs.put(keys.workspace, keys.routine("rtn_old"), { id: "rtn_old", name: "Old", botId: "bot_atlas", prompt: "OLD", trigger: { type: "manual" }, enabled: true, createdAt: now, updatedAt: now });
    expect((await t.ok("GET", "routines", undefined, alice)).items).toEqual([]);
    expect((await t.call("GET", "routines/rtn_old", undefined, alice)).status).toBe(404);
    expect((await t.ok("GET", "routines", undefined, admin)).items).toHaveLength(1);
    await t.ok("GET", "routines/rtn_old", undefined, admin);
  });

  it("and webhooks of a deleted person are disabled and stay visible to admins", async () => {
    const t = await setup();
    const routine: Routine = await t.ok("POST", "routines", { ...routineInput, trigger: { type: "schedule", cron: "0 9 * * *" } }, alice, 201);
    const endpoint = await t.ok("POST", "webhooks", { name: "In", signature: { scheme: "hmac-sha256" }, secret: KEY, target: { type: "bot", botId: "bot_atlas", promptTemplate: "x" } }, alice, 201);
    const other: Routine = await t.ok("POST", "routines", routineInput, bob, 201);
    expect(await disableOwnedBy(t.ctx, "alice")).toEqual({ routines: 1, webhooks: 1 });
    const after = await t.ok("GET", `routines/${routine.id}`, undefined, admin);
    expect(after).toMatchObject({ enabled: false, createdBy: "alice" });
    expect(after.nextRunAt).toBeUndefined();
    expect((await t.ok("GET", `webhooks/${endpoint.id}`, undefined, admin)).enabled).toBe(false);
    expect((await t.ok("GET", `routines/${other.id}`, undefined, bob)).enabled).toBe(true);
    expect((await t.hook(endpoint.id, { id: 1 })).status).toBe(404);
    // A run queued before the deletion does not run on the deleted person's behalf.
    await t.ctx.docs.delete(keys.workspace, keys.user("alice"));
    await t.ok("PATCH", `routines/${routine.id}`, { enabled: true }, admin);
    await t.ok("POST", `routines/${routine.id}/run`, undefined, admin, 202);
    await t.drain();
    const [run] = (await t.ok("GET", `routines/${routine.id}/runs`, undefined, admin)).items;
    expect(run).toMatchObject({ status: "failed", error: "The person who created this routine no longer has an account." });
  });
});

describe("webhooks", () => {
  async function aliceEndpoint(t: Awaited<ReturnType<typeof setup>>, target: unknown = { type: "bot", botId: "bot_atlas", promptTemplate: "Handle {{payload.id}}" }) {
    return t.ok("POST", "webhooks", { name: "Deploys", signature: { scheme: "hmac-sha256" }, secret: KEY, target }, alice, 201);
  }

  it("are visible only to their creator and admins; admins see delivery metadata only", async () => {
    const t = await setup();
    const endpoint = await aliceEndpoint(t);
    expect(endpoint.createdBy).toBe("alice");
    expect((await t.hook(endpoint.id, { id: "ALICE-PAYLOAD" })).status).toBe(202);
    await t.drain();
    const [mine]: WebhookDelivery[] = (await t.ok("GET", `webhooks/${endpoint.id}/deliveries`, undefined, alice)).items;
    expect(mine!.request.bodyPreview).toContain("ALICE-PAYLOAD");
    expect(mine).toMatchObject({ status: "processed", result: { ok: true } });
    const conversationId = mine!.result!.conversationId!;
    expect((await t.ok("GET", `conversations/${conversationId}`, undefined, alice)).ownerId).toBe("alice");

    expect((await t.ok("GET", "webhooks", undefined, bob)).items).toEqual([]);
    expect((await t.ok("GET", "webhooks", undefined, admin)).items).toHaveLength(1);
    expect((await t.call("GET", "webhooks")).status).toBe(401);
    const base = `webhooks/${endpoint.id}`;
    for (const [method, suffix, body] of [
      ["GET", "", undefined], ["PATCH", "", { name: "Taken" }], ["POST", "/rotate-secret", undefined],
      ["GET", "/deliveries", undefined], ["GET", `/deliveries/${mine!.id}`, undefined], ["POST", `/deliveries/${mine!.id}/retry`, undefined], ["DELETE", "", undefined],
    ] as const) {
      expect((await t.call(method, base + suffix, body, bob)).status, `${method} ${suffix}`).toBe(404);
      expect((await t.call(method, base + suffix, body)).status, `${method} ${suffix}`).toBe(401);
    }
    // Reviewer proof: the payload through the run conversation.
    for (const other of [bob, admin]) expect((await t.call("GET", `conversations/${conversationId}/messages`, undefined, other)).status).toBe(404);

    for (const seen of [(await t.ok("GET", `${base}/deliveries`, undefined, admin)).items[0], await t.ok("GET", `${base}/deliveries/${mine!.id}`, undefined, admin)]) {
      expect(seen).toMatchObject({ id: mine!.id, status: "processed", result: { ok: true } });
      expect(JSON.stringify(seen)).not.toMatch(/ALICE-PAYLOAD|SENDER-HEADER-SECRET/);
      expect(seen.request.bodyPreview).toBe("");
      expect(seen.request.headers).toEqual({});
      expect(seen.result).not.toHaveProperty("summary");
      expect(seen.result).not.toHaveProperty("conversationId");
    }
    await t.ok("GET", base, undefined, admin);
  });

  it("with no signature can be created or switched to only by an admin", async () => {
    const t = await setup();
    const target = { type: "bot", botId: "bot_atlas", promptTemplate: "x" };
    const denied = await t.call("POST", "webhooks", { name: "Open", target }, alice);
    expect(denied.status).toBe(403);
    expect(denied.body.error.code).toBe("forbidden_field");
    expect((await t.call("POST", "webhooks", { name: "Open", signature: { scheme: "none" }, target }, alice)).status).toBe(403);
    const endpoint = await aliceEndpoint(t);
    const switched = await t.call("PATCH", `webhooks/${endpoint.id}`, { signature: { scheme: "none" } }, alice);
    expect(switched.status).toBe(403);
    expect(switched.body.error.code).toBe("forbidden_field");
    await t.ok("PATCH", `webhooks/${endpoint.id}`, { name: "Still signed" }, alice);
    expect((await t.ok("POST", "webhooks", { name: "Open", target }, admin, 201)).signature.scheme).toBe("none");
    await t.ok("PATCH", `webhooks/${endpoint.id}`, { signature: { scheme: "none" } }, admin);
    // An admin-made unsigned endpoint stays editable by... the admin only (it is theirs), and alice's own edits keep working.
    await t.ok("PATCH", `webhooks/${endpoint.id}`, { name: "Unsigned now" }, alice);
  });

  it("trigger only routines of the same person, unless an admin made the endpoint", async () => {
    const t = await setup();
    const own: Routine = await t.ok("POST", "routines", routineInput, alice, 201);
    const bobs: Routine = await t.ok("POST", "routines", { ...routineInput, prompt: "BOB-ROUTINE" }, bob, 201);

    // Pointing an endpoint at a routine you cannot see is refused up front.
    const refused = await t.call("POST", "webhooks", { name: "X", signature: { scheme: "hmac-sha256" }, secret: KEY, target: { type: "routine", routineId: bobs.id } }, alice);
    expect(refused.status).toBe(400);
    expect(refused.body.error.message).toBe("The selected routine does not exist.");

    const good = await aliceEndpoint(t, { type: "routine", routineId: own.id });
    expect((await t.hook(good.id, { id: "OWN" })).status).toBe(202);
    await t.drain();
    const [ok] = (await t.ok("GET", `webhooks/${good.id}/deliveries`, undefined, alice)).items;
    expect(ok).toMatchObject({ status: "processed", result: { ok: true } });
    expect((await t.ok("GET", `conversations/${ok.result.conversationId}`, undefined, alice)).ownerId).toBe("alice");

    // An endpoint that targets someone else's routine (data written before this check, or a routine handed over) fails clearly.
    const now = t.ctx.now();
    const doc = await t.ctx.docs.get<Record<string, unknown>>(keys.workspace, keys.hook(good.id));
    await t.ctx.docs.put(keys.workspace, keys.hook(good.id), { ...doc!.data, target: { type: "routine", routineId: bobs.id }, maxAttempts: 1, updatedAt: now });
    expect((await t.hook(good.id, { id: "CROSS" })).status).toBe(202);
    await t.drain();
    const [crossed] = (await t.ok("GET", `webhooks/${good.id}/deliveries`, undefined, alice)).items;
    expect(crossed).toMatchObject({ status: "failed", error: "This webhook cannot run a routine that belongs to someone else." });
    expect((await t.ok("GET", `routines/${bobs.id}/runs`, undefined, bob)).items).toEqual([]);

    // An admin's endpoint may run anyone's routine; the run belongs to the routine's creator.
    const adminHook = await t.ok("POST", "webhooks", { name: "Ops", signature: { scheme: "hmac-sha256" }, secret: KEY, target: { type: "routine", routineId: bobs.id } }, admin, 201);
    expect((await t.hook(adminHook.id, { id: "OPS" })).status).toBe(202);
    await t.drain();
    const [run] = (await t.ok("GET", `routines/${bobs.id}/runs`, undefined, bob)).items;
    expect(run).toMatchObject({ status: "succeeded", trigger: "webhook" });
    expect((await t.ok("GET", `conversations/${run.conversationId}`, undefined, bob)).ownerId).toBe("bob");
    // The admin's delivery keeps run metadata only, as bob's run history shows the admin: no answer, no conversation.
    const [opsDelivery] = (await t.ok("GET", `webhooks/${adminHook.id}/deliveries`, undefined, admin)).items;
    expect(opsDelivery.result).toEqual({ ok: true, runId: run.id });
    expect(JSON.stringify(opsDelivery)).not.toContain(run.conversationId);
    const [adminView] = (await t.ok("GET", `routines/${bobs.id}/runs`, undefined, admin)).items;
    expect(adminView).not.toHaveProperty("resultPreview");
  });

  it("keep the routine's own error from an admin's endpoint pointed at someone else's routine", async () => {
    const t = await setup();
    const bobs: Routine = await t.ok("POST", "routines", { ...routineInput, prompt: "BOB-ROUTINE" }, bob, 201);
    const adminHook = await t.ok("POST", "webhooks", { name: "Ops", signature: { scheme: "hmac-sha256" }, secret: KEY, maxAttempts: 1, target: { type: "routine", routineId: bobs.id } }, admin, 201);
    // Bob's account is disabled: his routine's run fails with a reason only he should read in full.
    const user = await t.ctx.docs.get<Record<string, unknown>>(keys.workspace, keys.user("bob"));
    await t.ctx.docs.put(keys.workspace, keys.user("bob"), { ...user!.data, disabled: true });
    expect((await t.hook(adminHook.id, { id: "OPS" })).status).toBe(202);
    await t.drain();
    const [run] = (await t.ok("GET", `routines/${bobs.id}/runs`, undefined, admin)).items;
    expect(run).toMatchObject({ status: "failed", error: "The account of the person who created this routine is disabled." });
    const [delivery] = (await t.ok("GET", `webhooks/${adminHook.id}/deliveries`, undefined, admin)).items;
    expect(delivery).toMatchObject({ status: "failed", error: "The routine did not finish successfully." });
  });
});
