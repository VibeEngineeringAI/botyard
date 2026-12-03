import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  ConditionFailedError,
  KEY_PATTERN,
  keys,
  mayManage,
  newId,
  type PublicWebhookEndpoint,
  type ResumeDispatchOutcome,
  type Routine,
  type RoutineWebhookProvisionInput,
  type TransactOp,
  type Viewer,
  type WebhookSignatureScheme,
  WebhookDelivery,
  WebhookEndpoint,
  WebhookInput,
  WebhookPatch,
} from "@botyard/core";
import type { Context } from "hono";
import type { z } from "zod";
import { HttpError, need, notFound, type ServerModule } from "../../context.ts";
import { secretAad } from "../../lib/secret-rotation.ts";
import { viewerOf } from "../../lib/auth.ts";
import { queryAll, update } from "../../lib/http.ts";
import { isLocked, onTurnLockReleased } from "../chat/store.ts";
import { fingerprint, IDEMPOTENCY_TTL_MS, IdempotencyKey, idempotencyKeyOf, idempotencySk } from "../routines/idempotency.ts";
import {
  change,
  changeIfPresent,
  chatFlushErrorMeta,
  clearPending,
  type Delivery,
  enqueueDelivery,
  failEndedPause,
  flushPendingChatResult,
  isResumeJob,
  type Reference,
  resumeJobId,
  parkDelivery,
  pendingMarker,
  reconcileRoutineDelivery,
  recoverBotPause,
  recoverRoutineHandoff,
  settleEndpointResumes,
  settleResume,
  sweepBodies,
  sweepPending,
  wasRetried,
} from "./deliveries.ts";
import { createIngest } from "./ingest.ts";
import { standardKey } from "./requests.ts";
import { deliveryView, mayTarget } from "./owners.ts";
import { decide, parseIfMatch, recordRetry } from "./retry.ts";
import { backoff, processDelivery } from "./worker.ts";

async function readJsonWithRaw<S extends z.ZodType>(c: Context, schema: S): Promise<{ data: z.output<S>; raw: Record<string, unknown> }> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new HttpError(400, "invalid_json", "Request body is not valid JSON");
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.length ? `${issue.path.join(".")}: ` : "";
    throw new HttpError(400, "invalid_request", `${where}${issue?.message ?? "Invalid request"}`);
  }
  return { data: parsed.data, raw: (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown> };
}

type Endpoint = WebhookEndpoint & { defaultKeySource?: boolean };
/** A new signing secret in the format the scheme's senders expect: `whsec_<base64>` for Standard Webhooks, hex otherwise. */
const secret = (scheme?: WebhookSignatureScheme) =>
  scheme === "standard-webhooks" ? "whsec_" + randomBytes(32).toString("base64") : randomBytes(32).toString("hex");
/**
 * Remembers which endpoint a create with an idempotency key made, written in
 * the same transaction as the endpoint. Not under `hook#`, so endpoint
 * listings never see it. It holds nothing derived from the signing secret.
 */
type CreateRecord = { endpointId: string; requestSha256: string };
const createRecordKey = (userId: string, key: string) => idempotencySk("hookcreate", userId, key);
/** The create body: an endpoint, and optionally the idempotency key for browsers that cannot send the header. */
const CreateBody = WebhookInput.extend({ idempotencyKey: IdempotencyKey.optional() });
const digest = (text: string) => createHash("sha256").update(text).digest();
const base = "/api/webhooks";
const route = `${base}/:id` as const;
const deliveries = `${route}/deliveries` as const;
const detail = `${deliveries}/:deliveryId` as const;
/**
 * How often acknowledged deliveries whose enqueue was lost (the process
 * stopped in between) are looked for. Each pass costs a query per endpoint.
 * A sender that got an error retries and is enqueued by that retry, so this
 * only covers a crash after the answer, where five minutes' delay is fine.
 */
export const RECOVERY_SWEEP_MS = 5 * 60_000;
const CHAT_FLUSH_INITIAL_MS = 500;
const CHAT_FLUSH_MAX_MS = 5_000;
const MAX_IMMEDIATE_FLUSH_ERRORS = 6;

export default {
  name: "webhooks",
  setup(app, ctx) {
    let worker: { stop(): Promise<void> } | undefined;
    let shuttingDown = false;
    const waitingRuns = new Map<string, Map<string, Reference>>();
    const reconciling = new Set<Promise<void>>();
    type WaitingChat = { ref: Reference; busyChecks: number; errors: number; nextRetryAt: number };
    const waitingChats = new Map<string, Map<string, WaitingChat>>();
    const flushingChats = new Map<string, { again: boolean }>();
    const flushingTasks = new Set<Promise<void>>();
    let chatRetryTimer: ReturnType<typeof setTimeout> | undefined;

    function scheduleChatRetry() {
      clearTimeout(chatRetryTimer);
      chatRetryTimer = undefined;
      if (shuttingDown || waitingChats.size === 0) return;
      let earliest = Infinity;
      for (const [conversationId, entries] of waitingChats) {
        if (flushingChats.has(conversationId)) continue;
        for (const entry of entries.values()) {
          if (entry.nextRetryAt < earliest) earliest = entry.nextRetryAt;
        }
      }
      if (!Number.isFinite(earliest)) return;
      const delay = Math.max(50, earliest - Date.now());
      chatRetryTimer = setTimeout(() => {
        chatRetryTimer = undefined;
        if (shuttingDown) return;
        const now = Date.now();
        for (const [conversationId, entries] of [...waitingChats.entries()]) {
          if ([...entries.values()].some((entry) => entry.nextRetryAt <= now)) {
            flushConversation(conversationId);
          }
        }
        scheduleChatRetry();
      }, delay);
      chatRetryTimer.unref?.();
    }

    function flushConversation(conversationId: string) {
      if (shuttingDown) return;
      const running = flushingChats.get(conversationId);
      if (running) {
        running.again = true;
        return;
      }
      if (!waitingChats.get(conversationId)?.size) return;
      const state = { again: false };
      flushingChats.set(conversationId, state);
      const task = (async () => {
        try {
          do {
            state.again = false;
            const entries = waitingChats.get(conversationId);
            if (!entries?.size || shuttingDown) break;
            for (const [key, entry] of [...entries.entries()]) {
              if (shuttingDown) break;
              try {
                const outcome = await flushPendingChatResult(ctx, entry.ref);
                if (outcome.posted) {
                  entries.delete(key);
                } else if (outcome.conversationId !== conversationId) {
                  entries.delete(key);
                  trackBusyChat(outcome.conversationId, entry.ref);
                } else {
                  entry.errors = 0;
                  entry.busyChecks++;
                  entry.nextRetryAt = Date.now() + Math.min(CHAT_FLUSH_MAX_MS, CHAT_FLUSH_INITIAL_MS * 2 ** Math.min(4, entry.busyChecks - 1));
                }
              } catch (error) {
                entry.errors++;
                ctx.log(
                  "webhooks",
                  "Could not post the webhook result to chat. The pending sweep will retry.",
                  chatFlushErrorMeta({ endpointId: entry.ref.endpointId, id: entry.ref.deliveryId }, error),
                );
                if (entry.errors >= MAX_IMMEDIATE_FLUSH_ERRORS) {
                  entries.delete(key);
                } else {
                  entry.nextRetryAt = Date.now() + Math.min(CHAT_FLUSH_MAX_MS, CHAT_FLUSH_INITIAL_MS * 2 ** Math.min(4, entry.errors - 1));
                }
              }
            }
            if (entries.size === 0) waitingChats.delete(conversationId);
          } while (state.again && !shuttingDown && waitingChats.get(conversationId)?.size);
        } finally {
          flushingChats.delete(conversationId);
          scheduleChatRetry();
        }
      })().finally(() => {
        flushingTasks.delete(task);
      });
      flushingTasks.add(task);
    }

    function trackBusyChat(conversationId: string, ref: Reference) {
      if (shuttingDown) return;
      let entries = waitingChats.get(conversationId);
      if (!entries) {
        entries = new Map();
        waitingChats.set(conversationId, entries);
      }
      const key = `${ref.endpointId}#${ref.deliveryId}`;
      if (!entries.has(key)) {
        entries.set(key, {
          ref,
          busyChecks: 0,
          errors: 0,
          nextRetryAt: Date.now() + CHAT_FLUSH_INITIAL_MS,
        });
      }
      // Close the race where the lock released after postChatResult saw it busy but before tracking registered.
      const probe = isLocked(ctx, conversationId)
        .then((locked) => {
          if (!locked) flushConversation(conversationId);
          else scheduleChatRetry();
        }, () => {
          scheduleChatRetry();
        })
        .finally(() => {
          flushingTasks.delete(probe);
        });
      flushingTasks.add(probe);
    }

    const unsubscribeLockReleases = onTurnLockReleased(ctx, (conversationId) => {
      if (waitingChats.has(conversationId)) flushConversation(conversationId);
    });

    const runKey = (routineId: string, runId: string) => `${routineId}#${runId}`;
    function trackRoutineRun(routineId: string, runId: string, ref: Reference) {
      const key = runKey(routineId, runId);
      let refs = waitingRuns.get(key);
      if (!refs) {
        refs = new Map();
        waitingRuns.set(key, refs);
      }
      refs.set(`${ref.endpointId}#${ref.deliveryId}`, ref);
    }
    const unsubscribeRuns = ctx.events.subscribe((event) => {
      if (event.type === "bot.working") {
        if (!event.active && waitingChats.has(event.conversationId)) flushConversation(event.conversationId);
        return;
      }
      if (event.type !== "routine.run") return;
      const key = runKey(event.routineId, event.runId);
      const refs = waitingRuns.get(key);
      if (!refs) return;
      const isTerminal = event.status === "succeeded" || event.status === "failed";
      if (isTerminal) waitingRuns.delete(key);
      for (const ref of refs.values()) {
        const task = reconcileRoutineDelivery(ctx, ref)
          .then(() => undefined, (error) => {
            ctx.log("webhooks", "Could not reconcile routine webhook delivery.", {
              endpointId: ref.endpointId,
              deliveryId: ref.deliveryId,
              error: String(error),
            });
          })
          .finally(() => {
            reconciling.delete(task);
          });
        reconciling.add(task);
      }
    });

    function buildManagedEndpoint(input: RoutineWebhookProvisionInput) {
      const { viewer } = input;
      const signature = { scheme: "standard-webhooks" as const, toleranceSeconds: 300, ...input.signature };
      requireSigned(viewer, signature.scheme);
      validateHeader(signature.header);
      validateHeader(input.idempotency?.header);
      checkSecret(signature.scheme, input.secret);
      // Without a chosen key source each scheme keys on what its sender sends: the signed
      // `webhook-id`, GitHub's delivery id, Stripe's event id.
      const defaultKeySource = input.idempotency?.source === undefined;
      const idempotency = defaultKeySource
        ? {
          ...input.idempotency,
          source: signature.scheme === "stripe" ? "json-path" as const : "header" as const,
          ...(signature.scheme === "standard-webhooks" && { header: input.idempotency?.header ?? "webhook-id" }),
        }
        : input.idempotency;
      const plain = input.secret ?? secret(signature.scheme);
      const time = ctx.now();
      const id = newId("hook", time);
      const data = WebhookEndpoint.parse({
        id,
        name: input.name.slice(0, 80),
        signature,
        idempotency: { ttlSeconds: 86_400, ...idempotency },
        target: { type: "routine", routineId: input.routineId },
        enabled: input.enabled,
        maxAttempts: input.maxAttempts,
        approvalMode: input.approvalMode,
        approvalTtlSeconds: input.approvalTtlSeconds,
        approvalTimeoutAction: input.approvalTimeoutAction,
        approvalProfile: input.approvalProfile,
        managedByRoutineId: input.routineId,
        // Record the routine's owner (not an admin editing someone else's routine) so the owner can manage/rotate it.
        createdBy: input.ownerId ?? viewer.userId,
        createdAt: time,
        updatedAt: time,
        secretEnc: ctx.secrets.encrypt(plain, { aad: secretAad.webhook(id) }),
      });
      const op: TransactOp = {
        type: "put",
        sk: keys.hook(id),
        data: { ...data, defaultKeySource } satisfies Endpoint,
        condition: "absent",
      };
      return { op, endpoint: { ...view(data), secret: plain, secretShown: true } };
    }

    ctx.services.webhooks = {
      async resumeDelivery(endpointId, deliveryId, resume) {
        const jobId = resumeJobId(deliveryId, resume);
        const state: { outcome: ResumeDispatchOutcome } = { outcome: "terminal" };
        const updated = await changeIfPresent(
          ctx,
          { endpointId, deliveryId },
          (d) => {
            state.outcome = "already_active";
            if (d.status === "processed" || d.status === "failed") {
              state.outcome = "terminal";
              return null;
            }
            // An approval answered in a conversation this delivery has since left (a manual retry started a new one).
            const conversationId = d.botRun?.conversationId ?? d.botConversationId;
            if (conversationId && conversationId !== resume.conversationId) {
              state.outcome = "terminal";
              return null;
            }
            if (d.status === "received" && isResumeJob(d.id, d.jobId, resume)) {
              state.outcome = "dispatched";
              return null;
            }
            if (
              isResumeJob(d.id, d.jobId, resume) ||
              (d.botResumeStartedGen ?? 0) >= resume.generation ||
              (d.botRun?.generation ?? 0) > resume.generation
            ) {
              state.outcome = "already_active";
              return null;
            }
            // The job that paused has not parked the delivery at this generation yet: keep the outbox.
            if (d.status !== "awaiting_approval" || d.botRun?.generation !== resume.generation) {
              state.outcome = "retry";
              return null;
            }
            state.outcome = "dispatched";
            return {
              ...d,
              status: "received",
              jobId,
              jobAttempt: 0,
              approval: undefined,
            };
          },
          (next) => [pendingMarker(next, ctx.now(), jobId)],
        );
        if (!updated) return "terminal";
        if (state.outcome !== "dispatched") return state.outcome;
        start();
        await enqueueDelivery(ctx, updated);
        return "dispatched";
      },
      async failPausedDelivery(endpointId, deliveryId, failure) {
        const ref = { endpointId, deliveryId };
        const current = await ctx.docs.get<Delivery>(keys.hookPartition(endpointId), keys.delivery(deliveryId));
        // After a manual retry the failure could come from an earlier attempt's conversation, and it
        // names none: only the bound conversation's own approval state can fail the delivery.
        if (current && wasRetried(current.data)) return failEndedPause(ctx, ref);
        let changed = false;
        const updated = await changeIfPresent(ctx, ref, (d) => {
          changed = false;
          if (d.status === "processed" || d.status === "failed") return null;
          // Retried since it was read above: handled as such by the next call.
          if (wasRetried(d)) return null;
          const gen = d.botRun?.generation ?? d.approval?.generation ?? 0;
          if (gen > failure.generation) return null;
          if (d.status !== "awaiting_approval") return null;
          changed = true;
          return {
            ...d,
            status: "failed",
            error: failure.error.slice(0, 2000),
            processedAt: ctx.now(),
            result: { ok: false },
            approval: undefined,
            botRun: undefined,
          };
        });
        if (updated && changed) await clearPending(ctx, updated);
        return changed;
      },
      async syncPausedDelivery(endpointId, deliveryId, pending) {
        // A manual retry starts a new conversation. Follow only its bound execution identity.
        return parkDelivery(ctx, { endpointId, deliveryId }, pending, d => {
          const bound = d.botRun?.conversationId ?? d.botConversationId;
          if (!bound) return !wasRetried(d);
          return bound === pending.conversationId && (d.status === "processing" || d.status === "awaiting_approval");
        });
      },
      prepareProvisionForRoutine(input) {
        return buildManagedEndpoint(input);
      },
      async provisionForRoutine(input) {
        const { op, endpoint } = buildManagedEndpoint(input);
        await ctx.docs.transact(keys.workspace, [op]);
        return endpoint;
      },
      async prepareAttachForRoutine(endpointId, routineId, viewer) {
        if (!KEY_PATTERN.test(keys.hook(endpointId))) {
          throw new HttpError(400, "invalid_endpoint", "The selected webhook endpoint does not exist.");
        }
        const doc = await ctx.docs.get<Endpoint>(keys.workspace, keys.hook(endpointId));
        if (!doc || !mayManage(viewer, doc.data.createdBy)) {
          throw new HttpError(400, "invalid_endpoint", "The selected webhook endpoint does not exist.");
        }
        if (doc.data.target.type === "routine" && doc.data.target.routineId === routineId) {
          return { op: { type: "check", sk: doc.sk, condition: { version: doc.version } } };
        }
        const { managedByRoutineId: _detached, ...rest } = doc.data;
        const next: Endpoint = {
          ...rest,
          target: { type: "routine", routineId },
          updatedAt: ctx.now(),
        };
        return { op: { type: "put", sk: doc.sk, data: next, condition: { version: doc.version } } };
      },
      async prepareRevokeForRoutine(endpointId, routineId) {
        if (!KEY_PATTERN.test(keys.hook(endpointId))) return {};
        const doc = await ctx.docs.get<Endpoint>(keys.workspace, keys.hook(endpointId));
        if (
          !doc ||
          doc.data.managedByRoutineId !== routineId ||
          doc.data.target.type !== "routine" ||
          doc.data.target.routineId !== routineId
        ) {
          return {};
        }
        return { op: { type: "delete", sk: doc.sk, condition: { version: doc.version } } };
      },
      async finalizeRemovedForRoutine(endpointId) {
        try {
          await ctx.docs.put(keys.hookPartition(endpointId), "deleted", {}, { condition: "absent" });
        } catch (error) {
          if (!(error instanceof ConditionFailedError)) throw error;
        }
        await ctx.services.approvals?.cancelForResource("webhook", endpointId, "The webhook endpoint was deleted.");
        await sweepBodies(ctx, endpointId);
      },
      async syncForRoutine(endpointId, routineId, patch) {
        if (!KEY_PATTERN.test(keys.hook(endpointId))) return;
        await update<Endpoint>(ctx.docs, keys.workspace, keys.hook(endpointId), (current) => {
          if (!current || !mayManage(patch.viewer, current.createdBy)) return null;
          const retarget = patch.ensureTarget && !(current.target.type === "routine" && current.target.routineId === routineId);
          const next: Endpoint = retarget ? { ...current, target: { type: "routine", routineId } } : { ...current };
          // Name and on/off follow the routine only on an endpoint managed by this routine.
          if (next.target.type !== "routine" || next.target.routineId !== routineId) return null;
          let changed = retarget;
          if (next.managedByRoutineId === routineId) {
            if (patch.enabled !== undefined && patch.enabled !== next.enabled) {
              next.enabled = patch.enabled;
              changed = true;
            }
            if (patch.name !== undefined && patch.name.slice(0, 80) !== next.name) {
              next.name = patch.name.slice(0, 80);
              changed = true;
            }
          }
          return changed ? { ...next, updatedAt: ctx.now() } : null;
        });
      },
      async removeForRoutine(endpointId, routineId) {
        if (!KEY_PATTERN.test(keys.hook(endpointId))) return;
        for (let attempt = 0; attempt < 5; attempt++) {
          const doc = await ctx.docs.get<Endpoint>(keys.workspace, keys.hook(endpointId));
          // Only cascade-delete endpoints auto-provisioned for this routine and still targeting it.
          if (
            !doc ||
            doc.data.managedByRoutineId !== routineId ||
            doc.data.target.type !== "routine" ||
            doc.data.target.routineId !== routineId
          ) {
            return;
          }
          if (await removeEndpoint(doc.data.id, doc.version)) return;
        }
      },
    };
    function start() {
      if (worker || !ctx.services.queue) return;
      worker = need(ctx, "queue").process<Reference>(
        "webhooks",
        (job, jobContext) => processDelivery(ctx, job, { signal: jobContext?.signal, onRoutineRun: trackRoutineRun, onBusyChat: trackBusyChat }),
        {
          backoffMs: backoff,
          async onFailed(job) {
            const ref = job.payload as Reference;
            const pk = keys.hookPartition(ref.endpointId);
            if (await ctx.docs.get(pk, "deleted")) {
              if (ref.resume) await settleResume(ctx, ref.endpointId, ref.resume);
              return;
            }
            const observed = (await ctx.docs.get<Delivery>(pk, keys.delivery(ref.deliveryId)))?.data;
            if (observed?.jobId === job.id && await recoverBotPause(ctx, observed)) return;
            if (observed?.jobId === job.id && observed.target.type === "routine" && !observed.routineRun &&
                (observed.status === "processing" || observed.status === "retrying")) {
              const endpoint = await ctx.docs.get<WebhookEndpoint>(keys.workspace, keys.hook(ref.endpointId));
              if (endpoint && await recoverRoutineHandoff(ctx, observed, endpoint.data)) return;
            }
            // A delivery that is gone has nothing left to mark; throwing here would leave the job unsettled.
            const updated = await changeIfPresent(ctx, ref, (d) =>
              d.jobId === job.id && !d.routineRun && d.status !== "processed" && d.status !== "failed" && d.status !== "awaiting_approval"
                ? {
                  ...d,
                  status: "failed",
                  error: job.lastError,
                  nextAttemptAt: undefined,
                  processedAt: ctx.now(),
                  result: { ok: false },
                  routineRun: undefined,
                  attempts: d.attempts + Math.max(0, job.attempts - d.jobAttempt),
                  jobAttempt: job.attempts,
                }
                : null);
            if (ref.resume && (!updated || updated.jobId !== job.id || updated.status === "failed")) {
              await settleResume(ctx, ref.endpointId, ref.resume);
            }
          },
        },
      );
    }
    const startup = setImmediate(start);
    let sweeping: Promise<unknown> | undefined;
    const sweeper = setInterval(() => {
      sweeping ??= sweepBodies(ctx)
        .catch(() => ctx.log("webhooks", "Could not remove unused webhook bodies."))
        .finally(() => {
          sweeping = undefined;
        });
    }, 3_600_000).unref();
    let recovering: Promise<unknown> | undefined;
    const recovery = setInterval(() => {
      if (!ctx.services.queue) return;
      start();
      recovering ??= sweepPending(ctx, { onRoutineRun: trackRoutineRun, onBusyChat: trackBusyChat })
        .catch((error) => ctx.log("webhooks", "Could not enqueue pending webhook deliveries.", { error: String(error) }))
        .finally(() => {
          recovering = undefined;
        });
    }, RECOVERY_SWEEP_MS).unref();
    ctx.onShutdown(async () => {
      shuttingDown = true;
      clearImmediate(startup);
      clearInterval(sweeper);
      clearInterval(recovery);
      clearTimeout(chatRetryTimer);
      chatRetryTimer = undefined;
      unsubscribeRuns();
      unsubscribeLockReleases();
      waitingRuns.clear();
      waitingChats.clear();
      await Promise.all([worker?.stop(), sweeping, recovering, ...reconciling, ...flushingTasks]);
    }, "drain");

    function view({ secretEnc, defaultKeySource: _defaultKeySource, ...endpoint }: Endpoint): PublicWebhookEndpoint {
      return { ...endpoint, hasSecret: Boolean(secretEnc), url: ctx.config.publicUrl + "/hooks/" + endpoint.id };
    }
    async function endpoint(id: string) {
      if (!KEY_PATTERN.test(keys.hook(id))) throw notFound("Webhook endpoint");
      const doc = await ctx.docs.get<Endpoint>(keys.workspace, keys.hook(id));
      if (!doc) throw notFound("Webhook endpoint");
      return doc;
    }
    /** An endpoint the caller may see: its creator's, or any for an admin (no creator: admins only). Others get 404. */
    async function owned(c: Context, id: string) {
      const doc = await endpoint(id);
      if (!mayManage(viewerOf(c), doc.data.createdBy)) throw notFound("Webhook endpoint");
      return doc;
    }
    async function modify(c: Context, id: string, edit: (e: Endpoint) => Endpoint) {
      const doc = await owned(c, id);
      const data = edit(doc.data);
      await ctx.docs.put(doc.pk, doc.sk, data, { condition: { version: doc.version } });
      return data;
    }
    function requireSigned(viewer: Viewer, scheme: string) {
      if (scheme === "none" && viewer.role !== "admin") {
        throw new HttpError(403, "forbidden_field", "Only an admin can set up a webhook that accepts requests without a signature.");
      }
    }
    /** A routine target must be one the caller may see (and so run). */
    async function validateTarget(viewer: Viewer, target: Endpoint["target"] | undefined) {
      // Admins may point at any routine id; the worker reports a missing one.
      if (target?.type !== "routine" || viewer.role === "admin") return;
      const routine = KEY_PATTERN.test(keys.routine(target.routineId)) ? await ctx.docs.get<Routine>(keys.workspace, keys.routine(target.routineId)) : null;
      if (!routine || !mayTarget(viewer, routine.data)) throw new HttpError(400, "invalid_routine", "The selected routine does not exist.");
    }
    function validateHeader(name?: string) {
      if (name !== undefined && !/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(name)) {
        throw new HttpError(400, "invalid_request", "The header name is invalid.");
      }
    }
    /** A Standard Webhooks secret supplied by the caller must decode to a key, or no request could ever verify. */
    function checkSecret(scheme: WebhookSignatureScheme, supplied: string | undefined) {
      if (supplied !== undefined && scheme === "standard-webhooks" && !standardKey(supplied)) {
        throw new HttpError(400, "invalid_secret", "A Standard Webhooks secret must be base64, optionally starting with whsec_.");
      }
    }
    /**
     * Deletes an endpoint. With `version`, only while it is still that version
     * (returns false otherwise, and leaves the endpoint working).
     */
    async function removeEndpoint(id: string, version?: number): Promise<boolean> {
      // Fence in-flight ingests in their own partition before removing the directory entry.
      let fenced = false;
      try {
        await ctx.docs.put(keys.hookPartition(id), "deleted", {}, { condition: "absent" });
        fenced = true;
      } catch (error) {
        if (!(error instanceof ConditionFailedError)) throw error;
      }
      try {
        await settleEndpointResumes(ctx, id);
      } catch {
        throw new HttpError(503, "webhook_settlement_pending", "The webhook is disabled. Retry deletion after its approvals finish settling.");
      }
      try {
        await ctx.docs.delete(keys.workspace, keys.hook(id), { condition: version === undefined ? "exists" : { version } });
      } catch (error) {
        if (!(error instanceof ConditionFailedError) || version === undefined) throw error;
        // Changed since it was read: lift the fence this call put up, if the endpoint is still there.
        if (fenced && (await ctx.docs.get(keys.workspace, keys.hook(id)))) {
          await ctx.docs.delete(keys.hookPartition(id), "deleted");
          return false;
        }
        if (await ctx.docs.get(keys.workspace, keys.hook(id))) return false;
      }
      await ctx.services.approvals?.cancelForResource("webhook", id, "The webhook endpoint was deleted.");
      // Bodies written by ingests that committed before the fence are caught by the periodic sweep.
      await sweepBodies(ctx, id);
      return true;
    }
    app.get(
      base,
      async (c) => {
        const viewer = viewerOf(c);
        return c.json({
          items: (await queryAll<Endpoint>(ctx.docs, keys.workspace, { prefix: "hook#" }))
            .filter((d) => mayManage(viewer, d.data.createdBy))
            .map((d) => view(d.data)),
        });
      },
    );
    app.post(base, async (c) => {
      const viewer = viewerOf(c);
      const { data: parsed, raw } = await readJsonWithRaw(c, CreateBody);
      const { secret: supplied, idempotencyKey: bodyKey, ...input } = parsed;
      const rawIdempotency = raw.idempotency && typeof raw.idempotency === "object"
        ? (raw.idempotency as Record<string, unknown>)
        : undefined;
      const defaultKeySource = rawIdempotency?.source === undefined;
      // A retry after a lost response, sent with the same key, gets the endpoint the first request made.
      // Without a key every request is a new endpoint, as before.
      const key = idempotencyKeyOf(c, bodyKey);
      const record = key === undefined
        ? undefined
        : {
          sk: createRecordKey(viewer.userId, key),
          // A supplied secret is compared with the endpoint's own on replay instead, so no copy or hash of it is kept.
          requestSha256: fingerprint({ ...input, defaultKeySource, secretSupplied: supplied !== undefined }),
        };
      /**
       * The answer to a retry: the endpoint this key already made, or undefined if it made none.
       * Its secret went out once, in the first answer, and is never sent again.
       */
      const replay = async () => {
        if (!record) return undefined;
        const earlier = await ctx.docs.get<CreateRecord>(keys.workspace, record.sk);
        if (!earlier) return undefined;
        const conflict = () => new HttpError(409, "idempotency_key_conflict", "This idempotency key was already used to create a different webhook endpoint.");
        if (earlier.data.requestSha256 !== record.requestSha256) throw conflict();
        const created = await ctx.docs.get<Endpoint>(keys.workspace, keys.hook(earlier.data.endpointId));
        if (!created) throw new HttpError(409, "idempotency_key_used", "The webhook endpoint this request created has since been deleted.");
        if (supplied !== undefined) {
          const current = created.data.secretEnc
            ? ctx.secrets.decrypt(created.data.secretEnc, { aad: secretAad.webhook(created.data.id), allowUnbound: true })
            : "";
          if (!timingSafeEqual(digest(current), digest(supplied))) throw conflict();
        }
        c.header("Idempotent-Replayed", "true");
        return c.json({ ...view(created.data), secretShown: false }, 201);
      };
      // Before the checks below: what the first request made stands even if, say, its routine was deleted since.
      const replayed = await replay();
      if (replayed) return replayed;
      validateHeader(input.signature?.header);
      validateHeader(input.idempotency?.header);
      requireSigned(viewer, input.signature?.scheme ?? "none");
      checkSecret(input.signature?.scheme ?? "none", supplied);
      await validateTarget(viewer, input.target);
      const plain = supplied ?? secret(input.signature?.scheme);
      const time = ctx.now();
      const id = newId("hook", time);
      const data = WebhookEndpoint.parse({
        ...input,
        id,
        createdBy: viewer.userId,
        createdAt: time,
        updatedAt: time,
        secretEnc: ctx.secrets.encrypt(plain, { aad: secretAad.webhook(id) }),
        signature: input.signature ?? { scheme: "none" },
        idempotency: {
          ...input.idempotency,
          source: defaultKeySource && input.signature?.scheme === "stripe"
            ? "json-path"
            : input.idempotency?.source ?? "header",
        },
      });
      const stored: Endpoint = { ...data, defaultKeySource };
      if (!record) {
        await ctx.docs.put(keys.workspace, keys.hook(data.id), stored, { condition: "absent" });
        return c.json({ ...view(data), secret: plain }, 201);
      }
      try {
        await ctx.docs.transact(keys.workspace, [
          { type: "put", sk: keys.hook(data.id), data: stored, condition: "absent" },
          {
            type: "put", sk: record.sk, condition: "absent", expiresAt: time + IDEMPOTENCY_TTL_MS,
            data: { endpointId: data.id, requestSha256: record.requestSha256 } satisfies CreateRecord,
          },
        ]);
      } catch (error) {
        // The same key got in first: this very request sent twice at once, perhaps to another process.
        if (error instanceof ConditionFailedError) {
          const replayed = await replay();
          if (replayed) return replayed;
        }
        throw error;
      }
      return c.json({ ...view(data), secret: plain, secretShown: true }, 201);
    });
    app.get(route, async (c) => c.json(view((await owned(c, c.req.param("id"))).data)));
    app.patch(route, async (c) => {
      const viewer = viewerOf(c);
      const { data: parsed, raw } = await readJsonWithRaw(c, WebhookPatch);
      const { secret: plain, ...patch } = parsed;
      validateHeader(patch.signature?.header);
      validateHeader(patch.idempotency?.header);
      const current = (await owned(c, c.req.param("id"))).data;
      if (patch.signature && current.signature.scheme !== "none") requireSigned(viewer, patch.signature.scheme);
      checkSecret(patch.signature?.scheme ?? current.signature.scheme, plain);
      await validateTarget(viewer, patch.target);
      const rawIdempotency = raw.idempotency && typeof raw.idempotency === "object"
        ? (raw.idempotency as Record<string, unknown>)
        : undefined;
      // Zod applies field defaults even inside the partial schema.
      if (!Object.hasOwn(raw, "enabled")) delete patch.enabled;
      if (!Object.hasOwn(raw, "maxAttempts")) delete patch.maxAttempts;
      return c.json(view(
        await modify(c, c.req.param("id"), (d) => {
          const scheme = patch.signature?.scheme ?? d.signature.scheme;
          const defaultKeySource = patch.idempotency ? rawIdempotency?.source === undefined : d.defaultKeySource;
          const config = patch.idempotency ?? d.idempotency;
          return {
            ...d,
            ...patch,
            updatedAt: ctx.now(),
            defaultKeySource,
            idempotency: {
              ...config,
              source: defaultKeySource ? (scheme === "stripe" ? "json-path" : "header") : config.source,
            },
            ...(plain && { secretEnc: ctx.secrets.encrypt(plain, { aad: secretAad.webhook(d.id) }) }),
          };
        }),
      ));
    });
    app.delete(route, async (c) => {
      const doc = await owned(c, c.req.param("id"));
      await removeEndpoint(doc.data.id);
      return c.json({ ok: true });
    });
    app.post(`${route}/rotate-secret`, async (c) => {
      let plain = "";
      await modify(c, c.req.param("id"), (d) => {
        plain = secret(d.signature.scheme);
        return { ...d, updatedAt: ctx.now(), secretEnc: ctx.secrets.encrypt(plain, { aad: secretAad.webhook(d.id) }) };
      });
      return c.json({ secret: plain });
    });
    app.get(deliveries, async (c) => {
      const hook = (await owned(c, c.req.param("id"))).data;
      const pk = keys.hookPartition(hook.id);
      const page = await ctx.docs.query<Delivery>(pk, {
        prefix: "dlv#",
        reverse: true,
        cursor: c.req.query("cursor"),
        limit: Number(c.req.query("limit") ?? 100),
      });
      return c.json({ items: page.items.map((d) => deliveryView(viewerOf(c), hook, WebhookDelivery.parse(d.data))), cursor: page.cursor });
    });
    app.get(detail, async (c) => {
      const hook = (await owned(c, c.req.param("id"))).data;
      const d = await ctx.docs.get<Delivery>(keys.hookPartition(hook.id), keys.delivery(c.req.param("deliveryId")));
      if (!d) throw notFound("Webhook delivery");
      return c.json(deliveryView(viewerOf(c), hook, WebhookDelivery.parse(d.data)));
    });
    app.post(`${detail}/retry`, async (c) => {
      const hook = (await owned(c, c.req.param("id"))).data;
      const endpointId = hook.id;
      const deliveryId = c.req.param("deliveryId");
      const tags = parseIfMatch(c.req.header("if-match"));
      let replayed = false;
      // An accepted retry commits with its pending marker, naming its job, so a stop before the
      // enqueue is recovered by the sweep. A refused or replayed request writes no marker.
      const d = await change(ctx, { endpointId, deliveryId }, (current) => {
        replayed = false;
        const jobId = deliveryId + "." + current.attempts;
        const decision = decide(current, tags);
        if (decision === "already-retried") {
          replayed = true;
          return null;
        }
        // An unconditional repeat while the retry it started is still queued.
        if (tags === null && current.status === "received" && current.jobId === jobId) return null;
        if (decision === "stale") {
          if (tags === null) throw new HttpError(409, "conflict", "Only failed deliveries can be retried.");
          throw new HttpError(412, "precondition_failed", "This delivery changed since it was shown. Refresh it to see where it stands.");
        }
        return {
          ...current,
          status: "received",
          jobId,
          jobAttempt: 0,
          error: undefined,
          result: undefined,
          processedAt: undefined,
          routineRun: undefined,
          // A person asking to run it again accepts that an earlier run may have acted: the retry starts a fresh
          // run in a new conversation, so the execution fences and the paused run of the old one no longer apply.
          botStarted: undefined,
          botConversationId: undefined,
          botResumeStartedGen: undefined,
          botResumeClaimedGen: undefined,
          botRun: undefined,
          approval: undefined,
          retriedFrom: recordRetry(current),
        };
      }, (next) => [pendingMarker(next, ctx.now(), next.jobId)]);
      // A repeat still re-enqueues a queued retry (by its job id, so at most once) in case the first call stopped before it.
      if (d.status === "received") {
        start();
        await enqueueDelivery(ctx, d);
      }
      if (replayed) c.header("Idempotent-Replayed", "true");
      return c.json(deliveryView(viewerOf(c), hook, WebhookDelivery.parse(d)));
    });

    app.post("/hooks/:endpointId", createIngest(ctx, start));
  },
} satisfies ServerModule;
