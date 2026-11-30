import { afterEach, expect, it, vi } from "vitest";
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
