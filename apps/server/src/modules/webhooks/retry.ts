/**
 * Which failure a manual retry is meant for.
 *
 * A failed delivery is identified by its attempt count and failure time. The
 * retry route takes that as an RFC 9110 `If-Match` entity tag,
 * `"<attempts>-<processedAt>"`, computed from the delivery the client was
 * shown. A failed delivery leaves "failed" only through a retry, and every
 * retried job that fails again has run at least once more, so each failure
 * has its own tag. The delivery records the tags it was retried from, so a
 * tag that no longer matches names a failure someone already retried, or one
 * that never existed. Repeating a retry (its response was
 * lost, or another client got there first) is answered 200 with the current
 * delivery and starts nothing, as RFC 9110 §13.1.1 allows for a change that
 * appears to have been applied already. A deliberate retry of a newly seen
 * failure carries that failure's new tag.
 *
 * Without `If-Match` (or with `If-Match: *`) the route keeps its original
 * behaviour: it retries whatever failure is current.
 */
import type { WebhookDelivery } from "@botyard/core";

export function failureTag(d: Pick<WebhookDelivery, "attempts" | "processedAt">): string {
  return `"${d.attempts}-${d.processedAt ?? 0}"`;
}

/** At most this many retried-from tags are kept on a delivery; an older one is answered 412, never with a run. */
export const RETRIED_FROM_LIMIT = 20;

const entityTag = /^(W\/)?"[\x21\x23-\x7e\x80-\xff]*"$/;

/**
 * The strong entity tags in an `If-Match` value (RFC 9110 §13.1.1); null for
 * absent or `*` (no precondition). Weak tags never match a strong comparison,
 * and a value that is not a valid list matches nothing.
 */
export function parseIfMatch(header: string | undefined): string[] | null {
  if (header === undefined || header.trim() === "*") return null;
  const tags = header.split(",").map((part) => part.trim()).filter(Boolean);
  if (!tags.length || !tags.every((tag) => entityTag.test(tag))) return [];
  return tags.filter((tag) => !tag.startsWith("W/"));
}

export type RetryDecision = "retry" | "already-retried" | "stale";

type Retriable = Pick<WebhookDelivery, "status" | "attempts" | "processedAt"> & { retriedFrom?: string[] };

/**
 * What a retry carrying `tags` (null: no precondition) should do with the
 * delivery as it now stands. A tag counts as already retried only when this
 * delivery recorded a retry from exactly that failure.
 */
export function decide(d: Retriable, tags: string[] | null): RetryDecision {
  if (tags === null) return d.status === "failed" ? "retry" : "stale";
  if (d.status === "failed" && tags.includes(failureTag(d))) return "retry";
  return tags.some((tag) => d.retriedFrom?.includes(tag)) ? "already-retried" : "stale";
}

/** `retriedFrom` after a retry from the delivery's current failure. */
export function recordRetry(d: Retriable): string[] {
  return [...(d.retriedFrom ?? []), failureTag(d)].slice(-RETRIED_FROM_LIMIT);
}
