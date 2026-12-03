import { afterAll, describe, expect, it, vi } from "vitest";
import { keys, MemoryDocumentStore, MemoryObjectStore, type ComputerCoordinator } from "@botyard/core";
import { API_BODY_LIMIT, createTestApp, usesSharedEvents, type BotyardApp } from "./app.ts";
import type { ServerModule } from "./context.ts";
import { createAuthModule } from "./modules/auth/index.ts";
import { createSettingsModule } from "./modules/settings/index.ts";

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

describe("shutdown", () => {
  it("runs phases in order, steps in reverse within a phase, and closes the stores last", async () => {
    const order: string[] = [];
    const docs = new MemoryDocumentStore();
    vi.spyOn(docs, "close").mockImplementation(async () => void order.push("docs.close"));
    let observed: { aborted: boolean; closing: boolean } | undefined;
    const module: ServerModule = {
      name: "probe",
      setup(_app, ctx) {
        expect(ctx.shutdownSignal.aborted).toBe(false);
        expect(ctx.isClosing()).toBe(false);
        ctx.onShutdown(() => void order.push("store"), "store");
        ctx.onShutdown(async () => {
          // A slow step holds back every later one.
          await new Promise((resolve) => setTimeout(resolve, 20));
          order.push("drain (default) 1");
        });
        ctx.onShutdown(() => void order.push("compute"), "compute");
        ctx.onShutdown(() => void order.push("signal 1"), "signal");
        ctx.onShutdown(() => void order.push("drain 2"), "drain");
        ctx.onShutdown(() => {
          observed = { aborted: ctx.shutdownSignal.aborted, closing: ctx.isClosing() };
          order.push("signal 2");
        }, "signal");
      },
    };
    const { shutdown } = await createTestApp({ docs, modules: [module] });
    const result = await shutdown();
    expect(result).toEqual({ ok: true, errors: [] });
    expect(observed).toEqual({ aborted: true, closing: true });
    expect(order).toEqual(["signal 2", "signal 1", "drain 2", "drain (default) 1", "compute", "store", "docs.close"]);
  });

  it("keeps going past a failed step, reports it, and answers again with the same result", async () => {
    const ran: string[] = [];
    const boom = new Error("worker would not stop");
    const module: ServerModule = {
      name: "failing",
      setup(_app, ctx) {
        ctx.onShutdown(() => void ran.push("compute"), "compute");
        ctx.onShutdown(() => {
          throw boom;
        });
        ctx.onShutdown(() => void ran.push("signal"), "signal");
      },
    };
    const docs = new MemoryDocumentStore();
    const closeDocs = vi.spyOn(docs, "close");
    const app = await createTestApp({ docs, modules: [module] });
    const first = app.shutdown();
    // close() never throws, and is the same shutdown.
    await expect(app.close()).resolves.toBeUndefined();
    const result = await first;
    expect(result.ok).toBe(false);
    expect(result.errors).toEqual([{ phase: "drain", error: boom }]);
    expect(ran).toEqual(["signal", "compute"]);
    expect(closeDocs).toHaveBeenCalledTimes(1);
    expect(await app.shutdown()).toBe(result);
  });
});

describe("event bus", () => {
  it("is in-process on single-node stores unless sharing is asked for", () => {
    expect(usesSharedEvents({ documents: "sqlite", env: {} })).toBe(false);
    expect(usesSharedEvents({ documents: "memory", env: {} })).toBe(false);
    expect(usesSharedEvents({ documents: "sqlite", env: { BOTYARD_SHARED_EVENTS: "1" } })).toBe(true);
    for (const documents of ["dynamodb", "firestore", "cosmos"]) expect(usesSharedEvents({ documents, env: {} })).toBe(true);
    expect(usesSharedEvents({ documents: "dynamodb", env: { BOTYARD_SHARED_EVENTS: "0" } })).toBe(false);
  });

  it("writes nothing to the store on a single node, and fans out through it when shared", async () => {
    const { createApp } = await import("./app.ts");
    // The production default for a memory store (createTestApp shares events, to model several processes).
    const quiet = await createApp({
      docs: new MemoryDocumentStore(), objects: new MemoryObjectStore(), silent: true, modules: [],
      config: { documents: "memory", secretKey: "test-secret-key-test-secret-key-0000", env: {} },
    });
    const query = vi.spyOn(quiet.ctx.docs, "query");
    quiet.ctx.events.publish({ type: "models.changed" });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect((await quiet.ctx.docs.query(keys.workspaceEvents)).items).toEqual([]);
    // Nothing tails the store either.
    expect(query.mock.calls.filter(([pk]) => pk === keys.workspaceEvents)).toHaveLength(1);
    await quiet.close();

    const shared = await createTestApp({ modules: [], config: { env: { BOTYARD_SHARED_EVENTS: "1" } } });
    const got: string[] = [];
    shared.ctx.events.subscribe((event) => got.push(event.type));
    shared.ctx.events.publish({ type: "models.changed" });
    expect(got).toEqual(["models.changed"]);
    await vi.waitFor(async () => expect((await shared.ctx.docs.query(keys.workspaceEvents)).items).toHaveLength(1));
    await shared.close();
  });
});

describe("health probes", () => {
  const apps: BotyardApp[] = [];
  afterAll(async () => {
    for (const app of apps) await app.close();
  });
  async function start(health?: ReturnType<NonNullable<ComputerCoordinator["health"]>>, docs = new MemoryDocumentStore(), readyTimeoutMs = 50) {
    let time = Date.now();
    const app = await createTestApp({ docs, now: () => time, modules: [createSettingsModule({ readyTimeoutMs })], config: { apiToken: "s3cret" } });
    apps.push(app);
    if (health) app.ctx.services.coordinator = { health: () => health } as unknown as ComputerCoordinator;
    const get = async (path: string, admin = false) => {
      const response = await app.app.request(path, admin ? { headers: { authorization: "Bearer s3cret" } } : {});
      return { status: response.status, body: await response.json() };
    };
    return { app, get, advance: (ms: number) => { time += ms; } };
  }

  it("are all healthy on a healthy server", async () => {
    const { get } = await start({ ok: true });
    expect(await get("/api/health/live")).toEqual({ status: 200, body: { ok: true, version: expect.any(String) } });
    expect(await get("/api/health/ready")).toEqual({ status: 200, body: { ok: true, ready: true, version: expect.any(String) } });
    expect(await get("/api/health")).toEqual({ status: 200, body: { ok: true, version: expect.any(String) } });
    expect((await get("/api/health", true)).body).toMatchObject({ ok: true, ready: true, storage: { documents: "memory" } });
  });

  it("take an unhealthy coordinator out of rotation without restarting the process", async () => {
    const { get } = await start({ ok: false, reason: "The computer host is catching up." });
    expect((await get("/api/health/live")).status).toBe(200);
    expect(await get("/api/health/ready")).toEqual({ status: 503, body: { ok: false, ready: false, version: expect.any(String), reason: "The computer host is catching up." } });
    expect((await get("/api/health")).status).toBe(200);
    expect((await get("/api/health", true)).body).toMatchObject({ ok: true, ready: false, reason: "The computer host is catching up." });
  });

  it("fail liveness and the legacy check when the coordinator is fenced", async () => {
    const { get } = await start({ ok: false, fenced: true, reason: "This host lost its lease." });
    const failed = { ok: false, version: expect.any(String), reason: "This host lost its lease." };
    expect(await get("/api/health/live")).toEqual({ status: 503, body: failed });
    expect(await get("/api/health/ready")).toEqual({ status: 503, body: { ...failed, ready: false } });
    expect(await get("/api/health")).toEqual({ status: 503, body: failed });
  });

  it("are not ready when the document store fails or does not answer, without saying why in public", async () => {
    const docs = new MemoryDocumentStore();
    const { app, get, advance } = await start(undefined, docs);
    const log = vi.spyOn(app.ctx, "log");
    const ping = vi.spyOn(docs, "ping").mockRejectedValueOnce(new Error("connection refused at 10.0.0.7"));
    const down = { status: 503, body: { ok: false, ready: false, version: expect.any(String), reason: "The document store is not reachable." } };
    expect(await get("/api/health/ready")).toEqual(down);
    expect(log).toHaveBeenCalledWith("server", expect.stringContaining("did not answer"), { error: "connection refused at 10.0.0.7" });
    expect(await get("/api/health/ready")).toEqual(down);
    expect(ping).toHaveBeenCalledTimes(1);
    advance(1_000);
    let answer!: () => void;
    ping.mockImplementationOnce(() => new Promise<void>((resolve) => (answer = resolve)));
    expect(await get("/api/health/ready")).toEqual(down);
    // Liveness does not touch the store.
    expect((await get("/api/health/live")).status).toBe(200);
    // Once the stalled ping finally answers, the next probe pings afresh.
    answer();
    advance(1_000);
    await vi.waitFor(async () => expect((await get("/api/health/ready")).status).toBe(200));
  });

  it("never start a second store ping while one is still out, even after probes time out on it", async () => {
    const docs = new MemoryDocumentStore();
    const { get, advance } = await start(undefined, docs, 50);
    let release!: () => void;
    const hung = new Promise<void>((resolve) => (release = resolve));
    const stalled = setTimeout(release, 10_000);
    const ping = vi.spyOn(docs, "ping").mockImplementation(() => hung);
    const down = { status: 503, body: { ok: false, ready: false, version: expect.any(String), reason: "The document store is not reachable." } };
    expect(await get("/api/health/ready")).toEqual(down);
    advance(1_000);
    expect(await get("/api/health/ready")).toEqual(down);
    expect(ping).toHaveBeenCalledTimes(1);
    clearTimeout(stalled);
    release();
    advance(1_000);
    await new Promise((resolve) => setImmediate(resolve));
    expect((await get("/api/health/ready")).status).toBe(200);
    expect(ping).toHaveBeenCalledTimes(2);
  });

  it("bounds sequential readiness writes and rechecks coordinator health during the cache window", async () => {
    const health = { ok: true };
    const docs = new MemoryDocumentStore();
    const ping = vi.spyOn(docs, "ping");
    const { get, advance } = await start(health, docs);
    expect((await get("/api/health/ready")).status).toBe(200);
    advance(999);
    expect((await get("/api/health/ready")).status).toBe(200);
    health.ok = false;
    expect((await get("/api/health/ready")).status).toBe(503);
    expect(ping).toHaveBeenCalledTimes(1);
    health.ok = true;
    advance(1);
    expect((await get("/api/health/ready")).status).toBe(200);
    expect(ping).toHaveBeenCalledTimes(2);
  });

  it("share one store ping between concurrent probes", async () => {
    const docs = new MemoryDocumentStore();
    const { get } = await start(undefined, docs, 5_000);
    let release!: () => void;
    const ping = vi.spyOn(docs, "ping").mockImplementation(() => new Promise<void>((resolve) => (release = resolve)));
    const answers = Promise.all(Array.from({ length: 20 }, () => get("/api/health/ready")));
    await vi.waitFor(() => expect(ping).toHaveBeenCalled());
    // Let every probe reach the store check while the first ping is still out.
    await new Promise((resolve) => setTimeout(resolve, 50));
    release();
    expect((await answers).every((answer) => answer.status === 200)).toBe(true);
    expect(ping).toHaveBeenCalledTimes(1);
  });

  it("report the server as unready, and failing the legacy check, once shutdown begins", async () => {
    const { app, get } = await start({ ok: true });
    let during: Awaited<ReturnType<typeof get>>[] = [];
    app.ctx.onShutdown(async () => {
      during = [await get("/api/health/ready"), await get("/api/health"), await get("/api/health/live")];
    }, "drain");
    await app.close();
    const closing = { ok: false, version: expect.any(String), reason: "The server is shutting down." };
    expect(during).toEqual([
      { status: 503, body: { ...closing, ready: false } },
      { status: 503, body: closing },
      { status: 200, body: { ok: true, version: expect.any(String) } },
    ]);
  });
});
