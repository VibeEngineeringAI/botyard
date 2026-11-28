import type { WebhookDelivery } from "@botyard/core";
import { ApiError, request } from "../../lib/api.ts";

/**
 * The failure a Retry click is meant for, as the server's retry route reads it
 * from `If-Match` (apps/server/src/modules/webhooks/retry.ts): the attempt
 * count and failure time of the delivery the person was shown. The server
 * checks it in the same conditional write that starts the retry, so repeating
 * the request with the same tag after a lost response, or after someone else
 * retried, starts nothing; a click on a newly shown failure carries a new tag.
 * Cross-origin apps send it too: the server's CORS preflight allows `If-Match`.
 */
export function failureTag(d: Pick<WebhookDelivery, "attempts" | "processedAt">): string {
  return `"${d.attempts}-${d.processedAt ?? 0}"`;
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

export async function retryDelivery(endpointId: string, deliveryId: string, tag: string): Promise<WebhookDelivery> {
  let answer: unknown;
  try {
    answer = await request<unknown>("POST", path(endpointId, deliveryId), { body: {}, headers: { "If-Match": tag } });
  } catch (error) {
    // `request` turns a failed send into a network ApiError, so anything else but an abort is the
    // answer's body failing partway through reading (a TypeError in browsers, a DOMException in some).
    const unreadable = error instanceof ApiError ? error.code === "bad_response" : !(error instanceof DOMException && error.name === "AbortError");
    if (unreadable) throw new UnreadableAnswer();
    throw error;
  }
  return checked(answer, deliveryId);
}

/**
 * Repeats a retry whose answer never arrived or could not be read. It carries
 * the same tag, so it cannot start a second run.
 */
export function replayLostRetry(failures: number, error: unknown): boolean {
  return failures < 2 && error instanceof ApiError && error.isNetwork;
}
