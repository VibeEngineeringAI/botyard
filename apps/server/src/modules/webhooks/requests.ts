import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { WebhookEndpoint } from "@botyard/core";
import { type AppContext, HttpError } from "../../context.ts";
import { secretAad } from "../../lib/secret-rotation.ts";

const limit = 1024 * 1024;
export const hash = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");

export async function rawBody(req: Request) {
  const tooLarge = () => new HttpError(413, "body_too_large", "Webhook bodies may contain at most one MiB.");
  if (Number(req.headers.get("content-length")) > limit) throw tooLarge();
  const reader = req.body?.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  if (reader) {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        length += value.length;
        if (length > limit) {
          await reader.cancel();
          throw tooLarge();
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
  }
  return Buffer.concat(chunks, length);
}

export function verify(ctx: AppContext, endpoint: WebhookEndpoint, headers: Headers, body: Buffer) {
  const { scheme, header, toleranceSeconds } = endpoint.signature;
  if (scheme === "none") return;
  const invalid = () => new HttpError(401, "invalid_signature", "The webhook signature is missing or invalid.");
  if (!endpoint.secretEnc) throw invalid();
  const plain = ctx.secrets.decrypt(endpoint.secretEnc, { aad: secretAad.webhook(endpoint.id), allowUnbound: true });
  if (scheme === "standard-webhooks") return verifyStandard(ctx, plain, toleranceSeconds, headers, body, invalid);
  const mac = createHmac("sha256", plain);
  let candidates: string[];
  if (scheme === "stripe") {
    const fields = (headers.get("stripe-signature") ?? "").split(",").map((field) => field.trim());
    const timestamps = fields.filter((field) => field.startsWith("t="));
    const ts = timestamps[0]?.slice(2) ?? "";
    if (
      timestamps.length !== 1 || !/^\d+$/.test(ts) ||
      Math.abs(Math.floor(ctx.now() / 1000) - Number(ts)) > toleranceSeconds
    ) throw invalid();
    mac.update(ts + ".");
    candidates = fields.filter((field) => field.startsWith("v1=")).map((field) => field.slice(3));
  } else if (scheme === "github") {
    const sig = headers.get("x-hub-signature-256") ?? "";
    candidates = sig.startsWith("sha256=") ? [sig.slice(7)] : [];
  } else {
    candidates = [(headers.get(header ?? "x-signature") ?? "").replace(/^sha256=/, "")];
  }
  const expected = mac.update(body).digest();
  if (!candidates.some((sig) => /^[a-f\d]{64}$/i.test(sig) && timingSafeEqual(Buffer.from(sig, "hex"), expected))) {
    throw invalid();
  }
}

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** The HMAC key of a Standard Webhooks secret: base64 after an optional `whsec_` prefix. Null when it is not that. */
export function standardKey(secret: string): Buffer | null {
  const encoded = secret.startsWith("whsec_") ? secret.slice(6) : secret;
  if (!encoded || encoded.length % 4 !== 0 || !BASE64.test(encoded)) return null;
  const key = Buffer.from(encoded, "base64");
  return key.length ? key : null;
}

/**
 * Standard Webhooks v1: HMAC-SHA256 over `<webhook-id>.<webhook-timestamp>.<body>`,
 * sent as space-separated `v1,<base64>` tokens (several during a secret rotation).
 */
function verifyStandard(
  ctx: AppContext,
  secret: string,
  toleranceSeconds: number,
  headers: Headers,
  body: Buffer,
  invalid: () => HttpError,
) {
  const id = headers.get("webhook-id") ?? "";
  const ts = headers.get("webhook-timestamp") ?? "";
  const signature = headers.get("webhook-signature") ?? "";
  if (!id || !/^\d+$/.test(ts) || !signature) throw invalid();
  if (Math.abs(Math.floor(ctx.now() / 1000) - Number(ts)) > toleranceSeconds) throw invalid();
  const key = standardKey(secret);
  if (!key) throw invalid();
  const expected = createHmac("sha256", key).update(`${id}.${ts}.`).update(body).digest();
  const matches = signature.split(/\s+/).some((token) => {
    if (!token.startsWith("v1,")) return false;
    const encoded = token.slice(3);
    if (!BASE64.test(encoded)) return false;
    const given = Buffer.from(encoded, "base64");
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
  if (!matches) throw invalid();
}

/** Names that suggest a credential: their values are never stored. */
const CREDENTIAL = /authorization|cookie|key|token|secret|signature|password|passwd|credential|session|auth/;

/** The only headers stored with a delivery (besides credential-like ones, stored as "[redacted]" so their presence shows). */
const STORED = new Set([
  "accept", "content-encoding",
  "webhook-id", "webhook-timestamp", "content-length", "content-type", "user-agent",
  "x-github-delivery", "x-github-event", "x-github-hook-id", "x-github-hook-installation-target-id", "x-github-hook-installation-target-type",
  "x-gitlab-event", "x-gitlab-event-uuid", "x-event-type", "x-webhook-event", "x-request-id", "x-correlation-id",
]);

export function isCredentialHeader(name: string, endpoint: WebhookEndpoint) {
  const lower = name.toLowerCase();
  return CREDENTIAL.test(lower) || lower === endpoint.signature.header?.toLowerCase();
}

/** The request headers as a delivery keeps them: allow-listed values, credentials redacted, everything else dropped. */
export function storedHeaders(headers: Headers, endpoint: WebhookEndpoint): Record<string, string> {
  const kept: Record<string, string> = {};
  for (const [name, value] of headers) {
    if (isCredentialHeader(name, endpoint)) kept[name] = "[redacted]";
    else if (STORED.has(name)) kept[name] = value;
  }
  return kept;
}

/**
 * The key a delivery is deduplicated by. Endpoints without a signature ignore
 * any key the caller supplies and use the body's hash: anyone who knows the URL
 * could otherwise claim a key first and have the real event dropped.
 */
export function deliveryKey(endpoint: WebhookEndpoint, headers: Headers, body: Buffer, digest: string) {
  const config = endpoint.idempotency;
  let value: unknown;
  let sensitive = false;
  if (endpoint.signature.scheme === "none") {
    value = undefined;
  } else if (config.source === "header") {
    const scheme = endpoint.signature.scheme;
    const header = (config.header ?? (scheme === "github" ? "x-github-delivery" : scheme === "standard-webhooks" ? "webhook-id" : "idempotency-key"))
      .toLowerCase();
    value = headers.get(header);
    sensitive = header !== "idempotency-key" && isCredentialHeader(header, endpoint);
  } else if (config.source === "json-path") {
    try {
      value = JSON.parse(body.toString());
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    for (const segment of (config.jsonPath ?? "id").split(".")) {
      if (!value || typeof value !== "object" || !Object.hasOwn(value, segment)) {
        value = undefined;
        break;
      }
      value = (value as Record<string, unknown>)[segment];
    }
  }
  const scalar = typeof value === "string" || typeof value === "boolean" || typeof value === "number";
  const key = scalar && value !== "" ? String(value) : digest;
  const keyHash = hash(key);
  // Display a fingerprint for credentials and keys too large for a document.
  return { display: sensitive || key.length > 8192 ? keyHash : key, keyHash };
}
