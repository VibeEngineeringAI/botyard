import { MemoryDocumentStore } from "@botyard/core";
import { describe, expect, it, vi } from "vitest";
import { AuditEvent, createAuditLog } from "./audit.ts";
import { createLogger, runWithLogContext } from "./logger.ts";

const day = 86_400_000;
const start = Date.UTC(2026, 9, 30);
function fixture(retentionDays?: number) {
  let at = start;
  const now = () => at;
  const docs = new MemoryDocumentStore({ now });
  const lines: string[] = [];
  const logger = createLogger({ format: "json", now, write: (s) => lines.push(s), getActiveSecrets: () => ["live-secret"] });
  const audit = createAuditLog({ docs, logger, now, retentionDays });
  return { now, docs, audit, lines, setTime: (time: number) => { at = time; } };
}

describe("admin audit trail", () => {
  it("conditionally appends a UTC partition record with correlation and default TTL", async () => {
    const { audit, lines, docs } = fixture();
    const put = vi.spyOn(docs, "put");
    const traceId = "ab".repeat(16);
    const event = await runWithLogContext({ traceId, requestId: "req-1", userId: "alice", role: "admin", via: "cookie" }, () =>
      audit.record({ action: "user.delete", outcome: "ok", actor: { ip: "::1" }, target: { type: "user", id: "bob" } }));
    expect(event).toMatchObject({ at: start, traceId, requestId: "req-1", actor: { userId: "alice", role: "admin", via: "cookie", ip: "::1" } });
    expect(put).toHaveBeenCalledWith("audit#2026-10-30", "aud#" + event!.id, event, { condition: "absent", expiresAt: start + 90 * day });
    expect(JSON.parse(lines[0]!)).toMatchObject({ level: "info", scope: "audit", action: "user.delete", traceId });
  });

  it("clamps configured retention and honors expiry", async () => {
    const { audit, docs, setTime } = fixture(0);
    const event = await audit.record({ action: "logout", outcome: "ok" });
    setTime(start + day);
    expect(await docs.get("audit#2026-10-30", "aud#" + event!.id)).toBeNull();
    expect(await audit.query()).toEqual([]);
    const max = fixture(7000);
    const put = vi.spyOn(max.docs, "put");
    await max.audit.record({ action: "logout", outcome: "ok" });
    expect(put.mock.calls[0]?.[3]?.expiresAt).toBe(start + 3650 * day);
  });

  it("applies inclusive time, action and actor filters across days and pages in reverse order", async () => {
    const { audit, setTime } = fixture();
    const record = (action: string, userId: string) => audit.record({ action, outcome: "ok", actor: { userId } });
    const first = await record("login", "alice");
    setTime(start + day);
    const second = await record("login", "alice");
    setTime(start + day + 1);
    for (let i = 0; i < 203; i++) await record("login", "bob");
    setTime(start + 2 * day);
    await record("logout", "alice");
    expect(await audit.query({ action: "login", actorId: "alice", from: start, to: start + day })).toEqual([second, first]);
    expect(await audit.query({ action: "login", actorId: "alice", limit: 1 })).toEqual([second]);
    expect(await audit.query({ limit: 800 })).toHaveLength(200);
  });

  it("drops arbitrary text, secret keys, nested values and registered secrets before storage and logging", async () => {
    const { audit, lines, docs } = fixture();
    const event = await audit.record({
      action: "auth.attempt", outcome: "denied", requestId: "req-live-secret", actor: { userId: "live-secret" },
      detail: { method: "oidc", count: 1, forced: true, apiKey: "hidden", message: "private prose", reason: "opaque",
        authorization: 12345, flags: { unsafe: 1 } as unknown as string, "live-secret": true },
    });
    expect(event).toMatchObject({ detail: { method: "oidc", count: 1, forced: true }, actor: {} });
    expect(event?.requestId).toBeUndefined();
    expect(Object.keys(event!.detail!)).toHaveLength(3);
    expect(JSON.stringify(await docs.query("audit#2026-10-30")) + lines.join("")).not.toMatch(/hidden|private prose|opaque|12345|live-secret/);
    expect(AuditEvent.safeParse({ ...event, detail: { reason: "Bearer secret" } }).success).toBe(false);
  });

  it("logs storage failure without adapter text, with explicit opt-in to throwing", async () => {
    const { audit, docs, lines } = fixture();
    vi.spyOn(docs, "put").mockRejectedValue(new Error("secret adapter details"));
    const input = { action: "login", outcome: "failed" } as const;
    expect(await audit.record(input)).toBeUndefined();
    await expect(audit.record(input, { throwOnError: true })).rejects.toThrow("secret adapter details");
    expect(lines.join("")).not.toContain("adapter details");
    expect(JSON.parse(lines[0]!)).toMatchObject({ level: "error", scope: "audit" });
  });

  it("orders by event time after a clock rollback, even when the newest event is on the next page", async () => {
    const { audit, setTime } = fixture();
    setTime(start + 1000);
    const latest = await audit.record({ action: "latest", outcome: "ok" });
    setTime(start);
    for (let n = 0; n < 202; n++) await audit.record({ action: "older", outcome: "ok" });
    setTime(start + 1000);
    expect(await audit.query({ limit: 1 })).toEqual([latest]);
  });

  it("preserves the durable result when the log sink fails", async () => {
    const { docs, now } = fixture();
    const logger = createLogger({ write: () => { throw new Error("sink down"); } });
    const audit = createAuditLog({ docs, now, logger });
    expect(await audit.record({ action: "login", outcome: "ok" })).toMatchObject({ action: "login" });
    vi.spyOn(docs, "put").mockRejectedValue(new Error("store down"));
    expect(await audit.record({ action: "login", outcome: "ok" })).toBeUndefined();
    await expect(audit.record({ action: "login", outcome: "ok" }, { throwOnError: true })).rejects.toThrow("store down");
  });
});
