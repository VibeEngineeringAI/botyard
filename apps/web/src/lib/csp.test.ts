import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildPolicy, connectOrigins, contentSecurityPolicy, inlineScriptHashes } from "../../csp.ts";

const theme = "\n      try { document.documentElement.dataset.theme = 'dark'; } catch (e) {}\n    ";
const page = `<!doctype html><html><head>\n    <meta charset="utf-8" />\n    <script>${theme}</script>\n    <script type="module" crossorigin src="/assets/index.js"></script>\n  </head><body></body></html>`;

function transform(base: string, env: { apiUrl?: string; extraConnect?: string } = {}) {
  const plugin = contentSecurityPolicy(env);
  const define = (plugin.config as (c: { base: string }) => { define?: Record<string, string> })({ base });
  const hook = plugin.transformIndexHtml as { handler: (html: string) => string };
  return { html: hook.handler(page), define: define.define };
}

describe("content security policy", () => {
  it("hashes exactly the inline scripts, not ones loaded by src", () => {
    expect(inlineScriptHashes(page)).toEqual([`'sha256-${createHash("sha256").update(theme).digest("base64")}'`]);
  });

  it("allows only the app's own scripts and the hashed theme script", () => {
    const policy = buildPolicy({ scriptHashes: ["'sha256-x'"], connect: [] });
    expect(policy).toContain("script-src 'self' 'sha256-x'");
    expect(policy).not.toMatch(/unsafe-inline'[^;]*;?\s*$|script-src[^;]*unsafe/);
    expect(policy).toContain("default-src 'self'");
    expect(policy).toContain("img-src 'self' data: blob:");
    expect(policy).toContain("object-src 'none'");
    expect(policy).toContain("font-src 'self' data:");
    expect(policy).toContain("connect-src 'self'");
  });

  it("injects the meta tag after the charset in web builds, with the API origin when one is set", () => {
    const { html, define } = transform("/", { apiUrl: "https://api.example.com/base/", extraConnect: "https://other.example.org" });
    const meta = /<meta http-equiv="Content-Security-Policy" content="([^"]+)" \/>/.exec(html);
    expect(meta).toBeTruthy();
    expect(html.indexOf("charset")).toBeLessThan(html.indexOf("Content-Security-Policy"));
    expect(html.indexOf("Content-Security-Policy")).toBeLessThan(html.indexOf("<script>"));
    expect(meta![1]).toContain(
      "connect-src 'self' https://api.example.com https://other.example.org wss://generativelanguage.googleapis.com wss://api.x.ai;",
    );
    expect(meta![1]).toContain(inlineScriptHashes(page)[0]);
    expect(JSON.parse(define!["import.meta.env.BOTYARD_CSP_CONNECT"]!)).toEqual(["https://api.example.com", "https://other.example.org"]);
  });

  it("lets the native build reach any http(s) server and wss voice origins, since the address is chosen per device", () => {
    const { html, define } = transform("./");
    expect(html).toContain("connect-src 'self' https: http: wss:;");
    expect(define).toBeUndefined();
  });

  it("stops the build on an address that is not absolute http(s)", () => {
    expect(() => connectOrigins("//api.example.com", undefined)).toThrow(/VITE_API_URL/);
    expect(() => connectOrigins(undefined, "javascript:alert(1)")).toThrow(/BOTYARD_CSP_CONNECT_SRC/);
  });
});
