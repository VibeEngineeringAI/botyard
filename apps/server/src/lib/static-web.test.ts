import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { gunzipSync, gzipSync, brotliCompressSync } from "node:zlib";
import { forEachSeed, pickInt, pickOne, simulationParams } from "./seeded.ts";
import { acceptedEncodings, compressJsonResponses, createStaticWebMiddleware, isStaticWebPath, resolveStaticWebDir } from "./static-web.ts";

const tempDirs: string[] = [];

function makeWebFixture() {
  const parent = mkdtempSync(join(tmpdir(), "botyard-static-web-"));
  tempDirs.push(parent);
  const root = join(parent, "dist");
  mkdirSync(join(root, "assets"), { recursive: true });
  writeFileSync(join(root, "index.html"), "<!doctype html><html><body>Botyard</body></html>");
  writeFileSync(join(root, "manifest.webmanifest"), '{"name":"Botyard"}');
  writeFileSync(join(root, "assets", "app-abc123.js"), 'console.log("botyard");');
  writeFileSync(join(root, "assets", "style-abc123.css"), "body{margin:0}");
  writeFileSync(join(parent, "outside-secret.txt"), "top-secret");
  symlinkSync(join(parent, "outside-secret.txt"), join(root, "escape.txt"));
  return { parent, root };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("isStaticWebPath", () => {
  it("excludes /api and /hooks prefixes and exact matches", () => {
    expect(isStaticWebPath("/api")).toBe(false);
    expect(isStaticWebPath("/api/health")).toBe(false);
    expect(isStaticWebPath("/hooks")).toBe(false);
    expect(isStaticWebPath("/hooks/wh_123")).toBe(false);
    expect(isStaticWebPath("/")).toBe(true);
    expect(isStaticWebPath("/chats")).toBe(true);
    expect(isStaticWebPath("/apiv2")).toBe(true);
    expect(isStaticWebPath("/hooks-help")).toBe(true);
  });
});

describe("resolveStaticWebDir", () => {
  it("returns null when unset, missing, or lacking index.html", () => {
    const log = vi.fn();
    expect(resolveStaticWebDir(undefined, log)).toBeNull();
    expect(resolveStaticWebDir("   ", log)).toBeNull();
    expect(log).not.toHaveBeenCalled();

    const missing = join(tmpdir(), "botyard-does-not-exist-" + Date.now());
    expect(resolveStaticWebDir(missing, log)).toBeNull();
    expect(log).toHaveBeenCalled();

    const empty = mkdtempSync(join(tmpdir(), "botyard-empty-web-"));
    tempDirs.push(empty);
    expect(resolveStaticWebDir(empty, log)).toBeNull();
  });

  it("resolves a valid directory containing index.html", () => {
    const { root } = makeWebFixture();
    expect(resolveStaticWebDir(root)).toBeTruthy();
  });
});

describe("createStaticWebMiddleware", () => {
  function mount(root: string) {
    const app = new Hono();
    app.use("*", createStaticWebMiddleware(root));
    app.all("*", (c) => c.json({ passthrough: true, method: c.req.method, path: c.req.path }, 418));
    return app;
  }

  it("serves index.html, SPA routes, static files, and hashed assets with proper headers", async () => {
    const { root } = makeWebFixture();
    const app = mount(root);

    const home = await app.request("/");
    expect(home.status).toBe(200);
    expect(await home.text()).toContain("Botyard");
    expect(home.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(home.headers.get("cache-control")).toBe("no-store");
    expect(home.headers.get("content-security-policy")).toBe("frame-ancestors 'none'");
    expect(home.headers.get("x-content-type-options")).toBe("nosniff");
    expect(home.headers.get("referrer-policy")).toBe("no-referrer");

    const spa = await app.request("/chats/conv_123");
    expect(spa.status).toBe(200);
    expect(await spa.text()).toContain("Botyard");
    expect(spa.headers.get("cache-control")).toBe("no-store");

    const manifest = await app.request("/manifest.webmanifest");
    expect(manifest.status).toBe(200);
    expect(manifest.headers.get("content-type")).toBe("application/manifest+json; charset=utf-8");
    expect(manifest.headers.get("cache-control")).toBe("public, max-age=600");
    expect(manifest.headers.get("etag")).toMatch(/^W\/"[0-9a-f]+-[0-9a-f]+"$/);

    const asset = await app.request("/assets/app-abc123.js");
    expect(asset.status).toBe(200);
    expect(await asset.text()).toBe('console.log("botyard");');
    expect(asset.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(asset.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(asset.headers.get("content-security-policy")).toBe("frame-ancestors 'none'");
    expect(asset.headers.get("x-content-type-options")).toBe("nosniff");
    expect(asset.headers.get("referrer-policy")).toBe("no-referrer");

    const head = await app.request("/assets/style-abc123.css", { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    expect(head.headers.get("content-type")).toBe("text/css; charset=utf-8");
    expect(head.headers.get("content-length")).toBe(String("body{margin:0}".length));
    expect(head.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
  });

  it("returns 404 for missing files under /assets/", async () => {
    const { root } = makeWebFixture();
    const app = mount(root);

    const missing = await app.request("/assets/missing-chunk.js");
    expect(missing.status).toBe(404);
    expect(missing.headers.get("cache-control")).toBe("no-store");
  });

  it("passes /api, /hooks, and non-GET/HEAD requests through to downstream routes", async () => {
    const { root } = makeWebFixture();
    const app = mount(root);

    for (const [method, path] of [
      ["GET", "/api"],
      ["GET", "/api/health"],
      ["GET", "/hooks"],
      ["GET", "/hooks/abc"],
      ["POST", "/"],
      ["POST", "/chats"],
    ] as const) {
      const res = await app.request(path, { method });
      expect(res.status, `${method} ${path}`).toBe(418);
      expect(await res.json()).toEqual({ passthrough: true, method, path });
    }
  });

  it("blocks path traversal, null bytes, malformed encodings, backslashes, and symlink escapes", async () => {
    const { root } = makeWebFixture();
    const app = mount(root);

    for (const path of [
      "/%2e%2e%2foutside-secret.txt",
      "/..%2foutside-secret.txt",
      "/assets/%2e%2e%2f%2e%2e%2foutside-secret.txt",
      "/assets/..%2f..%2foutside-secret.txt",
      "/foo%00bar",
      "/%c0%ae%c0%ae/outside-secret.txt",
      "/%5coutside-secret.txt",
    ]) {
      const res = await app.request(path);
      expect(res.status, path).toBe(400);
      expect(await res.text()).not.toContain("top-secret");
      expect(res.headers.get("content-security-policy")).toBe("frame-ancestors 'none'");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    }

    // Raw HTTP request targets before WHATWG URL dot-segment collapsing are also rejected.
    for (const rawUrl of ["/../outside-secret.txt", "/%2e%2e/outside-secret.txt"]) {
      const res = await app.fetch(new Request("http://localhost/outside-secret.txt"), { incoming: { url: rawUrl } });
      expect(res.status, rawUrl).toBe(400);
      expect(await res.text()).not.toContain("top-secret");
    }

    const symlinkEscape = await app.request("/escape.txt");
    expect(symlinkEscape.status).toBe(403);
    expect(await symlinkEscape.text()).not.toContain("top-secret");
  });
});

describe("precompressed assets and public files", () => {
  function mount(root: string) {
    const app = new Hono();
    app.use("*", createStaticWebMiddleware(root));
    return app;
  }
  const js = 'console.log("botyard");'.repeat(100);
  function fixtureWithVariants() {
    const { root } = makeWebFixture();
    writeFileSync(join(root, "assets", "big-abc123.js"), js);
    writeFileSync(join(root, "assets", "big-abc123.js.br"), brotliCompressSync(js));
    writeFileSync(join(root, "assets", "big-abc123.js.gz"), gzipSync(js));
    writeFileSync(join(root, "assets", "logo-abc123.png"), "png");
    writeFileSync(join(root, "assets", "logo-abc123.png.gz"), "not served");
    writeFileSync(join(root, "sw.js"), "self.addEventListener('push', () => {});");
    return root;
  }

  it("serves the best precompressed variant the client accepts, with Vary", async () => {
    const app = mount(fixtureWithVariants());
    const br = await app.request("/assets/big-abc123.js", { headers: { "accept-encoding": "gzip, deflate, br" } });
    expect(br.headers.get("content-encoding")).toBe("br");
    expect(br.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(br.headers.get("vary")).toBe("Accept-Encoding");
    expect(br.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(Number(br.headers.get("content-length"))).toBe(brotliCompressSync(js).byteLength);

    const gz = await app.request("/assets/big-abc123.js", { headers: { "accept-encoding": "br;q=0, gzip" } });
    expect(gz.headers.get("content-encoding")).toBe("gzip");
    expect(gunzipSync(Buffer.from(await gz.arrayBuffer())).toString()).toBe(js);

    const plain = await app.request("/assets/big-abc123.js");
    expect(plain.headers.get("content-encoding")).toBeNull();
    expect(plain.headers.get("vary")).toBe("Accept-Encoding");
    expect(await plain.text()).toBe(js);

    const head = await app.request("/assets/big-abc123.js", { method: "HEAD", headers: { "accept-encoding": "gzip" } });
    expect(head.headers.get("content-encoding")).toBe("gzip");
    expect(Number(head.headers.get("content-length"))).toBe(gzipSync(js).byteLength);
  });

  it("leaves files without a variant, and types that are not compressed, as they are", async () => {
    const app = mount(fixtureWithVariants());
    const small = await app.request("/assets/app-abc123.js", { headers: { "accept-encoding": "br, gzip" } });
    expect(small.headers.get("content-encoding")).toBeNull();
    expect(await small.text()).toBe('console.log("botyard");');
    const png = await app.request("/assets/logo-abc123.png", { headers: { "accept-encoding": "gzip" } });
    expect(png.headers.get("content-encoding")).toBeNull();
    expect(png.headers.get("vary")).toBeNull();
    expect(await png.text()).toBe("png");
  });

  it("revalidates public files by ETag but never caches index.html or sw.js", async () => {
    const app = mount(fixtureWithVariants());
    const first = await app.request("/manifest.webmanifest");
    const etag = first.headers.get("etag")!;
    const again = await app.request("/manifest.webmanifest", { headers: { "if-none-match": etag } });
    expect(again.status).toBe(304);
    expect(again.headers.get("etag")).toBe(etag);
    expect(await again.text()).toBe("");
    expect((await app.request("/manifest.webmanifest", { headers: { "if-none-match": '"other", ' + etag.slice(2) } })).status).toBe(304);
    expect((await app.request("/manifest.webmanifest", { headers: { "if-none-match": 'W/"stale"' } })).status).toBe(200);

    for (const path of ["/sw.js", "/index.html", "/", "/chats/x"]) {
      const res = await app.request(path, { headers: { "if-none-match": "*" } });
      expect(res.status, path).toBe(200);
      expect(res.headers.get("cache-control"), path).toBe("no-store");
      expect(res.headers.get("etag"), path).toBeNull();
    }
  });
});

describe("acceptedEncodings", () => {
  it("honours q-values, refusals and the wildcard", () => {
    expect([...acceptedEncodings(undefined)]).toEqual([]);
    expect(acceptedEncodings("gzip, deflate, br")).toEqual(new Set(["gzip", "deflate", "br"]));
    expect(acceptedEncodings("br;q=0, gzip;q=0.5")).toEqual(new Set(["gzip"]));
    expect(acceptedEncodings("*")).toEqual(new Set(["br", "gzip"]));
    expect(acceptedEncodings("*;q=0.1, br;q=0")).toEqual(new Set(["gzip"]));
    expect(acceptedEncodings("identity, *;q=0")).toEqual(new Set(["identity"]));
    expect(acceptedEncodings(" GZip ;Q=1 ,, ;q=1, br;q=abc")).toEqual(new Set(["gzip"]));
  });
});

describe("compressJsonResponses", () => {
  const big = { items: Array.from({ length: 200 }, (_, i) => ({ id: `item_${i}`, name: "A bot with a name" })) };
  function api() {
    const app = new Hono();
    app.use("/api/*", compressJsonResponses());
    app.get("/api/big", (c) => c.json(big));
    app.get("/api/small", (c) => c.json({ ok: true }));
    app.get("/api/events", () => {
      const body = new ReadableStream({ start: (controller) => {
        controller.enqueue(new TextEncoder().encode("data: {}\n\n".repeat(200)));
        controller.close();
      } });
      return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
    });
    app.get("/api/file", (c) => c.body(JSON.stringify(big), 200, { "Content-Type": "application/json", "Content-Disposition": 'attachment; filename="a.json"', "Content-Length": String(JSON.stringify(big).length) }));
    app.get("/api/raw", (c) => c.body(JSON.stringify(big), 200, { "Content-Type": "application/json", "Cache-Control": "no-transform" }));
    app.get("/api/encoded", (c) => c.body("already", 200, { "Content-Type": "application/json", "Content-Encoding": "br" }));
    return app;
  }
  const gz = { headers: { "accept-encoding": "gzip, deflate, br" } };

  it("gzips a large JSON answer for a client that accepts gzip", async () => {
    const res = await api().request("/api/big", gz);
    expect(res.headers.get("content-encoding")).toBe("gzip");
    expect(res.headers.get("content-length")).toBeNull();
    expect(res.headers.get("vary")).toBe("Accept-Encoding");
    expect(res.headers.get("content-type")).toMatch(/^application\/json/);
    expect(JSON.parse(gunzipSync(Buffer.from(await res.arrayBuffer())).toString())).toEqual(big);
  });

  it("sends small answers, other clients, streams, downloads and marked answers as they are", async () => {
    const app = api();
    const small = await app.request("/api/small", gz);
    expect(small.headers.get("content-encoding")).toBeNull();
    expect(await small.json()).toEqual({ ok: true });

    const plain = await app.request("/api/big");
    expect(plain.headers.get("content-encoding")).toBeNull();
    expect(plain.headers.get("vary")).toBe("Accept-Encoding");
    expect(await plain.json()).toEqual(big);

    for (const path of ["/api/events", "/api/file", "/api/raw"]) {
      const res = await app.request(path, gz);
      expect(res.headers.get("content-encoding"), path).toBeNull();
      expect((await res.text()).length, path).toBeGreaterThan(1024);
    }
    expect((await app.request("/api/encoded", gz)).headers.get("content-encoding")).toBe("br");
    expect((await app.request("/api/big", { ...gz, method: "HEAD" })).headers.get("content-encoding")).toBeNull();
  });

  it("returns every body intact whatever its size and chunking (seeded)", async () => {
    const PREFIX = "BOTYARD_WEBLOAD_GZIP";
    const params = simulationParams(PREFIX, { runs: 4, steps: 25 });
    await forEachSeed(PREFIX, params, async (_seed, random) => {
      for (let step = 0; step < params.steps; step++) {
        const text = JSON.stringify({ s: "x".repeat(pickInt(random, 3000)) });
        const bytes = new TextEncoder().encode(text);
        // Cut into random chunks, sometimes with a declared length.
        const cuts = Array.from({ length: pickInt(random, 6) }, () => pickInt(random, bytes.length)).sort((a, b) => a - b);
        const parts = [0, ...cuts, bytes.length].slice(1).map((end, i, ends) => bytes.slice(i === 0 ? 0 : ends[i - 1], end));
        const declare = random() < 0.5;
        const accept = pickOne(random, ["gzip", "br", "", "gzip;q=0", "*"]);
        const app = new Hono();
        app.use("/api/*", compressJsonResponses());
        app.get("/api/x", () => {
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              for (const part of parts) controller.enqueue(part);
              controller.close();
            },
          });
          return new Response(body, { headers: { "Content-Type": "application/json; charset=utf-8", ...(declare ? { "Content-Length": String(bytes.length) } : {}) } });
        });
        const res = await app.request("/api/x", { headers: accept ? { "accept-encoding": accept } : {} });
        const raw = Buffer.from(await res.arrayBuffer());
        const encoded = res.headers.get("content-encoding");
        const shouldCompress = bytes.length >= 1024 && acceptedEncodings(accept).has("gzip");
        expect(encoded, `${bytes.length} bytes, accept ${accept}`).toBe(shouldCompress ? "gzip" : null);
        expect((encoded ? gunzipSync(raw) : raw).toString()).toBe(text);
      }
    });
  });
});

describe("compressJsonResponses in the app", () => {
  it("leaves the live event stream uncompressed and flowing", async () => {
    const { createTestApp } = await import("../app.ts");
    const { default: settings } = await import("../modules/settings/index.ts");
    const botyard = await createTestApp({ modules: [settings] });
    try {
      const res = await botyard.app.request("/api/events", { headers: { "accept-encoding": "gzip, br" } });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toMatch(/^text\/event-stream/);
      expect(res.headers.get("content-encoding")).toBeNull();
      const reader = res.body!.getReader();
      // The stream opens with something (a comment or retry hint) without waiting for it to end.
      const first = await Promise.race([reader.read(), new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 2000))]);
      expect(first).not.toBe("timeout");
      await reader.cancel();
    } finally {
      await botyard.close();
    }
  });
});
