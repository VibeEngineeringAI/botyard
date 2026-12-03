import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createStaticWebMiddleware, isStaticWebPath, resolveStaticWebDir } from "./static-web.ts";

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
    expect(manifest.headers.get("cache-control")).toBe("no-store");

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
