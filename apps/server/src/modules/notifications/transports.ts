/**
 * Outbound notification transports:
 * - Webhook (`generic`, `slack`, `discord`, `ntfy`) via DNS-pinned HTTPS (`toolServerFetch`)
 * - Web Push (RFC 8291/8292) via DNS-pinned HTTPS (`toolServerFetch`)
 * - Email (SMTP via operator `BOTYARD_SMTP_*` env vars, strictly to `User.email` only)
 *
 * Security invariants:
 * - Every outbound HTTP destination is validated by `ToolServerGuard` (public HTTPS only,
 *   private/loopback/link-local/self IPs refused, redirects refused) unless explicitly opened
 *   by an operator via `BOTYARD_NOTIFY_ALLOW`.
 * - Response bodies are capped and discarded safely.
 * - Notifications carry ONLY an authenticated deep link (`/chats/<id>`) and minimal safe copy:
 *   NEVER one-click approve tokens, raw tool arguments, or webhook bodies.
 */
import { createHmac } from "node:crypto";
import { connect as netConnect, type Socket } from "node:net";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import { outageSentence, type ModelOutageNotification, type NotificationChannel, type NotificationWebhookFormat, type PendingActionNotification } from "@botyard/core";
import type { AppContext } from "../../context.ts";
import { secretAad } from "../../lib/secret-rotation.ts";
import { ToolServerGuard, ToolServerRefused, toolServerFetch } from "../marketplace/toolservers.ts";
import { encryptWebPushPayload, getOrCreateVapidKeys, vapidAuthHeader } from "./vapid.ts";

const OUTBOUND_TIMEOUT_MS = 10_000;
const SMTP_OVERALL_DEADLINE_MS = 30_000;
const MAX_RESPONSE_BYTES = 8 * 1024;

export type NotificationEvent = PendingActionNotification | ModelOutageNotification;

export interface NotificationMessage {
  title: string;
  body: string;
  url: string;
  event: NotificationEvent;
}

export interface SendDeps {
  fetch?: typeof fetch;
  guard?: ToolServerGuard;
  smtpSend?: (to: string, subject: string, text: string) => Promise<void>;
}

/** The push service says the subscription no longer exists (HTTP 404 or 410): it will never deliver again. */
export class PushSubscriptionGoneError extends Error {}

/** A failed delivery that may succeed if tried again: the request did not complete, or the answer was HTTP 429 or 5xx. */
export class TransientDeliveryError extends Error {}

/** Validates an outbound notification URL (webhook or Web Push endpoint) against SSRF rules. */
export async function notificationUrlProblem(
  ctx: AppContext,
  url: string,
  guard?: ToolServerGuard,
): Promise<string | null> {
  let parsed: URL;
  try {
    parsed = new URL(url);
    if (parsed.username || parsed.password) {
      return "Notification URLs must not include embedded credentials; use the secret field instead.";
    }
    if (parsed.port !== "" && parsed.port !== "443" && !ctx.config.env.BOTYARD_NOTIFY_ALLOW) {
      return "Notification URLs must use standard HTTPS port 443 unless explicitly allowed by BOTYARD_NOTIFY_ALLOW.";
    }
    try {
      const selfOrigin = new URL(ctx.config.publicUrl).origin;
      if (parsed.origin === selfOrigin) {
        return "Notification URLs cannot point back to this Botyard server.";
      }
    } catch {
      // Ignore malformed publicUrl
    }
  } catch {
    return "Enter a valid HTTPS notification URL.";
  }
  const g = guard ?? new ToolServerGuard({ allow: ctx.config.env.BOTYARD_NOTIFY_ALLOW, now: ctx.now, cacheMs: 30_000 });
  const problem = await g.problem({ source: "notify", mcp: { transport: "http", url, headers: {} } });
  if (!problem) return null;
  return problem.replaceAll("tool server's", "notification destination's").replaceAll("tool servers from a registry or added in chat", "notification destinations").replaceAll("BOTYARD_MCP_ALLOW", "BOTYARD_NOTIFY_ALLOW");
}

function safeCopy(text: string, maxLen: number): string {
  return text.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim().slice(0, maxLen);
}

/** Builds a safe, non-sensitive notification message with an authenticated deep link only. */
export function buildNotificationMessage(ctx: AppContext, event: NotificationEvent): NotificationMessage {
  if (event.kind === "model_outage") {
    const url = `${ctx.config.publicUrl}/models/providers`;
    const named = event.providers.map(({ name, reason }) => ({ name: safeCopy(name, 60), reason }));
    return { title: "Botyard: messages are going unanswered", body: `${safeCopy(outageSentence(named), 400)} Check the providers in Botyard: ${url}`, url, event };
  }
  const url = `${ctx.config.publicUrl}/chats/${encodeURIComponent(event.conversationId)}`;
  const botName = safeCopy(event.botName || "Bot", 40);
  const origin = event.source
    ? event.source.kind === "webhook"
      ? `Webhook "${safeCopy(event.source.name, 60)}"`
      : `Routine "${safeCopy(event.source.name, 60)}"`
    : "Background run";
  const title =
    event.kind === "human_takeover"
      ? `Botyard: ${botName} needs your help`
      : `Botyard: ${botName} needs approval`;
  const expiryNote = event.expiresAt
    ? ` Expires ${new Date(event.expiresAt).toISOString().replace("T", " ").slice(0, 16)} UTC.`
    : "";
  const body = `${origin}: ${botName} ${safeCopy(event.actionLabel, 120)}.${expiryNote} Review in Botyard: ${url}`;
  return { title, body, url, event };
}

async function readBoundedResponse(res: Response): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      const remaining = MAX_RESPONSE_BYTES - total;
      if (remaining <= 0) {
        await reader.cancel();
        break;
      }
      chunks.push(value.byteLength > remaining ? value.subarray(0, remaining) : value);
      total += Math.min(value.byteLength, remaining);
    }
  } finally {
    reader.releaseLock();
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/**
 * POSTs to a notification destination and discards the answer's body. Throws
 * TransientDeliveryError for a failure worth another attempt; the caller judges every other status.
 * Once the destination has answered, the status alone decides: a body that then fails to arrive
 * must not turn an accepted alert into one that is sent again.
 */
async function post(
  fetcher: typeof fetch,
  url: string,
  headers: Record<string, string>,
  body: BodyInit,
  destination: string,
): Promise<Response> {
  let res: Response;
  try {
    res = await fetcher(url, {
      method: "POST",
      headers,
      body,
      redirect: "error",
      signal: AbortSignal.timeout(OUTBOUND_TIMEOUT_MS),
    });
  } catch (error) {
    // The guard refusing a destination is a decision, not an outage.
    if (error instanceof ToolServerRefused) throw error;
    throw new TransientDeliveryError(error instanceof Error ? error.message : String(error), { cause: error });
  }
  // The body is not used; reading it only frees the connection, so a failure here changes nothing.
  await readBoundedResponse(res).catch(() => undefined);
  if (res.status === 429 || res.status >= 500) {
    throw new TransientDeliveryError(`The ${destination} answered with HTTP ${res.status}.`);
  }
  return res;
}

function formatWebhookPayload(
  format: NotificationWebhookFormat,
  msg: NotificationMessage,
): { contentType: string; body: string; extraHeaders?: Record<string, string> } {
  if (format === "slack") {
    return {
      contentType: "application/json",
      body: JSON.stringify({ text: `*${msg.title}*\n${msg.body}` }),
    };
  }
  if (format === "discord") {
    return {
      contentType: "application/json",
      body: JSON.stringify({ content: `**${msg.title}**\n${msg.body}` }),
    };
  }
  if (format === "ntfy") {
    // Encode non-ASCII characters per RFC 2047 so Node's fetch Headers never throws TypeError on emoji/accents.
    const titleHeader = /[^\x20-\x7e]/.test(msg.title)
      ? `=?UTF-8?B?${Buffer.from(msg.title, "utf8").toString("base64")}?=`
      : msg.title;
    return {
      contentType: "text/plain; charset=utf-8",
      body: msg.body,
      extraHeaders: {
        Title: titleHeader,
        Click: msg.url,
      },
    };
  }
  if (msg.event.kind === "model_outage") {
    return {
      contentType: "application/json",
      body: JSON.stringify({ event: "model_outage", providers: msg.event.providers, url: msg.url }),
    };
  }
  return {
    contentType: "application/json",
    body: JSON.stringify({
      event: "pending_action",
      kind: msg.event.kind,
      botName: msg.event.botName,
      actionLabel: msg.event.actionLabel,
      source: msg.event.source
        ? { kind: msg.event.source.kind, name: msg.event.source.name }
        : undefined,
      expiresAt: msg.event.expiresAt,
      url: msg.url,
    }),
  };
}

/** Sends a notification to a webhook channel (generic/Slack/Discord/ntfy) over DNS-pinned HTTPS. */
export async function sendWebhookChannel(
  ctx: AppContext,
  channel: NotificationChannel,
  msg: NotificationMessage,
  deps: SendDeps = {},
): Promise<void> {
  if (!channel.urlEnc) throw new Error("This notification channel has no destination URL configured.");
  const url = ctx.secrets.decrypt(channel.urlEnc, { aad: secretAad.notificationUrl(channel.userId, channel.id), allowUnbound: true });
  if (!deps.fetch) {
    const problem = await notificationUrlProblem(ctx, url, deps.guard);
    if (problem) throw new Error(problem);
  }
  const fetcher = deps.fetch ?? toolServerFetch({ allow: ctx.config.env.BOTYARD_NOTIFY_ALLOW, ...(deps.guard ? { guard: deps.guard } : {}) });
  const format = channel.webhookFormat ?? "generic";
  const formatted = formatWebhookPayload(format, msg);
  const headers: Record<string, string> = {
    "Content-Type": formatted.contentType,
    "User-Agent": "Botyard-Notifications/1.0",
    ...formatted.extraHeaders,
  };
  if (channel.secretEnc) {
    const secret = ctx.secrets.decrypt(channel.secretEnc, { aad: secretAad.notificationSecret(channel.userId, channel.id), allowUnbound: true });
    if (format === "ntfy") {
      headers.Authorization = `Bearer ${secret}`;
    } else if (format === "generic") {
      headers["X-Botyard-Signature-256"] = `sha256=${createHmac("sha256", secret).update(formatted.body).digest("hex")}`;
    }
  }
  const res = await post(fetcher, url, headers, formatted.body, "notification endpoint");
  if (!res.ok) throw new Error(`The notification endpoint answered with HTTP ${res.status}.`);
}

/**
 * Sends an RFC 8291/8292 encrypted Web Push notification over DNS-pinned HTTPS.
 * Throws PushSubscriptionGoneError when the push service no longer knows the subscription.
 */
export async function sendWebPushChannel(
  ctx: AppContext,
  channel: NotificationChannel,
  msg: NotificationMessage,
  deps: SendDeps = {},
): Promise<void> {
  if (!channel.pushSubscriptionEnc) throw new Error("This push channel has no subscription configured.");
  const sub = JSON.parse(
    ctx.secrets.decrypt(channel.pushSubscriptionEnc, { aad: secretAad.notificationPush(channel.userId, channel.id), allowUnbound: true }),
  ) as {
    endpoint: string;
    keys: { p256dh: string; auth: string };
  };
  if (!deps.fetch) {
    const problem = await notificationUrlProblem(ctx, sub.endpoint, deps.guard);
    if (problem) throw new Error(problem);
  }
  const vapid = await getOrCreateVapidKeys(ctx);
  const subject = ctx.config.env.BOTYARD_VAPID_SUBJECT?.trim() || ctx.config.publicUrl;
  const payload = JSON.stringify({
    title: msg.title,
    body: msg.body,
    url: msg.url,
    kind: msg.event.kind,
  });
  const encrypted = encryptWebPushPayload(payload, sub.keys);
  const auth = vapidAuthHeader(sub.endpoint, subject, vapid, ctx.now());
  const fetcher = deps.fetch ?? toolServerFetch({ allow: ctx.config.env.BOTYARD_NOTIFY_ALLOW, ...(deps.guard ? { guard: deps.guard } : {}) });
  const res = await post(
    fetcher,
    sub.endpoint,
    {
      Authorization: auth,
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
      // An approval expires; an outage is still worth hearing about when the phone comes back.
      TTL: msg.event.kind === "model_outage" ? "86400" : "3600",
      // Without this a dozing phone may hold the message (RFC 8030 section 5.3).
      Urgency: "high",
    },
    new Uint8Array(encrypted),
    "push service",
  );
  if (res.status === 404 || res.status === 410) {
    throw new PushSubscriptionGoneError(`The push service answered with HTTP ${res.status}: the subscription is gone.`);
  }
  if (!res.ok) throw new Error(`The push service answered with HTTP ${res.status}.`);
}

/** Minimal SMTP sender over Node built-in `net`/`tls` (no external dependency). */
export async function sendSmtpEmail(
  env: Record<string, string | undefined>,
  to: string,
  subject: string,
  text: string,
): Promise<void> {
  const host = env.BOTYARD_SMTP_HOST?.trim();
  if (!host) throw new Error("Email notifications are not configured on this server (BOTYARD_SMTP_HOST).");
  const port = Number(env.BOTYARD_SMTP_PORT ?? 587);
  const from = env.BOTYARD_SMTP_FROM?.trim() || `botyard@${host}`;
  const user = env.BOTYARD_SMTP_USER?.trim();
  const pass = env.BOTYARD_SMTP_PASS;
  const implicitTls = env.BOTYARD_SMTP_SECURE === "1" || port === 465;

  const sanitizeHeader = (s: string) => s.replace(/[\r\n]+/g, " ").trim();
  const safeTo = sanitizeHeader(to);
  const safeFrom = sanitizeHeader(from);
  const safeSubject = sanitizeHeader(subject);
  const dotStuffed = text.replace(/\r?\n/g, "\r\n").replace(/^\./gm, "..");

  let socket: Socket | TLSSocket = implicitTls
    ? tlsConnect({ host, port, servername: host, timeout: OUTBOUND_TIMEOUT_MS })
    : netConnect({ host, port, timeout: OUTBOUND_TIMEOUT_MS });

  const readReply = (): Promise<{ code: number; text: string }> =>
    new Promise((resolve, reject) => {
      let buf = "";
      const onData = (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        const lines = buf.split("\r\n");
        if (lines.length < 2) return;
        for (let i = 0; i < lines.length - 1; i++) {
          const line = lines[i]!;
          if (/^\d{3} /.test(line)) {
            cleanup();
            resolve({ code: Number(line.slice(0, 3)), text: buf.trim() });
            return;
          }
        }
      };
      const onErr = (err: Error) => { cleanup(); reject(err); };
      const onClose = () => { cleanup(); reject(new Error("SMTP connection closed unexpectedly.")); };
      const onTimeout = () => { cleanup(); reject(new Error("SMTP connection timed out.")); };
      const cleanup = () => {
        socket.off("data", onData);
        socket.off("error", onErr);
        socket.off("close", onClose);
        socket.off("end", onClose);
        socket.off("timeout", onTimeout);
      };
      socket.on("data", onData);
      socket.once("error", onErr);
      socket.once("close", onClose);
      socket.once("end", onClose);
      socket.once("timeout", onTimeout);
    });

  const cmd = async (line: string, expected: number[]) => {
    socket.write(`${line}\r\n`);
    const reply = await readReply();
    if (!expected.includes(reply.code)) throw new Error(`SMTP rejected command with ${reply.code}.`);
    return reply;
  };

  let tlsActive = implicitTls;
  const allowInsecure = env.BOTYARD_SMTP_ALLOW_INSECURE === "1" || env.BOTYARD_SMTP_ALLOW_INSECURE_AUTH === "1";
  const deadline = setTimeout(() => {
    socket.destroy(new Error("SMTP overall deadline exceeded."));
  }, SMTP_OVERALL_DEADLINE_MS);
  deadline.unref();

  try {
    const greeting = await readReply();
    if (greeting.code !== 220) throw new Error(`SMTP greeting failed (${greeting.code}).`);
    const ehlo = await cmd("EHLO botyard.local", [250]);
    if (!implicitTls && /STARTTLS/i.test(ehlo.text)) {
      await cmd("STARTTLS", [220]);
      socket = tlsConnect({ socket, servername: host, timeout: OUTBOUND_TIMEOUT_MS });
      tlsActive = true;
      await cmd("EHLO botyard.local", [250]);
    }
    if (!tlsActive && !allowInsecure) {
      throw new Error("SMTP server did not negotiate TLS; refusing to send mail in cleartext.");
    }
    if (user && pass !== undefined) {
      const token = Buffer.from(`\0${user}\0${pass}`, "utf8").toString("base64");
      await cmd(`AUTH PLAIN ${token}`, [235]);
    }
    await cmd(`MAIL FROM:<${safeFrom}>`, [250]);
    await cmd(`RCPT TO:<${safeTo}>`, [250, 251]);
    await cmd("DATA", [354]);
    await cmd(
      `From: ${safeFrom}\r\nTo: ${safeTo}\r\nSubject: ${safeSubject}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${dotStuffed}\r\n.`,
      [250],
    );
    await cmd("QUIT", [221]).catch(() => undefined);
  } finally {
    clearTimeout(deadline);
    socket.destroy();
  }
}
