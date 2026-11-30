/**
 * Webhook endpoints belong to the person who created them (`createdBy`): only
 * they and admins see or change an endpoint and its deliveries. Admins who are
 * not the creator get delivery metadata only: no body, headers or answer.
 */
import { keys, mayManage, type Routine, type User, type Viewer, type WebhookDelivery, type WebhookEndpoint } from "@botyard/core";
import type { AppContext } from "../../context.ts";
import { SERVICE_VIEWER } from "../../lib/auth.ts";
import { queryAll, update } from "../../lib/http.ts";

/** A delivery as this viewer may see it. */
export function deliveryView(viewer: Viewer, endpoint: Pick<WebhookEndpoint, "createdBy">, delivery: WebhookDelivery): WebhookDelivery {
  if (endpoint.createdBy === viewer.userId) return delivery;
  const { summary: _summary, conversationId: _conversation, ...result } = delivery.result ?? { ok: false };
  const safeApproval = delivery.approval
    ? (({ conversationId: _c, messageId: _m, ...rest }) => rest)(delivery.approval)
    : undefined;
  return {
    ...delivery,
    request: { ...delivery.request, headers: {}, bodyPreview: "" },
    ...(delivery.result ? { result } : {}),
    ...(safeApproval ? { approval: safeApproval } : {}),
  };
}

export const ROUTINE_NOT_ALLOWED = "This webhook cannot run a routine that belongs to someone else.";

/**
 * Whether an endpoint created by `creatorId` may run `routine`: one person must
 * not run another person's routine through a webhook. The routine's own
 * creator may, and so may an admin. Endpoints and routines with no creator
 * (older data) may only reach each other.
 */
export async function mayTriggerRoutine(ctx: AppContext, creatorId: string | undefined, routine: Pick<Routine, "createdBy">): Promise<boolean> {
  if (creatorId === undefined) return routine.createdBy === undefined;
  if (routine.createdBy === creatorId || creatorId === SERVICE_VIEWER.userId) return true;
  const creator = (await ctx.docs.get<User>(keys.workspace, keys.user(creatorId)))?.data;
  return creator?.role === "admin" && !creator.disabled;
}

/**
 * Why nothing may run for this creator (their account is deleted or
 * disabled), or null when it may. The service token (an admin with no
 * account) and older records with no creator always may.
 */
export async function creatorRefusal(ctx: AppContext, creatorId: string | undefined, what: "routine" | "webhook"): Promise<string | null> {
  if (creatorId === undefined || creatorId === SERVICE_VIEWER.userId) return null;
  const creator = await ctx.docs.get<User>(keys.workspace, keys.user(creatorId));
  if (!creator) return `The person who created this ${what} no longer has an account.`;
  if (creator.data.disabled) return `The account of the person who created this ${what} is disabled.`;
  return null;
}

/** Whether `viewer` may point an endpoint at this routine: the same rule as for running it. */
export function mayTarget(viewer: Viewer, routine: Pick<Routine, "createdBy">): boolean {
  return mayManage(viewer, routine.createdBy);
}

/** Disables every enabled endpoint `userId` created (they then answer 404). Returns how many changed. */
export async function disableWebhooksOwnedBy(ctx: AppContext, userId: string): Promise<number> {
  let count = 0;
  for (const doc of await queryAll<WebhookEndpoint>(ctx.docs, keys.workspace, { prefix: keys.hook("") })) {
    if (doc.data.createdBy !== userId || !doc.data.enabled) continue;
    let changed = false;
    await update<WebhookEndpoint>(ctx.docs, keys.workspace, doc.sk, (current) => {
      changed = Boolean(current && current.createdBy === userId && current.enabled);
      return changed ? { ...current!, enabled: false, updatedAt: ctx.now() } : null;
    });
    if (changed) count++;
  }
  return count;
}
