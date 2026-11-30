/**
 * Download links for apps that sign in with a bearer token, which a system browser cannot send. The
 * token is the authority: it names one file of one owner and when it stops working, signed with the
 * server's secret key, so it needs no record and cannot be widened.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

/** How long a link works. Long enough to open it, short enough that a leaked one is soon worthless. */
export const LINK_MS = 5 * 60_000;

const sign = (secretKey: string, payload: string) => createHmac("sha256", secretKey).update(`botyard-library-link\n${payload}`).digest();

export function linkToken(secretKey: string, ownerId: string, fileId: string, expiresAt: number): string {
  const payload = Buffer.from(JSON.stringify([ownerId, fileId, expiresAt])).toString("base64url");
  return `${payload}.${sign(secretKey, payload).toString("base64url")}`;
}

/** The owner and file a token names, or null when it is malformed, signed with another key or expired. */
export function readLinkToken(secretKey: string, token: string, now: number): { ownerId: string; fileId: string } | null {
  const [payload, signature, ...rest] = token.split(".");
  if (!payload || !signature || rest.length) return null;
  const given = Buffer.from(signature, "base64url");
  const expected = sign(secretKey, payload);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  let fields: unknown;
  try {
    fields = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!Array.isArray(fields) || fields.length !== 3) return null;
  const [ownerId, fileId, expiresAt] = fields as unknown[];
  if (typeof ownerId !== "string" || typeof fileId !== "string" || typeof expiresAt !== "number") return null;
  return now < expiresAt ? { ownerId, fileId } : null;
}
