import { createHash } from "node:crypto";
import type { Context } from "hono";
import { z } from "zod";
import { HttpError } from "../../context.ts";

/**
 * A client-chosen key that makes retrying a request safe: the same person
 * sending the same key again gets the first request's result instead of a
 * second effect. Printable ASCII without spaces, as in the IETF
 * Idempotency-Key draft, so it travels unchanged in a header or a JSON body.
 */
export const IdempotencyKey = z.string().min(1).max(255).regex(/^[\x21-\x7e]+$/, "Use 1 to 255 printable characters without spaces.");

/** How long a key is remembered. Retries after a lost response come within seconds or minutes. */
export const IDEMPOTENCY_TTL_MS = 24 * 3_600_000;

/**
 * The key a request carries, if any: the `Idempotency-Key` header or, for
 * browsers whose cross-origin preflight would not allow that header, an
 * `idempotencyKey` body field. Both at once must agree.
 */
export function idempotencyKeyOf(c: Context, fromBody: string | undefined): string | undefined {
  const header = c.req.header("idempotency-key");
  if (header !== undefined) {
    const parsed = IdempotencyKey.safeParse(header);
    if (!parsed.success) throw new HttpError(400, "invalid_idempotency_key", "The Idempotency-Key header must be 1 to 255 printable characters without spaces.");
    if (fromBody !== undefined && fromBody !== header) {
      throw new HttpError(400, "invalid_idempotency_key", "The Idempotency-Key header and the idempotencyKey field differ. Send one of them.");
    }
    return header;
  }
  return fromBody;
}

/**
 * Where a person's key is remembered. The person is part of the hash, so two
 * people choosing the same key never meet, and neither the key nor the
 * person's id has to be safe to embed in a sort key.
 */
export function idempotencySk(action: string, userId: string, key: string): string {
  return `${action}#${sha256(`${userId}\n${key}`)}`;
}

/** A digest of a request body that ignores key order, to tell a retry from a different request reusing a key. */
export function fingerprint(value: unknown): string {
  return sha256(canonical(value));
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
