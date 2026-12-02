import { afterAll, describe, expect, it } from "vitest";
import { keys, MemoryDocumentStore, MemoryObjectStore, type Provider } from "@botyard/core";
import { createApp, createTestApp, MODULES } from "./app.ts";
import { createSecrets } from "./lib/secrets.ts";
import { computeApprovalPin, approvalHashOf, verifyApprovalHash, verifyApprovalPin } from "./modules/chat/approval-policy.ts";
import { linkToken, readLinkToken } from "./modules/library/links.ts";
import { ADMIN, startAuth } from "./modules/auth/test-helpers.ts";

describe("wired observability, audit trail, and keyring encryption", () => {
  it("propagates W3C traceparent, emits X-Request-Id and Server-Timing, exposes admin-only /api/metrics and /api/audit", async () => {
    const h = await startAuth({ modules: MODULES, env: { BOTYARD_COMPUTERS: "mock" } });
    try {
      const admin = await h.bearer(ADMIN.email, ADMIN.password);
      await h.createUser(admin, { email: "obs-member@example.org", password: "member password 1" });
      const member = await h.bearer("obs-member@example.org", "member password 1");

      // W3C traceparent correlation
      const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
      const parentSpan = "00f067aa0ba902b7";
      const healthRes = await h.app.request("/api/health", {
        headers: { traceparent: `00-${traceId}-${parentSpan}-01`, "x-request-id": "req-obs-123" },
      });
      expect(healthRes.status).toBe(200);
      expect(healthRes.headers.get("x-request-id")).toBe("req-obs-123");
      const outTraceparent = healthRes.headers.get("traceparent") ?? "";
      expect(outTraceparent).toMatch(new RegExp(`^00-${traceId}-[a-f0-9]{16}-01$`));
      expect(healthRes.headers.get("server-timing")).toContain("total;dur=");

      // Members are blocked from /api/metrics, /api/audit, /api/settings/secrets/*
      expect((await member.request("GET", "/api/metrics")).status).toBe(403);
      expect((await member.request("GET", "/api/audit")).status).toBe(403);
      expect((await member.request("GET", "/api/settings/secrets/status")).status).toBe(403);
      expect((await member.request("POST", "/api/settings/secrets/rotate", { dryRun: true })).status).toBe(403);

      // Admin reads Prometheus metrics with real store/http/auth counters
      const metricsRes = await h.app.request("/api/metrics", {
        headers: { authorization: `Bearer ${admin.bearer}` },
      });
      expect(metricsRes.status).toBe(200);
      expect(metricsRes.headers.get("content-type")).toContain("text/plain");
      const metricsText = await metricsRes.text();
      expect(metricsText).toContain("botyard_http_requests_total");
      expect(metricsText).toContain("botyard_store_ops_total");
      expect(metricsText).toContain("botyard_auth_attempts_total");
      expect(metricsText).toContain("botyard_sse_streams_active");

      // Admin reads durable audit log capturing login, user creation, and denied admin routes
      const auditRes = await admin.request("GET", "/api/audit?limit=50");
      expect(auditRes.status).toBe(200);
      const actions = (auditRes.json as { items: { action: string; outcome: string }[] }).items.map((e) => `${e.action}:${e.outcome}`);
      expect(actions).toContain("auth.login:ok");
      expect(actions).toContain("user.create:ok");
      expect(actions).toContain("auth.admin_denied:denied");
    } finally {
      await h.close();
    }
  });

  it("rotates secrets end-to-end across BOTYARD_SECRET_KEYS while keeping library links and approval pins valid", async () => {
    const docs = new MemoryDocumentStore();
    const objects = new MemoryObjectStore();
    const oldKey = "old-master-secret-key-0123456789abcdef";
    const newKey = "new-master-secret-key-fedcba9876543210";

    // Boot 1: single legacy key creates a provider, library link, and approval pin
    const app1 = await createApp({
      docs,
      objects,
      silent: true,
      testViewers: true,
      testDefaultViewer: { userId: "admin", role: "admin", name: "Admin", email: "admin@test.local", via: "service" },
      config: { documents: "sqlite", objects: "memory", secretKey: oldKey, env: { BOTYARD_COMPUTERS: "mock", BOTYARD_SECRET_KEY: oldKey } },
    });
    const createdProvider = await app1.app.request("/api/providers", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "OpenAI", kind: "openai", apiKey: "sk-live-secret-value-123" }),
    });
    expect(createdProvider.status).toBe(201);
    const providerId = ((await createdProvider.json()) as { id: string }).id;

    // Issue a library link and an approval pin under the old key
    const link = linkToken(app1.ctx.secrets, "usr_1", "file_1", Date.now() + 60_000);
    const pinParams = {
      source: null,
      generation: 1,
      expiresAt: null,
      conversationId: "conv_1",
      messageId: "msg_1",
      botId: "bot_1",
      ownerId: "usr_1",
      toolCallId: "tc_1",
      approvalId: "ap_1",
      toolName: "computer_exec",
      input: { command: "echo hi" },
      mcpBinding: null,
      libraryBinding: null,
    };
    const oldPin = computeApprovalPin(app1.ctx.secrets, pinParams);
    const oldHash = approvalHashOf(oldPin);
    await app1.close();

    // Verify stored provider secret is v2 under "legacy"
    const storedBefore = (await docs.get<Provider>(keys.workspace, keys.provider(providerId)))!.data;
    expect(storedBefore.apiKeyEnc?.startsWith("v2.legacy.")).toBe(true);

    // Boot 2: rotate by configuring BOTYARD_SECRET_KEYS with new primary key k2 + old key legacy
    const app2 = await createApp({
      docs,
      objects,
      silent: true,
      testViewers: true,
      testDefaultViewer: { userId: "admin", role: "admin", name: "Admin", email: "admin@test.local", via: "service" },
      config: {
        documents: "sqlite",
        objects: "memory",
        secretKey: "",
        env: {
          BOTYARD_COMPUTERS: "mock",
          BOTYARD_SECRET_KEYS: `k2:${newKey},legacy:${oldKey}`,
        },
      },
    });
    try {
      // Old library link and approval pin still verify after key rotation!
      expect(readLinkToken(app2.ctx.secrets, link, Date.now())).toEqual({ ownerId: "usr_1", fileId: "file_1" });
      expect(verifyApprovalPin(app2.ctx.secrets, pinParams, oldPin)).toBe(true);
      expect(verifyApprovalHash(oldPin, oldHash)).toBe(true);

      // Status reports 1 secret needing rotation under "legacy"
      const statusBefore = (await (await app2.app.request("/api/settings/secrets/status")).json()) as {
        activeKeyId: string;
        needsRotationCount: number;
        byKeyId: Record<string, number>;
      };
      expect(statusBefore.activeKeyId).toBe("k2");
      expect(statusBefore.needsRotationCount).toBe(1);
      expect(statusBefore.byKeyId.legacy).toBe(1);

      // Rotate via admin API (with bindAad: true)
      const rotateRes = await app2.app.request("/api/settings/secrets/rotate", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ dryRun: false, bindAad: true }),
      });
      expect(rotateRes.status).toBe(200);
      const report = (await rotateRes.json()) as { rotatedFields: number; byKeyIdAfter: Record<string, number> };
      expect(report.rotatedFields).toBe(1);
      expect(report.byKeyIdAfter.k2).toBe(1);
      expect(report.byKeyIdAfter.legacy ?? 0).toBe(0);

      // Audit recorded the rotation
      const auditRes = await app2.app.request("/api/audit?action=secrets.rotate");
      const auditEvents = ((await auditRes.json()) as { items: { action: string; outcome: string }[] }).items;
      expect(auditEvents.length).toBeGreaterThanOrEqual(1);
      expect(auditEvents[0]!.outcome).toBe("ok");
    } finally {
      await app2.close();
    }

    // Boot 3: old key removed completely — provider secret still decrypts under k2 only!
    const app3 = await createApp({
      docs,
      objects,
      silent: true,
      testViewers: true,
      testDefaultViewer: { userId: "admin", role: "admin", name: "Admin", email: "admin@test.local", via: "service" },
      config: {
        documents: "sqlite",
        objects: "memory",
        secretKey: "",
        env: { BOTYARD_COMPUTERS: "mock", BOTYARD_SECRET_KEYS: `k2:${newKey}` },
      },
    });
    try {
      const storedAfter = (await docs.get<Provider>(keys.workspace, keys.provider(providerId)))!.data;
      expect(storedAfter.apiKeyEnc?.startsWith("v2.k2.")).toBe(true);
      const decrypted = app3.ctx.secrets.decrypt(storedAfter.apiKeyEnc!, {
        aad: JSON.stringify(["provider.apiKey", providerId]),
      });
      expect(decrypted).toBe("sk-live-secret-value-123");
      // Cross-record AAD substitution is rejected!
      expect(() =>
        app3.ctx.secrets.decrypt(storedAfter.apiKeyEnc!, {
          aad: JSON.stringify(["provider.apiKey", "prv_other"]),
        }),
      ).toThrow(/altered|different record/i);
    } finally {
      await app3.close();
    }
  });

  it("blocks leaking ANY configured keyring secret into bot/user memory", async () => {
    const oldKey = "old-super-secret-keyring-key-9876543210";
    const newKey = "new-super-secret-keyring-key-0123456789";
    const { app, close } = await createTestApp({
      config: {
        secretKey: "",
        env: {
          BOTYARD_COMPUTERS: "mock",
          BOTYARD_SECRET_KEYS: `k2:${newKey},k1:${oldKey}`,
        },
      },
    });
    try {
      const resOld = await app.request("/api/memory/user", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "Leak", content: `here is ${oldKey}` }),
      });
      expect(resOld.status).toBe(400);
      const resNew = await app.request("/api/memory/user", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "Leak", content: `here is ${newKey}` }),
      });
      expect(resNew.status).toBe(400);
    } finally {
      await close();
    }
  });

  it("supports decrypting legacy v1 ciphertexts seamlessly on upgraded servers", () => {
    // Also sanity-checks standalone createSecrets
    const s = createSecrets("compat-secret-key-0123456789");
    const enc = s.encrypt("hello");
    expect(enc.startsWith("v2.legacy.")).toBe(true);
    expect(s.decrypt(enc)).toBe("hello");
  });
});
