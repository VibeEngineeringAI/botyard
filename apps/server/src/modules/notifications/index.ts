/**
 * Outbound notifications module: per-user channels (`web-push`, `webhook`, `email`),
 * queued delivery with grace-delay re-check against authoritative `approval#state`,
 * per-user rate limiting, SSRF-guarded HTTPS delivery, and zero-secret deep links.
 */
import {
  ConditionFailedError,
  KEY_PATTERN,
  NotificationChannel,
  NotificationChannelInput,
  NotificationChannelPatch,
  keys,
  newId,
  type PendingActionNotification,
  type PublicNotificationChannel,
  type User,
} from "@botyard/core";
import { HttpError, need, notFound, type AppContext, type ServerModule } from "../../context.ts";
import { viewerOf } from "../../lib/auth.ts";
import { queryAll, readJson } from "../../lib/http.ts";
import { limitRate, tooMany } from "../../lib/ratelimit.ts";
import { getApprovalState } from "../chat/approvals.ts";
import {
  buildNotificationMessage,
  notificationUrlProblem,
  sendSmtpEmail,
  sendWebPushChannel,
  sendWebhookChannel,
  type SendDeps,
} from "./transports.ts";
import { getOrCreateVapidKeys } from "./vapid.ts";

const MAX_CHANNELS_PER_USER = 20;
const RATE_WINDOW_MS = 10 * 60_000;

interface NotificationJob {
  userId: string;
  channelId: string;
  event: PendingActionNotification;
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

export function createNotificationsModule(deps: SendDeps = {}): ServerModule {
  return {
    name: "notifications",
    setup(app, ctx) {
      let worker: { stop(): Promise<void> } | undefined;

      async function deliverToChannel(channel: NotificationChannel, userEmail: string | undefined, event: PendingActionNotification) {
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

      async function processJob(job: NotificationJob): Promise<void> {
        const { userId, channelId, event } = job;
        // Re-check authoritative approval#state after any grace delay: if the user already
        // answered in-app or is no longer an authorized reader, skip sending.
        const stateDoc = await getApprovalState(ctx, event.conversationId);
        if (
          !stateDoc ||
          stateDoc.data.status !== "pending" ||
          stateDoc.data.generation !== event.generation ||
          !stateDoc.data.readers.includes(userId)
        ) {
          return;
        }
        const userDoc = await ctx.docs.get<User>(keys.workspace, keys.user(userId));
        if (!userDoc || userDoc.data.disabled) return;
        // Re-check live conversation access (handles members removed from group chats during grace delay).
        if (stateDoc.data.conversationKind === "run") {
          if (stateDoc.data.ownerId !== userId) return;
        } else if (ctx.services.conversationAccess) {
          const visible = await ctx.services.conversationAccess.visibleTo(
            { userId: userDoc.data.id, role: userDoc.data.role, name: userDoc.data.name, email: userDoc.data.email, via: "session" },
            event.conversationId,
          );
          if (!visible) return;
        }
        const chDoc = await ctx.docs.get<NotificationChannel>(
          keys.notifications(userId),
          keys.notificationChannel(channelId),
        );
        if (!chDoc || !chDoc.data.enabled) return;

        // Per-user outbound alert budget to prevent alert storms.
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

        try {
          await deliverToChannel(chDoc.data, userDoc.data.email, event);
        } catch (error) {
          // Never fail a bot run or block other channels when one destination fails.
          ctx.log("notifications", "Failed to deliver pending-action notification.", {
            userId,
            channelId: chDoc.data.id,
            kind: chDoc.data.kind,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }

      function startWorker() {
        if (worker || !ctx.services.queue) return;
        worker = need(ctx, "queue").process<NotificationJob>(
          "notifications",
          async (job) => {
            await processJob(job.payload);
          },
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

      ctx.services.notifications = {
        async notifyPendingAction(event: PendingActionNotification) {
          if (!ctx.services.queue) return;
          startWorker();
          for (const userId of event.userIds) {
            const channels = (await queryAll<NotificationChannel>(ctx.docs, keys.notifications(userId), {
              prefix: keys.notificationChannel(""),
            }))
              .map((doc) => doc.data)
              .filter((ch) => ch.enabled);
            for (const ch of channels) {
              // Enqueue per channel so each channel's own graceDelaySeconds is respected.
              const delayMs = Math.max(0, (ch.graceDelaySeconds ?? 15) * 1000);
              const jobId = `notify:${event.kind}:${userId}:${ch.id}:${event.conversationId}:${event.messageId}:${event.generation}`;
              await ctx.services.queue.enqueue<NotificationJob>(
                "notifications",
                { userId, channelId: ch.id, event },
                { id: jobId, delayMs, maxAttempts: 2 },
              );
            }
          }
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
        return c.json({ items: docs.map((d) => publicChannel(d.data)) });
      });

      app.post("/api/notifications/channels", async (c) => {
        const userId = viewerOf(c).userId;
        const input = await readJson(c, NotificationChannelInput);
        const existing = await queryAll<NotificationChannel>(ctx.docs, keys.notifications(userId), {
          prefix: keys.notificationChannel(""),
        });
        if (existing.length >= MAX_CHANNELS_PER_USER) {
          throw new HttpError(409, "too_many_channels", `You can configure at most ${MAX_CHANNELS_PER_USER} notification channels.`);
        }
        let urlEnc: string | undefined;
        let urlHost: string | undefined;
        let secretEnc: string | undefined;
        let pushSubscriptionEnc: string | undefined;

        if (input.kind === "webhook") {
          if (!input.url) throw new HttpError(400, "invalid_request", "A webhook notification channel requires an https URL.");
          const problem = await notificationUrlProblem(ctx, input.url, deps.guard);
          if (problem) throw new HttpError(400, "invalid_url", problem);
          urlEnc = ctx.secrets.encrypt(input.url);
          urlHost = new URL(input.url).host.slice(0, 255);
          if (input.secret) secretEnc = ctx.secrets.encrypt(input.secret);
        } else if (input.kind === "web-push") {
          if (!input.pushSubscription) {
            throw new HttpError(400, "invalid_request", "A web-push channel requires a pushSubscription object.");
          }
          const problem = await notificationUrlProblem(ctx, input.pushSubscription.endpoint, deps.guard);
          if (problem) throw new HttpError(400, "invalid_url", problem);
          pushSubscriptionEnc = ctx.secrets.encrypt(JSON.stringify(input.pushSubscription));
          urlHost = new URL(input.pushSubscription.endpoint).host.slice(0, 255);
        } else if (input.kind === "email") {
          // Email always targets the authenticated user's own account email (never arbitrary addresses).
        }

        const now = ctx.now();
        const channel = NotificationChannel.parse({
          id: newId("nch", now),
          userId,
          name: input.name,
          kind: input.kind,
          enabled: input.enabled ?? true,
          graceDelaySeconds: input.graceDelaySeconds ?? 15,
          ...(input.kind === "webhook" ? { webhookFormat: input.webhookFormat ?? "generic" } : {}),
          ...(urlEnc ? { urlEnc } : {}),
          ...(urlHost ? { urlHost } : {}),
          ...(secretEnc ? { secretEnc } : {}),
          ...(pushSubscriptionEnc ? { pushSubscriptionEnc } : {}),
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
              next.urlEnc = ctx.secrets.encrypt(patch.url);
              next.urlHost = new URL(patch.url).host.slice(0, 255);
            }
            if (patch.secret === null) delete next.secretEnc;
            else if (patch.secret !== undefined) next.secretEnc = ctx.secrets.encrypt(patch.secret);
          } else if (next.kind === "web-push" && patch.pushSubscription !== undefined) {
            const problem = await notificationUrlProblem(ctx, patch.pushSubscription.endpoint, deps.guard);
            if (problem) throw new HttpError(400, "invalid_url", problem);
            next.pushSubscriptionEnc = ctx.secrets.encrypt(JSON.stringify(patch.pushSubscription));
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
