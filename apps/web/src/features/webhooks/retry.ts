import type { WebhookDelivery } from "@botyard/core";
import { api, ApiError, request } from "../../lib/api.ts";
import { credentialMode } from "../../lib/connection.ts";

/**
 * The failure a Retry click is meant for, as the server's retry route reads it
 * from `If-Match` (apps/server/src/modules/webhooks/retry.ts): the attempt
 * count and failure time of the delivery the person was shown. Repeating the
 * request with the same tag after a lost response, or after someone else
 * retried, starts nothing; a click on a newly shown failure carries a new tag.
 */
export function failureTag(d: Pick<WebhookDelivery, "attempts" | "processedAt">): string {
  return `"${d.attempts}-${d.processedAt ?? 0}"`;
}

/**
 * Whether the tag can be sent. A cross-origin app (bearer mode) is preflighted,
 * and the server's CORS list does not include `If-Match` yet, so there the
 * server cannot tell a repeat from a new retry. Bearer mode therefore checks
 * the delivery's current state first and never repeats a retry by itself
 * (see `retryDelivery`). That narrows the gap but cannot close it: a retry
 * whose answer was lost may still reach the server after the check.
 */
export const sendsFailureTag = () => credentialMode() === "cookie";

/** The delivery is no longer the failure the person was shown; nothing was sent. */
export class ChangedSinceShown extends ApiError {
  constructor() {
    super(409, "changed_since_shown", "This delivery changed since it was shown: it was retried or is running. Its latest state is shown now.");
  }
}

const path = (endpointId: string, deliveryId: string) =>
  `/api/webhooks/${encodeURIComponent(endpointId)}/deliveries/${encodeURIComponent(deliveryId)}/retry`;

/** A 200 whose body is not the delivery (empty, cut short, or another shape): whether the retry started is unknown. */
export class UnreadableAnswer extends ApiError {
  constructor() {
    super(0, "unreadable_answer", "The server's answer could not be read, so it is not known whether the retry started. The latest state is shown now.");
  }
}

function checked(answer: unknown, deliveryId: string): WebhookDelivery {
  const d = answer as Partial<WebhookDelivery> | null | undefined;
  if (!d || typeof d !== "object" || d.id !== deliveryId || typeof d.status !== "string" || typeof d.attempts !== "number") {
    throw new UnreadableAnswer();
  }
  return d as WebhookDelivery;
}

/** The server answered and refused (4xx): nothing was started. Any other outcome after sending may have started a run. */
const refused = (error: unknown) => error instanceof ApiError && error.status >= 400 && error.status < 500;

export async function retryDelivery(endpointId: string, deliveryId: string, tag: string): Promise<WebhookDelivery> {
  const url = path(endpointId, deliveryId);
  if (sendsFailureTag()) {
    // With the tag, repeating the request is safe whatever happened to this answer.
    return checked(await request<unknown>("POST", url, { body: {}, headers: { "If-Match": tag } }), deliveryId);
  }
  // Without a precondition the server retries whatever failure is current, so
  // first make sure the current one is the one the person saw (a cached row
  // may be an older failure that a lost retry has already moved past).
  const fresh = await api.webhooks.delivery(endpointId, deliveryId);
  if (fresh.status !== "failed" || failureTag(fresh) !== tag) throw new ChangedSinceShown();
  // Counted as unknown from before it is sent until a complete answer (or a
  // refusal) arrives, so a lost, cut-short or unreadable answer, or a page
  // closed mid-request, all leave the next Retry asking first.
  rememberUnknown(endpointId, deliveryId);
  let answer: unknown;
  try {
    answer = await request<unknown>("POST", url, { body: {} });
  } catch (error) {
    if (refused(error)) forgetUnknown(endpointId, deliveryId);
    if (error instanceof ApiError && error.code === "bad_response") throw new UnreadableAnswer();
    throw error;
  }
  const next = checked(answer, deliveryId);
  forgetUnknown(endpointId, deliveryId);
  return next;
}

/**
 * Repeats a retry whose answer never arrived, with the same tag, so it cannot
 * start a second run. Without the tag a repeat could retry a newer failure, so
 * it is left to the person.
 */
export function replayLostRetry(failures: number, error: unknown): boolean {
  return failures < 2 && error instanceof ApiError && error.isNetwork && sendsFailureTag();
}

/*
 * Bearer-mode retries that got no answer, so their outcome is unknown: kept
 * for this tab (also across navigation and reloads) so the next Retry of that
 * delivery asks for confirmation instead of being a blind repeat.
 */
const UNKNOWN_KEY = "botyard.webhookRetryUnknown";
const unknown = new Set<string>(load());
const id = (endpointId: string, deliveryId: string) => `${endpointId}/${deliveryId}`;

function load(): string[] {
  try {
    const value: unknown = JSON.parse(globalThis.sessionStorage?.getItem(UNKNOWN_KEY) ?? "[]");
    return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

function save() {
  try {
    globalThis.sessionStorage?.setItem(UNKNOWN_KEY, JSON.stringify([...unknown]));
  } catch {
    // Storage unavailable: remembered until this page is reloaded.
  }
}

function rememberUnknown(endpointId: string, deliveryId: string) {
  unknown.add(id(endpointId, deliveryId));
  save();
}

function forgetUnknown(endpointId: string, deliveryId: string) {
  if (unknown.delete(id(endpointId, deliveryId))) save();
}

/** Whether an earlier retry of this delivery from this tab got no answer (bearer mode only). */
export const retryOutcomeUnknown = (endpointId: string, deliveryId: string) => unknown.has(id(endpointId, deliveryId));

/** Tests only. */
export function resetUnknownRetries() {
  unknown.clear();
  save();
}
