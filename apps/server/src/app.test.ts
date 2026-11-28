import { afterAll, describe, expect, it } from "vitest";
import { API_BODY_LIMIT, createTestApp } from "./app.ts";
import { createAuthModule } from "./modules/auth/index.ts";

describe("server skeleton", async () => {
  const { app, close } = await createTestApp();
  afterAll(close);

  it("reports health", async () => {
    const response = await app.request("/api/health");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, storage: { documents: "memory", objects: "memory" } });
  });

  it("lists storage drivers for the three clouds", async () => {
    const body = (await (await app.request("/api/settings")).json()) as { storage: { drivers: { driver: string; active: boolean }[] } };
    const names = body.storage.drivers.map((d) => d.driver);
    for (const name of ["sqlite", "dynamodb", "firestore", "cosmos", "fs", "s3", "gcs", "azure-blob"]) expect(names).toContain(name);
    expect(body.storage.drivers.filter((d) => d.active).map((d) => d.driver)).toEqual(["memory", "memory"]);
  });

  it("tests the storage connection", async () => {
    const body = (await (await app.request("/api/settings/storage/test", { method: "POST" })).json()) as { documents: { ok: boolean }; objects: { ok: boolean } };
    expect(body.documents.ok).toBe(true);
    expect(body.objects.ok).toBe(true);
  });

  it("answers unknown routes with the error shape", async () => {
    const response = await app.request("/api/nope");
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: { code: "not_found" } });
  });
});

describe("api token", async () => {
  const { app, close } = await createTestApp({ config: { apiToken: "s3cret" }, testDefaultViewer: null });
  afterAll(close);

  it("rejects requests without the token and accepts it as a bearer only", async () => {
    expect((await app.request("/api/settings")).status).toBe(401);
    expect((await app.request("/api/settings?token=s3cret")).status).toBe(401);
    expect((await app.request("/api/settings", { headers: { authorization: "Bearer s3cret" } })).status).toBe(200);
    expect((await app.request("/api/settings", { headers: { authorization: "Bearer s3cres" } })).status).toBe(401);
  });

  it("keeps health public but terse for anonymous callers", async () => {
    const anonymous = await app.request("/api/health");
    expect(anonymous.status).toBe(200);
    expect(await anonymous.json()).toEqual({ ok: true, version: expect.any(String) });
    const admin = await app.request("/api/health", { headers: { authorization: "Bearer s3cret" } });
    expect(await admin.json()).toMatchObject({ storage: { documents: "memory" } });
  });
});

describe("hardening", () => {
  it("sends security headers on every API answer, errors included", async () => {
    const { app, close } = await createTestApp({ config: { apiToken: "t" } });
    try {
      for (const [path, status] of [["/api/health", 200], ["/api/nope", 401], ["/api/auth/config", 200], ["/hooks/missing", 404]] as const) {
        const response = await app.request(path, path.startsWith("/hooks") ? { method: "POST" } : {});
        expect(response.status, path).toBe(status);
        expect(response.headers.get("x-content-type-options"), path).toBe("nosniff");
        expect(response.headers.get("referrer-policy"), path).toBe("no-referrer");
        expect(response.headers.get("cache-control"), path).toBe("no-store");
      }
    } finally {
      await close();
    }
  });

  it("refuses to start with a persistent store and no secret key, and says how to make one", async () => {
    const { createApp } = await import("./app.ts");
    const { MemoryDocumentStore, MemoryObjectStore } = await import("@botyard/core");
    const stores = () => ({ docs: new MemoryDocumentStore(), objects: new MemoryObjectStore(), silent: true, modules: [] });
    for (const secretKey of ["", "botyard-development-secret-key-do-not-use-in-production"]) {
      await expect(createApp({ ...stores(), config: { documents: "sqlite", secretKey, env: {} } }))
        .rejects.toThrow(/BOTYARD_SECRET_KEY is not set[\s\S]*openssl rand -hex 32/);
    }
    const memory = await createApp({ ...stores(), config: { documents: "memory", secretKey: "", env: {} } });
    expect(memory.ctx.config.secretKey).toBe("botyard-development-secret-key-do-not-use-in-production");
    await memory.close();
  });
});

describe("request bodies", () => {
  /** A stream of `total` bytes with no Content-Length; counts how much the server pulled. */
  function stream(total: number) {
    const chunk = new Uint8Array(64 * 1024).fill(0x20);
    const counter = { pulled: 0 };
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (counter.pulled >= total) return controller.close();
        controller.enqueue(chunk);
        counter.pulled += chunk.length;
      },
    });
    return { body, counter };
  }

  it("refuses an /api body over 1 MiB before sign-in, without reading the rest", async () => {
    const { app, close } = await createTestApp({ modules: [createAuthModule({ passwordCost: 2 ** 10 })], testDefaultViewer: null });
    try {
      const { body, counter } = stream(64 * 1024 * 1024);
      // @ts-expect-error Node's fetch needs `duplex` for a streamed body
      const streamed = await app.request("/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body, duplex: "half" });
      expect(streamed.status).toBe(413);
      expect(await streamed.json()).toEqual({ error: { code: "body_too_large", message: "The request is too large. The server accepts at most 1 MiB." } });
      expect(counter.pulled).toBeLessThan(2 * 1024 * 1024);
      const declared = await app.request("/api/users", { method: "POST", headers: { "content-type": "application/json", "content-length": String(API_BODY_LIMIT + 1) }, body: "x".repeat(API_BODY_LIMIT + 1) });
      expect(declared.status).toBe(413);
      // Anything up to the limit reaches the route.
      const small = await app.request("/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: "{" + " ".repeat(API_BODY_LIMIT - 2) + "}" });
      expect(small.status).toBe(400);
      expect((await small.json()).error.code).toBe("invalid_request");
    } finally {
      await close();
    }
  });
});
