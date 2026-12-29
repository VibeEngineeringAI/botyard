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
  subq: "https://api.subq.ai/v1",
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

/** Why a provider check failed or how it passed, stable for the client to branch on. */
type ProviderCheckCode =
  | "ok" | "key_not_checked" | "no_key" | "key_rejected" | "rate_limited" | "timeout" | "unreachable" | "bad_response" | "provider_error";

/** A failed call to a provider, with a message that is safe to show: it never carries remote text. */
class ProviderFailure extends HttpError {
  readonly reason: ProviderCheckCode;
  constructor(reason: ProviderCheckCode, message: string) {
    super(502, "provider_error", message);
    this.reason = reason;
  }
}

const REQUEST_TIMEOUT_MS = 10_000;
const KEY_REJECTED = "The API key was rejected. Check that it's correct and active.";

function savedKey(ctx: AppContext, provider: Provider): string | undefined {
  if (!provider.apiKeyEnc) return undefined;
  try {
    return ctx.secrets.decrypt(provider.apiKeyEnc, { aad: secretAad.provider(provider.id), allowUnbound: true });
  } catch {
    // The decryption error names key ids, not the key, but it means nothing to the person testing.
    throw new ProviderFailure("provider_error", "The saved API key couldn't be decrypted. Enter it again.");
  }
}

function statusFailure(kind: Provider["kind"], status: number): ProviderFailure {
  const label = `HTTP ${status} (${STATUS_CODES[status] ?? "request failed"})`;
  // Google answers a bad key with 400 API_KEY_INVALID; the model list sends nothing else that could be invalid.
  if (status === 401 || status === 403 || (kind === "google" && status === 400)) return new ProviderFailure("key_rejected", KEY_REJECTED);
  if (status === 429) return new ProviderFailure("rate_limited", "The provider is limiting requests right now (HTTP 429). Wait a minute and test again.");
  if (status >= 300 && status < 400) return new ProviderFailure("provider_error", `The provider answered with a redirect, ${label}. Check the base URL.`);
  if (status === 404) return new ProviderFailure("provider_error", `The provider returned ${label}. Check the base URL.`);
  if (status >= 500) return new ProviderFailure("provider_error", `The provider returned ${label}. It may be down; try again shortly.`);
  return new ProviderFailure("provider_error", `The provider returned ${label}.`);
}

/** Fetch exceptions, remote status text and response bodies may echo credentials: only the error's kind is reported. */
function networkFailure(error: unknown, signal: AbortSignal): ProviderFailure {
  if (signal.aborted) {
    return new ProviderFailure("timeout", `The provider didn't answer within ${REQUEST_TIMEOUT_MS / 1000} seconds. Check the base URL, or try again.`);
  }
  const code = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") {
    return new ProviderFailure("unreachable", "Couldn't find the provider's address. Check the base URL and your DNS.");
  }
  if (code === "ECONNREFUSED") {
    return new ProviderFailure("unreachable", "The provider refused the connection. Check the base URL and that the server is running.");
  }
  return new ProviderFailure("unreachable", "Couldn't reach the provider. Check the base URL and your network connection.");
}

/** A GET to the provider's API under `path`, authenticated the way its kind expects. Returns only a 2xx response. */
async function providerGet(provider: Provider, path: string, key: string | undefined, signal: AbortSignal): Promise<Response> {
  const url = new URL(provider.baseUrl ?? defaultBaseUrl[provider.kind] ?? openRouterUrl);
  url.pathname = url.pathname.replace(/\/+$/, "") + path;
  const headers = new Headers(provider.headers);
  if (provider.kind === "anthropic") {
    // One page holds every model Anthropic lists today; the default page size does not.
    url.searchParams.set("limit", "1000");
    headers.set("anthropic-version", ANTHROPIC_VERSION);
    if (key) headers.set("x-api-key", key);
  } else if (provider.kind === "google") {
    url.searchParams.set("pageSize", "1000");
    if (key) headers.set("x-goog-api-key", key);
  } else if (key) headers.set("Authorization", `Bearer ${key}`);
  let response: Response;
  try {
    response = await fetch(url, { method: "GET", headers, signal, redirect: "manual" });
  } catch (error) {
    throw networkFailure(error, signal);
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw statusFailure(provider.kind, response.status);
  }
  return response;
}

/** Reads the model list. `key` defaults to the saved key; pass null to ask without one. */
async function fetchModels(ctx: AppContext, provider: Provider, key: string | null | undefined = savedKey(ctx, provider)): Promise<Model[]> {
  if (provider.kind === "mock") return [{ id: "demo" }];
  const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const response = await providerGet(provider, provider.kind === "google" ? "/v1beta/models" : "/models", key ?? undefined, signal);
  let raw: unknown;
  try {
    raw = JSON.parse(await readCapped(response, MODEL_LIST_MAX_BYTES, signal));
  } catch (error) {
    if (error instanceof ResponseTooLarge) throw new ProviderFailure("bad_response", "The provider's model list is too large.");
    if (error instanceof SyntaxError) throw new ProviderFailure("bad_response", "The provider returned an invalid model list.");
    throw networkFailure(error, signal);
  }
  const parsed = parseModels(provider.kind, raw);
  if (!parsed) throw new ProviderFailure("bad_response", "The provider returned an invalid model list.");
  return parsed.map(({ id, name, contextLength }) => {
    if (key && (id.includes(key) || name?.includes(key))) {
      throw new ProviderFailure("bad_response", "The provider returned an invalid model list.");
    }
    return { id, ...(name != null && { name }), ...(contextLength != null && { contextLength }) };
  });
}

interface ProviderCheck {
  ok: boolean;
  code: ProviderCheckCode;
  message: string;
  /** The model list read along the way, when it was. */
  models?: Model[];
}

/**
 * Tests that the provider answers and that its saved key is accepted, with calls that need the key and spend no tokens:
 * OpenRouter's key endpoint (its model list is public), every other vendor's model list. An OpenAI-compatible server
 * may need no key at all, so its list is asked for again without the key to tell whether the key was checked.
 */
async function checkProvider(ctx: AppContext, provider: Provider): Promise<ProviderCheck> {
  if (provider.kind === "mock") {
    return { ok: true, code: "ok", message: "The built-in demo model is ready. It needs no API key.", models: [{ id: "demo" }] };
  }
  let key: string | undefined;
  try {
    key = savedKey(ctx, provider);
    if (!key && provider.kind !== "openai-compatible") return { ok: false, code: "no_key", message: "No API key is saved for this provider." };
    if (provider.kind === "openrouter") {
      const response = await providerGet(provider, "/key", key, AbortSignal.timeout(REQUEST_TIMEOUT_MS));
      await response.body?.cancel();
    }
    const models = await fetchModels(ctx, provider, key);
    const available = `${models.length} ${models.length === 1 ? "model is" : "models are"} available`;
    if (provider.kind !== "openai-compatible") return { ok: true, code: "ok", message: `Connected. The key works and ${available}.`, models };
    if (!key) {
      return { ok: true, code: "key_not_checked", message: `Connected, and ${available}. This server doesn't require an API key.`, models };
    }
    const keyless = await fetchModels(ctx, provider, null).then(
      () => true,
      // Any refusal or failure without the key leaves the keyed answer standing.
      (error: unknown) => {
        if (error instanceof ProviderFailure) return false;
        throw error;
      },
    );
    if (keyless) {
      return {
        ok: true, code: "key_not_checked", models,
        message: `Connected, and ${available}. This server also answers without a key, so the saved key wasn't checked.`,
      };
    }
    return { ok: true, code: "ok", message: `Connected. The key works and ${available}.`, models };
  } catch (error) {
    if (!(error instanceof ProviderFailure)) throw error;
    if (error.reason === "key_rejected" && !key) {
      return { ok: false, code: "no_key", message: "This server requires an API key, and none is saved." };
    }
    return { ok: false, code: error.reason, message: error.message };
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
    const { models, ...result } = await checkProvider(ctx, doc.data);
    // A passing test has just read the list the model pickers are about to ask for.
    if (models) cache.set(doc.data.id, { version: doc.version, expires: ctx.now() + 300_000, items: models });
    return c.json({ ...result, latencyMs: Math.round(performance.now() - start) });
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
