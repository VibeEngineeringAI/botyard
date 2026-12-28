/**
 * Outbound notifications module: per-user channels (`web-push`, `webhook`, `email`),
 * queued delivery with grace-delay re-check against authoritative `approval#state`,
 * per-user rate limiting, SSRF-guarded HTTPS delivery, and zero-secret deep links.
 */
import { createHash } from "node:crypto";
import {
  ConditionFailedError,
  KEY_PATTERN,
  MAX_TRANSACT_OPS,
  NotificationChannel,
  NotificationChannelInput,
  NotificationChannelPatch,
  keys,
  newId,
  type Doc,
  type Job,
  type ModelOutageNotification,
  type PendingActionNotification,
  type PublicNotificationChannel,
  type PushSubscriptionInput,
  type User,
} from "@botyard/core";
import { HttpError, need, notFound, type AppContext, type ServerModule } from "../../context.ts";
import { viewerOf } from "../../lib/auth.ts";
import { queryAll, readJson } from "../../lib/http.ts";
import { secretAad } from "../../lib/secret-rotation.ts";
import { limitRate, tooMany } from "../../lib/ratelimit.ts";
import { listUsers } from "../auth/users.ts";
import { getApprovalState } from "../chat/approvals.ts";
import {
  buildNotificationMessage,
  notificationUrlProblem,
  PushSubscriptionGoneError,
  sendSmtpEmail,
  sendWebPushChannel,
  sendWebhookChannel,
  TransientDeliveryError,
  type NotificationEvent,
  type SendDeps,
} from "./transports.ts";
import { getOrCreateVapidKeys } from "./vapid.ts";

const MAX_CHANNELS_PER_USER = 20;
const RATE_WINDOW_MS = 10 * 60_000;
const PUSH_EXPIRED_MESSAGE = "This device's push subscription has expired. Enable push notifications again on that device.";

interface NotificationJob {
  userId: string;
  channelId: string;
  event: NotificationEvent;
}

function rateLimitPerWindow(env: Record<string, string | undefined>): number {
  const raw = env.BOTYARD_NOTIFY_RATE_PER_10M;
  if (raw === undefined || raw === "") return 10;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 1 ? value : 10;
}

function publicChannel(ch: NotificationChannel): PublicNotificationChannel {
  const { urlEnc, secretEnc, pushSubscriptionEnc, ...rest } = ch;
  return {
    ...rest,
    hasUrl: Boolean(urlEnc),
    hasSecret: Boolean(secretEnc),
    hasSubscription: Boolean(pushSubscriptionEnc),
  };
}

function tooManyChannels(): HttpError {
  return new HttpError(409, "too_many_channels", `You can configure at most ${MAX_CHANNELS_PER_USER} notification channels.`);
}

/**
 * The id of the channel for a push endpoint, the same in every server process, so that enabling
 * push twice for one endpoint meets on one key. A channel keeps its endpoint for life (PATCH
 * refuses another one), so this key never holds a different endpoint's channel.
 */
function pushChannelId(endpoint: string): string {
  return `nch_push_${createHash("sha256").update(endpoint).digest("hex").slice(0, 32)}`;
}

export function createNotificationsModule(deps: SendDeps = {}): ServerModule {
  return {
    name: "notifications",
    setup(app, ctx) {
      let worker: { stop(): Promise<void> } | undefined;

      async function deliverToChannel(channel: NotificationChannel, userEmail: string | undefined, event: NotificationEvent) {
        const msg = buildNotificationMessage(ctx, event);
        if (channel.kind === "webhook") {
          await sendWebhookChannel(ctx, channel, msg, deps);
        } else if (channel.kind === "web-push") {
          await sendWebPushChannel(ctx, channel, msg, deps);
        } else if (channel.kind === "email") {
          if (!userEmail) throw new Error("Your account has no email address.");
          if (deps.smtpSend) await deps.smtpSend(userEmail, msg.title, msg.body);
          else await sendSmtpEmail(ctx.config.env, userEmail, msg.title, msg.body);
        }
      }

      /** The endpoint a stored push channel sends to; null for other kinds and for a subscription that cannot be read. */
      function pushEndpoint(channel: NotificationChannel): string | null {
        if (channel.kind !== "web-push" || !channel.pushSubscriptionEnc) return null;
        try {
          const sub = JSON.parse(
            ctx.secrets.decrypt(channel.pushSubscriptionEnc, { aad: secretAad.notificationPush(channel.userId, channel.id), allowUnbound: true }),
          ) as { endpoint?: unknown };
          return typeof sub.endpoint === "string" ? sub.endpoint : null;
        } catch {
          // Stored under a secret key this server no longer has: it cannot be matched to a device.
          return null;
        }
      }

      /**
       * Creates the person's channel for a push subscription, or updates the one they already have for
       * its endpoint (fields the input leaves out keep their stored values). Channels made before ids
       * were derived from the endpoint are found by reading their subscriptions; when several hold the
       * endpoint, the oldest is kept and the rest are deleted in the same transaction. The channel at
       * the endpoint's own id counts as holding it even when its stored subscription cannot be read.
       */
      async function savePushChannel(
        userId: string,
        input: NotificationChannelInput,
        subscription: PushSubscriptionInput,
      ): Promise<{ channel: NotificationChannel; created: boolean }> {
        const pk = keys.notifications(userId);
        const subJson = JSON.stringify(subscription);
        const urlHost = new URL(subscription.endpoint).host.slice(0, 255);
        const id = pushChannelId(subscription.endpoint);
        for (let attempt = 0; attempt < 5; attempt++) {
          const docs = await queryAll<NotificationChannel>(ctx.docs, pk, { prefix: keys.notificationChannel("") });
          const [kept, ...duplicates] = docs
            .filter((doc) => doc.data.id === id || pushEndpoint(doc.data) === subscription.endpoint)
            .sort((a, b) => a.data.createdAt - b.data.createdAt || (a.sk < b.sk ? -1 : 1));
          const now = ctx.now();
          try {
            if (kept) {
              const pushSubscriptionEnc = ctx.secrets.encrypt(subJson, { aad: secretAad.notificationPush(userId, kept.data.id) });
              const channel: NotificationChannel = {
                ...kept.data,
                name: input.name,
                enabled: input.enabled ?? kept.data.enabled,
                graceDelaySeconds: input.graceDelaySeconds ?? kept.data.graceDelaySeconds,
                pushSubscriptionEnc,
                urlHost,
                updatedAt: now,
              };
              await ctx.docs.transact(pk, [
                { type: "put", sk: kept.sk, data: channel, condition: { version: kept.version } },
                ...duplicates.slice(0, MAX_TRANSACT_OPS - 1).map((doc) => ({
                  type: "delete" as const,
                  sk: doc.sk,
                  condition: { version: doc.version },
                })),
              ]);
              return { channel, created: false };
            }
            if (docs.length >= MAX_CHANNELS_PER_USER) throw tooManyChannels();
            const pushSubscriptionEnc = ctx.secrets.encrypt(subJson, { aad: secretAad.notificationPush(userId, id) });
            const channel = NotificationChannel.parse({
              id,
              userId,
              name: input.name,
              kind: "web-push",
              enabled: input.enabled ?? true,
              graceDelaySeconds: input.graceDelaySeconds ?? 15,
              pushSubscriptionEnc,
              urlHost,
              createdAt: now,
              updatedAt: now,
            });
            await ctx.docs.put(pk, keys.notificationChannel(channel.id), channel, { condition: "absent" });
            return { channel, created: true };
          } catch (error) {
            // Another request saved or removed a channel in between: look again.
            if (!(error instanceof ConditionFailedError)) throw error;
          }
        }
        throw new HttpError(409, "conflict", "The notification channel changed concurrently. Try again.");
      }

      /**
       * Deletes a channel whose push subscription is gone, so it is no longer listed as working.
       * Only at the version that was sent to: a channel saved since may hold a fresh subscription.
       */
      async function removeGoneChannel(doc: Doc<NotificationChannel>): Promise<void> {
        try {
          await ctx.docs.delete(doc.pk, doc.sk, { condition: { version: doc.version } });
        } catch (error) {
          if (!(error instanceof ConditionFailedError)) throw error;
          return;
        }
        ctx.log("notifications", "Removed a push channel whose subscription has expired.", {
          userId: doc.data.userId,
          channelId: doc.data.id,
        });
      }

      /** Whether an alert still applies once its grace delay is over, and the person may still see it. */
      async function stillApplies(event: NotificationEvent, user: User): Promise<boolean> {
        if (event.kind === "model_outage") {
          return user.role === "admin" && Boolean((await ctx.services.modelOutage?.status())?.providers.length);
        }
        // Re-check authoritative approval#state after any grace delay: if the user already
        // answered in-app or is no longer an authorized reader, skip sending.
        const stateDoc = await getApprovalState(ctx, event.conversationId);
        if (
          !stateDoc ||
          stateDoc.data.status !== "pending" ||
          stateDoc.data.generation !== event.generation ||
          !stateDoc.data.readers.includes(user.id)
        ) {
          return false;
        }
        // Re-check live conversation access (handles members removed from group chats during grace delay).
        if (stateDoc.data.conversationKind === "run") {
          return stateDoc.data.ownerId === user.id;
        }
        if (!ctx.services.conversationAccess) return true;
        return ctx.services.conversationAccess.visibleTo(
          { userId: user.id, role: user.role, name: user.name, email: user.email, via: "session" },
          event.conversationId,
        );
      }

      async function processJob(job: Job<NotificationJob>): Promise<void> {
        const { userId, channelId, event } = job.payload;
        const userDoc = await ctx.docs.get<User>(keys.workspace, keys.user(userId));
        if (!userDoc || userDoc.data.disabled) return;
        if (!(await stillApplies(event, userDoc.data))) return;
        const chDoc = await ctx.docs.get<NotificationChannel>(
          keys.notifications(userId),
          keys.notificationChannel(channelId),
        );
        if (!chDoc || !chDoc.data.enabled) return;

        // Per-user outbound alert budget to prevent alert storms. A retry is the same alert, counted
        // on its first attempt, so a push-service outage does not use the person's budget twice.
        if (job.attempts <= 1) {
          try {
            await limitRate(
              ctx,
              keys.notifications(userId),
              [{ key: "rate#notify", max: rateLimitPerWindow(ctx.config.env) }],
              RATE_WINDOW_MS,
              (s) => tooMany("notify_rate_limited", "Notification rate limit reached.", s),
            );
          } catch (error) {
            if (error instanceof HttpError && error.status === 429) return;
            throw error;
          }
        }

        try {
          await deliverToChannel(chDoc.data, userDoc.data.email, event);
        } catch (error) {
          if (error instanceof PushSubscriptionGoneError) {
            await removeGoneChannel(chDoc);
            return;
          }
          // Only push is retried: a webhook that timed out may have been received, and its
          // destination would show the alert twice. A repeated push replaces itself on the device.
          const retry = error instanceof TransientDeliveryError && chDoc.data.kind === "web-push";
          ctx.log("notifications", "Failed to deliver a notification.", {
            userId,
            channelId: chDoc.data.id,
            kind: chDoc.data.kind,
            error: error instanceof Error ? error.message : String(error),
            willRetry: retry && job.attempts < job.maxAttempts,
          });
          // Failing the job makes the queue run it again after its backoff. A permanent failure
          // would fail the same way again, so it ends here.
          if (retry) throw error;
        }
      }

      function startWorker() {
        if (worker || !ctx.services.queue) return;
        worker = need(ctx, "queue").process<NotificationJob>(
          "notifications",
          processJob,
          { concurrency: 2, pollMs: 1000 },
        );
      }

      const startup = setImmediate(startWorker);
      ctx.onShutdown(async () => {
        clearImmediate(startup);
        await worker?.stop();
      }, "drain");

      // Clean up a user's notification channels when their account is disabled or deleted.
      ctx.userDeletedHooks.push(async (userId) => {
        const docs = await queryAll<NotificationChannel>(ctx.docs, keys.notifications(userId), {
          prefix: keys.notificationChannel(""),
        });
        for (const doc of docs) {
          try {
            await ctx.docs.delete(doc.pk, doc.sk);
          } catch (error) {
            ctx.log("notifications", "Failed to delete notification channel for removed user.", {
              userId,
              channelId: doc.data.id,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
      });

      /** Queues one delivery per person and channel. `occurrence` names the alert, so queueing it again sends nothing more. */
      async function send(event: NotificationEvent, userIds: string[], occurrence: string): Promise<void> {
        const { queue } = ctx.services;
        if (!queue) return;
        startWorker();
        for (const userId of userIds) {
          const channels = (await queryAll<NotificationChannel>(ctx.docs, keys.notifications(userId), {
            prefix: keys.notificationChannel(""),
          }))
            .map((doc) => doc.data)
            .filter((ch) => ch.enabled);
          for (const ch of channels) {
            // Enqueue per channel so each channel's own graceDelaySeconds is respected.
            const delayMs = Math.max(0, (ch.graceDelaySeconds ?? 15) * 1000);
            await queue.enqueue<NotificationJob>(
              "notifications",
              { userId, channelId: ch.id, event },
              { id: `notify:${event.kind}:${userId}:${ch.id}:${occurrence}`, delayMs, maxAttempts: 2 },
            );
          }
        }
      }

      ctx.services.notifications = {
        async notifyPendingAction(event: PendingActionNotification) {
          await send(event, event.userIds, `${event.conversationId}:${event.messageId}:${event.generation}`);
        },
        async notifyModelOutage(event: ModelOutageNotification) {
          const admins = (await listUsers(ctx)).filter((doc) => doc.data.role === "admin" && !doc.data.disabled);
          await send(event, admins.map((doc) => doc.data.id), String(event.at));
        },
      };

      // --- HTTP routes (all scoped strictly to the signed-in caller) -----------------

      app.get("/api/notifications/vapid-key", async (c) => {
        const vapid = await getOrCreateVapidKeys(ctx);
        return c.json({ publicKey: vapid.publicKey });
      });

      app.get("/api/notifications/channels", async (c) => {
        const userId = viewerOf(c).userId;
        const docs = await queryAll<NotificationChannel>(ctx.docs, keys.notifications(userId), {
          prefix: keys.notificationChannel(""),
        });
        // Oldest first. Key order no longer says so: a push channel's id comes from its endpoint.
        const channels = docs.map((d) => d.data).sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
        return c.json({ items: channels.map(publicChannel) });
      });

      app.post("/api/notifications/channels", async (c) => {
        const userId = viewerOf(c).userId;
        const input = await readJson(c, NotificationChannelInput);
        if (input.kind === "web-push") {
          if (!input.pushSubscription) {
            throw new HttpError(400, "invalid_request", "A web-push channel requires a pushSubscription object.");
          }
          const problem = await notificationUrlProblem(ctx, input.pushSubscription.endpoint, deps.guard);
          if (problem) throw new HttpError(400, "invalid_url", problem);
          // Enabling push again on a device answers with the channel it already has (200), not a second one.
          const saved = await savePushChannel(userId, input, input.pushSubscription);
          return c.json(publicChannel(saved.channel), saved.created ? 201 : 200);
        }
        const existing = await queryAll<NotificationChannel>(ctx.docs, keys.notifications(userId), {
          prefix: keys.notificationChannel(""),
        });
        if (existing.length >= MAX_CHANNELS_PER_USER) throw tooManyChannels();
        let urlEnc: string | undefined;
        let urlHost: string | undefined;
        let secretEnc: string | undefined;
        const now = ctx.now();
        const id = newId("nch", now);

        if (input.kind === "webhook") {
          if (!input.url) throw new HttpError(400, "invalid_request", "A webhook notification channel requires an https URL.");
          const problem = await notificationUrlProblem(ctx, input.url, deps.guard);
          if (problem) throw new HttpError(400, "invalid_url", problem);
          urlEnc = ctx.secrets.encrypt(input.url, { aad: secretAad.notificationUrl(userId, id) });
          urlHost = new URL(input.url).host.slice(0, 255);
          if (input.secret) secretEnc = ctx.secrets.encrypt(input.secret, { aad: secretAad.notificationSecret(userId, id) });
        } else if (input.kind === "email") {
          // Email always targets the authenticated user's own account email (never arbitrary addresses).
        }

        const channel = NotificationChannel.parse({
          id,
          userId,
          name: input.name,
          kind: input.kind,
          enabled: input.enabled ?? true,
          graceDelaySeconds: input.graceDelaySeconds ?? 15,
          ...(input.kind === "webhook" ? { webhookFormat: input.webhookFormat ?? "generic" } : {}),
          ...(urlEnc ? { urlEnc } : {}),
          ...(urlHost ? { urlHost } : {}),
          ...(secretEnc ? { secretEnc } : {}),
          createdAt: now,
          updatedAt: now,
        });
        await ctx.docs.put(keys.notifications(userId), keys.notificationChannel(channel.id), channel, { condition: "absent" });
        return c.json(publicChannel(channel), 201);
      });

      app.patch("/api/notifications/channels/:id", async (c) => {
        const userId = viewerOf(c).userId;
        const id = c.req.param("id");
        if (!KEY_PATTERN.test(keys.notificationChannel(id))) throw notFound("Notification channel");
        const patch = await readJson(c, NotificationChannelPatch);
        const pk = keys.notifications(userId);
        const sk = keys.notificationChannel(id);

        for (let attempt = 0; attempt < 5; attempt++) {
          const doc = await ctx.docs.get<NotificationChannel>(pk, sk);
          if (!doc) throw notFound("Notification channel");
          const next: NotificationChannel = { ...doc.data, updatedAt: ctx.now() };
          if (patch.name !== undefined) next.name = patch.name;
          if (patch.enabled !== undefined) next.enabled = patch.enabled;
          if (patch.graceDelaySeconds !== undefined) next.graceDelaySeconds = patch.graceDelaySeconds;
          if (next.kind === "webhook") {
            if (patch.webhookFormat !== undefined) next.webhookFormat = patch.webhookFormat;
            if (patch.url !== undefined) {
              const problem = await notificationUrlProblem(ctx, patch.url, deps.guard);
              if (problem) throw new HttpError(400, "invalid_url", problem);
              next.urlEnc = ctx.secrets.encrypt(patch.url, { aad: secretAad.notificationUrl(userId, id) });
              next.urlHost = new URL(patch.url).host.slice(0, 255);
            }
            if (patch.secret === null) delete next.secretEnc;
            else if (patch.secret !== undefined) next.secretEnc = ctx.secrets.encrypt(patch.secret, { aad: secretAad.notificationSecret(userId, id) });
          } else if (next.kind === "web-push" && patch.pushSubscription !== undefined) {
            // A push channel is one endpoint for life: its keys may be renewed here, but a new
            // endpoint is a new subscription, which enabling push on the device saves as its own channel.
            if (pushEndpoint(doc.data) !== patch.pushSubscription.endpoint) {
              throw new HttpError(
                409,
                "push_endpoint_changed",
                "This channel belongs to another push subscription. Enable push notifications again on that device instead.",
              );
            }
            const problem = await notificationUrlProblem(ctx, patch.pushSubscription.endpoint, deps.guard);
            if (problem) throw new HttpError(400, "invalid_url", problem);
            next.pushSubscriptionEnc = ctx.secrets.encrypt(JSON.stringify(patch.pushSubscription), { aad: secretAad.notificationPush(userId, id) });
            next.urlHost = new URL(patch.pushSubscription.endpoint).host.slice(0, 255);
          }
          try {
            await ctx.docs.put(pk, sk, next, { condition: { version: doc.version } });
            return c.json(publicChannel(next));
          } catch (error) {
            if (!(error instanceof ConditionFailedError)) throw error;
          }
        }
        throw new HttpError(409, "conflict", "The notification channel changed concurrently. Try again.");
      });

      app.delete("/api/notifications/channels/:id", async (c) => {
        const userId = viewerOf(c).userId;
        const id = c.req.param("id");
        if (!KEY_PATTERN.test(keys.notificationChannel(id))) throw notFound("Notification channel");
        const pk = keys.notifications(userId);
        const sk = keys.notificationChannel(id);
        const doc = await ctx.docs.get<NotificationChannel>(pk, sk);
        if (!doc) throw notFound("Notification channel");
        await ctx.docs.delete(pk, sk, { condition: { version: doc.version } });
        return c.json({ ok: true });
      });

      app.post("/api/notifications/channels/:id/test", async (c) => {
        const viewer = viewerOf(c);
        const id = c.req.param("id");
        if (!KEY_PATTERN.test(keys.notificationChannel(id))) throw notFound("Notification channel");
        const doc = await ctx.docs.get<NotificationChannel>(keys.notifications(viewer.userId), keys.notificationChannel(id));
        if (!doc) throw notFound("Notification channel");
        await limitRate(
          ctx,
          keys.notifications(viewer.userId),
          [{ key: "rate#test", max: 3 }],
          RATE_WINDOW_MS,
          (s) => tooMany("notify_test_rate_limited", "Too many test notifications sent recently. Wait a few minutes and try again.", s),
        );
        const userDoc = await ctx.docs.get<User>(keys.workspace, keys.user(viewer.userId));
        try {
          await deliverToChannel(doc.data, userDoc?.data.email ?? viewer.email, {
            userIds: [viewer.userId],
            kind: "tool_approval",
            conversationId: "test",
            messageId: "test",
            generation: 1,
            botName: "Botyard",
            actionLabel: "sent a test notification",
          });
          return c.json({ ok: true, message: "Test notification sent." });
        } catch (error) {
          if (error instanceof PushSubscriptionGoneError) {
            await removeGoneChannel(doc);
            return c.json({ ok: false, message: PUSH_EXPIRED_MESSAGE });
          }
          ctx.log("notifications", "Test notification delivery failed.", {
            userId: viewer.userId,
            channelId: doc.data.id,
            kind: doc.data.kind,
            error: error instanceof Error ? error.message : String(error),
          });
          return c.json({
            ok: false,
            message: "Could not deliver the test notification. Check the channel configuration and server logs.",
          });
        }
      });
    },
  };
}

const notifications = createNotificationsModule();
export default notifications;
