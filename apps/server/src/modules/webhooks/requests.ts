import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { WebhookEndpoint } from "@botyard/core";
import { type AppContext, HttpError } from "../../context.ts";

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
  const mac = createHmac("sha256", ctx.secrets.decrypt(endpoint.secretEnc));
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

export function redacted(name: string, endpoint: WebhookEndpoint) {
  return [
    "authorization",
    "cookie",
    "proxy-authorization",
    "x-signature",
    "stripe-signature",
    "x-hub-signature",
    "x-hub-signature-256",
    endpoint.signature.header?.toLowerCase(),
  ].includes(name);
}

export function deliveryKey(endpoint: WebhookEndpoint, headers: Headers, body: Buffer, digest: string) {
  const config = endpoint.idempotency;
  let value: unknown;
  let sensitive = false;
  if (config.source === "header") {
    const header = (config.header ?? (endpoint.signature.scheme === "github" ? "x-github-delivery" : "idempotency-key"))
      .toLowerCase();
    value = headers.get(header);
    sensitive = redacted(header, endpoint);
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
