import { generateKeyPairSync } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { keys, type NotificationChannel, type PublicNotificationChannel, type Viewer } from "@botyard/core";
import { createTestApp, type BotyardApp } from "../../app.ts";
import { TEST_VIEWER_HEADER } from "../../lib/auth.ts";
import { ToolServerGuard } from "../marketplace/toolservers.ts";
import queueModule from "../queue/index.ts";
import notificationsModule from "./index.ts";
import { buildNotificationMessage, notificationUrlProblem } from "./transports.ts";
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

async function setup(env: Record<string, string> = {}) {
  let time = T0;
  app = await createTestApp({
    modules: [queueModule, notificationsModule],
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
