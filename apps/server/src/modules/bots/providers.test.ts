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
      items: [{ id: "claude-haiku-5-5", name: "Claude Haiku 5.5", contextLength: 1_000_000 }],
    });
    expect(seen[0]!.url).toBe("https://api.anthropic.com/v1/models?limit=1000");
    expect(seen[0]!.headers.get("x-api-key")).toBe("sk-ant-fixture");
    expect(seen[0]!.headers.get("anthropic-version")).toBe("2023-06-01");
    expect(seen[0]!.headers.has("authorization")).toBe(false);

    const openai = await (await create({ name: "OpenAI", kind: "openai", apiKey: "sk-openai-fixture" })).json();
    expect(openai).toMatchObject({ kind: "openai", baseUrl: "https://api.openai.com/v1" });
    expect(await (await app.request(`/api/providers/${openai.id}/models`)).json()).toEqual({ items: [{ id: "gpt-6.2-astra" }] });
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

it("reads Google's model list with x-goog-api-key and xAI and SubQ with a bearer token", async () => {
  const { app, close } = await createTestApp({ modules: [bots], config: { env: { BOTYARD_SEED: "off" } } });
  try {
    const seen: { url: string; headers: Headers }[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      seen.push({ url, headers: new Headers(init?.headers) });
      if (url.includes("api.subq.ai")) return Response.json({ data: [{ id: "subq-savant-1.5", name: "Savant" }, { id: "subq-snap-1.3" }] });
      return Response.json(url.includes("googleapis")
        ? { models: [{ name: "models/gemini-3.8-live", displayName: "Gemini Live", inputTokenLimit: 131_072 }, { name: "models/gemini-3-pro" }] }
        : { object: "list", data: [{ id: "grok-voice-latest", object: "model" }] });
    });
    const create = (body: object) => app.request("/api/providers", { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" } });

    const google = await (await create({ name: "Google", kind: "google", apiKey: "g-fixture" })).json();
    expect(google).toMatchObject({ kind: "google", baseUrl: "https://generativelanguage.googleapis.com", hasApiKey: true });
    expect(await (await app.request(`/api/providers/${google.id}/models`)).json()).toEqual({
      items: [{ id: "gemini-3.8-live", name: "Gemini Live", contextLength: 131_072 }, { id: "gemini-3-pro" }],
    });
    expect(seen[0]!.url).toBe("https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000");
    expect(seen[0]!.headers.get("x-goog-api-key")).toBe("g-fixture");
    expect(seen[0]!.headers.has("authorization")).toBe(false);

    const xai = await (await create({ name: "xAI", kind: "xai", apiKey: "xai-fixture" })).json();
    expect(xai).toMatchObject({ kind: "xai", baseUrl: "https://api.x.ai/v1" });
    expect(await (await app.request(`/api/providers/${xai.id}/models`)).json()).toEqual({ items: [{ id: "grok-voice-latest" }] });
    expect(seen[1]!.url).toBe("https://api.x.ai/v1/models");
    expect(seen[1]!.headers.get("authorization")).toBe("Bearer xai-fixture");

    const subq = await (await create({ name: "SubQ", kind: "subq", apiKey: "subq-fixture" })).json();
    expect(subq).toMatchObject({ kind: "subq", baseUrl: "https://api.subq.ai/v1", hasApiKey: true });
    expect(await (await app.request(`/api/providers/${subq.id}/models`)).json()).toEqual({
      items: [{ id: "subq-savant-1.5", name: "Savant" }, { id: "subq-snap-1.3" }],
    });
    expect(seen[2]!.url).toBe("https://api.subq.ai/v1/models");
    expect(seen[2]!.headers.get("authorization")).toBe("Bearer subq-fixture");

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
      expect(seen.map(s => s.url)).toEqual(["https://openrouter.ai/api/v1/key", "https://openrouter.ai/api/v1/models"]);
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
});
