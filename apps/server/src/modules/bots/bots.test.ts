import { afterEach, describe, expect, it, vi } from "vitest";
import { BotGlyph, ComputerSpec, INBOX_WORKSPACE, MemoryDocumentStore, keys, type Bot, Conversation, type Provider } from "@botyard/core";
import { createTestApp, type BotyardApp } from "../../app.ts";
import { secretAad } from "../../lib/secret-rotation.ts";
import { TEST_VIEWER_HEADER } from "../../lib/auth.ts";
import { providersFor } from "./provider-store.ts";
import botsModule from "./index.ts";
import chatModule from "../chat/index.ts";
import { backfillInbox, retryDeliveries } from "../chat/maintenance.ts";
import { workPrefix } from "../chat/inbox.ts";
import { createConversation } from "../chat/store.ts";

const apps: BotyardApp[] = [];
const secret = "sk-private-fixture-never-echo";
let time = 1_700_000_000_000;
async function start(env: Record<string, string> = { BOTYARD_SEED: "off" }, docs?: MemoryDocumentStore, modules = [botsModule]) {
  const instance = await createTestApp({ modules, now: () => time, config: { env }, docs: docs ?? new MemoryDocumentStore(), silent: false });
  apps.push(instance);
  async function call(method: string, path: string, body?: unknown, status = 200) {
    const res = await instance.app.request("/api/" + path, {
      method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "Content-Type": "application/json" } }),
    });
    const raw = await res.text();
    expect(raw).not.toContain(secret);
    expect(raw).not.toContain("apiKeyEnc");
    expect(res.status, raw).toBe(status);
    const json = JSON.parse(raw);
    if (status >= 400) expect(json).toEqual({ error: { code: expect.any(String), message: expect.any(String) } });
    return json;
  }
  return { ...instance, call };
}
afterEach(async () => {
  await Promise.all(apps.splice(0).map(app => app.close()));
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  time = 1_700_000_000_000;
});
const ref = (provider: string) => ({ provider, model: "demo" });
const botInput = (name: string, provider = "prv_demo") => ({ name, routing: { primary: ref(provider) } });

describe("providers", () => {
  it("encrypts keys, preserves omitted fields and removes a key on null", async () => {
    const { call, ctx } = await start();
    const provider = await call("POST", "providers", { name: "Router", kind: "openrouter", headers: { "X-App": "botyard" }, apiKey: secret }, 201);
    expect(provider).toMatchObject({ id: expect.stringMatching(/^prv_/), baseUrl: "https://openrouter.ai/api/v1", hasApiKey: true });
    const path = "providers/" + provider.id;
    async function stored() { return (await ctx.docs.get<Provider>(keys.workspace, keys.provider(provider.id)))!.data; }
    expect(JSON.stringify(await stored())).not.toContain(secret);
    expect(ctx.secrets.decrypt((await stored()).apiKeyEnc!, { aad: secretAad.provider(provider.id) })).toBe(secret);
    expect(await call("GET", "providers")).toEqual({ items: [provider] });
    expect(await call("PATCH", path, { name: "Renamed" })).toEqual({ ...provider, name: "Renamed" });
    expect(ctx.secrets.decrypt((await stored()).apiKeyEnc!, { aad: secretAad.provider(provider.id) })).toBe(secret);
    await call("PATCH", path, { apiKey: "replacement" });
    expect(ctx.secrets.decrypt((await stored()).apiKeyEnc!, { aad: secretAad.provider(provider.id) })).toBe("replacement");
    expect(await call("PATCH", path, { apiKey: null })).toMatchObject({ hasApiKey: false });
    expect(await stored()).not.toHaveProperty("apiKeyEnc");
    expect(await call("DELETE", path)).toEqual({ ok: true });
    expect(await call("GET", "providers")).toEqual({ items: [] });
  });

  it("refreshes cached provider credentials on a peer event with the cache clock frozen", async () => {
    const docs = new MemoryDocumentStore({ now: () => time });
    const writer = await start(undefined, docs);
    const reader = await start(undefined, docs);
    const { id } = await writer.call("POST", "providers", { name: "Router", kind: "openrouter", apiKey: "first" }, 201);
    const cachedKey = async () => (await providersFor(reader.ctx)).get(id)?.apiKeyEnc;
    expect(reader.ctx.secrets.decrypt((await cachedKey())!, { aad: secretAad.provider(id) })).toBe("first");
    await writer.call("PATCH", "providers/" + id, { apiKey: "second" });
    await vi.waitFor(async () => expect(reader.ctx.secrets.decrypt((await cachedKey())!, { aad: secretAad.provider(id) })).toBe("second"), { timeout: 3000 });
    await writer.call("DELETE", "providers/" + id);
    await vi.waitFor(async () => expect(await cachedKey()).toBeUndefined(), { timeout: 3000 });
  });

  it("validates URLs on creation and merged updates", async () => {
    const { call } = await start();
    await call("POST", "providers", { name: "Gateway", kind: "openai-compatible" }, 400);
    for (const baseUrl of ["file:///tmp/foo", "ftp://example.org", "not a URL"]) {
      await call("POST", "providers", { name: "Invalid", kind: "openrouter", baseUrl }, 400);
    }
    const p = await call("POST", "providers", { name: "Demo", kind: "mock" }, 201);
    await call("PATCH", "providers/" + p.id, { kind: "openai-compatible" }, 400);
    await call("PATCH", "providers/" + p.id, { baseUrl: "file:///etc" }, 400);
  });

  it.each(["openrouter", "openai-compatible"])("normalizes and caches %s models by provider version for five minutes", async kind => {
    const store = new MemoryDocumentStore();
    const { call } = await start(undefined, store);
    const peer = await start(undefined, store);
    const fetcher = vi.fn(async () => Response.json({ data: [{ id: "one", name: "One", context_length: 8192 }, { id: "two" }] }));
    vi.stubGlobal("fetch", fetcher);
    const p = await call("POST", "providers", { kind, name: "Gateway", baseUrl: "http://gateway.test/v1/", apiKey: secret, headers: { "X-App": "bots" } }, 201);
    const path = "providers/" + p.id;
    expect(await call("POST", path + "/test")).toMatchObject({ ok: true, latencyMs: expect.any(Number) });
    expect(fetcher).toHaveBeenCalledWith(new URL("http://gateway.test/v1/models"), expect.objectContaining({
      method: "GET", headers: new Headers({ Authorization: "Bearer " + secret, "X-App": "bots" }), signal: expect.any(AbortSignal), redirect: "manual",
    }));
    const expected = { items: [{ id: "one", name: "One", contextLength: 8192 }, { id: "two" }] };
    expect(await call("GET", path + "/models")).toEqual(expected);
    time += 299_999;
    expect(await call("GET", path + "/models")).toEqual(expected);
    expect(fetcher).toHaveBeenCalledTimes(2);
    time++;
    await call("GET", path + "/models");
    expect(fetcher).toHaveBeenCalledTimes(3);
    await peer.call("PATCH", path, { baseUrl: "http://another.test" });
    await call("GET", path + "/models");
    expect(fetcher).toHaveBeenCalledTimes(4);
  });

  it("keeps upstream error text, redirects and secrets out of responses and logs", async () => {
    const { call } = await start();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const p = await call("POST", "providers", { name: "Router", kind: "openrouter", apiKey: secret }, 201);
    const path = "providers/" + p.id;
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    for (const [status, code] of [[401, "key_rejected"], [302, "provider_error"]] as const) {
      fetcher.mockResolvedValueOnce(new Response(secret, { status, statusText: secret, headers: { location: "https://another.test" } }));
      expect(await call("POST", path + "/test")).toMatchObject({ ok: false, code, latencyMs: expect.any(Number) });
    }
    fetcher.mockRejectedValueOnce(new Error(secret));
    await call("GET", path + "/models", undefined, 502);
    fetcher.mockResolvedValueOnce(Response.json({ data: [{ id: secret }] }));
    await call("GET", path + "/models", undefined, 502);
    fetcher.mockResolvedValueOnce(Response.json({ wrong: [] }));
    await call("GET", path + "/models", undefined, 502);
    expect(fetcher).toHaveBeenCalledTimes(5);
    expect(JSON.stringify(log.mock.calls)).not.toContain(secret);
  });

  it("bounds the provider request and reports a timeout without exposing the fetch error", async () => {
    const { call } = await start({});
    const controller = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
    vi.stubGlobal("fetch", vi.fn(async (_url: URL, options: RequestInit) => {
      expect(options.signal).toBe(controller.signal);
      controller.abort();
      throw new Error(secret);
    }));
    const provider = await call("POST", "providers", { kind: "openrouter", name: "Router", apiKey: secret }, 201);
    expect(await call("POST", "providers/" + provider.id + "/test")).toMatchObject({
      ok: false, code: "timeout", message: "The provider didn't answer within 10 seconds. Check the base URL, or try again.",
    });
    expect(timeout).toHaveBeenCalledWith(10_000);
  });

  it("serves mock models and connectivity without a network call", async () => {
    const { call } = await start({});
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    expect(await call("POST", "providers/prv_demo/test")).toMatchObject({ ok: true });
    expect(await call("GET", "providers/prv_demo/models")).toEqual({ items: [{ id: "demo" }] });
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe("bots", () => {
  it("allocates eight unique defaults, lists by name, and publishes committed changes", async () => {
    const { call, ctx } = await start();
    const events: unknown[] = [];
    ctx.events.subscribe(e => events.push(e));
    const p = await call("POST", "providers", { name: "Demo", kind: "mock" }, 201);
    const names = [..."HGFEDCBA"];
    const bots = await Promise.all(names.map(name => call("POST", "bots", botInput(name, p.id), 201)));
    expect(new Set(bots.map(b => b.color)).size).toBe(8);
    expect(bots.map(b => b.glyph).sort()).toEqual([...BotGlyph.options].sort());
    expect(bots[0].computer).toEqual(ComputerSpec.parse({}));
    expect((await call("GET", "bots")).items.map((b: Bot) => b.name)).toEqual(names.toSorted());
    const path = "bots/" + bots[0].id;
    expect(await call("GET", path)).toEqual(bots[0]);
    expect(await call("PATCH", path, { glyph: "ring", color: "#F0A020" })).toMatchObject({ glyph: "ring", color: "#F0A020" });
    expect(await call("DELETE", path)).toEqual({ ok: true });
    expect(events[0]).toEqual({ type: "models.changed" });
    expect(events).toHaveLength(12);
    expect(events.slice(-2)).toEqual(Array(2).fill({ type: "bot.changed", botId: bots[0].id }));
  });

  it("checks names and every reference on creates and merged patches", async () => {
    const { call } = await start({ BOTYARD_SEED: "on" });
    await call("POST", "bots", botInput("aTLas"), 409);
    await call("PATCH", "bots/bot_atlas", { name: "JUNO" }, 409);
    await call("POST", "bots", { ...botInput("New"), color: "red" }, 400);
    for (const fields of [
      { routing: { primary: ref("missing") } },
      { routing: { primary: ref("prv_demo"), cheap: ref("missing") } },
      { routing: { primary: ref("prv_demo"), fallbacks: [ref("missing")] } },
      { canMessage: ["bot_juno", "missing"] },
    ]) {
      expect((await call("POST", "bots", { ...botInput("New"), ...fields }, 400)).error.message).toContain("missing");
      expect((await call("PATCH", "bots/bot_atlas", fields, 400)).error.message).toContain("missing");
    }
    expect(await call("PATCH", "bots/bot_atlas", { canMessage: ["bot_juno"] })).toMatchObject({ canMessage: ["bot_juno"] });
  });

  it("connects a bot only to bots of other creators that exist", async () => {
    const { call } = await start({ BOTYARD_SEED: "on" });
    // Seeded bots have no creator: to a person's bot they belong to someone else.
    const scout = await call("POST", "bots", { ...botInput("Scout"), connectedBots: ["bot_atlas", "bot_atlas"] }, 201);
    expect(scout.connectedBots).toEqual(["bot_atlas"]);
    expect((await call("PATCH", "bots/bot_atlas", { connectedBots: ["bot_juno"] }, 400)).error.message).toBe(
      "connectedBots: Juno has the same creator as Atlas. Choose it under who Atlas may message instead.",
    );
    expect((await call("PATCH", `bots/${scout.id}`, { connectedBots: [scout.id] }, 400)).error.message).toContain("itself");
    expect((await call("PATCH", `bots/${scout.id}`, { connectedBots: ["missing"] }, 400)).error.message).toContain("missing");
    expect(await call("PATCH", "bots/bot_atlas", { connectedBots: [scout.id] })).toMatchObject({ connectedBots: [scout.id] });
    // A connected bot that is deleted drops out instead of blocking later edits.
    await call("DELETE", `bots/${scout.id}`);
    expect(await call("PATCH", "bots/bot_atlas", { role: "Research and more" })).toMatchObject({ connectedBots: [] });
  });

  it("applies connect and disconnect to the stored list, so a stale editor cannot reconnect a bot", async () => {
    const { call } = await start({ BOTYARD_SEED: "on" });
    const scout = await call("POST", "bots", { ...botInput("Scout"), connectedBots: ["bot_atlas"] }, 201);
    // One editor disconnects Atlas; another, who still saw it connected, adds Juno.
    expect(await call("PATCH", `bots/${scout.id}`, { disconnect: ["bot_atlas"] })).toMatchObject({ connectedBots: [] });
    expect(await call("PATCH", `bots/${scout.id}`, { connect: ["bot_juno"] })).toMatchObject({ connectedBots: ["bot_juno"] });
    expect(await call("PATCH", `bots/${scout.id}`, { connect: ["bot_pike"], disconnect: ["bot_pike", "bot_juno"] })).toMatchObject({ connectedBots: [] });
    expect((await call("PATCH", `bots/${scout.id}`, { connect: ["missing"] }, 400)).error.message).toContain("missing");
  });

  it("names the field and the problem when the merged bot is invalid", async () => {
    const { call, ctx } = await start({ BOTYARD_SEED: "on" });
    const stored = await ctx.docs.get<Bot>(keys.workspace, keys.bot("bot_atlas"));
    // A record written by an older version, with a value the current schema rejects.
    await ctx.docs.put(keys.workspace, keys.bot("bot_atlas"), { ...stored!.data, color: "teal" });
    const { error } = await call("PATCH", "bots/bot_atlas", { role: "Analyst" }, 400);
    expect(error.message).toMatch(/^The bot settings are invalid: color: .+/);
  });

  it("preserves concurrent edits from two servers and enforces unique names across records", async () => {
    const docs = new MemoryDocumentStore();
    const a = await start({ BOTYARD_SEED: "on" }, docs);
    const b = await start({ BOTYARD_SEED: "on" }, docs);
    await Promise.all([
      a.call("PATCH", "bots/bot_atlas", { role: "Analyst" }),
      b.call("PATCH", "bots/bot_atlas", { instructions: "Check the sources." }),
      a.call("PATCH", "bots/bot_atlas", { name: "Ada" }),
    ]);
    expect(await b.call("GET", "bots/bot_atlas")).toMatchObject({ name: "Ada", role: "Analyst", instructions: "Check the sources." });
    const responses = await Promise.all([a, b].map((peer, i) => peer.app.request("/api/bots", {
      method: "POST", body: JSON.stringify(botInput(i ? "SAGE" : "Sage")),
    })));
    expect(responses.map(r => r.status).sort()).toEqual([201, 409]);
  });

  it("keeps provider deletion and routing changes consistent across servers", async () => {
    const docs = new MemoryDocumentStore();
    const a = await start({ BOTYARD_SEED: "on" }, docs);
    const b = await start({ BOTYARD_SEED: "on" }, docs);
    const provider = await a.call("POST", "providers", { kind: "mock", name: "Spare" }, 201);
    const [patch, remove] = await Promise.all([
      a.app.request("/api/bots/bot_atlas", { method: "PATCH", body: JSON.stringify({ routing: { primary: ref(provider.id) } }) }),
      b.app.request("/api/providers/" + provider.id, { method: "DELETE" }),
    ]);
    const bot = await a.call("GET", "bots/bot_atlas");
    if (remove.status === 200) {
      expect(patch.status).toBe(400);
      expect(bot.routing.primary.provider).toBe("prv_demo");
    } else {
      expect(remove.status).toBe(409);
      expect(patch.status).toBe(200);
      expect(bot.routing.primary.provider).toBe(provider.id);
      expect(await docs.get(keys.workspace, keys.provider(provider.id))).toBeTruthy();
    }
  });

  it("guards primary, fallback and cheap providers and preserves conversations on deletion", async () => {
    const { call, ctx } = await start({ BOTYARD_SEED: "on" });
    const p = await call("POST", "providers", { name: "Backup", kind: "mock" }, 201);
    await call("PATCH", "bots/bot_atlas", { routing: { primary: ref(p.id) } });
    await call("PATCH", "bots/bot_juno", { routing: { primary: ref("prv_demo"), fallbacks: [ref(p.id)] } });
    await call("PATCH", "bots/bot_wren", { routing: { primary: ref("prv_demo"), cheap: ref(p.id) } });
    const path = "providers/" + p.id;
    const conflict = await call("DELETE", path, undefined, 409);
    for (const name of ["Atlas", "Juno", "Wren"]) {
      expect(conflict.error.message).toContain(name);
      await call("DELETE", "bots/bot_" + name.toLowerCase());
    }
    await call("DELETE", path);
    expect((await ctx.docs.get<Conversation>(keys.workspace, keys.conversation("conv_launch")))?.data.botIds).toContain("bot_atlas");
  });

  it("returns structured errors for absent records and malformed JSON", async () => {
    const { app, call } = await start();
    for (const [method, path] of [
      ["GET", "bots/gone"], ["PATCH", "bots/gone"], ["DELETE", "bots/gone"], ["PATCH", "providers/gone"],
      ["DELETE", "providers/gone"], ["GET", "providers/gone/models"], ["POST", "providers/gone/test"],
    ] as const) {
      expect((await call(method, path, method === "PATCH" ? {} : undefined, 404)).error.code).toBe("not_found");
    }
    const response = await app.request("/api/bots", { method: "POST", body: "{" });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "invalid_json", message: expect.any(String) } });
  });
});

describe("first run", () => {
  it.each([false, true])("starts with providers and no sample bots or chats by default (OpenRouter %s)", async keyed => {
    const env: Record<string, string> = keyed ? { OPENROUTER_API_KEY: secret } : {};
    const docs = new MemoryDocumentStore();
    const { call } = await start(env, docs);
    expect((await call("GET", "bots")).items).toEqual([]);
    expect((await docs.query(keys.workspace, { prefix: keys.conversation("") })).items).toEqual([]);
    expect((await call("GET", "providers")).items.map((p: Provider) => p.id).sort()).toEqual(
      keyed ? ["prv_demo", "prv_openrouter"] : ["prv_demo"],
    );
    const bot = await call("POST", "bots", botInput("Wren"), 201);
    await start(env, docs);
    expect((await call("GET", "bots")).items).toEqual([bot]);
  });

  it.each([false, true])("seeds once across concurrent starts and restarts (OpenRouter %s)", async keyed => {
    const env: Record<string, string> = { BOTYARD_SEED: "on" };
    if (keyed) env.OPENROUTER_API_KEY = secret;
    const docs = new MemoryDocumentStore();
    const [a] = await Promise.all([start(env, docs), start(env, docs)]);
    const before = await docs.query(keys.workspace);
    time++;
    await start(env, docs);
    expect(await docs.query(keys.workspace)).toEqual(before);
    const bots: Bot[] = (await a.call("GET", "bots")).items;
    expect(bots.map(b => [b.name, b.role])).toEqual([["Atlas", "Research"], ["Juno", "Ops"], ["Pike", "Support triage"], ["Wren", "Release notes"]]);
    expect(new Set(bots.map(b => b.color)).size).toBe(4);
    expect(new Set(bots.map(b => b.glyph)).size).toBe(4);
    for (const bot of bots) {
      expect(bot.routing).toEqual(keyed ? { primary: { provider: "prv_openrouter", model: "openrouter/auto" }, fallbacks: [ref("prv_demo")] } : { primary: ref("prv_demo"), fallbacks: [] });
      expect(bot.computer).toMatchObject({ enabled: true, memoryMiB: 1024, distro: "alpine" });
    }
    expect((await a.call("GET", "providers")).items).toHaveLength(keyed ? 2 : 1);
    if (keyed) {
      const doc = await docs.get<Provider>(keys.workspace, keys.provider("prv_openrouter"));
      expect(a.ctx.secrets.decrypt(doc!.data.apiKeyEnc!, { aad: secretAad.provider("prv_openrouter") })).toBe(secret);
      expect(JSON.stringify(before)).not.toContain(secret);
    }
    const convs = (await docs.query<Conversation>(keys.workspace, { prefix: keys.conversation("") })).items.map(d => d.data);
    expect(convs).toHaveLength(5);
    expect(convs.filter(c => c.kind === "direct").map(c => c.botIds)).toEqual(bots.map(b => [b.id]));
    expect(convs.find(c => c.kind === "group")).toMatchObject({ id: "conv_launch", title: "Launch room", botIds: ["bot_atlas", "bot_juno", "bot_wren"] });
  });

  it("honors seed off and leaves an existing workspace alone", async () => {
    const docs = new MemoryDocumentStore();
    const { call } = await start({ BOTYARD_SEED: "off", OPENROUTER_API_KEY: secret }, docs);
    expect((await docs.query(keys.workspace)).items).toEqual([]);
    await call("POST", "providers", { name: "Existing", kind: "mock" }, 201);
    const before = await docs.query(keys.workspace);
    await start({ BOTYARD_SEED: "on" }, docs);
    expect(await docs.query(keys.workspace)).toEqual(before);
  });

  it("auto-seeds all configured first-party providers with encrypted keys and vendor base URLs", async () => {
    const docs = new MemoryDocumentStore();
    const { call, ctx } = await start({
      OPENAI_API_KEY: "sk-openai-fixture",
      ANTHROPIC_API_KEY: "sk-ant-fixture",
      GEMINI_API_KEY: "gem-fixture",
      GOOGLE_API_KEY: "google-fallback-ignored",
      XAI_API_KEY: "xai-fixture",
      SUBQ_API_KEY: "subq-fixture",
    }, docs);

    const providers = (await call("GET", "providers")).items as (Provider & { hasApiKey: boolean })[];
    const byId = Object.fromEntries(providers.map(p => [p.id, p]));
    expect(Object.keys(byId).sort()).toEqual(["prv_anthropic", "prv_demo", "prv_google", "prv_openai", "prv_subq", "prv_xai"]);
    expect(byId.prv_openai).toMatchObject({ name: "OpenAI", kind: "openai", baseUrl: "https://api.openai.com/v1", hasApiKey: true });
    expect(byId.prv_anthropic).toMatchObject({ name: "Anthropic", kind: "anthropic", baseUrl: "https://api.anthropic.com/v1", hasApiKey: true });
    expect(byId.prv_google).toMatchObject({ name: "Google Gemini", kind: "google", baseUrl: "https://generativelanguage.googleapis.com", hasApiKey: true });
    expect(byId.prv_subq).toMatchObject({ name: "SubQ", kind: "subq", baseUrl: "https://api.subq.ai/v1", hasApiKey: true });
    expect(byId.prv_xai).toMatchObject({ name: "xAI Grok", kind: "xai", baseUrl: "https://api.x.ai/v1", hasApiKey: true });

    const expectedKeys = [
      ["prv_openai", "sk-openai-fixture"],
      ["prv_anthropic", "sk-ant-fixture"],
      ["prv_google", "gem-fixture"],
      ["prv_xai", "xai-fixture"],
      ["prv_subq", "subq-fixture"],
    ] as const;
    const rawStore = JSON.stringify(await docs.query(keys.workspace));
    for (const [id, plain] of expectedKeys) {
      expect(rawStore).not.toContain(plain);
      const stored = (await docs.get<Provider>(keys.workspace, keys.provider(id)))!.data;
      expect(ctx.secrets.decrypt(stored.apiKeyEnc!, { aad: secretAad.provider(id) })).toBe(plain);
    }
  });

  it("supports GOOGLE_API_KEY as an alias for Google Gemini and routes seeded bots by provider priority", async () => {
    const cases: [Record<string, string>, { provider: string; model: string }][] = [
      [{ BOTYARD_SEED: "on", OPENROUTER_API_KEY: "or-k", OPENAI_API_KEY: "oai-k" }, { provider: "prv_openrouter", model: "openrouter/auto" }],
      [{ BOTYARD_SEED: "on", OPENAI_API_KEY: "oai-k", ANTHROPIC_API_KEY: "ant-k" }, { provider: "prv_openai", model: "gpt-5.4-mini" }],
      [{ BOTYARD_SEED: "on", ANTHROPIC_API_KEY: "ant-k", GOOGLE_API_KEY: "g-k" }, { provider: "prv_anthropic", model: "claude-sonnet-5-5" }],
      [{ BOTYARD_SEED: "on", GOOGLE_API_KEY: "g-k", XAI_API_KEY: "x-k" }, { provider: "prv_google", model: "gemini-3-pro" }],
      [{ BOTYARD_SEED: "on", SUBQ_API_KEY: "s-k" }, { provider: "prv_subq", model: "subq-savant-1.5" }],
      [{ BOTYARD_SEED: "on", XAI_API_KEY: "x-k" }, { provider: "prv_xai", model: "grok-5" }],
    ];
    for (const [env, expectedPrimary] of cases) {
      const docs = new MemoryDocumentStore();
      const { call, ctx } = await start(env, docs);
      const bots: Bot[] = (await call("GET", "bots")).items;
      expect(bots).toHaveLength(4);
      for (const bot of bots) {
        expect(bot.routing).toEqual({ primary: expectedPrimary, fallbacks: [ref("prv_demo")] });
      }
      if (env.GOOGLE_API_KEY && !env.GEMINI_API_KEY) {
        const google = (await docs.get<Provider>(keys.workspace, keys.provider("prv_google")))!.data;
        expect(ctx.secrets.decrypt(google.apiKeyEnc!, { aad: secretAad.provider("prv_google") })).toBe("g-k");
      }
    }
  });
});

describe("sample chats in the shared inbox", () => {
  const withChat = (env: Record<string, string>, docs: MemoryDocumentStore) => start(env, docs, [botsModule, chatModule]);
  const sharedIds = async (call: Awaited<ReturnType<typeof start>>["call"]) =>
    ((await call("GET", "conversations?shared=1&limit=50")).items as Conversation[]).map(c => c.id).sort();
  const samples = ["conv_atlas", "conv_juno", "conv_launch", "conv_pike", "conv_wren"];

  it("lists them when the inbox backfill finished before the team was seeded, keeps existing chats, and survives restarts", async () => {
    const docs = new MemoryDocumentStore();
    const off = await withChat({ BOTYARD_SEED: "off" }, docs);
    await backfillInbox(off.ctx);
    expect((await docs.get<{ done?: boolean }>(keys.workspace, keys.inboxBackfill))?.data.done).toBe(true);
    const existing = await createConversation(off.ctx, { kind: "group", botIds: [], title: "Existing" });
    await off.close();

    time++;
    const on = await withChat({ BOTYARD_SEED: "on" }, docs);
    expect((await on.call("GET", "bots")).items).toHaveLength(4);
    expect(await sharedIds(on.call)).toEqual([...samples, existing.id].sort());
    expect((await docs.query(keys.workspace, { prefix: workPrefix })).items).toEqual([]);
    const inbox = await docs.query(keys.inbox(INBOX_WORKSPACE));
    await on.close();

    time++;
    const again = await withChat({ BOTYARD_SEED: "on" }, docs);
    expect(await sharedIds(again.call)).toEqual([...samples, existing.id].sort());
    expect(await docs.query(keys.inbox(INBOX_WORKSPACE))).toEqual(inbox);
  });

  it("lists them once when several servers seed at the same time", async () => {
    const docs = new MemoryDocumentStore();
    await backfillInbox((await withChat({ BOTYARD_SEED: "off" }, docs)).ctx);
    const [a] = await Promise.all([withChat({ BOTYARD_SEED: "on" }, docs), withChat({ BOTYARD_SEED: "on" }, docs)]);
    expect(await sharedIds(a.call)).toEqual(samples);
    expect((await docs.query(keys.inbox(INBOX_WORKSPACE), { prefix: "act#" })).items).toHaveLength(5);
    expect((await docs.query(keys.workspace, { prefix: workPrefix })).items).toEqual([]);
  });

  it("delivers them later when the first delivery fails", async () => {
    const docs = new MemoryDocumentStore();
    await backfillInbox((await withChat({ BOTYARD_SEED: "off" }, docs)).ctx);
    const transact = docs.transact.bind(docs);
    const spy = vi.spyOn(docs, "transact").mockImplementation(async (pk, ops) => {
      if (pk === keys.inbox(INBOX_WORKSPACE)) throw new Error("Inbox unavailable");
      return transact(pk, ops);
    });
    const on = await withChat({ BOTYARD_SEED: "on" }, docs);
    expect((await docs.query(keys.workspace, { prefix: workPrefix })).items).toHaveLength(5);
    spy.mockRestore();
    await retryDeliveries(on.ctx);
    expect(await sharedIds(on.call)).toEqual(samples);
    expect((await docs.query(keys.workspace, { prefix: workPrefix })).items).toEqual([]);
  });

  it("repairs a store the old seed left unlisted, once, keeping removed samples removed and other inbox rows as they were", async () => {
    const docs = new MemoryDocumentStore();
    const first = await withChat({ BOTYARD_SEED: "off" }, docs);
    await backfillInbox(first.ctx);
    const shared = await createConversation(first.ctx, { kind: "group", botIds: [], title: "Shared" });
    const personal = await createConversation(first.ctx, { kind: "group", botIds: [], title: "Mine", ownerId: "alice" });
    await first.close();
    // What the old seed wrote: the records, with no inbox work.
    time++;
    const sample = (id: string, kind: "direct" | "group", botIds: string[]) =>
      docs.put(keys.workspace, keys.conversation(id), Conversation.parse({ id, kind, title: id, botIds, createdAt: time, updatedAt: time }));
    for (const name of ["atlas", "juno", "pike"]) await sample("conv_" + name, "direct", ["bot_" + name]);
    await sample("conv_launch", "group", ["bot_atlas"]);
    // conv_wren was deleted by someone; a later edit bumped conv_juno's version and activity.
    const juno = (await docs.get<Conversation>(keys.workspace, keys.conversation("conv_juno")))!;
    await docs.put(keys.workspace, juno.sk, { ...juno.data, lastMessageAt: time + 5 }, { condition: { version: juno.version } });
    // An existing entry keeps its read state.
    const entrySk = keys.inboxEntry(shared.id);
    const entry = (await docs.get<{ readAt?: number }>(keys.inbox(INBOX_WORKSPACE), entrySk))!;
    await docs.put(entry.pk, entrySk, { ...entry.data, readAt: 42 }, { condition: { version: entry.version } });
    const personalInbox = await docs.query(keys.inbox("alice"));

    const repaired = await withChat({}, docs);
    expect(await sharedIds(repaired.call)).toEqual(["conv_atlas", "conv_juno", "conv_launch", "conv_pike", shared.id].sort());
    expect((await docs.get(keys.workspace, keys.conversation("conv_wren")))).toBeNull();
    expect((await docs.get<{ readAt?: number }>(keys.inbox(INBOX_WORKSPACE), entrySk))!.data.readAt).toBe(42);
    expect((await docs.get<{ activitySk: string; revision: number }>(keys.inbox(INBOX_WORKSPACE), keys.inboxEntry("conv_juno")))!.data)
      .toMatchObject({ activitySk: keys.inboxActivity("chat", time + 5, "conv_juno"), revision: 2 });
    expect(await docs.query(keys.inbox("alice"))).toEqual(personalInbox);
    expect(personal.ownerId).toBe("alice");
    expect((await docs.query(keys.workspace, { prefix: workPrefix })).items).toEqual([]);
    const inbox = await docs.query(keys.inbox(INBOX_WORKSPACE));
    await repaired.close();

    time++;
    const again = await withChat({ BOTYARD_SEED: "on" }, docs);
    expect(await docs.query(keys.inbox(INBOX_WORKSPACE))).toEqual(inbox);
    expect((await again.call("GET", "bots")).items).toEqual([]);
  });

  it("leaves a workspace that did not opt in alone", async () => {
    const docs = new MemoryDocumentStore();
    const first = await withChat({}, docs);
    await backfillInbox(first.ctx);
    // Chat maintenance keeps its own progress records; compare everything else.
    const records = async () => (await docs.query(keys.workspace)).items.filter(doc => !doc.sk.startsWith("inbox#"));
    const before = await records();
    time++;
    const on = await withChat({ BOTYARD_SEED: "on" }, docs);
    expect(await records()).toEqual(before);
    expect((await on.call("GET", "bots")).items).toEqual([]);
    expect(await sharedIds(on.call)).toEqual([]);
  });
});

describe("computer disk size", () => {
  it("defaults to 2 GiB, grows freely and refuses a size below the disk the computer already has", async () => {
    const { call, ctx } = await start({ BOTYARD_SEED: "on" });
    expect((await call("GET", "bots/bot_atlas")).computer.diskMiB).toBe(2048);
    // Nothing has booted yet: any size is only a wish.
    expect((await call("PATCH", "bots/bot_atlas", { computer: { diskMiB: 4096 } })).computer.diskMiB).toBe(4096);
    expect((await call("PATCH", "bots/bot_atlas", { computer: { diskMiB: 1024 } })).computer.diskMiB).toBe(1024);
    await call("PATCH", "bots/bot_atlas", { computer: { diskMiB: 32 } }, 400);
    await call("PATCH", "bots/bot_atlas", { computer: { diskMiB: 70_000 } }, 400);

    // The coordinator records the disk's size when the computer boots.
    await ctx.docs.put(keys.workspace, keys.computer("cmp_bot_atlas"), {
      id: "cmp_bot_atlas", botId: "bot_atlas", name: "atlas-01", provider: "mock", state: "stopped", leases: [],
      distro: "alpine", memoryMiB: 256, diskMiB: 1024, createdAt: time, updatedAt: time,
    });
    const refused = await call("PATCH", "bots/bot_atlas", { computer: { diskMiB: 512 } }, 400);
    expect(refused.error.message).toBe("This bot's computer already has a 1024 MiB disk, and a disk cannot be made smaller. Choose 1024 MiB or more.");
    // A patch that leaves the disk size out asks for the default, which is larger here.
    expect((await call("PATCH", "bots/bot_atlas", { computer: { memoryMiB: 512 } })).computer).toMatchObject({ memoryMiB: 512, diskMiB: 2048 });
    await call("PATCH", "bots/bot_atlas", { computer: { diskMiB: 1024 } });
    // Other edits are not held up by the disk.
    expect((await call("PATCH", "bots/bot_atlas", { role: "Reading" })).role).toBe("Reading");
  });
});

describe("bot deletion", () => {
  it("keeps bots that could message a deleted bot editable", async () => {
    const { call } = await start({ BOTYARD_SEED: "on" });
    await call("PATCH", "bots/bot_juno", { canMessage: ["bot_atlas", "bot_wren"] });
    await call("DELETE", "bots/bot_atlas");
    expect(await call("PATCH", "bots/bot_juno", { instructions: "Keep going." }))
      .toMatchObject({ instructions: "Keep going.", canMessage: ["bot_wren"] });
    await call("PATCH", "bots/bot_juno", { canMessage: ["bot_atlas"] }, 400);
  });

  it("stops and removes the bot's computer and disables its routines", async () => {
    const { call, ctx } = await start({ BOTYARD_SEED: "on" });
    const computer = {
      id: "cmp_bot_atlas", botId: "bot_atlas", name: "Atlas-01", provider: "mock", state: "busy", leases: [],
      distro: "alpine", memoryMiB: 512, createdAt: time, updatedAt: time,
      lastSnapshot: { key: "computers/cmp_bot_atlas/disk.img", bytes: 1, at: time },
    };
    await ctx.docs.put(keys.workspace, keys.computer(computer.id), computer);
    await ctx.objects.put(computer.lastSnapshot.key, new Uint8Array([1]));
    const stop = vi.fn(async (id: string) => {
      const doc = (await ctx.docs.get<typeof computer>(keys.workspace, keys.computer(id)))!;
      await ctx.docs.put(doc.pk, doc.sk, { ...doc.data, state: "stopped" });
      return { ...doc.data, state: "stopped" };
    });
    ctx.services.coordinator = { stop } as never;
    const routine = (id: string, botId: string) => ({
      id, botId, name: id, prompt: "Go", trigger: { type: "schedule", cron: "* * * * *", timezone: "UTC" },
      enabled: true, nextRunAt: time + 60_000, createdAt: time, updatedAt: time,
    });
    await ctx.docs.put(keys.workspace, keys.routine("rtn_a"), routine("rtn_a", "bot_atlas"));
    await ctx.docs.put(keys.workspace, keys.routine("rtn_j"), routine("rtn_j", "bot_juno"));
    await call("DELETE", "bots/bot_atlas");
    expect(stop).toHaveBeenCalledWith("cmp_bot_atlas", expect.objectContaining({ force: true, snapshot: false }));
    expect(await ctx.docs.get(keys.workspace, keys.computer("cmp_bot_atlas"))).toBeNull();
    expect(await ctx.objects.head("computers/cmp_bot_atlas/disk.img")).toBeNull();
    const a = (await ctx.docs.get<{ enabled: boolean; nextRunAt?: number }>(keys.workspace, keys.routine("rtn_a")))!.data;
    expect(a.enabled).toBe(false);
    expect(a.nextRunAt).toBeUndefined();
    expect((await ctx.docs.get<{ enabled: boolean }>(keys.workspace, keys.routine("rtn_j")))!.data.enabled).toBe(true);
  });
});

describe("members and model fields", () => {
  const member = { [TEST_VIEWER_HEADER]: JSON.stringify({ userId: "usr_member", role: "member", name: "M", email: "m@example.org", via: "session" }) };
  async function as(instance: Awaited<ReturnType<typeof start>>, headers: Record<string, string>, method: string, path: string, body?: unknown) {
    const res = await instance.app.request("/api/" + path, {
      method,
      headers: { ...headers, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    return { status: res.status, text, json: text ? JSON.parse(text) : undefined };
  }
  async function startDemo() {
    const app = await start();
    await app.ctx.docs.put(keys.workspace, keys.provider("prv_demo"), { id: "prv_demo", name: "Demo", kind: "mock", headers: {}, createdAt: time, updatedAt: time });
    return app;
  }
  const leaks = (text: string) => /routing|modelPolicyId|pinnedTier|prv_|"provider"|"model"|smoke-model|demo/.test(text);

  it("shows members bots without routing, policy or pinned tier", async () => {
    const app = await startDemo();
    await app.ctx.docs.put(keys.workspace, keys.modelPolicy("pol_fast"), { id: "pol_fast" });
    const bot = await app.call("POST", "bots", { ...botInput("Atlas"), modelPolicyId: "pol_fast", pinnedTier: "complex" }, 201);
    expect(bot).toMatchObject({ routing: { primary: { provider: "prv_demo" } }, modelPolicyId: "pol_fast", pinnedTier: "complex" });
    const list = await as(app, member, "GET", "bots");
    const one = await as(app, member, "GET", `bots/${bot.id}`);
    for (const res of [list, one]) {
      expect(res.status).toBe(200);
      expect(leaks(res.text), res.text).toBe(false);
    }
    expect(one.json).toMatchObject({ id: bot.id, name: "Atlas", computer: expect.any(Object) });
  });

  it("answers 403 forbidden_field when a member sends a model field", async () => {
    const app = await startDemo();
    const bot = await app.call("POST", "bots", botInput("Juno"), 201);
    for (const field of [{ routing: { primary: ref("prv_demo") } }, { modelPolicyId: "pol_x" }, { pinnedTier: "simple" }, { routing: null }]) {
      const created = await as(app, member, "POST", "bots", { name: "Sneaky", ...field });
      expect(created.status).toBe(403);
      expect(created.json.error.code).toBe("forbidden_field");
      const patched = await as(app, member, "PATCH", `bots/${bot.id}`, field);
      expect(patched.status).toBe(403);
      expect(patched.json.error.code).toBe("forbidden_field");
      expect(leaks(created.text + patched.text)).toBe(false);
    }
  });

  it("lets members create and edit bots that then use the default policy", async () => {
    const app = await startDemo();
    const created = await as(app, member, "POST", "bots", { name: "Pike", role: "Triage" });
    expect(created.status, created.text).toBe(201);
    expect(leaks(created.text)).toBe(false);
    const stored = (await app.ctx.docs.get<Bot>(keys.workspace, keys.bot(created.json.id)))!.data;
    expect(stored.routing).toBeUndefined();
    expect(stored.modelPolicyId).toBeUndefined();

    // Editing their bot after an admin pinned it to a provider that is now gone neither fails nor names it.
    const doc = (await app.ctx.docs.get<Bot>(keys.workspace, keys.bot(created.json.id)))!;
    await app.ctx.docs.put(keys.workspace, doc.sk, { ...doc.data, routing: { primary: { provider: "prv_gone", model: "secret-model" }, fallbacks: [] } });
    const edited = await as(app, member, "PATCH", `bots/${created.json.id}`, { role: "Notes" });
    expect(edited.status, edited.text).toBe(200);
    expect(leaks(edited.text)).toBe(false);
    expect((await app.ctx.docs.get<Bot>(keys.workspace, keys.bot(created.json.id)))!.data.routing?.primary.model).toBe("secret-model");
    // Someone else's bot (here an admin's) is not theirs to change.
    const admin = await app.call("POST", "bots", botInput("Wren"), 201);
    expect((await as(app, member, "PATCH", `bots/${admin.id}`, { role: "Notes" })).status).toBe(403);
  });

  it("keeps providers and model profiles admin-only", async () => {
    const app = await startDemo();
    for (const path of ["providers", "providers/prv_demo/models", "models/profiles"]) {
      const res = await as(app, member, "GET", path);
      expect(res.status, path).toBe(403);
      expect(res.json.error.code).toBe("forbidden");
    }
  });

  it("accepts a bot with a policy, pinned routing, both or neither, and checks the policy exists", async () => {
    const app = await startDemo();
    await app.ctx.docs.put(keys.workspace, keys.modelPolicy("pol_fast"), { id: "pol_fast" });
    expect((await app.call("POST", "bots", { name: "Neither" }, 201)).routing).toBeUndefined();
    await app.call("POST", "bots", { name: "Policy", modelPolicyId: "pol_fast" }, 201);
    const both = await app.call("POST", "bots", { ...botInput("Both"), modelPolicyId: "pol_fast" }, 201);
    expect((await app.call("POST", "bots", { name: "Missing", modelPolicyId: "pol_missing" }, 400)).error.message).toContain("pol_missing");
    await app.call("POST", "bots", { name: "BadKey", modelPolicyId: "bad key!" }, 400);
    // null removes a field again.
    const cleared = await app.call("PATCH", `bots/${both.id}`, { routing: null, modelPolicyId: null });
    expect(cleared).not.toHaveProperty("routing");
    expect(cleared).not.toHaveProperty("modelPolicyId");
    // A policy deleted while the bot is being saved fails the save instead of leaving a dangling reference.
    const docs = app.ctx.docs;
    const transact = docs.transact.bind(docs);
    vi.spyOn(docs, "transact").mockImplementationOnce(async (pk, ops) => {
      await docs.delete(keys.workspace, keys.modelPolicy("pol_fast"));
      return transact(pk, ops);
    });
    await app.call("PATCH", `bots/${both.id}`, { modelPolicyId: "pol_fast" }, 400);
  });
});
