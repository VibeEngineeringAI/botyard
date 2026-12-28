import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { keys, type OpenRouterConnectStart, type Provider, type PublicProvider, type Viewer } from "@botyard/core";
import { createTestApp, type BotyardApp, type CreateAppOptions } from "../../app.ts";
import { TEST_VIEWER_HEADER } from "../../lib/auth.ts";
import { secretAad } from "../../lib/secret-rotation.ts";
import bots from "./index.ts";

const apps: BotyardApp[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) await app.close();
});

const adminA: Viewer = { userId: "usr_alice", role: "admin", name: "Alice", email: "alice@example.org", via: "session" };
const adminB: Viewer = { userId: "usr_bob", role: "admin", name: "Bob", email: "bob@example.org", via: "session" };
const member: Viewer = { userId: "usr_carol", role: "member", name: "Carol", email: "carol@example.org", via: "session" };

async function setup(options: CreateAppOptions = {}) {
  const a = await createTestApp({
    modules: [bots],
    testViewers: true,
    config: {
      publicUrl: "https://botyard.example.com",
      env: {
        BOTYARD_SEED: "off",
        BOTYARD_TRUSTED_ORIGINS: "http://localhost:8787,http://192.168.1.50:8787,http://127.0.0.1:8787",
      },
      ...options.config,
    },
    ...options,
  });
  apps.push(a);

  const post = (path: string, body: object, viewer: Viewer = adminA, headers: Record<string, string> = {}) =>
    a.app.request(path, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [TEST_VIEWER_HEADER]: JSON.stringify(viewer),
        ...headers,
      },
      body: JSON.stringify(body),
    });

  return { ...a, post };
}

describe("Connect with OpenRouter", () => {
  it("runs S256 PKCE redirect flow, stores encrypted verifier and key, and creates uniquely named providers", async () => {
    let clock = 1_700_000_000_000;
    const { ctx, post } = await setup({ now: () => clock });
    const events: unknown[] = [];
    ctx.events.subscribe(e => events.push(e));
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    const startRes = await post("/api/providers/openrouter/connect", { origin: "https://botyard.example.com" });
    expect(startRes.status).toBe(200);
    const started = (await startRes.json()) as OpenRouterConnectStart;
    expect(started.mode).toBe("redirect");
    expect(started.expiresAt).toBe(clock + 10 * 60_000);

    const authUrl = new URL(started.url);
    expect(authUrl.origin + authUrl.pathname).toBe("https://openrouter.ai/auth");
    expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authUrl.searchParams.get("key_label")).toBe("Botyard");
    expect(authUrl.searchParams.get("state")).toBe(started.state);
    expect(authUrl.searchParams.get("callback_url")).toBe("https://botyard.example.com/models/providers");
    const challenge = authUrl.searchParams.get("code_challenge")!;
    expect(challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);

    // Verifier is stored encrypted with state-bound AAD, never in plaintext.
    const storedState = await ctx.docs.get<{ verifierEnc: string; userId: string }>(keys.openRouterConnect(started.state), "state");
    expect(storedState).toBeTruthy();
    expect(storedState!.data.userId).toBe(adminA.userId);
    expect(() => ctx.secrets.decrypt(storedState!.data.verifierEnc, { aad: JSON.stringify(["openrouter.connect.verifier", "other-state"]) })).toThrow();

    const secretKey = "sk-or-v1-super-secret-oauth-key";
    let exchangedBody: Record<string, unknown> | undefined;
    let seenUrl = "";
    let seenRedirect: RequestRedirect | undefined;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      seenUrl = String(input);
      seenRedirect = init?.redirect;
      exchangedBody = JSON.parse(String(init?.body));
      return Response.json({ key: secretKey, user_id: "or_user_1" });
    });

    const finishRes = await post("/api/providers/openrouter/connect/finish", { state: started.state, code: "auth-code-123" });
    expect(finishRes.status).toBe(200);
    const created = (await finishRes.json()) as PublicProvider;
    expect(created).toMatchObject({ name: "OpenRouter", kind: "openrouter", baseUrl: "https://openrouter.ai/api/v1", hasApiKey: true });
    expect(seenUrl).toBe("https://openrouter.ai/api/v1/auth/keys");
    expect(seenRedirect).toBe("manual");
    expect(exchangedBody?.code).toBe("auth-code-123");
    expect(exchangedBody?.code_challenge_method).toBe("S256");
    const computedChallenge = createHash("sha256").update(String(exchangedBody?.code_verifier)).digest("base64url");
    expect(computedChallenge).toBe(challenge);

    // The key is encrypted at rest and never appears in any response, log, or event.
    expect(JSON.stringify(created)).not.toContain(secretKey);
    expect(JSON.stringify(events)).not.toContain(secretKey);
    expect(JSON.stringify(logSpy.mock.calls)).not.toContain(secretKey);
    expect(events).toContainEqual({ type: "models.changed" });
    const storedProvider = await ctx.docs.get<Provider>(keys.workspace, keys.provider(created.id));
    expect(ctx.secrets.decrypt(storedProvider!.data.apiKeyEnc!, { aad: secretAad.provider(created.id) })).toBe(secretKey);

    // A second finish for the same state fails.
    const replay = await post("/api/providers/openrouter/connect/finish", { state: started.state, code: "auth-code-123" });
    expect(replay.status).toBe(400);
    expect((await replay.json()).error.code).toBe("invalid_state");

    // Connecting a second time picks "OpenRouter 2".
    const start2 = (await (await post("/api/providers/openrouter/connect", { origin: "http://localhost:8787" })).json()) as OpenRouterConnectStart;
    expect(start2.mode).toBe("redirect");
    const created2 = (await (await post("/api/providers/openrouter/connect/finish", { state: start2.state, code: "code-2" })).json()) as PublicProvider;
    expect(created2.name).toBe("OpenRouter 2");
  });

  it("updates an existing OpenRouter provider, clears its model cache, and never uses its custom baseUrl for token exchange", async () => {
    const { app, ctx, post } = await setup();
    const created = (await (await post("/api/providers", {
      name: "Custom OR",
      kind: "openrouter",
      baseUrl: "https://proxy.example.test/v1",
      apiKey: "old-key",
    })).json()) as PublicProvider;

    const seen: { url: string; auth: string | null }[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      seen.push({ url, auth: new Headers(init?.headers).get("authorization") });
      if (url === "https://openrouter.ai/api/v1/auth/keys") {
        return Response.json({ key: "sk-or-new-key" });
      }
      return Response.json({ data: [{ id: "m1" }] });
    });

    // Populate model cache with old key.
    const models1 = await app.request(`/api/providers/${created.id}/models`, { headers: { [TEST_VIEWER_HEADER]: JSON.stringify(adminA) } });
    expect(models1.status).toBe(200);
    expect(seen.at(-1)).toEqual({ url: "https://proxy.example.test/v1/models/user", auth: "Bearer old-key" });

    // Start + finish targeting providerId.
    const started = (await (await post("/api/providers/openrouter/connect", {
      origin: "https://botyard.example.com",
      providerId: created.id,
    })).json()) as OpenRouterConnectStart;
    const finished = await post("/api/providers/openrouter/connect/finish", { state: started.state, code: "code-update" });
    expect(finished.status).toBe(200);
    expect((await finished.json()).id).toBe(created.id);
    // Token exchange ALWAYS hits the fixed OpenRouter URL, never proxy.example.test.
    expect(seen.at(-1)!.url).toBe("https://openrouter.ai/api/v1/auth/keys");

    // Model cache was cleared, so the next GET /models fetches with the new key.
    const models2 = await app.request(`/api/providers/${created.id}/models`, { headers: { [TEST_VIEWER_HEADER]: JSON.stringify(adminA) } });
    expect(models2.status).toBe(200);
    expect(seen.at(-1)).toEqual({ url: "https://proxy.example.test/v1/models/user", auth: "Bearer sk-or-new-key" });

    const stored = await ctx.docs.get<Provider>(keys.workspace, keys.provider(created.id));
    expect(ctx.secrets.decrypt(stored!.data.apiKeyEnc!, { aad: secretAad.provider(created.id) })).toBe("sk-or-new-key");
  });

  it("refuses missing or non-openrouter providerId and unaccepted origins", async () => {
    const { post } = await setup();
    const oai = (await (await post("/api/providers", { name: "OpenAI", kind: "openai" })).json()) as PublicProvider;

    expect((await post("/api/providers/openrouter/connect", { providerId: "prv_missing" })).status).toBe(404);
    expect((await post("/api/providers/openrouter/connect", { providerId: oai.id })).status).toBe(400);

    for (const badOrigin of ["https://evil.example", "http://evil.local:8787", "https://botyard.example.com/path", "javascript:alert(1)", ""]) {
      const res = await post("/api/providers/openrouter/connect", { origin: badOrigin });
      expect(res.status, badOrigin).toBe(400);
    }
  });

  it("uses code mode without callback_url or state for HTTP LAN origins, 127.0.0.1, or omitted origin, and allows up to 5 tries", async () => {
    const { post } = await setup();

    for (const body of [{}, { origin: "http://192.168.1.50:8787" }, { origin: "http://127.0.0.1:8787" }]) {
      const started = (await (await post("/api/providers/openrouter/connect", body)).json()) as OpenRouterConnectStart;
      expect(started.mode).toBe("code");
      const url = new URL(started.url);
      expect(url.searchParams.has("callback_url")).toBe(false);
      expect(url.searchParams.has("state")).toBe(false);
      expect(url.searchParams.get("code_challenge_method")).toBe("S256");
      expect(url.searchParams.get("key_label")).toBe("Botyard");
    }

    // Mistyped code can be corrected up to the 5th try.
    const started = (await (await post("/api/providers/openrouter/connect", { origin: "http://192.168.1.50:8787" })).json()) as OpenRouterConnectStart;
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      const { code } = JSON.parse(String(init?.body)) as { code: string };
      return code === "right-code" ? Response.json({ key: "sk-or-fixed" }) : new Response("bad code provider-text", { status: 400 });
    });

    for (let i = 1; i <= 4; i++) {
      const res = await post("/api/providers/openrouter/connect/finish", { state: started.state, code: `typo-${i}` });
      expect(res.status).toBe(400);
      const err = await res.json();
      expect(err.error.code).toBe("key_rejected");
      expect(err.error.message).not.toContain("provider-text");
    }
    const fifth = await post("/api/providers/openrouter/connect/finish", { state: started.state, code: "right-code" });
    expect(fifth.status).toBe(200);
    expect(fetcher).toHaveBeenCalledTimes(5);

    // Exhausting all 5 tries consumes the attempt so a 6th try never hits OpenRouter.
    const started2 = (await (await post("/api/providers/openrouter/connect", {})).json()) as OpenRouterConnectStart;
    fetcher.mockClear();
    for (let i = 1; i <= 5; i++) {
      const res = await post("/api/providers/openrouter/connect/finish", { state: started2.state, code: `bad-${i}` });
      expect(res.status).toBe(400);
      expect((await res.json()).error.code).toBe("key_rejected");
    }
    const sixth = await post("/api/providers/openrouter/connect/finish", { state: started2.state, code: "right-code" });
    expect(sixth.status).toBe(400);
    expect((await sixth.json()).error.code).toBe("invalid_state");
    expect(fetcher).toHaveBeenCalledTimes(5);
  });

  it("prevents another admin from finishing a sign-in and gives the exact same answer as an unknown state", async () => {
    const { post } = await setup();
    const started = (await (await post("/api/providers/openrouter/connect", { origin: "https://botyard.example.com" }, adminA)).json()) as OpenRouterConnectStart;
    const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ key: "sk-or-mine" }));

    const unknownRes = await post("/api/providers/openrouter/connect/finish", { state: "unknown-state-aaaaaaaaaaaaaaaaaaaa", code: "c" }, adminB);
    const stolenRes = await post("/api/providers/openrouter/connect/finish", { state: started.state, code: "c" }, adminB);
    expect(stolenRes.status).toBe(400);
    expect(await stolenRes.json()).toEqual(await unknownRes.json());
    expect(fetcher).not.toHaveBeenCalled();

    // Admin A's own attempt is still intact and succeeds.
    const mine = await post("/api/providers/openrouter/connect/finish", { state: started.state, code: "c" }, adminA);
    expect(mine.status).toBe(200);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("rejects non-admin members and service-token admins (BOTYARD_API_TOKEN)", async () => {
    const { app, post } = await setup({ config: { apiToken: "botyard-service-secret" } });
    expect((await post("/api/providers/openrouter/connect", {}, member)).status).toBe(403);

    const svcConnect = await app.request("/api/providers/openrouter/connect", {
      method: "POST",
      headers: { authorization: "Bearer botyard-service-secret", "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(svcConnect.status).toBe(400);
    expect((await svcConnect.json()).error.message).toMatch(/admin account/i);

    const svcFinish = await app.request("/api/providers/openrouter/connect/finish", {
      method: "POST",
      headers: { authorization: "Bearer botyard-service-secret", "content-type": "application/json" },
      body: JSON.stringify({ state: "aaaaaaaaaaaaaaaaaaaaaaaa", code: "c" }),
    });
    expect(svcFinish.status).toBe(400);
  });

  it("yields only one key when two finishes race concurrently in redirect mode or code mode", async () => {
    const { app, post } = await setup();

    for (const origin of ["https://botyard.example.com", "http://192.168.1.50:8787"] as const) {
      const started = (await (await post("/api/providers/openrouter/connect", { origin })).json()) as OpenRouterConnectStart;
      let calls = 0;
      vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
        calls++;
        await new Promise(resolve => setTimeout(resolve, 20));
        return Response.json({ key: `sk-or-race-${calls}` });
      });

      const [r1, r2] = await Promise.all([
        post("/api/providers/openrouter/connect/finish", { state: started.state, code: "race-code" }),
        post("/api/providers/openrouter/connect/finish", { state: started.state, code: "race-code" }),
      ]);
      const statuses = [r1.status, r2.status].sort((a, b) => a - b);
      expect(statuses[0]).toBe(200);
      expect(statuses[1]).toBeGreaterThanOrEqual(400);
      expect(calls).toBe(1);
      vi.restoreAllMocks();
    }

    const providers = (await (await app.request("/api/providers", {
      headers: { [TEST_VIEWER_HEADER]: JSON.stringify(adminA) },
    })).json()) as { items: PublicProvider[] };
    expect(providers.items).toHaveLength(2);
  });

  it("rejects expired attempts without calling OpenRouter", async () => {
    let clock = 1_700_000_000_000;
    const { post } = await setup({ now: () => clock });
    const started = (await (await post("/api/providers/openrouter/connect", { origin: "https://botyard.example.com" })).json()) as OpenRouterConnectStart;
    const fetcher = vi.spyOn(globalThis, "fetch");

    clock += 10 * 60_000;
    const expired = await post("/api/providers/openrouter/connect/finish", { state: started.state, code: "late-code" });
    expect(expired.status).toBe(400);
    expect((await expired.json()).error.code).toBe("invalid_state");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("reports OpenRouter exchange errors as plain sentences without echoing provider text", async () => {
    const { post } = await setup();
    const cases: [() => Promise<Response>, number, string][] = [
      [async () => new Response("rate limit raw-text", { status: 429 }), 502, "rate_limited"],
      [async () => new Response("server down raw-text", { status: 503 }), 502, "provider_error"],
      [async () => new Response("redirect raw-text", { status: 302, headers: { location: "https://evil.example" } }), 502, "provider_error"],
      [async () => new Response("not-json raw-text", { status: 200 }), 502, "bad_response"],
      [async () => Response.json({ wrong: true }), 502, "bad_response"],
      [async () => { throw new TypeError("fetch failed raw-text"); }, 502, "unreachable"],
    ];

    for (const [reply, status, code] of cases) {
      const started = (await (await post("/api/providers/openrouter/connect", { origin: "https://botyard.example.com" })).json()) as OpenRouterConnectStart;
      vi.spyOn(globalThis, "fetch").mockImplementationOnce(reply);
      const res = await post("/api/providers/openrouter/connect/finish", { state: started.state, code: "c" });
      expect(res.status).toBe(status);
      const body = await res.json();
      expect(body.error.code).toBe(code);
      expect(JSON.stringify(body)).not.toContain("raw-text");
    }
  });
});
