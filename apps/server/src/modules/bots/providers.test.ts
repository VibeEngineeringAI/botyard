import { afterEach, describe, expect, it, vi } from "vitest";
import { keys } from "@botyard/core";
import { createTestApp } from "../../app.ts";
import bots from "./index.ts";

afterEach(() => vi.restoreAllMocks());

it("stops reading a provider's model list past its size cap, when listing models and testing the connection", async () => {
  const { app, ctx, close } = await createTestApp({ modules: [bots], config: { env: { BOTYARD_SEED: "off" } } });
  try {
    await ctx.docs.put(keys.workspace, keys.provider("prv_big"), {
      id: "prv_big", name: "Big", kind: "openai-compatible", baseUrl: "https://models.example.test/v1", headers: {}, createdAt: 0, updatedAt: 0,
    });
    let sent = 0;
    // An endless body with no content-length: the reader must give up, not buffer it all.
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += 1024 * 1024;
        controller.enqueue(new Uint8Array(1024 * 1024).fill(32));
      },
    }), { headers: { "content-type": "application/json" } }));
    const models = await app.request("/api/providers/prv_big/models");
    expect(models.status).toBe(502);
    expect((await models.json()).error.message).toBe("The provider's model list is too large.");
    expect(sent).toBeLessThan(12 * 1024 * 1024);
    const test = await (await app.request("/api/providers/prv_big/test", { method: "POST" })).json();
    expect(test).toMatchObject({ ok: false, message: "The provider's model list is too large." });

    // A declared length over the cap is refused before reading.
    vi.mocked(globalThis.fetch).mockImplementation(async () => new Response("{}", { headers: { "content-length": String(64 * 1024 * 1024) } }));
    const declared = await app.request("/api/providers/prv_big/models");
    expect(declared.status).toBe(502);
    expect((await declared.json()).error.message).toBe("The provider's model list is too large.");
  } finally {
    await close();
  }
});

it("reads Anthropic's model list with the key in x-api-key, and OpenAI's with a bearer token", async () => {
  const { app, close } = await createTestApp({ modules: [bots], config: { env: { BOTYARD_SEED: "off" } } });
  try {
    const seen: { url: string; headers: Headers }[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      seen.push({ url, headers: new Headers(init?.headers) });
      return Response.json(url.includes("anthropic")
        ? { data: [{ type: "model", id: "claude-haiku-5-5", display_name: "Claude Haiku 5.5", max_input_tokens: 1_000_000 }], has_more: false }
        : { object: "list", data: [{ id: "gpt-6.2-astra", object: "model", owned_by: "openai" }] });
    });
    const create = (body: object) => app.request("/api/providers", { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" } });

    const anthropic = await (await create({ name: "Anthropic", kind: "anthropic", apiKey: "sk-ant-fixture" })).json();
    expect(anthropic).toMatchObject({ kind: "anthropic", baseUrl: "https://api.anthropic.com/v1", hasApiKey: true });
    expect(await (await app.request(`/api/providers/${anthropic.id}/models`)).json()).toEqual({
      items: [{
        id: "claude-haiku-5-5",
        name: "Claude Haiku 5.5",
        contextLength: 1_000_000,
        workingTokens: 100_000,
        price: { inputPerMTok: 0.1, outputPerMTok: 0.5, cacheReadPerMTok: 0.01, cacheWritePerMTok: 0.125 },
      }],
    });
    expect(seen[0]!.url).toBe("https://api.anthropic.com/v1/models?limit=1000");
    expect(seen[0]!.headers.get("x-api-key")).toBe("sk-ant-fixture");
    expect(seen[0]!.headers.get("anthropic-version")).toBe("2023-06-01");
    expect(seen[0]!.headers.has("authorization")).toBe(false);

    const openai = await (await create({ name: "OpenAI", kind: "openai", apiKey: "sk-openai-fixture" })).json();
    expect(openai).toMatchObject({ kind: "openai", baseUrl: "https://api.openai.com/v1" });
    expect(await (await app.request(`/api/providers/${openai.id}/models`)).json()).toEqual({
      items: [{
        id: "gpt-6.2-astra",
        price: { inputPerMTok: 8, outputPerMTok: 40, cacheReadPerMTok: 0.4, cacheWritePerMTok: 10 },
      }],
    });
    expect(seen[1]!.url).toBe("https://api.openai.com/v1/models");
    expect(seen[1]!.headers.get("authorization")).toBe("Bearer sk-openai-fixture");
  } finally {
    await close();
  }
});

it("does not carry one kind's address over when only the kind is changed", async () => {
  const { app, close } = await createTestApp({ modules: [bots], config: { env: { BOTYARD_SEED: "off" } } });
  try {
    const send = (method: string, path: string, body: object) =>
      app.request(path, { method, body: JSON.stringify(body), headers: { "Content-Type": "application/json" } });
    const created = await (await send("POST", "/api/providers", { name: "Models", kind: "openrouter", apiKey: "sk-fixture" })).json();
    expect(created.baseUrl).toBe("https://openrouter.ai/api/v1");
    expect(await (await send("PATCH", `/api/providers/${created.id}`, { kind: "openai" })).json()).toMatchObject({ kind: "openai", baseUrl: "https://api.openai.com/v1" });
    // A gateway address given with the change is kept.
    expect(await (await send("PATCH", `/api/providers/${created.id}`, { kind: "anthropic", baseUrl: "https://gateway.example.test/v1" })).json())
      .toMatchObject({ kind: "anthropic", baseUrl: "https://gateway.example.test/v1" });
    const bare = await send("PATCH", `/api/providers/${created.id}`, { kind: "openai-compatible" });
    expect(bare.status).toBe(400);
    expect((await bare.json()).error.message).toBe("An OpenAI-compatible provider needs a base URL.");
  } finally {
    await close();
  }
});

it("reads Google's model list with x-goog-api-key and xAI's with a bearer token", async () => {
  const { app, close } = await createTestApp({ modules: [bots], config: { env: { BOTYARD_SEED: "off" } } });
  try {
    const seen: { url: string; headers: Headers }[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      seen.push({ url, headers: new Headers(init?.headers) });
      return Response.json(url.includes("googleapis")
        ? { models: [{ name: "models/gemini-3.8-live", displayName: "Gemini Live", inputTokenLimit: 131_072 }, { name: "models/gemini-3-pro" }] }
        : { object: "list", data: [{ id: "grok-voice-latest", object: "model" }] });
    });
    const create = (body: object) => app.request("/api/providers", { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" } });

    const google = await (await create({ name: "Google", kind: "google", apiKey: "g-fixture" })).json();
    expect(google).toMatchObject({ kind: "google", baseUrl: "https://generativelanguage.googleapis.com", hasApiKey: true });
    expect(await (await app.request(`/api/providers/${google.id}/models`)).json()).toEqual({
      items: [{ id: "gemini-3.8-live", name: "Gemini Live", contextLength: 131_072, workingTokens: 131_072 }, { id: "gemini-3-pro" }],
    });
    expect(seen[0]!.url).toBe("https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000");
    expect(seen[0]!.headers.get("x-goog-api-key")).toBe("g-fixture");
    expect(seen[0]!.headers.has("authorization")).toBe(false);

    const xai = await (await create({ name: "xAI", kind: "xai", apiKey: "xai-fixture" })).json();
    expect(xai).toMatchObject({ kind: "xai", baseUrl: "https://api.x.ai/v1" });
    expect(await (await app.request(`/api/providers/${xai.id}/models`)).json()).toEqual({ items: [{ id: "grok-voice-latest" }] });
    expect(seen[1]!.url).toBe("https://api.x.ai/v1/models");
    expect(seen[1]!.headers.get("authorization")).toBe("Bearer xai-fixture");

    // A model list that echoes the key is refused, as for the other vendors.
    vi.mocked(globalThis.fetch).mockImplementation(async () => Response.json({ models: [{ name: "models/g-fixture" }] }));
    await app.request(`/api/providers/${google.id}`, { method: "PATCH", body: JSON.stringify({ name: "Google 2" }), headers: { "Content-Type": "application/json" } });
    const leaked = await app.request(`/api/providers/${google.id}/models`);
    expect(leaked.status).toBe(502);
    expect(JSON.stringify(await leaked.json())).not.toContain("g-fixture");
  } finally {
    await close();
  }
});

describe("testing a provider's connection", () => {
  type Reply = Response | Error | ((url: URL, headers: Headers) => Response);
  async function setup() {
    const { app, close } = await createTestApp({ modules: [bots], config: { env: { BOTYARD_SEED: "off" } } });
    const seen: { url: string; headers: Headers }[] = [];
    let replies: Reply[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const headers = new Headers(init?.headers);
      seen.push({ url: url.toString(), headers });
      const reply = replies.shift();
      if (!reply) throw new Error("No reply was set up for " + url.toString());
      if (reply instanceof Error) throw reply;
      return typeof reply === "function" ? reply(url, headers) : reply;
    });
    async function add(body: object) {
      const res = await app.request("/api/providers", { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" } });
      return (await res.json()) as { id: string };
    }
    async function test(id: string, ...next: Reply[]) {
      replies = next;
      seen.length = 0;
      const res = await app.request(`/api/providers/${id}/test`, { method: "POST" });
      expect(res.status).toBe(200);
      expect(replies, "every reply set up was used").toEqual([]);
      return (await res.json()) as { ok: boolean; code: string; message: string; latencyMs: number };
    }
    return { app, close, add, test, seen };
  }
  const list = (...ids: string[]) => Response.json({ data: ids.map(id => ({ id })) });
  const fetchFailed = (code: string) => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error(`getaddrinfo ${code} sk-or-secret`), { code }) });

  it("checks an OpenRouter key against the key endpoint, then counts the models", async () => {
    const { close, add, test, seen } = await setup();
    try {
      const { id } = await add({ name: "OpenRouter", kind: "openrouter", apiKey: "sk-or-good" });
      expect(await test(id, Response.json({ data: { label: "sk-or-…" } }), list("a", "b", "c"))).toMatchObject({
        ok: true, code: "ok", message: "Connected. The key works and 3 models are available.", latencyMs: expect.any(Number),
      });
      expect(seen.map(s => s.url)).toEqual(["https://openrouter.ai/api/v1/key", "https://openrouter.ai/api/v1/models/user"]);
      expect(seen[0]!.headers.get("authorization")).toBe("Bearer sk-or-good");

      // The public model list would pass a bad key; the key endpoint does not.
      const rejected = await test(id, new Response("invalid key sk-or-good", { status: 401 }));
      expect(rejected).toMatchObject({ ok: false, code: "key_rejected", message: "The API key was rejected. Check that it's correct and active." });
      expect(seen).toHaveLength(1);
    } finally {
      await close();
    }
  });

  it("says when no key is saved for a vendor that needs one, without calling it", async () => {
    const { close, add, test, seen } = await setup();
    try {
      for (const kind of ["openrouter", "openai", "anthropic", "google", "xai"]) {
        const { id } = await add({ name: kind, kind });
        expect(await test(id)).toMatchObject({ ok: false, code: "no_key", message: "No API key is saved for this provider." });
      }
      expect(seen).toEqual([]);
    } finally {
      await close();
    }
  });

  it.each([
    ["openai", 401], ["xai", 403], ["anthropic", 401], ["google", 400], ["google", 403],
  ])("reports a %s key refused with HTTP %i as rejected", async (kind, status) => {
    const { close, add, test } = await setup();
    try {
      const { id } = await add({ name: kind, kind, apiKey: "bad-key" });
      expect(await test(id, new Response("{}", { status }))).toMatchObject({ ok: false, code: "key_rejected", message: "The API key was rejected. Check that it's correct and active." });
    } finally {
      await close();
    }
  });

  it("confirms a first-party key with the model list, which needs it", async () => {
    const { close, add, test, seen } = await setup();
    try {
      const { id } = await add({ name: "Gemini", kind: "google", apiKey: "g-good" });
      expect(await test(id, Response.json({ models: [{ name: "models/gemini-3-pro" }] }))).toMatchObject({
        ok: true, code: "ok", message: "Connected. The key works and 1 model is available.",
      });
      expect(seen[0]!.headers.get("x-goog-api-key")).toBe("g-good");
    } finally {
      await close();
    }
  });

  it("tells whether an OpenAI-compatible server checks the key", async () => {
    const { close, add, test, seen } = await setup();
    try {
      const keyed = await add({ name: "Gateway", kind: "openai-compatible", baseUrl: "http://gateway.test/v1", apiKey: "gw-key" });
      // Refuses the request without the key: the key was checked.
      const guarded = (url: URL, headers: Headers) => headers.has("authorization") ? list("m1", "m2") : new Response("", { status: 401 });
      expect(await test(keyed.id, guarded, guarded)).toMatchObject({ ok: true, code: "ok", message: "Connected. The key works and 2 models are available." });
      expect(seen.map(s => s.headers.get("authorization"))).toEqual(["Bearer gw-key", null]);

      // Answers without it too: say so instead of claiming the key works.
      expect(await test(keyed.id, list("m1"), list("m1"))).toMatchObject({
        ok: true, code: "key_not_checked", message: "Connected, and 1 model is available. This server also answers without a key, so the saved key wasn't checked.",
      });

      const open = await add({ name: "Ollama", kind: "openai-compatible", baseUrl: "http://ollama.test:11434/v1" });
      expect(await test(open.id, list("llama", "qwen"))).toMatchObject({
        ok: true, code: "key_not_checked", message: "Connected, and 2 models are available. This server doesn't require an API key.",
      });
      expect(await test(open.id, new Response("", { status: 401 }))).toMatchObject({
        ok: false, code: "no_key", message: "This server requires an API key, and none is saved.",
      });
    } finally {
      await close();
    }
  });

  it("explains rate limits, DNS and connection failures, timeouts and server errors without echoing them", async () => {
    const { close, add, test } = await setup();
    try {
      const { id } = await add({ name: "OpenAI", kind: "openai", apiKey: "sk-secret" });
      const cases: [Reply, string, string][] = [
        [new Response("slow down sk-secret", { status: 429 }), "rate_limited", "The provider is limiting requests right now (HTTP 429). Wait a minute and test again."],
        [fetchFailed("ENOTFOUND"), "unreachable", "Couldn't find the provider's address. Check the base URL and your DNS."],
        [fetchFailed("ECONNREFUSED"), "unreachable", "The provider refused the connection. Check the base URL and that the server is running."],
        [new TypeError("fetch failed sk-secret"), "unreachable", "Couldn't reach the provider. Check the base URL and your network connection."],
        [new Response("", { status: 503 }), "provider_error", "The provider returned HTTP 503 (Service Unavailable). It may be down; try again shortly."],
        [new Response("", { status: 404 }), "provider_error", "The provider returned HTTP 404 (Not Found). Check the base URL."],
        [new Response("not json sk-secret"), "bad_response", "The provider returned an invalid model list."],
      ];
      for (const [reply, code, message] of cases) {
        const result = await test(id, reply);
        expect(result).toMatchObject({ ok: false, code, message });
        expect(JSON.stringify(result)).not.toContain("sk-secret");
      }

      const controller = new AbortController();
      vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
      expect(await test(id, () => {
        controller.abort();
        throw new DOMException("aborted", "AbortError");
      })).toMatchObject({ ok: false, code: "timeout", message: "The provider didn't answer within 10 seconds. Check the base URL, or try again." });
    } finally {
      await close();
    }
  });

  it("gives the model list routes the same plain reason for a rejected key", async () => {
    const { app, close, add } = await setup();
    try {
      const { id } = await add({ name: "Anthropic", kind: "anthropic", apiKey: "sk-ant-bad" });
      vi.mocked(globalThis.fetch).mockImplementation(async () => new Response("", { status: 401 }));
      const res = await app.request(`/api/providers/${id}/models`);
      expect(res.status).toBe(502);
      expect((await res.json()).error.message).toBe("The API key was rejected. Check that it's correct and active.");
    } finally {
      await close();
    }
  });

  it("reads OpenRouter key usage/limits, reports exhausted or 402 keys as no_credit, and ignores unreadable key bodies", async () => {
    const { close, add, test, seen } = await setup();
    try {
      const { id } = await add({ name: "OpenRouter", kind: "openrouter", apiKey: "sk-or-status" });
      const ok = await test(
        id,
        Response.json({
          data: {
            usage: 12.5,
            limit: 100,
            limit_remaining: 87.5,
            limit_reset: "monthly",
            expires_at: "2027-06-01T00:00:00Z",
          },
        }),
        list("openai/gpt-6-luna"),
      );
      expect(ok).toMatchObject({
        ok: true,
        code: "ok",
        key: {
          usedUsd: 12.5,
          limitUsd: 100,
          remainingUsd: 87.5,
          limitReset: "monthly",
          expiresAt: Date.parse("2027-06-01T00:00:00Z"),
        },
      });

      // Limit reached (limit_remaining <= 0) fails with no_credit without fetching models.
      const exhausted = await test(
        id,
        Response.json({ data: { usage: 50, limit: 50, limit_remaining: 0, limit_reset: "daily" } }),
      );
      expect(exhausted).toMatchObject({
        ok: false,
        code: "no_credit",
        key: { usedUsd: 50, limitUsd: 50, remainingUsd: 0, limitReset: "daily" },
      });
      expect(exhausted.message).toMatch(/spending limit.*OpenRouter/i);
      expect(seen).toHaveLength(1);

      // HTTP 402 gives no_credit too.
      const payment = await test(id, new Response("out of credits sk-or-status", { status: 402 }));
      expect(payment).toMatchObject({ ok: false, code: "no_credit" });
      expect(JSON.stringify(payment)).not.toContain("sk-or-status");

      // Unreadable or oversized /key body must not fail the test; just omit `key`.
      const unreadable = await test(id, new Response("not-json"), list("a"));
      expect(unreadable).toMatchObject({ ok: true, code: "ok" });
      expect(unreadable).not.toHaveProperty("key");

      const oversized = await test(id, new Response("x", { headers: { "content-length": String(1024 * 1024) } }), list("a"));
      expect(oversized).toMatchObject({ ok: true, code: "ok" });
      expect(oversized).not.toHaveProperty("key");
    } finally {
      await close();
    }
  });

  it("reports restricted OpenAI keys that may not list models as key_limited without returning provider text", async () => {
    const { close, add, test } = await setup();
    try {
      const { id } = await add({ name: "OpenAI", kind: "openai", apiKey: "sk-oai-restricted" });
      for (const body of [
        { error: { code: "missing_scope", type: "invalid_request_error", message: "Missing scopes: api.model.read secret-text" } },
        { error: { code: "insufficient_permissions", type: "invalid_request_error", message: "internal detail" } },
        { error: { code: null, type: "insufficient_permissions", message: "internal detail" } },
      ]) {
        const res = await test(id, new Response(JSON.stringify(body), { status: 403, headers: { "content-type": "application/json" } }));
        expect(res).toMatchObject({ ok: true, code: "key_limited" });
        expect(res.message).toContain("List models");
        expect(res.message).not.toContain("secret-text");
        expect(res.message).not.toContain("internal detail");
      }

      // Region block or unmarked 403 stays key_rejected.
      for (const body of [
        JSON.stringify({ error: { code: "unsupported_country_region_territory", type: "request_forbidden", message: "region" } }),
        JSON.stringify({ error: { code: null, type: "invalid_request_error", message: "Missing scopes: api.model.read" } }),
        "plain forbidden text",
      ]) {
        const res = await test(id, new Response(body, { status: 403 }));
        expect(res).toMatchObject({ ok: false, code: "key_rejected" });
        expect(res.message).not.toContain("plain forbidden");
      }
    } finally {
      await close();
    }
  });
});

describe("provider routing preferences and rich model details", () => {
  it("accepts, replaces, clears, and drops openrouter routing preferences according to provider kind", async () => {
    const { app, close } = await createTestApp({ modules: [bots], config: { env: { BOTYARD_SEED: "off" } } });
    try {
      const send = (method: string, path: string, body: object) =>
        app.request(path, { method, body: JSON.stringify(body), headers: { "Content-Type": "application/json" } });

      // Refused on non-openrouter kinds on create.
      const badCreate = await send("POST", "/api/providers", { name: "OpenAI", kind: "openai", openrouter: { zdr: true } });
      expect(badCreate.status).toBe(400);
      expect((await badCreate.json()).error.message).toMatch(/OpenRouter/);

      // Accepted on openrouter create.
      const created = await (await send("POST", "/api/providers", {
        name: "Router",
        kind: "openrouter",
        openrouter: { sort: "price", zdr: true, dataCollection: "deny", only: ["anthropic"], ignore: ["slow"], allowFallbacks: false },
      })).json();
      expect(created.openrouter).toEqual({
        sort: "price", zdr: true, dataCollection: "deny", only: ["anthropic"], ignore: ["slow"], allowFallbacks: false,
      });

      // Patching another field preserves openrouter.
      const renamed = await (await send("PATCH", `/api/providers/${created.id}`, { name: "Router 1" })).json();
      expect(renamed.openrouter).toEqual(created.openrouter);

      // Patching openrouter with an object replaces it whole.
      const replaced = await (await send("PATCH", `/api/providers/${created.id}`, { openrouter: { sort: "latency" } })).json();
      expect(replaced.openrouter).toEqual({ sort: "latency" });

      // Patching openrouter: null removes it.
      const cleared = await (await send("PATCH", `/api/providers/${created.id}`, { openrouter: null })).json();
      expect(cleared).not.toHaveProperty("openrouter");

      // Re-set, then changing kind away from openrouter drops it.
      await send("PATCH", `/api/providers/${created.id}`, { openrouter: { zdr: true } });
      const switched = await (await send("PATCH", `/api/providers/${created.id}`, { kind: "openai" })).json();
      expect(switched.kind).toBe("openai");
      expect(switched).not.toHaveProperty("openrouter");

      // Patching openrouter onto a non-openrouter kind is refused.
      const badPatch = await send("PATCH", `/api/providers/${created.id}`, { openrouter: { sort: "price" } });
      expect(badPatch.status).toBe(400);
    } finally {
      await close();
    }
  });

  it("parses OpenRouter /models/user details accurately, falls back to /models on 404, and survives odd entries", async () => {
    const { app, close } = await createTestApp({ modules: [bots], config: { env: { BOTYARD_SEED: "off" } } });
    try {
      const seen: string[] = [];
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url = String(input);
        seen.push(url);
        if (url.endsWith("/models/user")) {
          return Response.json({
            data: [
              {
                id: "anthropic/claude-sonnet-5.6",
                name: "Claude Sonnet 5.6",
                context_length: 1_000_000,
                top_provider: { max_completion_tokens: 64_000 },
                architecture: { input_modalities: ["text", "image"] },
                supported_parameters: ["temperature", "tools", "reasoning"],
                pricing: {
                  prompt: "0.0000003",
                  completion: "0.00000007",
                  input_cache_read: "1.5e-7",
                  input_cache_write: "0.0000001",
                  overrides: [
                    { min_prompt_tokens: 200_000, prompt: "0.0000006" },
                    { min_prompt_tokens: 128_000, prompt: "0.0000005" },
                    { utc_start: "00:00" },
                  ],
                },
                expiration_date: "2027-06-15",
              },
              {
                id: "openrouter/auto",
                name: "OpenRouter Auto",
                context_length: 128_000,
                architecture: { input_modalities: ["text"] },
                supported_parameters: ["tools"],
                pricing: { prompt: "-1", completion: "-1" },
              },
              {
                id: "odd/model",
                name: 42,
                context_length: "huge",
                top_provider: { max_completion_tokens: -5 },
                architecture: { input_modalities: "image" },
                supported_parameters: "tools",
                pricing: { prompt: "free", completion: "0" },
                expiration_date: "2027-02-31",
              },
              { noId: true },
              null,
            ],
          });
        }
        return Response.json({ data: [{ id: "fallback/model", context_length: 32_000 }] });
      });

      const created = await (await app.request("/api/providers", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "OpenRouter", kind: "openrouter", apiKey: "sk-or-rich" }),
      })).json();
      const first = await (await app.request(`/api/providers/${created.id}/models`)).json();
      expect(seen).toEqual(["https://openrouter.ai/api/v1/models/user"]);
      expect(first.items).toEqual([
        {
          id: "anthropic/claude-sonnet-5.6",
          name: "Claude Sonnet 5.6",
          contextLength: 1_000_000,
          workingTokens: 128_000,
          maxOutputTokens: 64_000,
          supports: { images: true, tools: true, reasoning: true },
          price: { inputPerMTok: 0.3, outputPerMTok: 0.07, cacheReadPerMTok: 0.15, cacheWritePerMTok: 0.1 },
          retiresAt: Date.UTC(2027, 5, 15),
        },
        {
          id: "openrouter/auto",
          name: "OpenRouter Auto",
          contextLength: 128_000,
          workingTokens: 128_000,
          supports: { images: false, tools: true, reasoning: false },
        },
        { id: "odd/model" },
      ]);

      // 404 on /models/user falls back to /models.
      seen.length = 0;
      vi.mocked(globalThis.fetch).mockImplementation(async (input) => {
        const url = String(input);
        seen.push(url);
        if (url.endsWith("/models/user")) return new Response("not found", { status: 404 });
        return Response.json({ data: [{ id: "fallback/model", context_length: 32_000 }] });
      });
      await app.request(`/api/providers/${created.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "OpenRouter 2" }),
      });
      const fallback = await (await app.request(`/api/providers/${created.id}/models`)).json();
      expect(seen).toEqual(["https://openrouter.ai/api/v1/models/user", "https://openrouter.ai/api/v1/models"]);
      expect(fallback.items).toEqual([{ id: "fallback/model", contextLength: 32_000, workingTokens: 32_000 }]);
    } finally {
      await close();
    }
  });

  it("parses Anthropic capabilities and pricing without guessing tools, and OpenAI list prices without contextLength", async () => {
    const { app, close } = await createTestApp({ modules: [bots], config: { env: { BOTYARD_SEED: "off" } } });
    try {
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url = String(input);
        if (url.includes("anthropic")) {
          return Response.json({
            data: [
              {
                id: "claude-sonnet-5-6",
                display_name: "Claude Sonnet 5.6",
                max_input_tokens: 1_000_000,
                max_tokens: 64_000,
                capabilities: {
                  image_input: { supported: true },
                  thinking: { supported: true },
                },
              },
              {
                id: "claude-haiku-5-5",
                display_name: "Claude Haiku 5.5",
                max_input_tokens: 1_000_000,
                max_tokens: 32_000,
                capabilities: {
                  image_input: { supported: true },
                  thinking: { supported: false },
                },
              },
            ],
          });
        }
        return Response.json({
          object: "list",
          data: [
            { id: "gpt-5.4-mini", object: "model", owned_by: "openai" },
            { id: "gpt-6-luna", object: "model", owned_by: "openai" },
            { id: "text-embedding-3-small", object: "model", owned_by: "openai" },
          ],
        });
      });

      const create = (body: object) => app.request("/api/providers", { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });
      const ant = await (await create({ name: "Anthropic", kind: "anthropic", apiKey: "sk-ant-1" })).json();
      const antModels = await (await app.request(`/api/providers/${ant.id}/models`)).json();
      expect(antModels.items).toEqual([
        {
          id: "claude-sonnet-5-6",
          name: "Claude Sonnet 5.6",
          contextLength: 1_000_000,
          workingTokens: 200_000,
          maxOutputTokens: 64_000,
          supports: { images: true, reasoning: true },
          price: { inputPerMTok: 2, outputPerMTok: 10, cacheReadPerMTok: 0.1, cacheWritePerMTok: 2.5 },
        },
        {
          id: "claude-haiku-5-5",
          name: "Claude Haiku 5.5",
          contextLength: 1_000_000,
          workingTokens: 100_000,
          maxOutputTokens: 32_000,
          supports: { images: true, reasoning: false },
          price: { inputPerMTok: 0.1, outputPerMTok: 0.5, cacheReadPerMTok: 0.01, cacheWritePerMTok: 0.125 },
        },
      ]);

      const oai = await (await create({ name: "OpenAI", kind: "openai", apiKey: "sk-oai-1" })).json();
      const oaiModels = await (await app.request(`/api/providers/${oai.id}/models`)).json();
      expect(oaiModels.items).toEqual([
        {
          id: "gpt-5.4-mini",
          price: { inputPerMTok: 0.75, outputPerMTok: 4.5, cacheReadPerMTok: 0.075 },
        },
        // A recommended model gets what Botyard knows about it, since OpenAI's list says nothing.
        expect.objectContaining({ id: "gpt-6-luna", name: "GPT-6 Luna", contextLength: expect.any(Number), workingTokens: 200_000, supports: expect.objectContaining({ tools: true }) }),
        { id: "text-embedding-3-small" },
      ]);
      expect(oaiModels.items[0]).not.toHaveProperty("contextLength");
      expect(oaiModels.items[0]).not.toHaveProperty("workingTokens");
    } finally {
      await close();
    }
  });
});

it("keeps the name and context size that OpenAI-style gateways add to their model list", async () => {
  const { app, close } = await createTestApp({ modules: [bots], config: { env: { BOTYARD_SEED: "off" } } });
  try {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({
      data: [
        { id: "house/large", name: "House Large", context_length: 64_000 },
        { id: "house/claude", display_name: "House Claude", max_input_tokens: 300_000 },
      ],
    }));
    for (const kind of ["openai", "openai-compatible"]) {
      const created = await (await app.request("/api/providers", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: kind, kind, baseUrl: "https://gateway.example.test/v1", apiKey: "gw-key" }),
      })).json();
      const { items } = await (await app.request(`/api/providers/${created.id}/models`)).json();
      expect(items).toMatchObject([
        { id: "house/large", name: "House Large", contextLength: 64_000, workingTokens: 64_000 },
        { id: "house/claude", name: "House Claude", contextLength: 300_000, workingTokens: 200_000 },
      ]);
    }
  } finally {
    await close();
  }
});
