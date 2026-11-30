import { createHmac } from "node:crypto";
import {
  keys,
  StorageError,
  type ModelRef,
  type PublicWebhookEndpoint,
  type WebhookAck,
  type WebhookInput,
} from "@botyard/core";
import { afterEach, expect, it, vi } from "vitest";
import { createTestApp } from "../../app.ts";
import { SERVICE_VIEWER, TEST_VIEWER_HEADER } from "../../lib/auth.ts";
import {
  findDirect,
  findOrCreateDirect,
  isLocked,
  listWaiting,
  recentMessages,
  tryLock,
} from "../chat/store.ts";
import { gated, readChunks, startHarness, type Harness } from "../chat/test-helpers.ts";
import queueModule from "../queue/index.ts";
import { sweepPending } from "./deliveries.ts";
import webhooksModule from "./index.ts";

const ROUTING = { primary: { provider: "prv_demo", model: "scripted" }, fallbacks: [] };
const SIGNING_KEY = "whsec_test_signing_secret_never_log";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((close) => close()));
  vi.restoreAllMocks();
});

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

async function createSignedWebhook(
  h: Harness,
  viewer: Parameters<Harness["call"]>[4],
  botId: string,
  extra: Partial<WebhookInput> = {},
) {
  return await h.call(
    "POST",
    "webhooks",
    {
      name: "Deploy Alert",
      signature: { scheme: "hmac-sha256" },
      secret: SIGNING_KEY,
      target: { type: "bot", botId, promptTemplate: "Summarize {{payload.id}}" },
      ...extra,
    },
    201,
    viewer,
  ) as PublicWebhookEndpoint & { secret: string };
}

function sendSigned(h: Harness, endpointId: string, body = '{"id":"evt_1"}') {
  const sig = createHmac("sha256", SIGNING_KEY).update(body).digest("hex");
  return h.app.request(`/hooks/${endpointId}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-signature": sig },
    body,
  });
}

it("does not acquire the turn lock or strand concurrent user messages during webhook result posting", async () => {
  const play = gated([{ text: "Interactive reply." }]);
  const h = await startHarness(
    {
      resolveModel: (_p: unknown, ref: ModelRef) => (ref.model === "scripted" ? play.model : undefined),
      busyGraceMs: 0,
    },
    {},
    undefined,
    [queueModule, webhooksModule],
  );
  cleanup.push(h.close);

  const alice = await h.addUser("alice");
  const bot = await h.addBot("Atlas", { routing: ROUTING });
  const direct = await h.call("POST", "conversations", { kind: "direct", botIds: [bot.id] }, 201, alice);
  const hook = await createSignedWebhook(h, alice, bot.id);

  // Fake runner so the webhook delivery succeeds fast and points at a known run message id.
  h.ctx.services.runner = {
    run: vi.fn(async () => ({ conversationId: "conv_wh_run_1", messageId: "msg_wh_1", text: "Deploy succeeded." })),
  };

  // Pause postChatResult mid-flight while it reads the webhook run's source message.
  const sourceReadReached = deferred();
  const releaseSourceRead = deferred();
  const realGet = h.ctx.docs.get.bind(h.ctx.docs);
  vi.spyOn(h.ctx.docs, "get").mockImplementation(async (pk, sk) => {
    if (pk === keys.messages("conv_wh_run_1") && sk === keys.message("msg_wh_1")) {
      sourceReadReached.resolve();
      await releaseSourceRead.promise;
    }
    return realGet(pk, sk);
  });

  const ack = await (await sendSigned(h, hook.id)).json() as WebhookAck;
  const draining = h.ctx.services.queue!.drain("webhooks");
  await sourceReadReached.promise;

  // Webhook result posting must NOT hold the interactive turn lock.
  expect(await isLocked(h.ctx, direct.id)).toBe(false);

  // While postChatResult is mid-flight, Alice sends a normal interactive message.
  // Before the fix, POST /api/chat saw the webhook's turn lock and accepted a 202 waiting
  // message that stayed stranded forever after the webhook released the lock without settling.
  const chatRes = await h.send(direct.id, "Hello Atlas?", {}, alice);
  expect(chatRes.status).toBe(200);
  await play.reached(0);
  expect(await listWaiting(h.ctx, direct.id)).toEqual([]);

  // Now let postChatResult resume while Alice's turn genuinely holds the lock:
  // its atomic check (`turnLock` absent) must defer without corrupting the active turn.
  releaseSourceRead.resolve();
  await draining;
  expect((await h.call("GET", `webhooks/${hook.id}/deliveries/${ack.deliveryId}`, undefined, 200, alice)).status).toBe("processed");

  // Finish Alice's interactive turn: the deferred webhook alert should post immediately after.
  play.openAll();
  await readChunks(chatRes);
  await h.idle();

  await vi.waitFor(async () => {
    const msgs = await recentMessages(h.ctx, direct.id);
    expect(msgs.some((m) => m.meta.trigger === `webhook-result:${ack.deliveryId}`)).toBe(true);
  });

  expect(await listWaiting(h.ctx, direct.id)).toEqual([]);
  const msgs = await recentMessages(h.ctx, direct.id);
  expect(msgs.map((m) => m.role)).toEqual(["user", "assistant", "assistant"]);
  expect(msgs[0]!.parts[0]).toMatchObject({ type: "text", text: "Hello Atlas?" });
  expect(msgs[1]!.parts.find((p) => p.type === "text")).toMatchObject({ text: "Interactive reply." });
  expect(msgs[2]).toMatchObject({
    author: { type: "bot", botId: bot.id },
    meta: { trigger: `webhook-result:${ack.deliveryId}` },
    parts: [
      { type: "text", text: "Deploy Alert\n\nDeploy succeeded." },
      { type: "data-webhook-run", data: { conversationId: "conv_wh_run_1", messageId: "msg_wh_1" } },
    ],
  });
  expect((await h.ctx.docs.query(keys.hookPartition(hook.id), { prefix: keys.deliveryPending("") })).items).toEqual([]);
});

it("posts a deferred webhook alert promptly when a busy interactive turn finishes, without waiting for the 5-minute sweep, and keeps private audience", async () => {
  const play = gated([{ text: "Here is your answer." }]);
  const h = await startHarness(
    {
      resolveModel: (_p: unknown, ref: ModelRef) => (ref.model === "scripted" ? play.model : undefined),
      busyGraceMs: 0,
    },
    {},
    undefined,
    [queueModule, webhooksModule],
  );
  cleanup.push(h.close);

  const alice = await h.addUser("alice");
  const bob = await h.addUser("bob");
  const bot = await h.addBot("Atlas", { routing: ROUTING });
  const aliceDirect = await h.call("POST", "conversations", { kind: "direct", botIds: [bot.id] }, 201, alice);
  const bobDirect = await h.call("POST", "conversations", { kind: "direct", botIds: [bot.id] }, 201, bob);
  const hook = await createSignedWebhook(h, alice, bot.id);

  h.ctx.services.runner = {
    run: vi.fn(async () => ({ conversationId: "conv_wh_run_2", messageId: "msg_wh_2", text: "Alert details." })),
  };

  // Start a busy interactive turn in Alice's direct chat.
  const chatRes = await h.send(aliceDirect.id, "Check status", {}, alice);
  expect(chatRes.status).toBe(200);
  await play.reached(0);

  // Webhook completes while Alice's turn is busy: delivery is processed, alert is deferred.
  const ack = await (await sendSigned(h, hook.id)).json() as WebhookAck;
  await h.ctx.services.queue!.drain("webhooks");
  expect((await h.call("GET", `webhooks/${hook.id}/deliveries/${ack.deliveryId}`, undefined, 200, alice)).status).toBe("processed");
  expect((await recentMessages(h.ctx, aliceDirect.id)).some((m) => m.meta.trigger === `webhook-result:${ack.deliveryId}`)).toBe(false);

  // Complete Alice's turn without advancing the clock or calling sweepPending.
  play.openAll();
  await readChunks(chatRes);
  await h.idle();

  await vi.waitFor(async () => {
    const msgs = await recentMessages(h.ctx, aliceDirect.id);
    expect(msgs.some((m) => m.meta.trigger === `webhook-result:${ack.deliveryId}`)).toBe(true);
  });

  // Private audience: Bob's direct chat never receives Alice's webhook alert and Bob cannot read Alice's chat.
  expect(await recentMessages(h.ctx, bobDirect.id)).toEqual([]);
  const bobProbe = await h.app.request(`/api/conversations/${aliceDirect.id}/messages`, {
    headers: { [TEST_VIEWER_HEADER]: JSON.stringify(bob) },
  });
  expect(bobProbe.status).toBe(404);
  expect((await h.ctx.docs.query(keys.hookPartition(hook.id), { prefix: keys.deliveryPending("") })).items).toEqual([]);
});

it("flushes a deferred alert promptly when another process releases the lock via bot.working or lock expiry", async () => {
  vi.useFakeTimers();
  try {
    let time = 1_700_000_000_000;
    const { app, ctx, close } = await createTestApp({
      modules: [queueModule, webhooksModule],
      now: () => time,
      config: { apiToken: "admin" },
    });
    cleanup.push(close);

    ctx.services.runner = {
      run: vi.fn(async (req) => ({
        conversationId: `run_${req.trigger.ref}`,
        messageId: `msg_${req.trigger.ref}`,
        text: `Report for ${req.trigger.ref}`,
      })),
    };

    const createRes = await app.request("/api/webhooks", {
      method: "POST",
      headers: { authorization: "Bearer admin", "content-type": "application/json" },
      body: JSON.stringify({ name: "Cross-Process", target: { type: "bot", botId: "bot", promptTemplate: "{{payload.id}}" } }),
    });
    expect(createRes.status).toBe(201);
    const hook = await createRes.json() as PublicWebhookEndpoint;
    const { conversation } = await findOrCreateDirect(ctx, SERVICE_VIEWER, "bot");

    // Case A: remote process holds keys.turnLock directly (no local onTurnLockReleased),
    // then removes the lock and publishes bot.working { active: false }.
    await ctx.docs.put(keys.messages(conversation.id), keys.turnLock, { owner: "remote-proc", at: time }, { condition: "absent" });
    const ackA = await (await app.request(`/hooks/${hook.id}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"id":"a"}',
    })).json() as WebhookAck;
    await ctx.services.queue!.drain("webhooks");
    expect(await recentMessages(ctx, conversation.id)).toHaveLength(0);

    await ctx.docs.delete(keys.messages(conversation.id), keys.turnLock);
    ctx.events.publish({ type: "bot.working", conversationId: conversation.id, botId: "bot", active: false });
    await vi.waitFor(async () => {
      expect(await recentMessages(ctx, conversation.id)).toHaveLength(1);
    });
    expect((await recentMessages(ctx, conversation.id))[0]!.meta.trigger).toBe(`webhook-result:${ackA.deliveryId}`);

    // Case B: remote process holds keys.turnLock and it expires without any bot.working event.
    // The bounded fallback timer posts within ~1s instead of waiting 1-6 minutes.
    await ctx.docs.put(keys.messages(conversation.id), keys.turnLock, { owner: "crashed-proc", at: time }, { condition: "absent" });
    const ackB = await (await app.request(`/hooks/${hook.id}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"id":"b"}',
    })).json() as WebhookAck;
    await ctx.services.queue!.drain("webhooks");
    expect(await recentMessages(ctx, conversation.id)).toHaveLength(1);

    await ctx.docs.delete(keys.messages(conversation.id), keys.turnLock);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await recentMessages(ctx, conversation.id)).toHaveLength(2);
    expect((await recentMessages(ctx, conversation.id))[1]!.meta.trigger).toBe(`webhook-result:${ackB.deliveryId}`);
    expect((await ctx.docs.query(keys.hookPartition(hook.id), { prefix: keys.deliveryPending("") })).items).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

it("recovers durably via sweepPending after a crash without waiting for the 60s ingest grace window and stays exactly-once", async () => {
  let time = 1_700_000_000_000;
  const first = await createTestApp({
    modules: [queueModule, webhooksModule],
    now: () => time,
    config: { apiToken: "admin" },
  });
  first.ctx.services.runner = {
    run: vi.fn(async () => ({ conversationId: "conv_crash_run", messageId: "msg_crash_1", text: "Recovered alert." })),
  };

  const hook = await (await first.app.request("/api/webhooks", {
    method: "POST",
    headers: { authorization: "Bearer admin", "content-type": "application/json" },
    body: JSON.stringify({ name: "Crash Recovery", target: { type: "bot", botId: "bot", promptTemplate: "{{payload.id}}" } }),
  })).json() as PublicWebhookEndpoint;
  const { conversation } = await findOrCreateDirect(first.ctx, SERVICE_VIEWER, "bot");

  // Hold the lock while the first process handles the webhook, then shut down the first process
  // before the lock is released (simulating a crash before deferred flush could run).
  const lock = await tryLock(first.ctx, conversation.id, 60_000, "interactive-before-crash");
  expect(lock).toBeTruthy();
  const ack = await (await first.app.request(`/hooks/${hook.id}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: '{"id":"crash"}',
  })).json() as WebhookAck;
  await first.ctx.services.queue!.drain("webhooks");
  expect(await recentMessages(first.ctx, conversation.id)).toHaveLength(0);
  await first.close();
  await lock!.release();

  // Start a fresh process on the same store and run sweepPending immediately (0ms elapsed; graceMs = 60_000).
  const second = await createTestApp({
    modules: [queueModule, webhooksModule],
    docs: first.ctx.docs,
    objects: first.ctx.objects,
    now: () => time,
    config: { apiToken: "admin" },
  });
  cleanup.push(second.close);

  await Promise.all([
    sweepPending(second.ctx, { graceMs: 60_000 }),
    sweepPending(second.ctx, { graceMs: 60_000 }),
  ]);

  const messages = await recentMessages(second.ctx, conversation.id);
  expect(messages).toHaveLength(1);
  expect(messages[0]).toMatchObject({
    author: { type: "bot", botId: "bot" },
    meta: { trigger: `webhook-result:${ack.deliveryId}` },
    parts: [
      { type: "text", text: "Crash Recovery\n\nRecovered alert." },
      { type: "data-webhook-run", data: { conversationId: "conv_crash_run", messageId: "msg_crash_1" } },
    ],
  });
  expect((await second.ctx.docs.query(keys.hookPartition(hook.id), { prefix: keys.deliveryPending("") })).items).toEqual([]);
});

it("logs structured flush error diagnostics without leaking secrets from error messages", async () => {
  const logs: Array<{ scope: string; message: string; extra?: Record<string, unknown> }> = [];
  let time = 1_700_000_000_000;
  const { app, ctx, close } = await createTestApp({
    modules: [queueModule, webhooksModule],
    now: () => time,
    config: { apiToken: "admin" },
  });
  cleanup.push(close);
  vi.spyOn(ctx, "log").mockImplementation((scope, message, extra) => {
    logs.push({ scope, message, ...(extra ? { extra } : {}) });
  });

  ctx.services.runner = {
    run: vi.fn(async () => ({ conversationId: "conv_err_run", messageId: "msg_err_1", text: "Private reply body." })),
  };

  const hook = await (await app.request("/api/webhooks", {
    method: "POST",
    headers: { authorization: "Bearer admin", "content-type": "application/json" },
    body: JSON.stringify({ name: "Diagnostic Test", target: { type: "bot", botId: "bot", promptTemplate: "{{payload.id}}" } }),
  })).json() as PublicWebhookEndpoint;

  const secretError = new StorageError(
    "unavailable",
    "https://s3.internal/bucket?X-Amz-Signature=TOP_SECRET_SIG Authorization: Bearer SUPER_SECRET_TOKEN",
  );
  secretError.cause = new TypeError("secret_payload=DO_NOT_LOG_THIS");

  let failWrites = true;
  const realTransact = ctx.docs.transact.bind(ctx.docs);
  vi.spyOn(ctx.docs, "transact").mockImplementation(async (pk, ops) => {
    if (failWrites && pk.startsWith("conv#") && ops.some((op) => op.type === "put" && op.sk.startsWith("webhook-result#"))) {
      throw secretError;
    }
    return realTransact(pk, ops);
  });

  const ack = await (await app.request(`/hooks/${hook.id}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: '{"id":"err"}',
  })).json() as WebhookAck;
  await ctx.services.queue!.drain("webhooks");

  // Also exercise the sweepPending error logging path.
  await sweepPending(ctx);

  const flushLogs = logs.filter((entry) => entry.scope === "webhooks" && entry.message.includes("Could not post the webhook result to chat"));
  expect(flushLogs).toHaveLength(2);
  for (const entry of flushLogs) {
    expect(entry.extra).toEqual({
      endpointId: hook.id,
      deliveryId: ack.deliveryId,
      botId: "bot",
      runConversationId: "conv_err_run",
      errorName: "StorageError",
      errorCode: "unavailable",
      causeName: "TypeError",
    });
    const serialized = JSON.stringify(entry);
    expect(serialized).not.toContain("TOP_SECRET_SIG");
    expect(serialized).not.toContain("SUPER_SECRET_TOKEN");
    expect(serialized).not.toContain("DO_NOT_LOG_THIS");
    expect(serialized).not.toContain("Authorization");
    expect(serialized).not.toContain("s3.internal");
    expect(serialized).not.toContain("Private reply body");
  }

  // Once the transient store error clears, recovery still posts the message cleanly.
  failWrites = false;
  await sweepPending(ctx);
  const direct = await findDirect(ctx, SERVICE_VIEWER, "bot");
  expect(direct).toBeTruthy();
  const messages = await recentMessages(ctx, direct!.id);
  expect(messages).toHaveLength(1);
  expect(messages[0]!.meta.trigger).toBe(`webhook-result:${ack.deliveryId}`);
});
