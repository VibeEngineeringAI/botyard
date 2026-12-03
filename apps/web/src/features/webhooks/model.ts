import type { ApprovalMode, ApprovalProfile, ApprovalTimeoutAction, PublicWebhookEndpoint, WebhookDelivery, WebhookInput, WebhookSignature } from "@botyard/core";
import { DEFAULT_APPROVAL_TTL_SECONDS, MAX_APPROVAL_TTL_SECONDS, MIN_APPROVAL_TTL_SECONDS } from "@botyard/core/rules";
import { ApiError } from "../../lib/api.ts";
import { onSignedOut } from "../../lib/session.ts";
import type { Tone } from "../../ui/index.ts";

export type Scheme = WebhookSignature["scheme"];
export type KeySource = "header" | "json-path" | "body-hash";

export const SCHEMES: { key: Scheme; label: string; help: string }[] = [
  {
    key: "standard-webhooks",
    label: "Standard Webhooks",
    help: "Recommended. Verifies webhook-signature (HMAC-SHA256 of “id.timestamp.body” with a whsec_ secret), rejects old timestamps, and deduplicates by webhook-id.",
  },
  { key: "github", label: "GitHub", help: "Verifies X-Hub-Signature-256 (HMAC-SHA256 of the raw body)." },
  { key: "stripe", label: "Stripe", help: "Verifies Stripe-Signature (HMAC-SHA256 of “timestamp.body”) and rejects old timestamps." },
  { key: "hmac-sha256", label: "Generic HMAC", help: "Verifies the hex HMAC-SHA256 of the raw body, sent in a header you name." },
  { key: "none", label: "None", help: "Accepts any request to the URL. Anyone who learns the URL can trigger it." },
];

export interface EndpointDraft {
  name: string;
  targetType: "routine" | "bot";
  routineId: string;
  botId: string;
  promptTemplate: string;
  scheme: Scheme;
  sigHeader: string;
  toleranceSeconds: number;
  keySource: KeySource;
  keyHeader: string;
  jsonPath: string;
  ttlSeconds: number;
  maxAttempts: number;
  enabled: boolean;
  postToChat: boolean;
  approvalMode: ApprovalMode;
  approvalProfile: ApprovalProfile;
  approvalTtlSeconds: number;
  approvalTimeoutAction: ApprovalTimeoutAction;
  /** Create only: a secret the sender gave you. Empty means "generate one". */
  secret: string;
}

/** `defaults`: a new endpoint opened for a bot (`/webhooks/new?botId=`) targets that bot. */
export function draftFrom(e?: PublicWebhookEndpoint, defaults: { botId?: string } = {}): EndpointDraft {
  const forBot = !e && !!defaults.botId;
  return {
    name: e?.name ?? "",
    targetType: e?.target.type ?? (forBot ? "bot" : "routine"),
    routineId: e?.target.type === "routine" ? e.target.routineId : "",
    botId: e?.target.type === "bot" ? e.target.botId : forBot ? defaults.botId! : "",
    promptTemplate: e?.target.type === "bot" ? e.target.promptTemplate : "A webhook arrived:\n\n{{payload}}",
    scheme: e?.signature.scheme ?? "standard-webhooks",
    sigHeader: e?.signature.header ?? "",
    toleranceSeconds: e?.signature.toleranceSeconds ?? 300,
    keySource: e?.idempotency.source ?? "header",
    keyHeader: e?.idempotency.header ?? "",
    jsonPath: e?.idempotency.jsonPath ?? "",
    ttlSeconds: e?.idempotency.ttlSeconds ?? 86_400,
    maxAttempts: e?.maxAttempts ?? 5,
    enabled: e?.enabled ?? true,
    postToChat: e?.postToChat ?? true,
    approvalMode: e?.approvalMode ?? "pause",
    approvalProfile: e?.approvalProfile ?? "bot_default",
    approvalTtlSeconds: e?.approvalTtlSeconds ?? DEFAULT_APPROVAL_TTL_SECONDS,
    approvalTimeoutAction: e?.approvalTimeoutAction ?? "fail",
    secret: "",
  };
}

const validApprovalTtl = (n: number) =>
  Number.isInteger(n) && n >= MIN_APPROVAL_TTL_SECONDS && n <= MAX_APPROVAL_TTL_SECONDS;

export function toInput(d: EndpointDraft, creating: boolean): WebhookInput {
  return {
    name: d.name.trim(),
    target:
      d.targetType === "routine"
        ? { type: "routine", routineId: d.routineId }
        : { type: "bot", botId: d.botId, promptTemplate: d.promptTemplate },
    signature: {
      scheme: d.scheme,
      ...(d.scheme === "hmac-sha256" && d.sigHeader.trim() ? { header: d.sigHeader.trim() } : {}),
      toleranceSeconds: d.toleranceSeconds,
    },
    idempotency: {
      source: d.keySource,
      ...(d.keySource === "header" && d.keyHeader.trim() ? { header: d.keyHeader.trim() } : {}),
      ...(d.keySource === "json-path" && d.jsonPath.trim() ? { jsonPath: d.jsonPath.trim() } : {}),
      ttlSeconds: d.ttlSeconds,
    },
    maxAttempts: d.maxAttempts,
    enabled: d.enabled,
    ...(d.targetType === "bot" && { postToChat: d.postToChat }),
    approvalMode: d.approvalMode,
    approvalProfile: d.approvalProfile,
    approvalTtlSeconds:
      (d.targetType === "bot" && d.approvalMode === "pause") || validApprovalTtl(d.approvalTtlSeconds)
        ? d.approvalTtlSeconds
        : DEFAULT_APPROVAL_TTL_SECONDS,
    approvalTimeoutAction: d.approvalTimeoutAction,
    ...(creating && d.secret ? { secret: d.secret } : {}),
  };
}

const HEADER = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;

export function validateEndpoint(d: EndpointDraft, creating: boolean): Partial<Record<keyof EndpointDraft, string>> {
  const e: Partial<Record<keyof EndpointDraft, string>> = {};
  if (!d.name.trim()) e.name = "Give the endpoint a name.";
  else if (d.name.trim().length > 80) e.name = "Keep the name to 80 characters.";
  if (d.targetType === "routine" && !d.routineId) e.routineId = "Pick the routine to run.";
  if (d.targetType === "bot") {
    if (!d.botId) e.botId = "Pick the bot to message.";
    if (!d.promptTemplate.trim()) e.promptTemplate = "Write what the bot is told when a delivery arrives.";
  }
  if (d.scheme === "hmac-sha256" && d.sigHeader.trim() && !HEADER.test(d.sigHeader.trim())) e.sigHeader = "Use letters, digits and dashes only.";
  if ((d.scheme === "stripe" || d.scheme === "standard-webhooks") && (!Number.isInteger(d.toleranceSeconds) || d.toleranceSeconds < 0)) {
    e.toleranceSeconds = "Enter a whole number of seconds.";
  }
  if (d.keySource === "header" && d.keyHeader.trim() && !HEADER.test(d.keyHeader.trim())) e.keyHeader = "Use letters, digits and dashes only.";
  if (!Number.isInteger(d.ttlSeconds) || d.ttlSeconds < 60 || d.ttlSeconds > 30 * 86_400) e.ttlSeconds = "Enter a time from 1 minute to 30 days.";
  if (!Number.isInteger(d.maxAttempts) || d.maxAttempts < 1 || d.maxAttempts > 10) e.maxAttempts = "Enter a whole number from 1 to 10.";
  if (d.targetType === "bot" && d.approvalMode === "pause" && !validApprovalTtl(d.approvalTtlSeconds)) {
    e.approvalTtlSeconds = "Enter a time from 5 minutes to 7 days.";
  }
  if (creating && d.secret && d.secret.length < 8) e.secret = "A secret needs at least 8 characters.";
  else if (creating && d.secret && d.scheme === "standard-webhooks" && !isStandardSecret(d.secret)) {
    e.secret = "A Standard Webhooks secret is base64, usually starting with whsec_.";
  }
  return e;
}

/** Whether a pasted secret decodes as a Standard Webhooks key (base64, optional `whsec_`). */
export function isStandardSecret(secret: string): boolean {
  const encoded = secret.startsWith("whsec_") ? secret.slice(6) : secret;
  return encoded.length > 0 && encoded.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(encoded);
}

export function schemeLabel(s: Scheme): string {
  return SCHEMES.find((x) => x.key === s)?.label ?? s;
}

export function deliveryStatusView(d: Pick<WebhookDelivery, "status" | "attempts" | "maxAttempts">): { label: string; tone: Tone; hollow: boolean } {
  switch (d.status) {
    case "received":
      return { label: "Received", tone: "idle", hollow: true };
    case "processing":
      return { label: "Processing", tone: "busy", hollow: false };
    case "awaiting_approval":
      return { label: "Needs approval", tone: "accent", hollow: false };
    case "processed":
      return { label: "Processed", tone: "ready", hollow: false };
    case "retrying":
      return { label: `Retrying ${d.attempts}/${d.maxAttempts}`, tone: "busy", hollow: false };
    case "failed":
      return { label: "Failed", tone: "danger", hollow: false };
  }
}

/** Pretty-prints JSON bodies; anything else is shown as sent. */
export function prettyBody(preview: string, contentType?: string): string {
  if (contentType && !/json/i.test(contentType) && !/^\s*[[{]/.test(preview)) return preview;
  try {
    return JSON.stringify(JSON.parse(preview), null, 2);
  } catch {
    return preview;
  }
}

/** The server keeps the first 2000 UTF-16 characters of the decoded body (apps/server/src/modules/webhooks/ingest.ts). */
export const BODY_PREVIEW_CHARS = 2000;

export type BodyPreviewView =
  | { kind: "withheld" }
  | { kind: "empty" }
  /** `cut`: "maybe" when bytes that were not UTF-8 make the preview's size unknowable. */
  | { kind: "shown"; text: string; cut: "no" | "yes" | "maybe" };

/**
 * How to show a delivery's stored body. Someone else's delivery reaches an
 * admin with `bodyPreview: ""` but its real `bodyBytes`, and the creator never
 * gets "" for a non-empty body, so "" (or no preview) with bytes means withheld.
 *
 * The preview is cut in UTF-16 characters and `bodyBytes` counts raw bytes. A
 * preview shorter than the cut is the whole body. One at the cut is whole only
 * if it came from exactly `bodyBytes` bytes, but each U+FFFD stands for 1 to 3
 * raw bytes the server could not decode, so with those the answer can be
 * unknowable.
 */
export function bodyPreviewView(request: Pick<WebhookDelivery["request"], "bodyPreview" | "bodyBytes">): BodyPreviewView {
  const { bodyPreview: text, bodyBytes } = request;
  if (bodyBytes === 0) return { kind: "empty" };
  // Older servers left the field out instead of blanking it.
  if (typeof text !== "string" || text === "") return { kind: "withheld" };
  if (text.length < BODY_PREVIEW_CHARS) return { kind: "shown", text, cut: "no" };
  // Decoding never yields a lone high surrogate, so one at the end is half of a character the cut split.
  const last = text.charCodeAt(text.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) return { kind: "shown", text, cut: "yes" };
  const most = new TextEncoder().encode(text).length;
  const replaced = text.split("\uFFFD").length - 1;
  const least = most - 2 * replaced;
  // The preview is a prefix, so its raw size lies between `least` and `bodyBytes`.
  return { kind: "shown", text, cut: bodyBytes > most ? "yes" : bodyBytes === least ? "no" : "maybe" };
}

/**
 * Secrets returned by create, handed from the "new" page to the detail page once and then forgotten.
 * An endpoint has a secret to hand over or is marked as having none to show, never both.
 */
const fresh = new Map<string, string>();
export function stashSecret(endpointId: string, secret: string): void {
  fresh.set(endpointId, secret);
  notShown.delete(endpointId);
}
/** Read during render (React may call an initializer twice), then `forgetSecret` from an effect. */
export function peekSecret(endpointId: string): string | undefined {
  return fresh.get(endpointId);
}
export function forgetSecret(endpointId: string): void {
  fresh.delete(endpointId);
  notShown.delete(endpointId);
}
/**
 * New endpoints whose create was answered as a retry of an attempt whose
 * answer was lost, so their secret cannot be shown. Handed over like `fresh`.
 */
const notShown = new Set<string>();
export function stashSecretNotShown(endpointId: string): void {
  // A secret another answer already handed over is still the endpoint's: keep it rather than ask for a rotation.
  if (!fresh.has(endpointId)) notShown.add(endpointId);
}
export function peekSecretNotShown(endpointId: string): boolean {
  return notShown.has(endpointId);
}

/**
 * Whether a failed "rotate secret" request may still have changed the secret.
 * A 4xx answer comes from the server before it writes anything, so the old
 * secret still holds. A lost connection, a gateway timeout, a 5xx or an
 * unreadable success leave the outcome unknown: the server may have stored a
 * new secret whose only copy was in the response.
 */
export function rotateOutcome(err: unknown): "not-rotated" | "unknown" {
  // 408: the request may still be processed. 409: another write (perhaps another rotation) changed the endpoint meanwhile.
  if (err instanceof ApiError && err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 409) return "not-rotated";
  return "unknown";
}

/** True when a signed test was refused for its signature, so the secret it was signed with is not the endpoint's current one. */
export function isSignatureRejected(err: unknown): boolean {
  return err instanceof ApiError && err.status === 401;
}

// A secret still waiting to be shown belongs to whoever created the endpoint.
onSignedOut(() => {
  fresh.clear();
  notShown.clear();
});
