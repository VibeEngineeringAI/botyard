import { generateKeyPairSync, randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { keys, newId, type NotificationChannel, type PublicNotificationChannel, type User, type Viewer } from "@botyard/core";
import { createTestApp, type BotyardApp } from "../../app.ts";
import { secretAad } from "../../lib/secret-rotation.ts";
import { TEST_VIEWER_HEADER } from "../../lib/auth.ts";
import { ToolServerGuard } from "../marketplace/toolservers.ts";
import queueModule from "../queue/index.ts";
import notificationsModule, { createNotificationsModule } from "./index.ts";
import { buildNotificationMessage, notificationUrlProblem, type SendDeps } from "./transports.ts";
import { encryptWebPushPayload, getOrCreateVapidKeys, vapidAuthHeader } from "./vapid.ts";

let app: BotyardApp | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
  vi.restoreAllMocks();
});

const T0 = 1_760_000_000_000;

function hdr(viewer: Viewer, extra: Record<string, string> = {}) {
  return { [TEST_VIEWER_HEADER]: JSON.stringify(viewer), ...extra };
}

async function setup(env: Record<string, string> = {}, deps?: SendDeps) {
  let time = T0;
  app = await createTestApp({
    modules: [queueModule, deps ? createNotificationsModule(deps) : notificationsModule],
    now: () => time,
    testViewers: true,
    config: { publicUrl: "https://botyard.example.test", env },
  });
  const alice: Viewer = { userId: "usr_alice", role: "member", name: "Alice", email: "alice@example.test", via: "session" };
  const bob: Viewer = { userId: "usr_bob", role: "member", name: "Bob", email: "bob@example.test", via: "session" };
  await app.ctx.docs.put(keys.workspace, keys.user(alice.userId), {
    id: alice.userId,
    email: alice.email,
    name: alice.name,
    role: alice.role,
    disabled: false,
    createdAt: time,
    updatedAt: time,
  });
  await app.ctx.docs.put(keys.workspace, keys.user(bob.userId), {
    id: bob.userId,
    email: bob.email,
    name: bob.name,
    role: bob.role,
    disabled: false,
    createdAt: time,
    updatedAt: time,
  });
  return {
    app,
    ctx: app.ctx,
    alice,
    bob,
    advance: (ms: number) => {
      time += ms;
    },
    call: async (viewer: Viewer, method: string, path: string, body?: unknown) =>
      app!.app.request(`/api/notifications${path}`, {
        method,
        headers: hdr(viewer, body !== undefined ? { "content-type": "application/json" } : {}),
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
  };
}

describe("notifications transports & VAPID crypto", () => {
  it("validates outbound notification URLs and blocks HTTP, loopback, private IPs, and credentials", async () => {
    const { ctx } = await setup();
    const publicDns = new ToolServerGuard({
      now: ctx.now,
      cacheMs: 30_000,
      resolve: async () => ["93.184.216.34"],
    });
    expect(await notificationUrlProblem(ctx, "https://hooks.slack.com/services/T0/B0/XXX", publicDns)).toBeNull();
    expect(await notificationUrlProblem(ctx, "http://hooks.slack.com/services/T0/B0/XXX", publicDns)).toMatch(/HTTPS/i);
    expect(await notificationUrlProblem(ctx, "https://127.0.0.1/hook", publicDns)).toBeTruthy();
    expect(await notificationUrlProblem(ctx, "https://169.254.169.254/latest/meta-data", publicDns)).toBeTruthy();
    expect(await notificationUrlProblem(ctx, "https://10.0.0.5/internal", publicDns)).toBeTruthy();
    expect(await notificationUrlProblem(ctx, "https://user:pass@hooks.slack.com/x", publicDns)).toBeTruthy();
    expect(await notificationUrlProblem(ctx, "https://hooks.slack.com:8443/x", publicDns)).toMatch(/443/);
    expect(await notificationUrlProblem(ctx, "https://botyard.example.test/api/hooks", publicDns)).toMatch(/Botyard server/i);
    expect(await notificationUrlProblem(ctx, "javascript:alert(1)", publicDns)).toBeTruthy();
  });

  it("builds safe notifications with authenticated /chats/<id> link and zero raw arguments or approval tokens", async () => {
    const { ctx } = await setup();
    const msg = buildNotificationMessage(ctx, {
      userIds: ["usr_alice"],
      kind: "tool_approval",
      conversationId: "conv_123",
      messageId: "msg_123",
      generation: 2,
      botName: "Atlas",
      actionLabel: "wants to run a computer command",
      source: { kind: "routine", routineId: "rtn_1", runId: "run_1", name: "Nightly Deploy", trigger: "schedule" },
      expiresAt: T0 + 3600_000,
    });
    expect(msg.url).toBe("https://botyard.example.test/chats/conv_123");
    expect(msg.url).not.toMatch(/approve|token|secret/i);
    expect(msg.title).toContain("Atlas");
    expect(msg.body).toContain("wants to run a computer command");
    expect(msg.body).toContain("Nightly Deploy");

    const takeover = buildNotificationMessage(ctx, {
      userIds: ["usr_alice"],
      kind: "human_takeover",
      conversationId: "conv_456",
      messageId: "msg_456",
      generation: 1,
      botName: "Atlas",
      actionLabel: "needs you to sign in on billing portal",
    });
    expect(takeover.url).toBe("https://botyard.example.test/chats/conv_456");
    expect(takeover.title).toContain("help");

    const outage = buildNotificationMessage(ctx, {
      kind: "model_outage",
      at: T0,
      providers: [{ name: "Anthropic", reason: "auth" }, { name: "OpenAI", reason: "no_credit" }],
    });
    expect(outage.url).toBe("https://botyard.example.test/models/providers");
    expect(outage.body).toBe("Anthropic rejected its API key and OpenAI is out of credit. Check the providers in Botyard: https://botyard.example.test/models/providers");
  });

  it("generates persistent encrypted VAPID keys, ES256 JWT headers, and RFC 8291 aes128gcm ciphertext", async () => {
    const { ctx } = await setup();
    const keys1 = await getOrCreateVapidKeys(ctx);
    const keys2 = await getOrCreateVapidKeys(ctx);
    expect(keys1.publicKey).toBe(keys2.publicKey);
    // Stored private key must be encrypted, never plaintext.
    const stored = await ctx.docs.get<{ publicKey: string; privateKeyEnc: string }>(keys.workspace, keys.vapidConfig);
    expect(stored?.data.privateKeyEnc).toBeTruthy();
    expect(stored?.data.privateKeyEnc).not.toContain("PRIVATE KEY");

    const authHeader = vapidAuthHeader("https://fcm.googleapis.com/fcm/send/abc", "mailto:ops@example.test", keys1, T0);
    expect(authHeader).toMatch(/^vapid t=[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+, k=/);
    expect(authHeader).toContain(keys1.publicKey);

    // Create a valid P-256 browser subscription keypair and encrypt a push payload.
    const browserKey = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const jwk = browserKey.publicKey.export({ format: "jwk" });
    const x = Buffer.from(jwk.x!, "base64url");
    const y = Buffer.from(jwk.y!, "base64url");
    const p256dh = Buffer.concat([Buffer.from([0x04]), x, y]).toString("base64url");
    const auth = Buffer.alloc(16, 7).toString("base64url");

    const encrypted = encryptWebPushPayload(JSON.stringify({ title: "Approval needed" }), { p256dh, auth });
    // RFC 8291 aes128gcm header: 16-byte salt + 4-byte rs + 1-byte idlen (65) + 65-byte uncompressed pubkey = 86 bytes + ciphertext + 16-byte tag
    expect(encrypted.length).toBeGreaterThan(86 + 16);
    expect(encrypted[20]).toBe(65);
    expect(encrypted[21]).toBe(0x04);
  });
});

describe("notifications module routes, encryption, SSRF & grace delay", () => {
  it("encrypts webhook URL, secret, and push subscription at rest and isolates channels per user", async () => {
    const { ctx, alice, bob, call } = await setup();
    const createRes = await call(alice, "POST", "/channels", {
      name: "Ops Slack",
      kind: "webhook",
      webhookFormat: "slack",
      url: "https://hooks.slack.com/services/T123/B456/super-secret-token",
      secret: "whsec-top-secret",
      graceDelaySeconds: 15,
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as PublicNotificationChannel;
    expect(created.urlHost).toBe("hooks.slack.com");
    expect(created.hasUrl).toBe(true);
    expect(created.hasSecret).toBe(true);
    // Public view must never expose encrypted fields or raw secrets.
    expect(JSON.stringify(created)).not.toContain("super-secret-token");
    expect(JSON.stringify(created)).not.toContain("whsec-top-secret");
    expect("urlEnc" in created).toBe(false);
    expect("secretEnc" in created).toBe(false);

    // Stored doc encrypts URL and secret.
    const raw = await ctx.docs.get<NotificationChannel>(keys.notifications(alice.userId), keys.notificationChannel(created.id));
    expect(raw?.data.urlEnc).toBeTruthy();
    expect(raw?.data.urlEnc).not.toContain("super-secret-token");
    expect(raw?.data.secretEnc).toBeTruthy();
    expect(raw?.data.secretEnc).not.toContain("whsec-top-secret");

    // Bob cannot list, modify, test, or delete Alice's channel.
    const bobList = (await (await call(bob, "GET", "/channels")).json()) as { items: PublicNotificationChannel[] };
    expect(bobList.items).toEqual([]);
    expect((await call(bob, "PATCH", `/channels/${created.id}`, { enabled: false })).status).toBe(404);
    expect((await call(bob, "POST", `/channels/${created.id}/test`)).status).toBe(404);
    expect((await call(bob, "DELETE", `/channels/${created.id}`)).status).toBe(404);

    // Alice can update and delete her channel.
    const patchRes = await call(alice, "PATCH", `/channels/${created.id}`, { enabled: false });
    expect(patchRes.status).toBe(200);
    expect((await patchRes.json()).enabled).toBe(false);
    expect((await call(alice, "DELETE", `/channels/${created.id}`)).status).toBe(200);
  });

  it("rejects SSRF URLs on both webhook and web-push channels", async () => {
    const { alice, call } = await setup();
    const badWebhook = await call(alice, "POST", "/channels", {
      name: "Local",
      kind: "webhook",
      url: "https://127.0.0.1:8080/hook",
    });
    expect(badWebhook.status).toBe(400);

    const httpWebhook = await call(alice, "POST", "/channels", {
      name: "Plain HTTP",
      kind: "webhook",
      url: "http://hooks.slack.com/services/a/b/c",
    });
    expect(httpWebhook.status).toBe(400);

    const badPush = await call(alice, "POST", "/channels", {
      name: "Bad Push",
      kind: "web-push",
      pushSubscription: {
        endpoint: "https://169.254.169.254/latest/meta-data",
        keys: { p256dh: "AAAA", auth: "BBBB" },
      },
    });
    expect(badPush.status).toBe(400);
  });

  it("skips outbound delivery when the pending approval is answered during the grace delay", async () => {
    const { ctx, alice, call, advance } = await setup();
    const created = (await (await call(alice, "POST", "/channels", {
      name: "Ops Webhook",
      kind: "webhook",
      webhookFormat: "generic",
      url: "https://hooks.slack.com/services/T1/B1/abc",
      graceDelaySeconds: 30,
    })).json()) as PublicNotificationChannel;
    expect(created.id).toBeTruthy();

    // Seed authoritative approval#state as pending at T0.
    await ctx.docs.put(keys.messages("conv_grace"), keys.approvalState, {
      conversationId: "conv_grace",
      kind: "tool_approval",
      status: "pending",
      generation: 1,
      updatedAt: T0,
    });

    await ctx.services.notifications!.notifyPendingAction({
      userIds: [alice.userId],
      kind: "tool_approval",
      conversationId: "conv_grace",
      messageId: "msg_grace",
      generation: 1,
      botName: "Atlas",
      actionLabel: "wants to run a computer command",
    });

    // User answers in-app BEFORE the 30s grace delay elapses.
    await ctx.docs.put(keys.messages("conv_grace"), keys.approvalState, {
      conversationId: "conv_grace",
      kind: "tool_approval",
      status: "resolved",
      generation: 1,
      updatedAt: T0 + 10_000,
    });

    // Even after advancing past the grace delay, the worker checks approval#state and skips network delivery.
    advance(35_000);
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    await ctx.services.queue!.drain("notifications");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("cleans up all notification channels when a user is deleted via userDeletedHooks", async () => {
    const { ctx, alice, call } = await setup();
    const res = await call(alice, "POST", "/channels", {
      name: "Email",
      kind: "email",
    });
    expect(res.status).toBe(201);
    const before = await ctx.docs.query(keys.notifications(alice.userId), { prefix: "channel#" });
    expect(before.items).toHaveLength(1);

    for (const hook of ctx.userDeletedHooks) {
      await hook(alice.userId);
    }

    const after = await ctx.docs.query(keys.notifications(alice.userId), { prefix: "channel#" });
    expect(after.items).toHaveLength(0);
  });
});

describe("web push on phones: expired subscriptions, repeat enables, urgency and retries", () => {
  const EXPIRED = "This device's push subscription has expired. Enable push notifications again on that device.";

  /** A browser's push subscription with a real P-256 key, as `PushSubscription.toJSON()` gives it. */
  function subscription(endpoint: string) {
    const jwk = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).publicKey.export({ format: "jwk" });
    const point = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, "base64url"), Buffer.from(jwk.y!, "base64url")]);
    return { endpoint, keys: { p256dh: point.toString("base64url"), auth: randomBytes(16).toString("base64url") } };
  }

  /** A push service that gives these answers in turn (the last one from then on) and records what it was sent. */
  async function setupPush(...answers: (number | Error | (() => Response))[]) {
    const requests: { url: string; headers: Headers }[] = [];
    const hooks: { beforeAnswer?: () => Promise<unknown> } = {};
    const fetch: typeof globalThis.fetch = async (input, init) => {
      requests.push({ url: String(input), headers: new Headers(init?.headers) });
      await hooks.beforeAnswer?.();
      const answer = answers[Math.min(requests.length, answers.length) - 1] ?? 201;
      if (answer instanceof Error) throw answer;
      return typeof answer === "function" ? answer() : new Response(null, { status: answer });
    };
    const guard = new ToolServerGuard({ now: () => T0, cacheMs: 30_000, resolve: async () => ["93.184.216.34"] });
    const base = await setup({}, { fetch, guard });
    const { ctx, alice, call } = base;
    const channels = async () =>
      ((await (await call(alice, "GET", "/channels")).json()) as { items: PublicNotificationChannel[] }).items;
    const enable = (sub: ReturnType<typeof subscription>, extra: Record<string, unknown> = {}) =>
      call(alice, "POST", "/channels", { name: "My phone", kind: "web-push", graceDelaySeconds: 0, pushSubscription: sub, ...extra });
    /** Raises an approval alert for Alice and returns the id of the job that delivers it to `channelId`. */
    const alert = async (channelId: string, conversationId = "conv_push") => {
      await ctx.docs.put(keys.messages(conversationId), keys.approvalState, {
        conversationId,
        conversationKind: "run",
        ownerId: alice.userId,
        readers: [alice.userId],
        kind: "tool_approval",
        status: "pending",
        generation: 1,
        updatedAt: T0,
      });
      await ctx.services.notifications!.notifyPendingAction({
        userIds: [alice.userId],
        kind: "tool_approval",
        conversationId,
        messageId: "msg_push",
        generation: 1,
        botName: "Atlas",
        actionLabel: "wants to run a computer command",
      });
      return `notify:tool_approval:${alice.userId}:${channelId}:${conversationId}:msg_push:1`;
    };
    /** Runs due jobs and waits for the job to reach `status` (the module's own worker may be the one that runs it). */
    const drainUntil = async (jobId: string, status: string) => {
      await ctx.services.queue!.drain("notifications");
      await vi.waitFor(async () => expect((await ctx.services.queue!.get("notifications", jobId))?.status).toBe(status));
      return (await ctx.services.queue!.get("notifications", jobId))!;
    };
    return { ...base, requests, hooks, channels, enable, alert, drainUntil };
  }

  it("removes a channel when an alert finds its subscription gone, without retrying", async () => {
    const { enable, alert, drainUntil, channels, requests } = await setupPush(410);
    const created = (await (await enable(subscription("https://push.example.test/send/gone-a"))).json()) as PublicNotificationChannel;
    expect(await channels()).toHaveLength(1);

    const job = await drainUntil(await alert(created.id), "done");
    expect(job.attempts).toBe(1);
    expect(requests).toHaveLength(1);
    expect(await channels()).toEqual([]);
  });

  it("tells admins about a model outage, and only while it lasts", async () => {
    const { ctx, alice, bob, enable, call, requests } = await setupPush(201);
    // Alice is an admin; Bob has a channel too but is a member.
    const user = (await ctx.docs.get<User>(keys.workspace, keys.user(alice.userId)))!.data;
    await ctx.docs.put(keys.workspace, keys.user(alice.userId), { ...user, role: "admin" });
    const mine = (await (await enable(subscription("https://push.example.test/send/admin"))).json()) as PublicNotificationChannel;
    expect((await call(bob, "POST", "/channels", { name: "Bob's", kind: "web-push", graceDelaySeconds: 0, pushSubscription: subscription("https://push.example.test/send/member") })).status).toBe(201);
    const providers = [{ providerId: "p", name: "Anthropic", reason: "auth", since: T0 }];
    let down = providers;
    ctx.services.modelOutage = { status: async () => ({ providers: down }) };
    const raise = async (at: number) => {
      await ctx.services.notifications!.notifyModelOutage({ kind: "model_outage", at, providers });
      const id = `notify:model_outage:${alice.userId}:${mine.id}:${at}`;
      await ctx.services.queue!.drain("notifications");
      await vi.waitFor(async () => expect((await ctx.services.queue!.get("notifications", id))?.status).toBe("done"));
    };

    await raise(T0);
    await raise(T0); // the same alert again
    expect(requests.map((request) => request.url)).toEqual(["https://push.example.test/send/admin"]);
    expect(requests[0]!.headers.get("ttl")).toBe("86400");

    down = [];
    await raise(T0 + 1);
    expect(requests).toHaveLength(1);
  });

  it("removes a channel when a test finds its subscription gone and says the subscription expired", async () => {
    const { alice, call, enable, channels } = await setupPush(404);
    const created = (await (await enable(subscription("https://push.example.test/send/gone-b"))).json()) as PublicNotificationChannel;

    const res = await call(alice, "POST", `/channels/${created.id}/test`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: false, message: EXPIRED });
    expect(await channels()).toEqual([]);
    expect((await call(alice, "POST", `/channels/${created.id}/test`)).status).toBe(404);
  });

  it("keeps a channel that was saved while the push service was reporting its old subscription gone", async () => {
    const { alice, call, enable, channels, hooks } = await setupPush(410);
    const endpoint = "https://push.example.test/send/gone-c";
    const created = (await (await enable(subscription(endpoint))).json()) as PublicNotificationChannel;
    hooks.beforeAnswer = () => enable(subscription(endpoint), { name: "Renewed" });

    expect(await (await call(alice, "POST", `/channels/${created.id}/test`)).json()).toEqual({ ok: false, message: EXPIRED });
    expect((await channels()).map((ch) => [ch.id, ch.name])).toEqual([[created.id, "Renewed"]]);
  });

  it("answers a repeat enable for one endpoint with the same channel, updated, even at the channel cap", async () => {
    const { ctx, alice, call, enable, channels } = await setupPush(201);
    const endpoint = "https://push.example.test/send/secret-device-token";
    const first = await enable(subscription(endpoint));
    expect(first.status).toBe(201);
    const created = (await first.json()) as PublicNotificationChannel;
    for (let i = 0; i < 19; i++) {
      expect((await call(alice, "POST", "/channels", { name: `Email ${i}`, kind: "email" })).status).toBe(201);
    }

    const renewed = subscription(endpoint);
    const second = await enable(renewed, { name: "Pixel", graceDelaySeconds: 45 });
    expect(second.status).toBe(200);
    const text = await second.text();
    expect(text).not.toContain("secret-device-token");
    const updated = JSON.parse(text) as PublicNotificationChannel;
    expect(updated).toMatchObject({ id: created.id, name: "Pixel", graceDelaySeconds: 45, enabled: true, createdAt: created.createdAt });
    expect(created.id).not.toContain("secret-device-token");

    const listed = await channels();
    expect(listed).toHaveLength(20);
    expect(listed.filter((ch) => ch.kind === "web-push").map((ch) => ch.id)).toEqual([created.id]);
    const stored = await ctx.docs.get<NotificationChannel>(keys.notifications(alice.userId), keys.notificationChannel(created.id));
    expect(JSON.parse(ctx.secrets.decrypt(stored!.data.pushSubscriptionEnc!, { aad: secretAad.notificationPush(alice.userId, created.id) }))).toEqual(renewed);

    // A different device is a new channel, which the cap still refuses.
    const other = await enable(subscription("https://push.example.test/send/other-device"));
    expect(other.status).toBe(409);
    expect(((await other.json()) as { error: { code: string } }).error.code).toBe("too_many_channels");
  });

  it("keeps a channel switched off when a repeat enable does not say whether it is enabled", async () => {
    const { alice, call, enable } = await setupPush(201);
    const sub = subscription("https://push.example.test/send/quiet");
    const created = (await (await enable(sub)).json()) as PublicNotificationChannel;
    await call(alice, "PATCH", `/channels/${created.id}`, { enabled: false, graceDelaySeconds: 60 });

    const kept = (await (await call(alice, "POST", "/channels", { name: "My phone", kind: "web-push", pushSubscription: sub })).json()) as PublicNotificationChannel;
    expect(kept).toMatchObject({ id: created.id, enabled: false, graceDelaySeconds: 60 });
    const on = (await (await enable(sub, { enabled: true })).json()) as PublicNotificationChannel;
    expect(on).toMatchObject({ id: created.id, enabled: true, graceDelaySeconds: 0 });
  });

  it("leaves one channel when several enables for one endpoint race", async () => {
    const { enable, channels } = await setupPush(201);
    const endpoint = "https://push.example.test/send/race";
    const responses = await Promise.all([1, 2, 3].map((n) => enable(subscription(endpoint), { name: `Tab ${n}` })));
    expect(responses.map((res) => res.status).sort()).toEqual([200, 200, 201]);
    const ids = await Promise.all(responses.map(async (res) => ((await res.json()) as PublicNotificationChannel).id));
    expect(new Set(ids).size).toBe(1);
    expect((await channels()).map((ch) => ch.id)).toEqual([ids[0]]);
  });

  it("reuses the oldest channel made for the endpoint before ids came from it, and drops its duplicates", async () => {
    const { ctx, alice, enable, channels } = await setupPush(201);
    const endpoint = "https://push.example.test/send/legacy";
    const legacy = [T0 - 2000, T0 - 1000].map((createdAt) => ({
      id: newId("nch", createdAt),
      userId: alice.userId,
      name: "This browser",
      kind: "web-push" as const,
      enabled: true,
      graceDelaySeconds: 15,
      pushSubscriptionEnc: ctx.secrets.encrypt(JSON.stringify(subscription(endpoint))),
      urlHost: "push.example.test",
      createdAt,
      updatedAt: createdAt,
    }));
    for (const channel of legacy) {
      await ctx.docs.put(keys.notifications(alice.userId), keys.notificationChannel(channel.id), channel);
    }

    const res = await enable(subscription(endpoint), { name: "Pixel" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id: legacy[0]!.id, name: "Pixel", createdAt: T0 - 2000 });
    expect((await channels()).map((ch) => ch.id)).toEqual([legacy[0]!.id]);
  });

  it("lets a channel's keys be renewed but refuses to move it to another endpoint", async () => {
    const { ctx, alice, call, enable, channels } = await setupPush(201);
    const endpoint = "https://push.example.test/send/stays";
    const created = (await (await enable(subscription(endpoint))).json()) as PublicNotificationChannel;

    const renewed = subscription(endpoint);
    expect((await call(alice, "PATCH", `/channels/${created.id}`, { pushSubscription: renewed })).status).toBe(200);
    const stored = await ctx.docs.get<NotificationChannel>(keys.notifications(alice.userId), keys.notificationChannel(created.id));
    expect(JSON.parse(ctx.secrets.decrypt(stored!.data.pushSubscriptionEnc!, { aad: secretAad.notificationPush(alice.userId, created.id) }))).toEqual(renewed);

    const moved = await call(alice, "PATCH", `/channels/${created.id}`, {
      pushSubscription: subscription("https://push.example.test/send/elsewhere"),
    });
    expect(moved.status).toBe(409);
    expect(((await moved.json()) as { error: { code: string } }).error.code).toBe("push_endpoint_changed");
    expect(JSON.parse(ctx.secrets.decrypt((await ctx.docs.get<NotificationChannel>(stored!.pk, stored!.sk))!.data.pushSubscriptionEnc!, { aad: secretAad.notificationPush(alice.userId, created.id) }))).toEqual(renewed);
    expect(await channels()).toHaveLength(1);
  });

  it("gives an endpoint the same channel id again after its channel was removed", async () => {
    const { alice, call, enable, channels } = await setupPush(201);
    const sub = subscription("https://push.example.test/send/again");
    const first = (await (await enable(sub)).json()) as PublicNotificationChannel;
    expect((await call(alice, "DELETE", `/channels/${first.id}`)).status).toBe(200);

    const again = await enable(sub);
    expect(again.status).toBe(201);
    expect(((await again.json()) as PublicNotificationChannel).id).toBe(first.id);
    expect(await channels()).toHaveLength(1);
  });

  it("replaces a subscription it can no longer read when the device enables push again", async () => {
    const { ctx, alice, enable, channels } = await setupPush(201);
    const sub = subscription("https://push.example.test/send/unreadable");
    const created = (await (await enable(sub)).json()) as PublicNotificationChannel;
    const pk = keys.notifications(alice.userId);
    const sk = keys.notificationChannel(created.id);
    const doc = (await ctx.docs.get<NotificationChannel>(pk, sk))!;
    await ctx.docs.put(pk, sk, { ...doc.data, pushSubscriptionEnc: "not-a-ciphertext" });

    const again = await enable(sub);
    expect(again.status).toBe(200);
    expect(((await again.json()) as PublicNotificationChannel).id).toBe(created.id);
    expect(JSON.parse(ctx.secrets.decrypt((await ctx.docs.get<NotificationChannel>(pk, sk))!.data.pushSubscriptionEnc!, { aad: secretAad.notificationPush(alice.userId, created.id) }))).toEqual(sub);
    expect(await channels()).toHaveLength(1);
  });

  it("sends a push with high urgency and keeps its TTL", async () => {
    const { alice, call, enable, requests } = await setupPush(201);
    const endpoint = "https://push.example.test/send/urgent";
    const created = (await (await enable(subscription(endpoint))).json()) as PublicNotificationChannel;

    expect(await (await call(alice, "POST", `/channels/${created.id}/test`)).json()).toEqual({ ok: true, message: "Test notification sent." });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe(endpoint);
    expect(requests[0]!.headers.get("urgency")).toBe("high");
    expect(requests[0]!.headers.get("ttl")).toBe("3600");
    expect(requests[0]!.headers.get("content-encoding")).toBe("aes128gcm");
  });

  it.each([
    ["HTTP 503", 503],
    ["HTTP 429", 429],
    ["a network error", new TypeError("fetch failed")],
  ])("retries an alert after %s and counts it once against the person's budget", async (_name, failure) => {
    const { ctx, alice, enable, alert, drainUntil, advance, channels, requests } = await setupPush(failure, 201);
    const created = (await (await enable(subscription("https://push.example.test/send/flaky"))).json()) as PublicNotificationChannel;
    const jobId = await alert(created.id);

    const failed = await drainUntil(jobId, "queued");
    expect(failed.attempts).toBe(1);
    expect(requests).toHaveLength(1);

    // The queue's default backoff before a second attempt is at most 2.5 seconds.
    advance(3000);
    const delivered = await drainUntil(jobId, "done");
    expect(delivered.attempts).toBe(2);
    expect(requests).toHaveLength(2);
    expect(await channels()).toHaveLength(1);
    const budget = await ctx.docs.query<{ count: number }>(keys.notifications(alice.userId), { prefix: "rate#notify#" });
    expect(budget.items.map((doc) => doc.data.count)).toEqual([1]);
  });

  it("gives up after the job's attempts when the push service stays down, and keeps the channel", async () => {
    const { enable, alert, drainUntil, advance, channels, requests } = await setupPush(503);
    const created = (await (await enable(subscription("https://push.example.test/send/down"))).json()) as PublicNotificationChannel;
    const jobId = await alert(created.id);

    await drainUntil(jobId, "queued");
    advance(3000);
    const job = await drainUntil(jobId, "failed");
    expect(job.attempts).toBe(2);
    expect(requests).toHaveLength(2);
    expect(await channels()).toHaveLength(1);
  });

  it("does not send an accepted alert again when the push service's answer body fails to arrive", async () => {
    const broken = () =>
      new Response(new ReadableStream({ pull: (controller) => controller.error(new Error("connection reset")) }), { status: 201 });
    const { ctx, enable, alert, drainUntil, advance, requests } = await setupPush(broken);
    const created = (await (await enable(subscription("https://push.example.test/send/half-answer"))).json()) as PublicNotificationChannel;
    const jobId = await alert(created.id);

    const job = await drainUntil(jobId, "done");
    expect(job.attempts).toBe(1);
    advance(10_000);
    await ctx.services.queue!.drain("notifications");
    expect(requests).toHaveLength(1);
  });

  it("does not retry a webhook alert, which its destination may already have received", async () => {
    const { ctx, alice, call, alert, drainUntil, advance, requests } = await setupPush(503);
    const res = await call(alice, "POST", "/channels", {
      name: "Ops",
      kind: "webhook",
      url: "https://alerts.example.test/botyard",
      graceDelaySeconds: 0,
    });
    expect(res.status).toBe(201);
    const jobId = await alert(((await res.json()) as PublicNotificationChannel).id);

    const job = await drainUntil(jobId, "done");
    expect(job.attempts).toBe(1);
    advance(10_000);
    await ctx.services.queue!.drain("notifications");
    expect(requests).toHaveLength(1);
  });

  it("does not retry an alert the push service refuses with HTTP 400", async () => {
    const { ctx, enable, alert, drainUntil, advance, channels, requests } = await setupPush(400);
    const created = (await (await enable(subscription("https://push.example.test/send/refused"))).json()) as PublicNotificationChannel;
    const jobId = await alert(created.id);

    const job = await drainUntil(jobId, "done");
    expect(job.attempts).toBe(1);
    advance(10_000);
    await ctx.services.queue!.drain("notifications");
    expect(requests).toHaveLength(1);
    expect(await channels()).toHaveLength(1);
  });
});
