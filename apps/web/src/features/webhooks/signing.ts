/**
 * Builds a ready-to-run `curl` for an endpoint, signing a sample body the way
 * the server verifies it (apps/server/src/modules/webhooks/requests.ts):
 * - hmac-sha256: hex HMAC-SHA256 of the raw body in a header (default `x-signature`)
 * - github: `X-Hub-Signature-256: sha256=<hex>`
 * - stripe: `Stripe-Signature: t=<unix seconds>,v1=<hex of HMAC over "t.body">`
 * - standard-webhooks: `webhook-id`, `webhook-timestamp` and `webhook-signature: v1,<base64 of HMAC over "id.t.body">`,
 *   keyed with the base64 bytes after `whsec_`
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

/** The HMAC key of a Standard Webhooks secret: the base64 after an optional `whsec_` prefix. */
export function standardKeyBytes(secret: string): Uint8Array {
  const encoded = secret.startsWith("whsec_") ? secret.slice(6) : secret;
  let binary: string;
  try {
    binary = atob(encoded);
  } catch {
    throw new Error("A Standard Webhooks secret must be base64, optionally starting with whsec_.");
  }
  if (!binary) throw new Error("A Standard Webhooks secret must be base64, optionally starting with whsec_.");
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

/** Base64 of HMAC-SHA256 with a raw key, as Standard Webhooks signs. */
export async function hmacBase64(key: Uint8Array, message: string): Promise<string> {
  const cryptoKey = await crypto.subtle.importKey("raw", key as BufferSource, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, new TextEncoder().encode(message)));
  return btoa(String.fromCharCode(...sig));
}

/** The three Standard Webhooks headers for one message. */
export async function standardWebhookHeaders(secret: string, messageId: string, timestamp: number, body: string): Promise<Record<string, string>> {
  const signature = await hmacBase64(standardKeyBytes(secret), `${messageId}.${timestamp}.${body}`);
  return { "webhook-id": messageId, "webhook-timestamp": String(timestamp), "webhook-signature": `v1,${signature}` };
}

/** A fresh Standard Webhooks message id. */
export const newMessageId = () => `msg_${crypto.randomUUID().replace(/-/g, "")}`;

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
  /** Unix seconds for the Stripe and Standard Webhooks timestamp. */
  timestamp?: number;
  /** The idempotency key sent in a header, when the key comes from one. */
  deliveryId?: string;
}

export const SECRET_PLACEHOLDER = "<secret>";

/** The header that carries the idempotency key, or null when the key comes from the body. */
export function idempotencyHeader(signature: Pick<WebhookSignature, "scheme">, idem: Pick<WebhookIdempotency, "source" | "header">): string | null {
  if (idem.source !== "header") return null;
  return idem.header || (signature.scheme === "github" ? "X-GitHub-Delivery" : signature.scheme === "standard-webhooks" ? "webhook-id" : "Idempotency-Key");
}

/** Whether the sender's own signed headers already carry the idempotency key. */
const keyIsSigned = (scheme: WebhookSignature["scheme"], keyHeader: string | null) =>
  scheme === "standard-webhooks" && keyHeader?.toLowerCase() === "webhook-id";

export async function buildCurl(o: CurlOptions): Promise<string> {
  if (o.signature.scheme === "standard-webhooks") return buildStandardCurl(o);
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

/**
 * Standard Webhooks signs the message id, so the id doubles as the idempotency key.
 * Without the secret on screen the shell decodes the base64 key for openssl.
 */
async function buildStandardCurl(o: CurlOptions): Promise<string> {
  const id = o.deliveryId ?? "msg_sample0001";
  const lines = [`curl -sS -X POST ${shellQuote(o.url)}`, `  -H 'Content-Type: application/json'`];
  const keyHeader = idempotencyHeader(o.signature, o.idempotency);
  if (keyHeader && !keyIsSigned(o.signature.scheme, keyHeader)) lines.push(`  -H ${shellQuote(`${keyHeader}: ${id}`)}`);
  if (o.secret) {
    const headers = await standardWebhookHeaders(o.secret, id, o.timestamp ?? Math.floor(Date.now() / 1000), o.body);
    for (const [name, value] of Object.entries(headers)) lines.push(`  -H ${shellQuote(`${name}: ${value}`)}`);
    lines.push(`  --data-binary ${shellQuote(o.body)}`);
    return lines.join(" \\\n");
  }
  const prelude = [
    `SECRET=${shellQuote(SECRET_PLACEHOLDER)}`,
    `BODY=${shellQuote(o.body)}`,
    `MSG_ID=${shellQuote(id)}`,
    "TS=$(date +%s)",
    `KEY=$(printf '%s' "\${SECRET#whsec_}" | base64 -d | od -An -tx1 | tr -d ' \\n')`,
    `SIG=$(printf '%s' "$MSG_ID.$TS.$BODY" | openssl dgst -sha256 -mac HMAC -macopt "hexkey:$KEY" -binary | base64)`,
  ];
  lines.push(`  -H "webhook-id: $MSG_ID"`, `  -H "webhook-timestamp: $TS"`, `  -H "webhook-signature: v1,$SIG"`, `  --data-binary "$BODY"`);
  return [...prelude, lines.join(" \\\n")].join("\n");
}

/** Quotes a value as a Python string literal. */
const py = (s: string) => JSON.stringify(s);

/**
 * A dependency-free Python 3 script that signs and posts a sample body the way
 * the endpoint verifies it. It signs when it runs, so it never expires.
 */
export function buildPython(o: Omit<CurlOptions, "timestamp">): string {
  const scheme = o.signature.scheme;
  const secret = o.secret ?? SECRET_PLACEHOLDER;
  const keyHeader = idempotencyHeader(o.signature, o.idempotency);
  const out = [
    "import base64, hashlib, hmac, json, time, urllib.request, uuid",
    "",
    `url = ${py(o.url)}`,
    ...(scheme === "none" ? [] : [`secret = ${py(secret)}${o.secret ? "" : "  # the endpoint's signing secret"}`]),
    `body = json.dumps(${pyLiteral(o.body)}).encode()`,
    `headers = {"content-type": "application/json"}`,
  ];
  if (scheme === "standard-webhooks") {
    out.push(
      `msg_id = "msg_" + uuid.uuid4().hex`,
      "ts = str(int(time.time()))",
      `key = base64.b64decode(secret.removeprefix("whsec_"))`,
      `sig = base64.b64encode(hmac.new(key, f"{msg_id}.{ts}.".encode() + body, hashlib.sha256).digest()).decode()`,
      `headers.update({"webhook-id": msg_id, "webhook-timestamp": ts, "webhook-signature": f"v1,{sig}"})`,
    );
  } else if (scheme === "stripe") {
    out.push(
      "ts = str(int(time.time()))",
      `sig = hmac.new(secret.encode(), f"{ts}.".encode() + body, hashlib.sha256).hexdigest()`,
      `headers["Stripe-Signature"] = f"t={ts},v1={sig}"`,
    );
  } else if (scheme === "github") {
    out.push(`headers["X-Hub-Signature-256"] = "sha256=" + hmac.new(secret.encode(), body, hashlib.sha256).hexdigest()`);
  } else if (scheme === "hmac-sha256") {
    out.push(`headers[${py(o.signature.header || "X-Signature")}] = hmac.new(secret.encode(), body, hashlib.sha256).hexdigest()`);
  }
  if (keyHeader && !keyIsSigned(scheme, keyHeader)) out.push(`headers[${py(keyHeader)}] = ${py(o.deliveryId ?? "sample-0001")}`);
  out.push(
    "",
    `request = urllib.request.Request(url, data=body, headers=headers, method="POST")`,
    "with urllib.request.urlopen(request) as response:",
    "    print(response.status, response.read().decode())",
  );
  return out.join("\n");
}

/** A JSON body as a Python literal (JSON's true/false/null spelled the Python way). */
function pyLiteral(body: string): string {
  const toPy = (v: unknown): string => {
    if (v === null) return "None";
    if (v === true) return "True";
    if (v === false) return "False";
    if (Array.isArray(v)) return `[${v.map(toPy).join(", ")}]`;
    if (typeof v === "object") return `{${Object.entries(v as Record<string, unknown>).map(([k, x]) => `${py(k)}: ${toPy(x)}`).join(", ")}}`;
    return JSON.stringify(v);
  };
  try {
    return toPy(JSON.parse(body));
  } catch {
    return py(body);
  }
}

/** A small body that fits each scheme, so the example looks like the real sender. */
export function sampleBody(scheme: WebhookSignature["scheme"]): string {
  if (scheme === "github") return JSON.stringify({ action: "published", release: { tag_name: "v1.0.0", name: "First release" } });
  if (scheme === "stripe") return JSON.stringify({ id: "evt_sample_0001", type: "charge.dispute.created", data: { object: { amount: 4200 } } });
  if (scheme === "standard-webhooks") return JSON.stringify({ type: "sample.created", timestamp: "2026-01-01T00:00:00Z", data: { message: "Hello from Botyard" } });
  return JSON.stringify({ id: "sample-0001", event: "test", message: "Hello from curl" });
}

/** Headers that make `body` pass the endpoint's signature check, for the in-app "Send test delivery". */
export async function signatureHeaders(
  signature: Pick<WebhookSignature, "scheme" | "header">,
  secret: string | undefined,
  body: string,
  timestamp = Math.floor(Date.now() / 1000),
  /** Standard Webhooks only: the signed `webhook-id`, which is also the delivery's idempotency key. */
  messageId = newMessageId(),
): Promise<Record<string, string>> {
  const { scheme } = signature;
  if (scheme === "none") return {};
  if (!secret) throw new Error("The secret is needed to sign a test delivery.");
  if (scheme === "standard-webhooks") return standardWebhookHeaders(secret, messageId, timestamp, body);
  if (scheme === "stripe") return { "Stripe-Signature": `t=${timestamp},v1=${await hmacHex(secret, `${timestamp}.${body}`)}` };
  const hex = await hmacHex(secret, body);
  if (scheme === "github") return { "X-Hub-Signature-256": `sha256=${hex}` };
  return { [signature.header || "X-Signature"]: hex };
}
