import { createHash } from "node:crypto";
import { mkdtemp, mkdir, writeFile, rm, symlink, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { serve } from "./protocol.ts";
import { appUrl, deepLink, devOrigin, externalUrl, trustedPage } from "./urls.ts";

let dir: string;
let root: string;
beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "botyard-protocol-"));
  root = path.join(await realpath(dir), "web");
  await mkdir(path.join(root, "assets"), { recursive: true });
  await writeFile(path.join(root, "index.html"), "<script>test()</script>");
  await writeFile(path.join(root, "assets/app.js"), "test()");
});
afterAll(() => rm(dir, { recursive: true, force: true }));

it("serves the shell with a hash for the inline theme script and explicit fetch origins", async () => {
  const res = await serve(root, new Request(appUrl));
  expect(await res.text()).toBe("<script>test()</script>");
  expect(res.headers.get("Content-Security-Policy")).toMatch(/script-src 'self' 'sha256-[^']+'/);
  expect(res.headers.get("Content-Security-Policy")).toContain("connect-src 'self' http: https: wss:");
  // Vite inlines the smallest font files as data: URLs.
  expect(res.headers.get("Content-Security-Policy")).toContain("font-src 'self' data:");
});
it("authorizes the exact theme script the web build ships, whose own meta policy names the same hash", async () => {
  const theme = "\n      try { document.documentElement.dataset.theme = 'dark'; } catch (e) {}\n    ";
  const hash = "'sha256-" + createHash("sha256").update(theme).digest("base64") + "'";
  await writeFile(path.join(root, "index.html"), `<meta http-equiv="Content-Security-Policy" content="script-src 'self' ${hash}" /><script>${theme}</script><script type="module" src="./assets/app.js"></script>`);
  try {
    const res = await serve(root, new Request(appUrl));
    expect(res.headers.get("Content-Security-Policy")).toContain(`script-src 'self' ${hash}`);
  } finally {
    await writeFile(path.join(root, "index.html"), "<script>test()</script>");
  }
});
it("also allows the other script the page's own policy names: the one in the frame that shows a bot's HTML", async () => {
  const theme = "theme()";
  const themeHash = "'sha256-" + createHash("sha256").update(theme).digest("base64") + "'";
  // Not an inline script of the page: it runs inside a srcdoc frame, which inherits this response's policy.
  const frameHash = "'sha256-" + createHash("sha256").update("frame()").digest("base64") + "'";
  await writeFile(path.join(root, "index.html"), `<meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self' ${themeHash} ${frameHash}; frame-src 'none'" /><script>${theme}</script>`);
  try {
    const policy = (await serve(root, new Request(appUrl))).headers.get("Content-Security-Policy")!;
    expect(policy).toContain(`script-src 'self' ${themeHash} ${frameHash};`);
    // Nothing else is taken from the page's policy, and frames still have no address to load.
    expect(policy).toContain("default-src 'none'");
    expect(policy).not.toMatch(/frame-src|unsafe-inline'[^;]*script|script-src[^;]*unsafe/);
  } finally {
    await writeFile(path.join(root, "index.html"), "<script>test()</script>");
  }
});
it("serves ES modules with a JavaScript MIME type", async () => {
  const res = await serve(root, new Request(appUrl + "assets/app.js?v=1"));
  expect(res.headers.get("Content-Type")).toBe("text/javascript");
  expect(await res.text()).toBe("test()");
});
it.each(["api/events", "hooks/test", "%2e%2e%2fsecret.js", "C:%5csecret.js", ".hidden.js", "missing.css"])("rejects %s", async name => {
  expect((await serve(root, new Request(appUrl + name))).status).toBe(404);
});
it("rejects writes and other authorities", async () => {
  expect((await serve(root, new Request(appUrl, { method: "POST" }))).status).toBe(405);
  expect((await serve(root, new Request("app://other/"))).status).toBe(403);
});
it.skipIf(process.platform === "win32")("does not follow symlinks outside the bundle", async () => {
  await writeFile(path.join(dir, "secret.js"), "private");
  await symlink(path.join(dir, "secret.js"), path.join(root, "assets/link.js"));
  expect((await serve(root, new Request(appUrl + "assets/link.js"))).status).toBe(403);
});
it.each(["javascript:alert(1)", "data:text/html,test", "file:///a", "https://trusted@example.com", null])("rejects external destination %s", url => {
  expect(externalUrl(url)).toBeNull();
});
it("permits an HTTP(S) external URL", () => expect(externalUrl("https://example.org/a")?.host).toBe("example.org"));
it.each(["botyard://chats/../settings", "botyard://chats/%2f", "botyard://user@settings", "botyard://settings?x=1", "botyard://chats//evil"])("rejects malformed deep link %s", link => {
  expect(deepLink(link)).toBeUndefined();
});
it("turns the single sign-on return link into the app's auth route", () => {
  expect(deepLink("botyard://auth?code=abcDEF123_-xyz")).toBe("/auth?code=abcDEF123_-xyz");
  for (const link of ["botyard://auth", "botyard://auth?code=short", "botyard://auth?code=abc12345&next=//evil", "botyard://auth?code=abc%2012345", "botyard://auth/x?code=abc12345"]) {
    expect(deepLink(link)).toBeUndefined();
  }
});
it("shows a failed single sign-on on the sign-in screen", () => {
  expect(deepLink("botyard://auth?authError=sso_cancelled")).toBe("/sign-in?authError=sso_cancelled");
  for (const link of ["botyard://auth?authError=", "botyard://auth?authError=Bad%20code", "botyard://auth?authError=x&code=abc12345", "botyard://auth?code=abc12345&authError=x"]) {
    expect(deepLink(link)).toBeUndefined();
  }
});
it("accepts section and conversation routes", () => {
  expect(deepLink("botyard://settings")).toBe("/settings");
  expect(deepLink("botyard://chats/conv_123")).toBe("/chats/conv_123");
});
it("locks native documents and development origins", () => {
  expect(trustedPage(appUrl + "#/chats", appUrl)).toBe(true);
  for (const url of ["app://other/", "file:///a", "app://botyard/icons/mark.svg"]) expect(trustedPage(url, appUrl)).toBe(false);
  const dev = devOrigin("http://localhost:5194");
  expect(trustedPage(dev + "settings", dev)).toBe(true);
  expect(trustedPage("http://localhost:5195", dev)).toBe(false);
  expect(() => devOrigin("https://example.org")).toThrow();
});
