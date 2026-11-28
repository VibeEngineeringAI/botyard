// @vitest-environment node
/**
 * Page-code failures in a real Chromium against real production builds. Skipped
 * unless BOTYARD_BROWSER=1, because it needs `chromium` on the PATH and builds the app twice:
 *
 *   BOTYARD_BROWSER=1 pnpm --filter @botyard/web exec vitest run src/app/routeLoading.browser.test.ts
 *
 * No port is opened: Chromium is driven over --remote-debugging-pipe and every
 * request to https://botyard.test is answered from the build on disk through
 * the DevTools Fetch domain. Two builds stand for two deploys (the second one
 * differs only in an inlined env value, which changes the chunk names); a
 * "deploy" switches what is served, so the old build's chunks 404 the way
 * they do after a real one.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { build } from "vite";

const enabled = process.env.BOTYARD_BROWSER === "1";
const ORIGIN = "https://botyard.test";
const webRoot = fileURLToPath(new URL("../..", import.meta.url));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const admin = { id: "u_admin", email: "admin@example.com", name: "Ada Admin", role: "admin", disabled: false, hasPassword: true, createdAt: 1_700_000_000_000, updatedAt: 1_700_000_000_000 };
const TYPES: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2", ".webmanifest": "application/manifest+json", ".json": "application/json" };

/** A minimal DevTools Protocol client over the pipe Chromium opens on fds 3 and 4. */
class Cdp {
  private nextId = 1;
  private waiting = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private listeners: ((method: string, params: any, sessionId?: string) => void)[] = [];
  private buffer = "";
  private readonly input: Writable;
  constructor(input: Writable, output: Readable) {
    this.input = input;
    output.setEncoding("utf8");
    output.on("data", (chunk: string) => {
      this.buffer += chunk;
      let end: number;
      while ((end = this.buffer.indexOf("\0")) >= 0) {
        const message = JSON.parse(this.buffer.slice(0, end));
        this.buffer = this.buffer.slice(end + 1);
        if (message.id !== undefined) {
          const w = this.waiting.get(message.id);
          this.waiting.delete(message.id);
          if (message.error) w?.reject(new Error(`${message.error.message} (${message.error.code})`));
          else w?.resolve(message.result);
        } else for (const l of this.listeners) l(message.method, message.params, message.sessionId);
      }
    });
  }
  send(method: string, params: object = {}, sessionId?: string): Promise<any> {
    const id = this.nextId++;
    this.input.write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + "\0");
    return new Promise((resolve, reject) => this.waiting.set(id, { resolve, reject }));
  }
  on(listener: (method: string, params: any, sessionId?: string) => void) {
    this.listeners.push(listener);
  }
}

describe.skipIf(!enabled)("page code that fails to load, in Chromium, on production builds", () => {
  let chrome: ChildProcess;
  let cdp: Cdp;
  let session: string;
  let profile: string;
  // A fresh folder per run under the system temp directory, so two runs cannot build into each other's output.
  let work = "";
  const builds = { a: "", b: "" };
  /** What the fake origin serves right now. */
  const server: { dist: string; offline: boolean; requests: string[]; missing?: RegExp } = { dist: builds.a, offline: false, requests: [] };

  const evaluate = async <T>(expression: string): Promise<T> => {
    const r = await cdp.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, session);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value as T;
  };
  const waitFor = async (expression: string, what: string, timeout = 15_000) => {
    const until = Date.now() + timeout;
    for (;;) {
      try {
        if (await evaluate<boolean>(`Boolean(${expression})`)) return;
      } catch {
        // The document may be between two pages (a reload).
      }
      if (Date.now() > until) throw new Error(`Timed out waiting for ${what}. Page text: ${await text().catch(() => "?")}`);
      await sleep(100);
    }
  };
  const text = () => evaluate<string>("document.body.innerText");
  const heading = () => evaluate<string>("document.querySelector('#main h1')?.textContent ?? ''");
  const setOffline = async (offline: boolean) => {
    server.offline = offline;
    await cdp.send("Network.emulateNetworkConditions", { offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }, session);
  };

  function answer(url: URL): { status: number; type: string; body: Buffer } {
    if (url.pathname.startsWith("/api/")) {
      if (url.pathname === "/api/auth/me") return { status: 200, type: "application/json", body: Buffer.from(JSON.stringify(admin)) };
      if (url.pathname === "/api/events") return { status: 503, type: "application/json", body: Buffer.from('{"error":{"code":"unavailable","message":"No events in this test."}}') };
      return { status: 200, type: "application/json", body: Buffer.from('{"items":[]}') };
    }
    if (server.missing?.test(url.pathname)) return { status: 404, type: "text/plain", body: Buffer.from("Not found") };
    const file = join(server.dist, decodeURIComponent(url.pathname));
    if (file.startsWith(server.dist) && existsSync(file) && statSync(file).isFile()) {
      return { status: 200, type: TYPES[extname(file)] ?? "application/octet-stream", body: readFileSync(file) };
    }
    if (url.pathname.startsWith("/assets/")) return { status: 404, type: "text/plain", body: Buffer.from("Not found") };
    return { status: 200, type: "text/html", body: readFileSync(join(server.dist, "index.html")) };
  }

  beforeAll(async () => {
    work = mkdtempSync(join(tmpdir(), "botyard-route-builds-"));
    builds.a = join(work, "a");
    builds.b = join(work, "b");
    server.dist = builds.a;
    const buildInto = async (outDir: string, env: Record<string, string | undefined>) => {
      const saved = { ...process.env };
      for (const [key, value] of Object.entries(env)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      try {
        await build({ root: webRoot, mode: "production", logLevel: "error", build: { outDir, emptyOutDir: true, sourcemap: false } });
      } finally {
        for (const key of Object.keys(env)) {
          if (saved[key] === undefined) delete process.env[key];
          else process.env[key] = saved[key];
        }
      }
    };
    // Vitest sets NODE_ENV=test, which would make these development builds.
    await buildInto(builds.a, { NODE_ENV: "production", VITE_API_URL: undefined });
    await buildInto(builds.b, { NODE_ENV: "production", VITE_API_URL: ORIGIN });

    profile = mkdtempSync(join(tmpdir(), "botyard-route-loading-"));
    chrome = spawn("chromium", ["--headless=new", "--remote-debugging-pipe", "--no-first-run", "--disable-gpu", "--no-default-browser-check", `--user-data-dir=${profile}`, "--window-size=1280,800", "about:blank"], {
      stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"],
      env: { ...process.env, TMPDIR: undefined },
    });
    cdp = new Cdp(chrome.stdio[3] as Writable, chrome.stdio[4] as Readable);
    const { targetInfos } = await cdp.send("Target.getTargets");
    const page = targetInfos.find((t: { type: string }) => t.type === "page");
    ({ sessionId: session } = await cdp.send("Target.attachToTarget", { targetId: page.targetId, flatten: true }));
    // BOTYARD_BROWSER_DEBUG=1 prints what the page requested, logged and threw.
    if (process.env.BOTYARD_BROWSER_DEBUG) cdp.on((method, params) => {
      if (method === "Runtime.exceptionThrown") console.log("EXC", params.exceptionDetails.exception?.description);
      if (method === "Runtime.consoleAPICalled") console.log("CON", params.type, JSON.stringify(params.args.map((a: any) => a.value ?? a.description)));
      if (method === "Fetch.requestPaused") console.log("REQ", params.request.url);
      if (method === "Network.loadingFailed") console.log("FAIL", params.errorText, params.blockedReason);
    });
    cdp.on((method, params, sessionId) => {
      if (method !== "Fetch.requestPaused" || sessionId !== session) return;
      const url = new URL(params.request.url);
      server.requests.push(url.pathname);
      if (server.offline) {
        void cdp.send("Fetch.failRequest", { requestId: params.requestId, errorReason: "InternetDisconnected" }, session);
        return;
      }
      const r = answer(url);
      void cdp.send("Fetch.fulfillRequest", {
        requestId: params.requestId,
        responseCode: r.status,
        responseHeaders: [{ name: "Content-Type", value: r.type }, { name: "Cache-Control", value: "no-cache" }],
        body: r.body.toString("base64"),
      }, session);
    });
    await cdp.send("Network.enable", {}, session);
    await cdp.send("Runtime.enable", {}, session);
    await cdp.send("Page.enable", {}, session);
    await cdp.send("Fetch.enable", { patterns: [{ urlPattern: `${ORIGIN}/*`, requestStage: "Request" }] }, session);
  }, 180_000);

  afterAll(async () => {
    if (chrome && chrome.exitCode === null) {
      const exited = new Promise((resolve) => chrome.once("exit", resolve));
      chrome.kill();
      await exited;
    }
    if (profile) rmSync(profile, { recursive: true, force: true });
    if (work) rmSync(work, { recursive: true, force: true });
  }, 30_000);

  it("the two builds are different deploys with different chunk names", () => {
    const entry = (dir: string) => /src="(\/assets\/index-[^"]+\.js)"/.exec(readFileSync(join(dir, "index.html"), "utf8"))?.[1];
    expect(entry(builds.a)).toBeTruthy();
    expect(entry(builds.a)).not.toBe(entry(builds.b));
  });

  /** Requests for an app page itself (a document load or reload), not a client-side navigation. */
  const documentLoads = (path: string) => server.requests.filter((p) => p === path).length;

  it("a page that failed twice while offline opens by itself once the network is back", async () => {
    await cdp.send("Page.navigate", { url: `${ORIGIN}/chats` }, session);
    await waitFor(`document.querySelector('nav a[href="/routines"]')`, "the app's navigation");
    await evaluate(`sessionStorage.setItem("botyard.chat.draft.test", "half-written message")`);

    await setOffline(true);
    await evaluate(`document.querySelector('nav a[href="/routines"]').click()`);
    await waitFor(`document.body.innerText.includes("You're offline")`, "the offline message");
    expect(await evaluate<string>("location.pathname")).toBe("/routines");
    expect(await text()).not.toMatch(/Something went wrong/);
    // The second failure: the person tries again while still offline.
    await evaluate(`[...document.querySelectorAll("button")].find((b) => b.textContent.includes("Try again")).click()`);
    await sleep(500);
    await waitFor(`document.body.innerText.includes("You're offline")`, "the offline message after a second failure");
    expect(await evaluate<boolean>(`Boolean(document.querySelector('nav a[href="/chats"]'))`)).toBe(true);
    expect(await evaluate<boolean>(`[...document.querySelectorAll("a")].some((a) => a.textContent === "Go to chats")`)).toBe(true);
    expect(documentLoads("/routines")).toBe(0);

    await setOffline(false);
    await waitFor(`document.body.innerText.includes("No routines yet")`, "the Routines page after the network came back");
    expect(await evaluate<string>("document.querySelector('#main h2')?.textContent ?? ''")).toBe("Routines");
    expect(await evaluate<string>("location.pathname")).toBe("/routines");
    expect(await evaluate<string>(`sessionStorage.getItem("botyard.chat.draft.test")`)).toBe("half-written message");
    // Chromium keeps a failed module fetch for the life of the document, so recovery took one reload.
    expect(documentLoads("/routines")).toBe(1);
  }, 60_000);

  it("after a deploy, reloads once onto the new build and lands on the page that was asked for", async () => {
    server.dist = builds.b;
    await evaluate(`window.__oldTab = true`);
    await evaluate(`document.querySelector('nav a[href="/marketplace"]').click()`);
    await waitFor(`window.__oldTab === undefined && document.querySelector('#main h1')`, "the page after the reload");
    expect(await evaluate<string>("location.pathname")).toBe("/marketplace");
    expect(await heading()).toBe("Browse");
    expect(await text()).not.toMatch(/has been updated|didn't load|Something went wrong/);
    expect(documentLoads("/marketplace")).toBe(1);
    expect(await evaluate<string>(`sessionStorage.getItem("botyard.chat.draft.test")`)).toBe("half-written message");
    const entryB = /src="(\/assets\/index-[^"]+\.js)"/.exec(readFileSync(join(builds.b, "index.html"), "utf8"))![1]!;
    expect(await evaluate<string>(`document.querySelector('script[type="module"]').getAttribute("src")`)).toBe(entryB);
  }, 60_000);

  it("a chunk missing from the live build reloads once, then explains and stops", async () => {
    // A fresh ten-minute window, so this case is not limited by the reloads above.
    await evaluate(`sessionStorage.removeItem("botyard.pageLoadReloads")`);
    server.missing = /\/assets\/ComputersPage-[^/]+\.js$/;
    await evaluate(`document.querySelector('nav a[href="/computers"]').click()`);
    await waitFor(`document.body.innerText.includes("This page didn't load")`, "the explanation after one reload", 30_000);
    await sleep(3_000);
    expect(documentLoads("/computers")).toBe(1);
    expect(await evaluate<string>("location.pathname")).toBe("/computers");
    const page = await text();
    expect(page).toMatch(/Try again/);
    expect(page).toMatch(/Reload Botyard/);
    expect(page).toMatch(/Go to chats/);
    expect(page).not.toMatch(/Something went wrong/);
    server.missing = undefined;
  }, 60_000);
});
