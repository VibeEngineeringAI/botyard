/**
 * Builds a ready-to-run `curl` for an endpoint, signing a sample body the way
 * the server verifies it (apps/server/src/modules/webhooks/requests.ts):
 * - hmac-sha256: hex HMAC-SHA256 of the raw body in a header (default `x-signature`)
 * - github: `X-Hub-Signature-256: sha256=<hex>`
 * - stripe: `Stripe-Signature: t=<unix seconds>,v1=<hex of HMAC over "t.body">`
 * With the secret on screen the signature is computed here with Web Crypto;
 * without it the command carries an openssl pipeline and a `<secret>` placeholder.
 */
import type { WebhookIdempotency, WebhookSignature } from "@botyard/core";

export async function hmacHex(secret: string, message: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Single-quotes a value for POSIX shells. */
export function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'"'"'`)}'`;
}

export interface CurlOptions {
  url: string;
  signature: Pick<WebhookSignature, "scheme" | "header">;
  idempotency: Pick<WebhookIdempotency, "source" | "header" | "jsonPath">;
  body: string;
  /** The plain secret, when it is on screen. */
  secret?: string;
  /** Unix seconds for the Stripe timestamp. */
  timestamp?: number;
  /** The idempotency key sent in a header, when the key comes from one. */
  deliveryId?: string;
}

export const SECRET_PLACEHOLDER = "<secret>";

/** The header that carries the idempotency key, or null when the key comes from the body. */
export function idempotencyHeader(signature: Pick<WebhookSignature, "scheme">, idem: Pick<WebhookIdempotency, "source" | "header">): string | null {
  if (idem.source !== "header") return null;
  return idem.header || (signature.scheme === "github" ? "X-GitHub-Delivery" : "Idempotency-Key");
}

export async function buildCurl(o: CurlOptions): Promise<string> {
  const lines = [`curl -sS -X POST ${shellQuote(o.url)}`, `  -H 'Content-Type: application/json'`];
  const keyHeader = idempotencyHeader(o.signature, o.idempotency);
  if (keyHeader) lines.push(`  -H ${shellQuote(`${keyHeader}: ${o.deliveryId ?? "sample-0001"}`)}`);
  const scheme = o.signature.scheme;
  let prelude: string[] = [];
  if (scheme !== "none") {
    const ts = o.timestamp ?? Math.floor(Date.now() / 1000);
    const signed = scheme === "stripe" ? `${ts}.${o.body}` : o.body;
    let sig: string;
    if (o.secret) {
      sig = await hmacHex(o.secret, signed);
    } else {
      // No secret on screen: compute it in the shell instead.
      const payload = scheme === "stripe" ? `"$TS.$BODY"` : `"$BODY"`;
      prelude = [
        `BODY=${shellQuote(o.body)}`,
        ...(scheme === "stripe" ? ["TS=$(date +%s)"] : []),
        `SIG=$(printf '%s' ${payload} | openssl dgst -sha256 -hmac ${shellQuote(SECRET_PLACEHOLDER)} | sed 's/^.* //')`,
      ];
      sig = "$SIG";
    }
    const value =
      scheme === "github" ? `sha256=${sig}` : scheme === "stripe" ? `t=${o.secret ? ts : "$TS"},v1=${sig}` : sig;
    const header = scheme === "github" ? "X-Hub-Signature-256" : scheme === "stripe" ? "Stripe-Signature" : o.signature.header || "X-Signature";
    lines.push(o.secret ? `  -H ${shellQuote(`${header}: ${value}`)}` : `  -H "${header}: ${value}"`);
  }
  lines.push(prelude.length ? `  --data-binary "$BODY"` : `  --data-binary ${shellQuote(o.body)}`);
  return [...prelude, lines.join(" \\\n")].join("\n");
}

/** A small body that fits each scheme, so the example looks like the real sender. */
export function sampleBody(scheme: WebhookSignature["scheme"]): string {
  if (scheme === "github") return JSON.stringify({ action: "published", release: { tag_name: "v1.0.0", name: "First release" } });
  if (scheme === "stripe") return JSON.stringify({ id: "evt_sample_0001", type: "charge.dispute.created", data: { object: { amount: 4200 } } });
  return JSON.stringify({ id: "sample-0001", event: "test", message: "Hello from curl" });
}

/** Headers that make `body` pass the endpoint's signature check, for the in-app "Send test delivery". */
export async function signatureHeaders(
  signature: Pick<WebhookSignature, "scheme" | "header">,
  secret: string | undefined,
  body: string,
  timestamp = Math.floor(Date.now() / 1000),
): Promise<Record<string, string>> {
  const { scheme } = signature;
  if (scheme === "none") return {};
  if (!secret) throw new Error("The secret is needed to sign a test delivery.");
  if (scheme === "stripe") return { "Stripe-Signature": `t=${timestamp},v1=${await hmacHex(secret, `${timestamp}.${body}`)}` };
  const hex = await hmacHex(secret, body);
  if (scheme === "github") return { "X-Hub-Signature-256": `sha256=${hex}` };
  return { [signature.header || "X-Signature"]: hex };
}
