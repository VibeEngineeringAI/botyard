import { HttpError } from "../../context.ts";

/** High-precision patterns that identify private keys, API tokens, and bearer credentials. */
const SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\bsk-(?:proj-|ant-|or-v1-|live-|test-)[A-Za-z0-9_-]{16,}\b/,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{35}\b/,
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{20,}\b/i,
  // Keys from before the prefixed formats: `sk-` and 48 letters or digits.
  /\bsk-[A-Za-z0-9]{40,}\b/,
  // JSON Web Tokens: three base64url parts, the first a JSON header (`{"` encodes to `eyJ`).
  /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
  // Incoming-webhook URLs are bearer credentials: whoever has one can post.
  /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9_/-]{8,}/i,
  /https:\/\/(?:canary\.|ptb\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[A-Za-z0-9_-]{8,}/i,
  // `.env` and assignment lines. The name must be followed by `=` or `:` and an unbroken value of 8+ characters,
  // so prose such as "the password: ask Sam" or "password policy" is left alone.
  /(?:^|[\s;,])(?:AWS_SECRET_ACCESS_KEY|PASSWORD|PASSWD|DB_PASSWORD|API_SECRET|CLIENT_SECRET|PRIVATE_KEY|ACCESS_TOKEN|REFRESH_TOKEN|SECRET_KEY)\s*[:=]\s*["']?[^\s"']{8,}/i,
];

export const SECRET_REJECTED_MESSAGE =
  "This looks like a secret, token, or private key. Never store credentials in memory.";

/** Returns true when `text` contains a known secret format or one of the active server secrets. */
export function looksLikeSecret(text: string, serverSecrets: readonly string[] = []): boolean {
  if (!text) return false;
  for (const secret of serverSecrets) {
    if (secret.length >= 8 && text.includes(secret)) return true;
  }
  return SECRET_PATTERNS.some((pattern) => pattern.test(text));
}

/** Rejects memory text that contains credentials or private keys without echoing the offending value. */
export function assertNoSecrets(values: readonly (string | undefined)[], serverSecrets: readonly string[] = []): void {
  for (const value of values) {
    if (value && looksLikeSecret(value, serverSecrets)) {
      throw new HttpError(400, "secret_rejected", SECRET_REJECTED_MESSAGE);
    }
  }
}
