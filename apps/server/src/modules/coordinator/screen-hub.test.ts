import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { keys, MemoryDocumentStore, MemoryObjectStore, type ComputerHandle, type ScreenFrame, type ScreenSession } from "@botyard/core";
import { createTestApp } from "../../app.ts";
import { MockProvider } from "./mock.ts";
import { assertRunnerUrlsSecure, RemoteComputerProvider } from "./remote-provider.ts";
import { createRunnerApp } from "./runner-server.ts";
import { forEachSeed, pickInt, pickOne, simulationParams } from "../../lib/seeded.ts";
import { decodeScreenFrames, encodeScreenFrame, ScreenFrameDecoder, ScreenHub } from "./screen-hub.ts";
import { BrowserDriverError } from "./browser.ts";
import type { GuestBrowser } from "./provider.ts";

function fakeLease(computerId: string, onRelease: () => void): ComputerHandle {
  return {
    computerId,
    leaseId: "lease_test",
    exec: async () => ({ stdout: "", stderr: "", exitCode: 0, timedOut: false }),
    writeFile: async () => {},
    readFile: async () => new Uint8Array(),
    storeFile: async () => ({ key: "", size: 0, etag: "", updatedAt: 0, metadata: {} }),
    heartbeat: async () => {},
    release: async () => { onRelease(); },
  };
}

describe("ScreenHub", () => {
  it("revokes all non-controller viewers and purges buffered frames on human takeover", async () => {
    let now = 100_000;
    const { ctx } = await createTestApp({ now: () => now, modules: [] });
    const mock = new MockProvider();
    const tmp = await mkdtemp(join(tmpdir(), "botyard-hub-"));
    try {
      const guest = await mock.boot({ enabled: true, autoStart: false, memoryMiB: 1024, diskMiB: 64, distro: "alpine", network: true }, join(tmp, "disk.img"), new AbortController().signal);
      let leaseReleased = false;
      const hub = new ScreenHub(ctx, {
        getBrowser: () => guest.browser,
        acquireLease: async (botId) => fakeLease(`cmp_${botId}`, () => { leaseReleased = true; }),
        getTakeoverMaxMs: async () => 30 * 60_000,
        inactivityMs: 60_000,
      });

      // Bystander opens a live stream while idle and receives initial frame.
      const bystanderAbort = new AbortController();
      const bystanderStream = await hub.frames("cmp_bot1", "conv-1", { userId: "bystander", sessionId: "sess-bystander" }, bystanderAbort.signal);
      const bystanderReader = bystanderStream.getReader();
      const firstFrame = await bystanderReader.read();
      expect(firstFrame.done).toBe(false);
      expect(firstFrame.value?.jpeg?.byteLength).toBeGreaterThan(0);

      // Controller takes over: bystander stream MUST be revoked immediately, and non-controller attaches refused!
      const session = await hub.claim("cmp_bot1", "bot1", "conv-1", {
        userId: "alice",
        name: "Alice",
        controllerSession: "sess-alice",
        profile: "conversation",
        private: true,
      });
      expect(session.mode).toBe("human-control");
      expect(session.controller?.private).toBe(true);

      const closedCheck = await bystanderReader.read();
      expect(closedCheck.done).toBe(true);

      await expect(hub.frames("cmp_bot1", "conv-1", { userId: "bystander", sessionId: "sess-bystander" }, new AbortController().signal))
        .rejects.toMatchObject({ status: 403, code: "private_takeover" });

      // F8: Bystander calling get() during human-control does not see private URL/origin/title/targetId.
      const bystanderView = await hub.get("cmp_bot1", "conv-1", { userId: "bystander", sessionId: "sess-bystander" });
      expect(bystanderView?.mode).toBe("human-control");
      expect(bystanderView?.url).toBeUndefined();
      expect(bystanderView?.origin).toBeUndefined();
      expect(bystanderView?.title).toBeUndefined();
      const controllerView = await hub.get("cmp_bot1", "conv-1", { userId: "alice", sessionId: "sess-alice" });
      expect(controllerView?.url).toBeDefined();

      // F1 multi-process check: a second API process sharing DocumentStore refuses bystander frames()!
      const secondProcessHub = new ScreenHub(ctx, {
        getBrowser: () => guest.browser,
        acquireLease: async (botId) => fakeLease(`cmp_${botId}`, () => {}),
        getTakeoverMaxMs: async () => 30 * 60_000,
      });
      await expect(secondProcessHub.frames("cmp_bot1", "conv-1", { userId: "bystander", sessionId: "sess-bystander" }, new AbortController().signal))
        .rejects.toMatchObject({ status: 403, code: "private_takeover" });

      // Controller CAN open their own stream.
      const aliceAbort = new AbortController();
      const aliceStream = await hub.frames("cmp_bot1", "conv-1", { userId: "alice", sessionId: "sess-alice" }, aliceAbort.signal);
      aliceAbort.abort();
      await aliceStream.cancel().catch(() => {});

      // Advance clock 61s with no controller stream and no input -> auto-return!
      now += 61_000;
      await hub.tick();
      const after = await hub.get("cmp_bot1", "conv-1");
      expect(after?.mode).toBe("idle");
      expect(leaseReleased).toBe(true);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("enforces 30-min hard cap, DocumentStore CAS conflict, and crashed-API idle reload", async () => {
    let now = 500_000;
    const docs = new MemoryDocumentStore({ now: () => now });
    const objects = new MemoryObjectStore({ now: () => now });
    const { ctx } = await createTestApp({ now: () => now, docs, objects, modules: [] });
    const mock = new MockProvider();
    const tmp = await mkdtemp(join(tmpdir(), "botyard-hub2-"));
    try {
      const guest = await mock.boot({ enabled: true, autoStart: false, memoryMiB: 1024, diskMiB: 64, distro: "alpine", network: true }, join(tmp, "disk.img"), new AbortController().signal);
      const hub = new ScreenHub(ctx, {
        getBrowser: () => guest.browser,
        acquireLease: async (botId) => fakeLease(`cmp_${botId}`, () => {}),
        getTakeoverMaxMs: async () => 30 * 60_000,
        inactivityMs: 60_000,
      });

      // Watching a stopped computer answers not_running without booting.
      const offHub = new ScreenHub(ctx, {
        getBrowser: () => undefined,
        acquireLease: async () => { throw new Error("Must not acquire lease when watching"); },
        getTakeoverMaxMs: async () => 30 * 60_000,
      });
      await expect(offHub.frames("cmp_off", "conv-off", { userId: "u1", sessionId: "s1" }, new AbortController().signal))
        .rejects.toMatchObject({ code: "not_running" });

      await hub.claim("cmp_bot1", "bot1", "conv-1", {
        userId: "alice",
        name: "Alice",
        controllerSession: "sess-a",
        profile: "conversation",
      });

      // Second controller gets 409 conflict.
      await expect(hub.claim("cmp_bot1", "bot1", "conv-1", {
        userId: "bob",
        name: "Bob",
        controllerSession: "sess-b",
        profile: "conversation",
      })).rejects.toMatchObject({ status: 409, code: "control_conflict" });

      // Simulate crashed API reload on a fresh hub reading the mirrored DocumentStore doc -> reloads to idle!
      const restartedHub = new ScreenHub(ctx, {
        getBrowser: () => undefined,
        acquireLease: async (botId) => fakeLease(`cmp_${botId}`, () => {}),
        getTakeoverMaxMs: async () => 30 * 60_000,
      });
      const reloaded = await restartedHub.get("cmp_bot1", "conv-1");
      expect(reloaded?.mode).toBe("idle");
      expect(reloaded?.controller).toBeUndefined();

      // Even with an active stream, 30 min hard cap forces auto-return!
      const streamAbort = new AbortController();
      await hub.frames("cmp_bot1", "conv-1", { userId: "alice", sessionId: "sess-a" }, streamAbort.signal);
      now += 30 * 60_000 + 1_000;
      await hub.tick();
      expect((await hub.get("cmp_bot1", "conv-1"))?.mode).toBe("idle");
      streamAbort.abort();

      // Verify store mirror has CAS record.
      const stored = await docs.get<ScreenSession>(keys.computerScreens("cmp_bot1"), keys.screenSession("conv-1"));
      expect(stored?.data.mode).toBe("idle");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("fences runner-server & RemoteComputerProvider browser routes with incarnation, ownerSession, and controllerSession", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "botyard-runner-browser-"));
    try {
      const runner = await createRunnerApp({
        hostId: "runner-1",
        token: "runner-secret-token",
        dataDir: tmp,
        provider: new MockProvider(),
      });
      const remote = new RemoteComputerProvider({ allowInsecureHttp: true,
        urls: ["http://runner.local"],
        token: "runner-secret-token",
        fetch: (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          const req = new Request(url, init);
          return Promise.resolve(runner.app.fetch(req));
        },
      });

      const guest = await remote.boot(
        { enabled: true, autoStart: false, memoryMiB: 1024, diskMiB: 64, distro: "alpine", network: true },
        join(tmp, "disk.img"),
        new AbortController().signal,
        { computerId: "cmp_remote1", ownerSession: "api-session-1", incarnation: "inc-1" },
      );

      // Bot observes and opens a page over remote runner HTTP.
      const obs = await guest.browser!.act("conv-r1", { kind: "open", url: "https://example.org" }, { actor: "bot", epoch: 0 });
      expect(obs.origin).toBe("https://example.org");

      const shotObs = await guest.browser!.observe("conv-r1", { screenshot: true, fence: { actor: "bot", epoch: 0 } });
      expect(shotObs.screenshot?.byteLength).toBeGreaterThan(0);

      // Human takes control over remote runner with origin verification.
      const take = await guest.browser!.control("conv-r1", {
        action: "take",
        epoch: 1,
        controllerSession: "human-sess-1",
        userId: "u1",
        expectedOrigin: "https://example.org",
      });
      expect(take.epoch).toBe(1);

      // Stale bot act rejected with stale_fence (without killing RemoteGuest!).
      await expect(guest.browser!.act("conv-r1", { kind: "key", keys: "Enter" }, { actor: "bot", epoch: 0 }))
        .rejects.toMatchObject({ code: "stale_fence" });

      // F1: Unfenced frames() over runner-server during human-control is refused with 403 private_takeover!
      await expect(guest.browser!.frames("conv-r1", { signal: new AbortController().signal }))
        .rejects.toMatchObject({ code: "private_takeover" });

      // Binary frame stream works end-to-end through runner-server -> RemoteGuest with matching controller fence.
      const frameAbort = new AbortController();
      const stream = await guest.browser!.frames("conv-r1", {
        fence: { actor: "human", epoch: 1, controllerSession: "human-sess-1", userId: "u1" },
        signal: frameAbort.signal,
      });
      const reader = stream.getReader();
      const frame = (await reader.read()).value as ScreenFrame;
      expect(frame.jpeg?.byteLength).toBeGreaterThan(0);
      frameAbort.abort();
      await reader.cancel().catch(() => {});

      // Wrong incarnation on runner browser endpoint is refused with 409 stale_incarnation.
      const badFence = await runner.app.request("/v1/guests/cmp_remote1/browser/observe", {
        method: "POST",
        headers: {
          authorization: "Bearer runner-secret-token",
          "content-type": "application/json",
          "x-botyard-incarnation": "wrong-inc",
          "x-botyard-owner-session": "api-session-1",
        },
        body: JSON.stringify({ conversationId: "conv-r1", screenshot: false, fence: { actor: "bot", epoch: 0 } }),
      });
      expect(badFence.status).toBe(409);

      // Missing bearer token is refused with 401.
      const unauth = await runner.app.request("/v1/guests/cmp_remote1/browser/info?session=conv-r1");
      expect(unauth.status).toBe(401);

      await guest.stop();
      await runner.shutdown();
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("drops the takeover page from the session when a takeover ends abnormally, and sanitizes every stored URL (audit #2 H1/L4)", async () => {
    let now = 1_000_000;
    const docs = new MemoryDocumentStore({ now: () => now });
    const { ctx } = await createTestApp({ now: () => now, docs, objects: new MemoryObjectStore({ now: () => now }), modules: [] });
    const tmp = await mkdtemp(join(tmpdir(), "botyard-hub-abnormal-"));
    try {
      const guest = await new MockProvider().boot({ enabled: true, autoStart: false, memoryMiB: 1024, diskMiB: 64, distro: "alpine", network: true }, join(tmp, "disk.img"), new AbortController().signal);
      const hub = new ScreenHub(ctx, {
        getBrowser: () => guest.browser,
        acquireLease: async (botId) => fakeLease(`cmp_${botId}`, () => {}),
        getTakeoverMaxMs: async () => 30 * 60_000,
      });
      await guest.browser!.act("conv-1", { kind: "open", url: "https://idp.example/cb?code=oauth-secret" }, { actor: "bot", epoch: 0 });
      hub.registerTakeoverRequest("cmp_bot1", "conv-1", { requestId: "r1", url: "https://idp.example/cb?code=oauth-secret#x", origin: "https://idp.example", title: "Sign in" });
      const pending = await hub.get("cmp_bot1", "conv-1", { userId: "alice", sessionId: "sess-a" });
      expect(pending?.url).toBe("https://idp.example/cb");

      await hub.claim("cmp_bot1", "bot1", "conv-1", { userId: "alice", name: "Alice", controllerSession: "sess-a", profile: "conversation" });
      const controllerView = await hub.get("cmp_bot1", "conv-1", { userId: "alice", sessionId: "sess-a" });
      expect(controllerView?.url).toBe("https://idp.example/cb");

      await hub.onComputerStopped("cmp_bot1");
      const stored = await docs.get<ScreenSession & { owner?: string }>(keys.computerScreens("cmp_bot1"), keys.screenSession("conv-1"));
      expect(stored?.data.mode).toBe("idle");
      expect(stored?.data.url).toBeUndefined();
      expect(stored?.data.title).toBeUndefined();
      expect(stored?.data.targetId).toBeUndefined();
      // The hub's instance id is internal: it is stored but never returned.
      expect(stored?.data.owner).toBeTypeOf("string");
      const fresh = new ScreenHub(ctx, { getBrowser: () => undefined, acquireLease: async () => { throw new Error("unused"); }, getTakeoverMaxMs: async () => 30 * 60_000 });
      const reloaded = await fresh.get("cmp_bot1", "conv-1");
      expect(reloaded).not.toHaveProperty("owner");

      // Invalidation (Chromium gone mid-takeover) also clears the page before going idle.
      await hub.claim("cmp_bot1", "bot1", "conv-1", { userId: "alice", name: "Alice", controllerSession: "sess-a", profile: "conversation" });
      const entry = (hub as unknown as { sessions: Map<string, unknown> }).sessions.get("cmp_bot1::conv-1");
      await (hub as unknown as { endTakeoverOnInvalidation(e: unknown): Promise<void> }).endTakeoverOnInvalidation(entry);
      const afterInvalidation = await docs.get<ScreenSession>(keys.computerScreens("cmp_bot1"), keys.screenSession("conv-1"));
      expect(afterInvalidation?.data.mode).toBe("idle");
      expect(afterInvalidation?.data.url).toBeUndefined();
      expect(afterInvalidation?.data.title).toBeUndefined();
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("treats a crashed process's stale takeover mirror as expired, but refuses viewers on a live one or a handback (audit #2 M2/M4/M5)", async () => {
    let now = 50_000_000;
    const docs = new MemoryDocumentStore({ now: () => now });
    const { ctx } = await createTestApp({ now: () => now, docs, objects: new MemoryObjectStore({ now: () => now }), modules: [] });
    const tmp = await mkdtemp(join(tmpdir(), "botyard-hub-stale-"));
    try {
      const guest = await new MockProvider().boot({ enabled: true, autoStart: false, memoryMiB: 1024, diskMiB: 64, distro: "alpine", network: true }, join(tmp, "disk.img"), new AbortController().signal);
      const hub = new ScreenHub(ctx, {
        getBrowser: () => guest.browser,
        acquireLease: async (botId) => fakeLease(`cmp_${botId}`, () => {}),
        getTakeoverMaxMs: async () => 30 * 60_000,
      });
      const pk = keys.computerScreens("cmp_bot1");
      const sk = keys.screenSession("conv-1");
      const base = { computerId: "cmp_bot1", conversationId: "conv-1", profile: "conversation" as const, epoch: 4, width: 1280, height: 800 };
      // A crashed process's takeover from 31 minutes ago, never expired by the store (no expiresAt).
      await docs.put(pk, sk, { ...base, mode: "human-control", controller: { userId: "bob", name: "Bob", since: now - 31 * 60_000, private: true }, updatedAt: now - 31 * 60_000, owner: "dead-process" });
      const viewer = await hub.frames("cmp_bot1", "conv-1", { userId: "carol", sessionId: "sess-c" }, new AbortController().signal);
      await viewer.cancel();
      expect((await docs.get<ScreenSession>(pk, sk))?.data.mode).toBe("idle");

      // A live takeover on another process: refused, and claiming here conflicts even for the same user.
      const live = await docs.get(pk, sk);
      await docs.put(pk, sk, { ...base, mode: "human-control", controller: { userId: "dana", name: "Dana", since: now, private: true }, updatedAt: now, owner: "other-process" }, { condition: { version: live!.version } });
      await expect(new ScreenHub(ctx, { getBrowser: () => guest.browser, acquireLease: async (b) => fakeLease(`cmp_${b}`, () => {}), getTakeoverMaxMs: async () => 30 * 60_000 })
        .frames("cmp_bot1", "conv-1", { userId: "carol", sessionId: "sess-c2" }, new AbortController().signal))
        .rejects.toMatchObject({ status: 403, code: "private_takeover" });
      await expect(hub.claim("cmp_bot1", "bot1", "conv-1", { userId: "dana", name: "Dana", controllerSession: "sess-d2", profile: "conversation" }))
        .rejects.toMatchObject({ status: 409, code: "control_conflict" });
      // The failed claim did not leave the driver in human-control.
      expect((await guest.browser!.info("conv-1")).mode).toBe("idle");

      // A handback in progress on another process is private too.
      const live2 = await docs.get(pk, sk);
      await docs.put(pk, sk, { ...base, mode: "returning-to-bot", updatedAt: now, owner: "other-process" }, { condition: { version: live2!.version } });
      await expect(new ScreenHub(ctx, { getBrowser: () => guest.browser, acquireLease: async (b) => fakeLease(`cmp_${b}`, () => {}), getTakeoverMaxMs: async () => 30 * 60_000 })
        .frames("cmp_bot1", "conv-1", { userId: "carol", sessionId: "sess-c3" }, new AbortController().signal))
        .rejects.toMatchObject({ status: 403, code: "private_takeover" });
      now += 2 * 60_000;
      const later = await new ScreenHub(ctx, { getBrowser: () => guest.browser, acquireLease: async (b) => fakeLease(`cmp_${b}`, () => {}), getTakeoverMaxMs: async () => 30 * 60_000 })
        .frames("cmp_bot1", "conv-1", { userId: "carol", sessionId: "sess-c4" }, new AbortController().signal);
      await later.cancel();
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("shows the bystander view without a matching session, caches browser info, and expires stale takeover requests (audit #2 L3/L6/L7)", async () => {
    let now = 9_000_000;
    const { ctx } = await createTestApp({ now: () => now, modules: [] });
    const tmp = await mkdtemp(join(tmpdir(), "botyard-hub-misc-"));
    try {
      const guest = await new MockProvider().boot({ enabled: true, autoStart: false, memoryMiB: 1024, diskMiB: 64, distro: "alpine", network: true }, join(tmp, "disk.img"), new AbortController().signal);
      let infoCalls = 0;
      const browser = guest.browser!;
      const counted = { ...browser, info: (...args: Parameters<typeof browser.info>) => { infoCalls++; return browser.info(...args); } };
      const hub = new ScreenHub(ctx, {
        getBrowser: () => counted,
        acquireLease: async (botId) => fakeLease(`cmp_${botId}`, () => {}),
        getTakeoverMaxMs: async () => 30 * 60_000,
      });
      await browser.act("conv-1", { kind: "open", url: "https://example.org/" }, { actor: "bot", epoch: 0 });
      await hub.claim("cmp_bot1", "bot1", "conv-1", { userId: "alice", name: "Alice", controllerSession: "sess-a", profile: "conversation" });
      expect((await hub.get("cmp_bot1", "conv-1", { userId: "alice" }))?.url).toBeUndefined();
      expect((await hub.get("cmp_bot1", "conv-1", { userId: "alice", sessionId: "sess-other" }))?.url).toBeUndefined();
      expect((await hub.get("cmp_bot1", "conv-1", { userId: "alice", sessionId: "sess-a" }))?.url).toBe("https://example.org/");

      infoCalls = 0;
      await hub.get("cmp_bot1", "conv-1");
      await hub.get("cmp_bot1", "conv-1");
      now += 500;
      await hub.get("cmp_bot1", "conv-1");
      expect(infoCalls).toBe(0);
      now += 600;
      await hub.get("cmp_bot1", "conv-1");
      expect(infoCalls).toBe(1);

      hub.registerTakeoverRequest("cmp_bot1", "conv-2", { requestId: "r2", origin: "https://example.org" });
      const entries = (hub as unknown as { sessions: Map<string, { pendingTakeover?: unknown }> }).sessions;
      now += 5 * 60_000 + 1;
      await hub.tick();
      expect(entries.get("cmp_bot1::conv-2")?.pendingTakeover).toBeUndefined();
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("refuses cleartext runner URLs off loopback unless explicitly allowed, and has no unconditional force on the wire (audit #1 M4)", async () => {
    expect(() => assertRunnerUrlsSecure(["http://runner-0.botyard-runner.svc.cluster.local:8080"], false)).toThrow(/BOTYARD_RUNNER_ALLOW_INSECURE_HTTP/);
    expect(() => new RemoteComputerProvider({ urls: ["http://10.0.0.5:8080"], token: "t" })).toThrow(/plain http/);
    for (const ok of ["https://runner.example", "http://127.0.0.1:9000", "http://localhost:9000", "http://[::1]:9000"]) {
      expect(() => assertRunnerUrlsSecure([ok], false)).not.toThrow();
    }
    expect(() => assertRunnerUrlsSecure(["http://10.0.0.5:8080"], true)).not.toThrow();

    const tmp = await mkdtemp(join(tmpdir(), "botyard-runner-force-"));
    try {
      const runner = await createRunnerApp({ hostId: "runner-1", token: "runner-secret-token", dataDir: tmp, provider: new MockProvider() });
      const remote = new RemoteComputerProvider({
        urls: ["http://127.0.0.1:1"],
        token: "runner-secret-token",
        fetch: (input, init) => Promise.resolve(runner.app.fetch(new Request(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, init))),
      });
      const guest = await remote.boot(
        { enabled: true, autoStart: false, memoryMiB: 1024, diskMiB: 64, distro: "alpine", network: true },
        join(tmp, "disk.img"),
        new AbortController().signal,
        { computerId: "cmp_force", ownerSession: "api-1", incarnation: "inc-1" },
      );
      const take = await guest.browser!.control("conv-f", { action: "take", epoch: 1, controllerSession: "ctl", userId: "u1" });
      const headers = {
        authorization: "Bearer runner-secret-token",
        "content-type": "application/json",
        "x-botyard-incarnation": "inc-1",
        "x-botyard-owner-session": "api-1",
      };
      // A wire `force` is no longer a thing: without the controller's identity the return is refused.
      const forced = await runner.app.request("/v1/guests/cmp_force/browser/control", {
        method: "POST", headers,
        body: JSON.stringify({ conversationId: "conv-f", action: "return", epoch: take.epoch, force: true, incarnation: "inc-1", ownerSession: "api-1" }),
      });
      expect(forced.status).toBe(409);
      // Orphan reconciliation goes through, but only on the exact epoch.
      await expect(guest.browser!.control("conv-f", { action: "return", epoch: take.epoch + 5, force: true })).rejects.toMatchObject({ code: "stale_fence" });
      await guest.browser!.control("conv-f", { action: "return", epoch: take.epoch, force: true });
      expect((await guest.browser!.info("conv-f")).mode).toBe("idle");
      await guest.stop();
      await runner.shutdown();
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("never caches or leaks private takeover metadata when an idle hub reads a driver controlled by another process", async () => {
    let now = 1_000_000;
    const { ctx } = await createTestApp({ now: () => now, modules: [] });
    const mock = new MockProvider();
    const tmp = await mkdtemp(join(tmpdir(), "botyard-hub-priv-"));
    try {
      const guest = await mock.boot({ enabled: true, autoStart: false, memoryMiB: 1024, diskMiB: 64, distro: "alpine", network: true }, join(tmp, "disk.img"), new AbortController().signal);
      const browser = guest.browser!;
      const hub = new ScreenHub(ctx, {
        getBrowser: () => browser,
        acquireLease: async () => fakeLease("cmp_bot1", () => {}),
        getTakeoverMaxMs: async () => 30 * 60_000,
      });

      // Hub creates an idle entry first (e.g. a bystander watched before takeover on another API process).
      hub.registerTakeoverRequest("cmp_bot1", "conv-p", {
        requestId: "req-1",
        url: "https://public.example/",
        origin: "https://public.example",
        title: "Public",
      });

      // Another hub process claims takeover directly on the shared driver and navigates to a private URL.
      await browser.control("conv-p", { action: "take", epoch: 1, controllerSession: "other-sess", userId: "u-owner" });
      const origInfo = browser.info.bind(browser);
      browser.info = async (convId, opts) => ({
        ...(await origInfo(convId, opts)),
        mode: "human-control",
        url: "https://bank.example/secret-account",
        origin: "https://bank.example",
        title: "Private Bank Dashboard",
        targetId: "tgt-secret",
      });

      now += 2_000;
      const view = await hub.get("cmp_bot1", "conv-p", { userId: "u-bystander", sessionId: "bystander-sess" });
      expect(view).not.toBeNull();
      expect(view?.url).toBeUndefined();
      expect(view?.origin).toBeUndefined();
      expect(view?.title).toBeUndefined();
      expect(view?.targetId).toBeUndefined();

      // A second GET within the 1s INFO_CACHE_MS window must stay stripped (never revert to cached metadata).
      now += 200;
      const view2 = await hub.get("cmp_bot1", "conv-p", { userId: "u-bystander", sessionId: "bystander-sess" });
      expect(view2?.url).toBeUndefined();
      expect(view2?.origin).toBeUndefined();
      expect(view2?.title).toBeUndefined();
      expect(view2?.targetId).toBeUndefined();
      await guest.stop();
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  /** A browser whose screencast the test drives: each frames() call returns `nextUpstream()`'s stream or error. */
  function scriptedFrames(nextUpstream: () => ReadableStream<ScreenFrame> | Error) {
    let calls = 0;
    const browser = {
      frames: async () => {
        calls++;
        const next = nextUpstream();
        if (next instanceof Error) throw next;
        return next;
      },
      info: async () => ({ mode: "idle" as const, epoch: 0 }),
    } as unknown as GuestBrowser;
    return { browser, calls: () => calls };
  }
  const frameOf = (seq: number): ScreenFrame => ({ seq, w: 1280, h: 800, ts: 0, mode: "idle", jpeg: new Uint8Array([0xff, 0xd8, 0xff]) });
  async function readUntilDone(reader: ReadableStreamDefaultReader<ScreenFrame>, limitMs = 1_000) {
    const frames: ScreenFrame[] = [];
    const deadline = Date.now() + limitMs;
    for (;;) {
      const next = await Promise.race([reader.read(), new Promise<"timeout">((r) => setTimeout(() => r("timeout"), Math.max(1, deadline - Date.now())))]);
      if (next === "timeout") return { frames, done: false };
      if (next.done) return { frames, done: true };
      frames.push(next.value);
    }
  }

  it("ends viewers' streams when the upstream screencast fails or ends, instead of heartbeating a blank screen", async () => {
    const { ctx } = await createTestApp({ modules: [] });
    let mode: "fail" | "end-after-frame" = "fail";
    const { browser, calls } = scriptedFrames(() => {
      if (mode === "fail") return new BrowserDriverError("protocol", "Screencast is not supported.");
      return new ReadableStream<ScreenFrame>({
        start(controller) {
          controller.enqueue(frameOf(1));
          // Chromium dies after the first frame.
          setTimeout(() => controller.close(), 5);
        },
      });
    });
    const hub = new ScreenHub(ctx, {
      getBrowser: () => browser,
      acquireLease: async () => { throw new Error("watching never leases"); },
      getTakeoverMaxMs: async () => 30 * 60_000,
      heartbeatMs: 2,
    });

    const failed = await hub.frames("cmp_x", "conv-1", { userId: "u", sessionId: "s" }, new AbortController().signal);
    const first = await readUntilDone(failed.getReader());
    expect(first.done).toBe(true);
    expect(first.frames.every((f) => f.heartbeat)).toBe(true);

    mode = "end-after-frame";
    const a = await hub.frames("cmp_x", "conv-1", { userId: "u", sessionId: "s" }, new AbortController().signal);
    const b = await hub.frames("cmp_x", "conv-1", { userId: "v", sessionId: "t" }, new AbortController().signal);
    const [ra, rb] = await Promise.all([readUntilDone(a.getReader()), readUntilDone(b.getReader())]);
    expect(ra.done && rb.done).toBe(true);
    expect(ra.frames.some((f) => f.seq === 1 && !f.heartbeat)).toBe(true);
    // One shared upstream per conversation, restarted once for the reconnect.
    expect(calls()).toBe(2);
    // The dead upstream's frame is not handed to the next viewer as current.
    const c = await hub.frames("cmp_x", "conv-1", { userId: "u", sessionId: "s" }, new AbortController().signal);
    const rc = await readUntilDone(c.getReader());
    expect(rc.done).toBe(true);
    expect(calls()).toBe(3);
  });

  it("surfaces a browser that cannot start for lack of memory as a refusal until the computer stops", async () => {
    const { ctx } = await createTestApp({ modules: [] });
    const { browser, calls } = scriptedFrames(() => new BrowserDriverError(
      "insufficient_memory",
      "This computer has 256 MiB of memory. Browser automation needs at least 512 MiB (1024 MiB recommended).",
    ));
    const hub = new ScreenHub(ctx, {
      getBrowser: () => browser,
      acquireLease: async () => { throw new Error("watching never leases"); },
      getTakeoverMaxMs: async () => 30 * 60_000,
      heartbeatMs: 60_000,
    });
    const viewer = await hub.frames("cmp_small", "conv-1", { userId: "u", sessionId: "s" }, new AbortController().signal);
    expect((await readUntilDone(viewer.getReader())).done).toBe(true);
    await expect(hub.frames("cmp_small", "conv-1", { userId: "u", sessionId: "s" }, new AbortController().signal))
      .rejects.toMatchObject({ status: 422, code: "insufficient_memory", message: expect.stringContaining("at least 512 MiB") });
    expect(calls()).toBe(1);
    await hub.onComputerStopped("cmp_small");
    const retry = await hub.frames("cmp_small", "conv-1", { userId: "u", sessionId: "s" }, new AbortController().signal);
    await retry.cancel();
    expect(calls()).toBe(2);
  });

  it("keeps viewers attached when the hub itself restarts the upstream (the last viewer leaving stops it quietly)", async () => {
    const { ctx } = await createTestApp({ modules: [] });
    const { browser } = scriptedFrames(() => new ReadableStream<ScreenFrame>({ start(controller) { controller.enqueue(frameOf(1)); } }));
    const hub = new ScreenHub(ctx, {
      getBrowser: () => browser,
      acquireLease: async () => { throw new Error("watching never leases"); },
      getTakeoverMaxMs: async () => 30 * 60_000,
      heartbeatMs: 5,
    });
    const ac = new AbortController();
    const reader = (await hub.frames("cmp_y", "conv-1", { userId: "u", sessionId: "s" }, ac.signal)).getReader();
    const live = await readUntilDone(reader, 50);
    // Upstream alive: the viewer keeps getting frames and heartbeats.
    expect(live.done).toBe(false);
    expect(live.frames.length).toBeGreaterThan(1);
    ac.abort();
    expect((await readUntilDone(reader)).done).toBe(true);
  });

  it("forwards the resolved browser profile on frames() before any control claim", async () => {
    const { ctx } = await createTestApp({ modules: [] });
    const seenProfiles: Array<string | undefined> = [];
    const browser = {
      frames: async (_convId: string, options: { profile?: string }) => {
        seenProfiles.push(options.profile);
        return new ReadableStream<ScreenFrame>({ start(controller) { controller.enqueue(frameOf(1)); } });
      },
      info: async () => ({ mode: "idle" as const, epoch: 0 }),
    } as unknown as GuestBrowser;
    const hub = new ScreenHub(ctx, {
      getBrowser: () => browser,
      acquireLease: async () => { throw new Error("watching never leases"); },
      getTakeoverMaxMs: async () => 30 * 60_000,
      heartbeatMs: 60_000,
    });
    const ac = new AbortController();
    const reader = (await hub.frames("cmp_bot_prof", "conv-prof", { userId: "u", sessionId: "s" }, ac.signal, { profile: "bot" })).getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(seenProfiles).toEqual(["bot"]);
    ac.abort();
  });

  it("maps BrowserDriverError(input_timeout) from browser.input to HTTP 504 input_timeout", async () => {
    const { ctx } = await createTestApp({ modules: [] });
    const browser = {
      control: async () => ({ mode: "human-control" as const, epoch: 1, origin: "https://example.com", url: "https://example.com/", title: "Ex" }),
      info: async () => ({ mode: "human-control" as const, epoch: 1 }),
      input: async () => {
        throw new BrowserDriverError("input_timeout", "The page was busy and didn't accept that input. Try again.");
      },
    } as unknown as GuestBrowser;
    const hub = new ScreenHub(ctx, {
      getBrowser: () => browser,
      acquireLease: async () => ({ computerId: "cmp_timeout", leaseId: "l1", release: async () => {} } as unknown as ComputerHandle),
      getTakeoverMaxMs: async () => 30 * 60_000,
      heartbeatMs: 60_000,
    });
    const session = await hub.claim("cmp_timeout", "bot_1", "conv-to", {
      userId: "u1",
      name: "Alice",
      controllerSession: "s1",
      profile: "conversation",
    });
    await expect(
      hub.input("cmp_timeout", "conv-to", {
        userId: "u1",
        controllerSession: "s1",
        epoch: session.epoch,
        events: [{ t: "down", b: 0, x: 0.5, y: 0.5 }],
      }),
    ).rejects.toMatchObject({ status: 504, code: "input_timeout" });
    await hub.onComputerStopped("cmp_timeout");
  });

  it("closes a controller viewer when the upstream stream ends mid-takeover even if browser.info() still reports human-control", async () => {
    const { ctx } = await createTestApp({ modules: [] });
    let endUpstream: (() => void) | undefined;
    const browser = {
      frames: async () => new ReadableStream<ScreenFrame>({
        start(controller) {
          controller.enqueue({ ...frameOf(1), mode: "human-control" });
          endUpstream = () => controller.close();
        },
      }),
      control: async () => ({
        mode: "human-control" as const,
        epoch: 1,
        url: "https://example.com/",
        origin: "https://example.com",
        title: "Example",
        targetId: "t1",
      }),
      info: async () => ({
        mode: "human-control" as const,
        epoch: 1,
        url: "https://example.com/",
        origin: "https://example.com",
        title: "Example",
        targetId: "t1",
      }),
    } as unknown as GuestBrowser;
    const hub = new ScreenHub(ctx, {
      getBrowser: () => browser,
      acquireLease: async () => fakeLease("cmp_ctl", () => {}),
      getTakeoverMaxMs: async () => 30 * 60_000,
      heartbeatMs: 5,
    });

    await hub.claim("cmp_ctl", "bot-1", "conv-ctl", {
      userId: "alice",
      name: "Alice",
      controllerSession: "sess-alice",
      profile: "conversation",
      private: true,
    });
    const ac = new AbortController();
    const stream = await hub.frames("cmp_ctl", "conv-ctl", { userId: "alice", sessionId: "sess-alice" }, ac.signal);
    const reader = stream.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(first.value?.seq).toBe(1);

    // Upstream unexpectedly closes while browser.info() still reports human-control.
    endUpstream?.();
    const drained = await readUntilDone(reader, 500);
    expect(drained.done).toBe(true);
    // Session remains in human-control so the controller can reconnect cleanly without losing control.
    const session = await hub.get("cmp_ctl", "conv-ctl", { userId: "alice", sessionId: "sess-alice" });
    expect(session?.mode).toBe("human-control");
    ac.abort();
    await hub.onComputerStopped("cmp_ctl");
  });
});

/** The straightforward decoder the streaming one must agree with: whole input in one buffer, records in order. */
function referenceDecode(bytes: Uint8Array): { frames: ScreenFrame[]; error?: string } {
  const frames: ScreenFrame[] = [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 0;
  while (bytes.byteLength - offset >= 4) {
    const headerLen = view.getUint32(offset, false);
    if (headerLen > 64 * 1024) return { frames, error: "Frame header too large." };
    if (bytes.byteLength - offset < 8 + headerLen) break;
    const jpegLen = view.getUint32(offset + 4 + headerLen, false);
    if (jpegLen > 8 * 1024 * 1024) return { frames, error: "Frame payload too large." };
    if (bytes.byteLength - offset < 8 + headerLen + jpegLen) break;
    const header = JSON.parse(Buffer.from(bytes.subarray(offset + 4, offset + 4 + headerLen)).toString("utf8")) as ScreenFrame;
    const jpeg = bytes.slice(offset + 8 + headerLen, offset + 8 + headerLen + jpegLen);
    frames.push({ ...header, ...(jpegLen > 0 ? { jpeg } : {}) });
    offset += 8 + headerLen + jpegLen;
  }
  return { frames };
}

function streamOf(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  let i = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i < chunks.length) controller.enqueue(chunks[i++]!);
      else controller.close();
    },
  });
}

async function readAll(stream: ReadableStream<ScreenFrame>): Promise<{ frames: ScreenFrame[]; error?: string }> {
  const frames: ScreenFrame[] = [];
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return { frames };
      frames.push(value);
    }
  } catch (error) {
    return { frames, error: error instanceof Error ? error.message : String(error) };
  }
}

const normalize = (frames: ScreenFrame[]) => frames.map((f) => ({ ...f, ...(f.jpeg ? { jpeg: Buffer.from(f.jpeg).toString("hex") } : {}) }));

describe("screen frame encoding", () => {
  // Random frame sequences cut into random chunks (single bytes, header-splitting cuts, many records per chunk,
  // empty chunks), sometimes ending in a truncated record or an oversized length. The streaming decoder must
  // produce exactly what the reference decoder produces from the whole input at once.
  // BOTYARD_BROWSER_DECODE_SEED / _RUNS / _STEPS replay or widen it.
  const decodeSim = simulationParams("BOTYARD_BROWSER_DECODE", { runs: 150, steps: 12 });
  it("decodes any chunking of a frame stream exactly like the reference decoder", async () => {
    await forEachSeed("BOTYARD_BROWSER_DECODE", decodeSim, async (_seed, random) => {
      const modes = ["idle", "bot-active", "human-control"] as const;
      const parts: Uint8Array[] = [];
      for (let i = 0, n = pickInt(random, decodeSim.steps + 1); i < n; i++) {
        const jpegLen = pickOne(random, [0, 1, 3, 17, 200, 70_000]);
        const jpeg = new Uint8Array(jpegLen);
        for (let b = 0; b < jpegLen; b += 97) jpeg[b] = pickInt(random, 256);
        parts.push(encodeScreenFrame({
          seq: i + 1,
          w: 960,
          h: 600,
          ts: 1_000 + i,
          mode: pickOne(random, modes),
          ...(random() < 0.7 ? { url: `https://example.com/${"é".repeat(pickInt(random, 4))}${i}` } : {}),
          ...(random() < 0.5 ? { title: "Ünïcode title" } : {}),
          ...(random() < 0.2 ? { heartbeat: true } : {}),
          ...(jpegLen > 0 ? { jpeg } : {}),
        }));
      }
      const tail = random();
      if (tail < 0.1) parts.push(new Uint8Array([0, 0, 0, 5, 123]));
      else if (tail < 0.15) parts.push(new Uint8Array([0, 1, 0, 1, 0]));
      else if (tail < 0.2) parts.push(new Uint8Array([0, 0, 0, 2, 123, 125, 0x7f, 0, 0, 0]));
      const bytes = Buffer.concat(parts);
      const chunks: Uint8Array[] = [];
      for (let offset = 0; offset < bytes.byteLength;) {
        const pick = random();
        const size = pick < 0.2 ? 1 : pick < 0.35 ? pickInt(random, 9) : pick < 0.7 ? 1 + pickInt(random, 64) : 1 + pickInt(random, 100_000);
        chunks.push(bytes.subarray(offset, offset + size));
        offset += size;
      }
      const expected = referenceDecode(bytes);
      const actual = await readAll(decodeScreenFrames(streamOf(chunks)));
      expect(normalize(actual.frames)).toEqual(normalize(expected.frames));
      expect(actual.error).toBe(expected.error);
    });
  });

  it("decodes a long stream in linear time, however finely it is chunked", () => {
    const frame = encodeScreenFrame({ seq: 1, w: 960, h: 600, ts: 1, mode: "idle", jpeg: new Uint8Array(60_000) });
    const decoder = new ScreenFrameDecoder();
    let decoded = 0;
    const started = performance.now();
    for (let i = 0; i < 100; i++) {
      for (let offset = 0; offset < frame.byteLength; offset += 1_024) {
        decoder.push(frame.subarray(offset, offset + 1_024));
        while (decoder.next()) decoded++;
      }
    }
    expect(decoded).toBe(100);
    // Quadratic re-concatenation took tens of milliseconds per frame here; linear decoding takes well under one.
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("encodes a frame object once however many viewers it is fanned out to", () => {
    const frame: ScreenFrame = { seq: 1, w: 960, h: 600, ts: 1, mode: "idle", url: "https://example.com/", jpeg: new Uint8Array([1, 2, 3]) };
    const first = encodeScreenFrame(frame);
    expect(encodeScreenFrame(frame)).toBe(first);
    const copy = encodeScreenFrame({ ...frame });
    expect(copy).not.toBe(first);
    expect(Buffer.from(copy).equals(Buffer.from(first))).toBe(true);
  });
});
