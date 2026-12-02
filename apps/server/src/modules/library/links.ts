/**
 * Download links for apps that sign in with a bearer token, which a system browser cannot send. The
 * token is the authority: it names one file of one owner and when it stops working, signed with the
 * server's keyring, so it needs no record and cannot be widened.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { createSecrets, type SecretKeyring } from "../../lib/secrets.ts";

/** How long a link works. Long enough to open it, short enough that a leaked one is soon worthless. */
export const LINK_MS = 5 * 60_000;
const LINK_PURPOSE = "library-link";

const legacySign = (secretKey: string, payload: string) =>
  createHmac("sha256", secretKey).update(`botyard-library-link\n${payload}`).digest();

const keyringOf = (secret: string | SecretKeyring): SecretKeyring =>
  typeof secret === "string" ? createSecrets(secret) : secret;

export function linkToken(secret: string | SecretKeyring, ownerId: string, fileId: string, expiresAt: number): string {
  const payload = Buffer.from(JSON.stringify([ownerId, fileId, expiresAt])).toString("base64url");
  return `${payload}.${keyringOf(secret).sign(LINK_PURPOSE, payload)}`;
}

/** The owner and file a token names, or null when it is malformed, signed with another key or expired. */
export function readLinkToken(secret: string | SecretKeyring, token: string, now: number): { ownerId: string; fileId: string } | null {
  const dot = token.indexOf(".");
  if (dot <= 0 || dot === token.length - 1) return null;
  const payload = token.slice(0, dot);
  const signature = token.slice(dot + 1);
  const valid = keyringOf(secret).verify(LINK_PURPOSE, payload, signature, {
    legacyVerify: (rawKey) => {
      if (signature.includes(".")) return false;
      const given = Buffer.from(signature, "base64url");
      const expected = legacySign(rawKey, payload);
      return given.length === expected.length && timingSafeEqual(given, expected);
    },
  });
  if (!valid) return null;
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
