import { isIP } from "node:net";
import { idTime, newId, type DocumentStore } from "@botyard/core";
import { z } from "zod";
import { currentLogContext, isSensitiveLogKey, type Logger } from "./logger.ts";

const dayMs = 86_400_000;
const identifier = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,127}$/);
const actor = z.strictObject({
  userId: identifier.optional(), role: identifier.optional(), via: identifier.optional(),
  ip: z.string().refine((value) => isIP(value) !== 0).optional(),
});
const detailKey = /^[a-zA-Z][a-zA-Z0-9_]{0,47}$/;
function allowedKey(key: string) {
  return detailKey.test(key) && !isSensitiveLogKey(key) &&
    !/(?:passw|secret|token|credential|api_?key|private_?key|cookie|authorization|message|prompt|body|content|text|headers|payload|email|stack)/i.test(key);
}
// String metadata is restricted to known enumerations. A short opaque credential is
// indistinguishable from a short identifier if arbitrary strings are accepted.
const enumValues: Record<string, readonly string[]> = {
  method: ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS", "password", "oidc", "cookie", "bearer", "service"],
  role: ["admin", "member"], previousRole: ["admin", "member"], newRole: ["admin", "member"],
  via: ["service", "test", "cookie", "bearer"], format: ["v1", "v2"],
  reason: ["unauthorized", "forbidden", "forbidden_origin", "csrf_failed", "invalid_credentials", "disabled", "expired", "revoked"],
};
const primitive = z.union([z.string(), z.number(), z.boolean()]);
function safeDetail(key: string, value: unknown) {
  return allowedKey(key) && (typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value)) ||
    (typeof value === "string" && Object.hasOwn(enumValues, key) && enumValues[key]!.includes(value)));
}
export const AuditEvent = z.strictObject({
  id: identifier, at: z.number().int().nonnegative(), action: identifier,
  outcome: z.enum(["ok", "denied", "failed"]), actor,
  target: z.strictObject({ type: identifier, id: identifier.optional() }).optional(),
  requestId: z.string().regex(/^[a-zA-Z0-9._:-]{1,128}$/).optional(), traceId: z.string().regex(/^[a-f0-9]{32}$/).optional(),
  detail: z.record(z.string(), primitive).refine((d) =>
    Object.keys(d).length <= 32 && Object.entries(d).every(([k, v]) => safeDetail(k, v))).optional(),
});
export type AuditEvent = z.infer<typeof AuditEvent>;
export type AuditInput = Omit<AuditEvent, "id" | "at" | "actor"> & { actor?: AuditEvent["actor"] };

export interface AuditQuery {
  /** Inclusive epoch milliseconds. */
  from?: number;
  to?: number;
  action?: string;
  actorId?: string;
  limit?: number;
}

export function createAuditLog(options: {
  docs: DocumentStore; now?: () => number; retentionDays?: number; logger: Logger;
}) {
  const { docs, logger } = options;
  const now = options.now ?? Date.now;
  const days = Number(options.retentionDays ?? (process.env.BOTYARD_AUDIT_RETENTION_DAYS || 90));
  const retention = (Number.isFinite(days) ? Math.min(3650, Math.max(1, Math.trunc(days))) : 90) * dayMs;
  const partition = (at: number) => "audit#" + new Date(at).toISOString().slice(0, 10);

  async function record(input: AuditInput, { throwOnError = false } = {}): Promise<AuditEvent | undefined> {
    let data: AuditEvent | undefined;
    try {
      const ctx = currentLogContext();
      const at = now();
      const id = newId("aud", at);
      const detail: NonNullable<AuditEvent["detail"]> = Object.create(null);
      let count = 0;
      for (const key in input.detail) {
        if (!Object.hasOwn(input.detail, key) || !safeDetail(key, input.detail[key])) continue;
        detail[key] = input.detail[key]!;
        if (++count >= 32) break;
      }
      const candidate = {
        id, at, action: input.action, outcome: input.outcome,
        actor: { userId: ctx?.userId, role: ctx?.role, via: ctx?.via, ...input.actor },
        target: input.target, requestId: input.requestId ?? ctx?.requestId, traceId: input.traceId ?? ctx?.traceId,
        detail: count ? detail : undefined,
      };
      // Apply the logger's dynamic secret set before validation and persistence.
      // Discard any field changed by redaction, including a secret embedded in an identifier.
      const clean = logger.redact(candidate) as typeof candidate;
      for (const key of ["userId", "role", "via", "ip"] as const) {
        if (clean.actor[key] !== candidate.actor[key]) delete clean.actor[key];
      }
      if (clean.requestId !== candidate.requestId) delete clean.requestId;
      if (clean.traceId !== candidate.traceId) delete clean.traceId;
      if (clean.target && candidate.target?.id !== clean.target.id) delete clean.target.id;
      for (const key of Object.keys(clean.detail ?? {})) {
        if (!Object.hasOwn(detail, key) || clean.detail![key] !== detail[key]) delete clean.detail![key];
      }
      const event = AuditEvent.parse(clean);
      await docs.put(partition(at), "aud#" + id, event, { condition: "absent", expiresAt: at + retention });
      data = event;
    } catch (error) {
      try {
        // Adapter errors may include document contents or connection details.
        logger.error("audit", "Could not record the audit event.");
      } catch {
        // A broken log sink must not replace the storage failure.
      }
      if (throwOnError) throw error;
      return;
    }
    // The append succeeded even if the log sink subsequently fails.
    try {
      logger.info("audit", "Audit event recorded.", data);
    } catch {
      // Returning success prevents an already durable append from being retried.
    }
    return data;
  }

  async function query(options: AuditQuery = {}): Promise<AuditEvent[]> {
    const current = now();
    const from = Math.max(0, current - retention, options.from ?? 0);
    const to = Math.min(current, options.to ?? current);
    const limit = Math.min(200, Math.max(1, Math.trunc(options.limit ?? 50)));
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || !Number.isFinite(limit)) throw new Error("Invalid audit query range or limit.");
    const events: AuditEvent[] = [];
    for (let day = Math.floor(to / dayMs); day >= Math.floor(from / dayMs) && from <= to; day--) {
      let cursor: string | undefined;
      do {
        const page = await docs.query<AuditEvent>(partition(day * dayMs), { prefix: "aud#", reverse: true, limit: 200, cursor });
        for (const { data } of page.items) {
          if (data.at < from || data.at > to || (options.action && data.action !== options.action) ||
            (options.actorId && data.actor.userId !== options.actorId)) continue;
          events.push(data);
        }
        // newId is monotonic even when the clock steps backwards. Its encoded time
        // is an upper bound on the actual event time of every subsequent row.
        events.sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
        events.length = Math.min(limit, events.length);
        const last = page.items.at(-1);
        if (events.length === limit && last && idTime(last.data.id) <= events[limit - 1]!.at) return events;
        cursor = page.cursor;
      } while (cursor);
      if (events.length === limit) return events;
    }
    return events;
  }
  return { record, query };
}
export type AuditLog = ReturnType<typeof createAuditLog>;
