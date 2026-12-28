import { STATUS_CODES } from "node:http";
import { Provider, ProviderInput, ProviderPatch, keys, newId, type PublicProvider } from "@botyard/core";
import type { Hono } from "hono";
import { z } from "zod";
import { HttpError, notFound, type AppContext } from "../../context.ts";
import { secretAad } from "../../lib/secret-rotation.ts";
import { readCapped, ResponseTooLarge } from "../../lib/fetch.ts";
import { readJson, update } from "../../lib/http.ts";
import { balanceReader } from "./provider-balance.ts";
import { providersFor } from "./provider-store.ts";
import { changeWorkspace, listBots, providerIds, readPatch } from "./workspace.ts";

export const openRouterUrl = "https://openrouter.ai/api/v1";
/** Where each vendor's API lives when the provider has no base URL of its own. */
export const defaultBaseUrl: Partial<Record<Provider["kind"], string>> = {
  openrouter: openRouterUrl,
  openai: "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com/v1",
  google: "https://generativelanguage.googleapis.com",
  xai: "https://api.x.ai/v1",
};
/** The Anthropic API version the model list is read with. */
const ANTHROPIC_VERSION = "2023-06-01";
/** OpenRouter's full list is a few MiB; anything far past it is not a model list. */
export const MODEL_LIST_MAX_BYTES = 8 * 1024 * 1024;

function publicProvider({ apiKeyEnc, ...rest }: Provider): PublicProvider {
  return { ...rest, hasApiKey: Boolean(apiKeyEnc) };
}

function configure(ctx: AppContext, current: Provider, patch: ProviderPatch) {
  const { apiKey, monthlyBudgetUsd, ...fields } = patch;
  const provider: Provider = { ...current, ...fields, updatedAt: ctx.now() };
  if (monthlyBudgetUsd === null) delete provider.monthlyBudgetUsd;
  else if (monthlyBudgetUsd !== undefined) provider.monthlyBudgetUsd = monthlyBudgetUsd;
  // A base URL belongs to the kind it was entered for: changing the kind alone falls back to the new kind's own.
  if (fields.kind && fields.kind !== current.kind && fields.baseUrl === undefined) delete provider.baseUrl;
  const vendorUrl = defaultBaseUrl[provider.kind];
  if (!provider.baseUrl && vendorUrl) provider.baseUrl = vendorUrl;
  if (provider.kind === "openai-compatible" && !provider.baseUrl) {
    throw new HttpError(400, "invalid_request", "An OpenAI-compatible provider needs a base URL.");
  }
  if (provider.baseUrl) {
    const url = URL.parse(provider.baseUrl);
    if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) {
      throw new HttpError(400, "invalid_request", "Use an HTTP or HTTPS base URL without embedded credentials.");
    }
  }
  if (apiKey === null) delete provider.apiKeyEnc;
  else if (apiKey !== undefined) provider.apiKeyEnc = ctx.secrets.encrypt(apiKey, { aad: secretAad.provider(provider.id) });
  return provider;
}

// `display_name` and `max_input_tokens` are Anthropic's names for a model's label and context window.
const catalog = z.object({
  data: z.array(z.object({
    id: z.string(), name: z.string().nullish(), display_name: z.string().nullish(),
    context_length: z.number().nullish(), max_input_tokens: z.number().nullish(),
  })),
});
// Google's names: `name` is `models/<id>`, `displayName` the label, `inputTokenLimit` the context window.
const googleCatalog = z.object({
  models: z.array(z.object({
    name: z.string(), displayName: z.string().nullish(), inputTokenLimit: z.number().nullish(),
  })).default([]),
});
type Model = { id: string; name?: string; contextLength?: number };

function parseModels(kind: Provider["kind"], raw: unknown): { id: string; name?: string | null; contextLength?: number | null }[] | null {
  if (kind === "google") {
    const parsed = googleCatalog.safeParse(raw);
    if (!parsed.success) return null;
    return parsed.data.models.map(model => ({
      id: model.name.replace(/^models\//, ""), name: model.displayName, contextLength: model.inputTokenLimit,
    }));
  }
  const parsed = catalog.safeParse(raw);
  if (!parsed.success) return null;
  return parsed.data.data.map(model => ({
    id: model.id, name: model.name ?? model.display_name, contextLength: model.context_length ?? model.max_input_tokens,
  }));
}

async function fetchModels(ctx: AppContext, provider: Provider): Promise<Model[]> {
  if (provider.kind === "mock") return [{ id: "demo" }];
  const signal = AbortSignal.timeout(10_000);
  try {
    const url = new URL(provider.baseUrl ?? defaultBaseUrl[provider.kind] ?? openRouterUrl);
    url.pathname = url.pathname.replace(/\/+$/, "") + (provider.kind === "google" ? "/v1beta/models" : "/models");
    const headers = new Headers(provider.headers);
    const key = provider.apiKeyEnc && ctx.secrets.decrypt(provider.apiKeyEnc, { aad: secretAad.provider(provider.id), allowUnbound: true });
    if (provider.kind === "anthropic") {
      // One page holds every model Anthropic lists today; the default page size does not.
      url.searchParams.set("limit", "1000");
      headers.set("anthropic-version", ANTHROPIC_VERSION);
      if (key) headers.set("x-api-key", key);
    } else if (provider.kind === "google") {
      url.searchParams.set("pageSize", "1000");
      if (key) headers.set("x-goog-api-key", key);
    } else if (key) headers.set("Authorization", `Bearer ${key}`);
    const response = await fetch(url, { method: "GET", headers, signal, redirect: "manual" });
    if (!response.ok) {
      await response.body?.cancel();
      throw new HttpError(502, "provider_error", `Provider returned HTTP ${response.status} (${STATUS_CODES[response.status] ?? "request failed"}).`);
    }
    let raw: unknown;
    try {
      raw = JSON.parse(await readCapped(response, MODEL_LIST_MAX_BYTES, signal));
    } catch (error) {
      if (error instanceof ResponseTooLarge) throw new HttpError(502, "provider_error", "The provider's model list is too large.");
      throw error;
    }
    const parsed = parseModels(provider.kind, raw);
    if (!parsed) throw new HttpError(502, "provider_error", "The provider returned an invalid model list.");
    return parsed.map(({ id, name, contextLength }) => {
      if (key && (id.includes(key) || name?.includes(key))) {
        throw new HttpError(502, "provider_error", "The provider returned an invalid model list.");
      }
      return { id, ...(name != null && { name }), ...(contextLength != null && { contextLength }) };
    });
  } catch (error) {
    if (error instanceof HttpError) throw error;
    // Fetch exceptions, remote status text and response bodies may echo credentials.
    throw new HttpError(502, "provider_error", signal.aborted ? "The provider timed out." : "Could not read the provider's model list.");
  }
}

export function registerProviders(app: Hono, ctx: AppContext) {
  const cache = new Map<string, { version: number; expires: number; items: Model[] }>();
  const balances = balanceReader(ctx, openRouterUrl);
  async function get(id: string) {
    const doc = await ctx.docs.get<Provider>(keys.workspace, keys.provider(id));
    if (!doc) throw notFound("Provider");
    return doc;
  }
  app.get("/api/providers", async c => {
    return c.json({ items: (await providersFor(ctx)).list().map(publicProvider) });
  });
  app.post("/api/providers", async c => {
    const input = await readJson(c, ProviderInput);
    const now = ctx.now();
    const provider = configure(ctx, {
      id: newId("prv", now), name: input.name, kind: input.kind, headers: {}, createdAt: now, updatedAt: now,
    }, input);
    await changeWorkspace(ctx, async () => ({
      ops: [{ type: "put", sk: keys.provider(provider.id), data: provider, condition: "absent" }], result: true,
    }));
    ctx.events.publish({ type: "models.changed" });
    return c.json(publicProvider(provider), 201);
  });
  app.patch("/api/providers/:id", async c => {
    const id = c.req.param("id");
    const patch = await readPatch(c, ProviderPatch);
    const next = await update<Provider>(ctx.docs, keys.workspace, keys.provider(id), current => {
      if (!current) throw notFound("Provider");
      return configure(ctx, current, patch);
    });
    cache.delete(id);
    ctx.events.publish({ type: "models.changed" });
    return c.json(publicProvider(next!));
  });
  app.delete("/api/providers/:id", async c => {
    const id = c.req.param("id");
    await changeWorkspace(ctx, async () => {
      const doc = await get(id);
      const names = (await listBots(ctx)).filter(b => providerIds(b.routing).has(id)).map(b => b.name);
      if (names.length) throw new HttpError(409, "conflict", `Provider is used by ${names.join(", ")}.`);
      return { ops: [{ type: "delete", sk: doc.sk, condition: { version: doc.version } }], result: true };
    });
    cache.delete(id);
    balances.forget(id);
    ctx.events.publish({ type: "models.changed" });
    return c.json({ ok: true });
  });
  app.get("/api/providers/:id/balance", async c => c.json(await balances.read(await get(c.req.param("id")))));
  app.post("/api/providers/:id/test", async c => {
    const doc = await get(c.req.param("id"));
    const start = performance.now();
    let ok = true;
    let message = "The provider is reachable.";
    try {
      await fetchModels(ctx, doc.data);
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      ok = false;
      message = error.message;
    }
    return c.json({ ok, message, latencyMs: Math.round(performance.now() - start) });
  });
  app.get("/api/providers/:id/models", async c => {
    const id = c.req.param("id");
    const doc = await get(id);
    const cached = cache.get(id);
    if (cached && cached.version === doc.version && cached.expires > ctx.now()) return c.json({ items: cached.items });
    const items = await fetchModels(ctx, doc.data);
    cache.set(id, { version: doc.version, expires: ctx.now() + 300_000, items });
    return c.json({ items });
  });
}
