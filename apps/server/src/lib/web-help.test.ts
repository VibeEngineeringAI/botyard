import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createTestApp } from "../app.ts";
import { createSettingsModule } from "../modules/settings/index.ts";
import { checkStaticWebDir, describeStaticWebDirProblem } from "./static-web.ts";
import { webHelpPage } from "./web-help.ts";

const BROWSER_ACCEPT = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";
const tempRoot = mkdtempSync(join(tmpdir(), "botyard-web-help-"));
afterAll(() => rmSync(tempRoot, { recursive: true, force: true }));

function appWithWebDir(webDir: string | undefined) {
  const env: Record<string, string | undefined> = { ...process.env, BOTYARD_WEB_DIR: webDir };
  return createTestApp({ config: { env }, modules: [createSettingsModule()], testDefaultViewer: null });
}

describe("help page when the web client is not served", async () => {
  const { app, close } = await appWithWebDir(undefined);
  afterAll(close);

  it("answers a browser page load with the help page", async () => {
    for (const path of ["/", "/chats/abc"]) {
      const response = await app.request(path, { headers: { accept: BROWSER_ACCEPT } });
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("referrer-policy")).toBe("no-referrer");
      const csp = response.headers.get("content-security-policy") ?? "";
      expect(csp).toContain("default-src 'none'");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).not.toContain("unsafe-inline");
      const body = await response.text();
      expect(body).toContain("This is the Botyard API server");
      expect(body).toContain("pnpm dev");
      expect(body).toContain("http://localhost:5181");
      expect(body).toContain("pnpm --filter @botyard/web build");
      expect(body).toContain("BOTYARD_WEB_DIR=$PWD/apps/web/dist");
      expect(body).toContain('href="/api/health"');
      expect(body).not.toContain('class="problem"');
    }
  });

  it("answers HEAD with headers only", async () => {
    const response = await app.request("/", { method: "HEAD", headers: { accept: BROWSER_ACCEPT } });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(await response.text()).toBe("");
  });

  it("leaves JSON and non-browser requests to the API stack", async () => {
    for (const accept of ["application/json", "*/*", undefined]) {
      const response = await app.request("/", accept ? { headers: { accept } } : {});
      expect(response.status).toBe(401);
      expect(await response.json()).toMatchObject({ error: { code: "unauthorized" } });
    }
    const post = await app.request("/", { method: "POST", headers: { accept: BROWSER_ACCEPT } });
    expect(post.status).toBe(401);
  });

  it("leaves /api and /hooks routes alone, even for browsers", async () => {
    const health = await app.request("/api/health", { headers: { accept: BROWSER_ACCEPT } });
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ ok: true });
    const settings = await app.request("/api/settings", { headers: { accept: BROWSER_ACCEPT } });
    expect(settings.status).toBe(401);
    expect(settings.headers.get("content-type")).toContain("application/json");
    const missing = await app.request("/api/nope", { headers: { accept: BROWSER_ACCEPT } });
    expect(missing.headers.get("content-type")).toContain("application/json");
    const hook = await app.request("/hooks/wh_nope", { headers: { accept: BROWSER_ACCEPT } });
    expect(hook.headers.get("content-type")).toContain("application/json");
  });
});

describe("help page when BOTYARD_WEB_DIR is rejected", async () => {
  const empty = join(tempRoot, "empty");
  mkdirSync(empty);
  const file = join(tempRoot, "file.txt");
  writeFileSync(file, "not a directory");

  const { app, close } = await appWithWebDir(empty);
  afterAll(close);

  it("says why the configured directory was rejected", async () => {
    const response = await app.request("/", { headers: { accept: BROWSER_ACCEPT } });
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain('class="problem"');
    expect(body).toContain("BOTYARD_WEB_DIR is set, but that directory has no readable index.html.");
    // The page is public: the server's own path stays in its log.
    expect(body).not.toContain(empty);
  });

  it("explains each kind of rejection without the path", () => {
    expect(checkStaticWebDir(file).problem).toEqual({ configured: file, reason: "not_directory" });
    expect(checkStaticWebDir(join(tempRoot, "missing")).problem).toEqual({ configured: join(tempRoot, "missing"), reason: "missing" });
    expect(describeStaticWebDirProblem({ configured: file, reason: "not_directory" })).toBe(`BOTYARD_WEB_DIR (${file}) is not a directory.`);
    expect(webHelpPage({ configured: file, reason: "not_directory" })).toContain("BOTYARD_WEB_DIR is set, but that path is not a directory.");
    const missing = webHelpPage({ configured: "/x/<script>", reason: "missing" });
    expect(missing).toContain("BOTYARD_WEB_DIR is set, but that path does not exist.");
    expect(missing).not.toContain("/x/");
  });
});

describe("no help page when the web client is served", async () => {
  const dist = join(tempRoot, "dist");
  mkdirSync(dist);
  writeFileSync(join(dist, "index.html"), "<!doctype html><title>Botyard web</title>");

  const { app, close } = await appWithWebDir(dist);
  afterAll(close);

  it("serves the web client instead", async () => {
    const response = await app.request("/", { headers: { accept: BROWSER_ACCEPT } });
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain("Botyard web");
    expect(body).not.toContain("This is the Botyard API server");
  });
});
