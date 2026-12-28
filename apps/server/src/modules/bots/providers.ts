import { STATUS_CODES } from "node:http";
import {
  keys,
  listPrice,
  newId,
  Provider,
  ProviderInput,
  ProviderPatch,
  PROVIDER_PRESETS,
  recommendedWorkingTokens,
  type Doc,
  type ListPrice,
  type ProviderKeyStatus,
  type ProviderModel,
  type ProviderTestResult,
  type PublicProvider,
  type TokenPrice,
  uniquePresetSpecs,
} from "@botyard/core";
import type { Hono } from "hono";
import { HttpError, notFound, type AppContext } from "../../context.ts";
import { readCapped, ResponseTooLarge } from "../../lib/fetch.ts";
import { readJson, update } from "../../lib/http.ts";
import { secretAad } from "../../lib/secret-rotation.ts";
import { registerOpenRouterConnect } from "./openrouter-connect.ts";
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
const KEY_STATUS_MAX_BYTES = 64 * 1024;
const ERROR_BODY_MAX_BYTES = 16 * 1024;
const MODEL_CACHE_TTL_MS = 300_000;

export function publicProvider({ apiKeyEnc, ...rest }: Provider): PublicProvider {
  return { ...rest, hasApiKey: Boolean(apiKeyEnc) };
}

export function configureProvider(ctx: AppContext, current: Provider, patch: ProviderPatch): Provider {
  const { apiKey, openrouter, ...fields } = patch;
  const provider: Provider = { ...current, ...fields, updatedAt: ctx.now() };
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
  if (openrouter !== undefined) {
    if (openrouter === null) {
      delete provider.openrouter;
    } else {
      if (provider.kind !== "openrouter") {
        throw new HttpError(400, "invalid_request", "OpenRouter routing preferences can only be set on an OpenRouter provider.");
      }
      provider.openrouter = openrouter;
    }
  } else if (provider.kind !== "openrouter") {
    delete provider.openrouter;
  }
  if (apiKey === null) delete provider.apiKeyEnc;
  else if (apiKey !== undefined) provider.apiKeyEnc = ctx.secrets.encrypt(apiKey, { aad: secretAad.provider(provider.id) });
  return provider;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

function toTokenPrice(price: ListPrice): TokenPrice {
  return {
    inputPerMTok: price.inputPerMTok,
    outputPerMTok: price.outputPerMTok,
    ...(price.cacheReadPerMTok !== undefined ? { cacheReadPerMTok: price.cacheReadPerMTok } : {}),
    ...(price.cacheWritePerMTok !== undefined ? { cacheWritePerMTok: price.cacheWritePerMTok } : {}),
  };
}

/**
 * Converts a non-negative USD-per-token decimal string to USD per million tokens
 * by shifting the decimal point directly, avoiding binary float noise like 0.09999999.
 * Returns undefined for negative values (OpenRouter uses "-1" for variable pricing) or invalid input.
 */
export function perTokenToPerMTok(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  const match = /^([+-])?(\d+(?:\.\d+)?|\.\d+)(?:[eE]([+-]?\d+))?$/.exec(trimmed);
  if (!match) return undefined;
  const [, sign, mantissa, expStr] = match;
  if (sign === "-") return undefined;
  const exp = (expStr ? Number(expStr) : 0) + 6;
  if (!Number.isSafeInteger(exp) || exp > 50) return undefined;
  if (exp < -50) return 0;
  const dot = mantissa!.indexOf(".");
  const digits = dot === -1 ? mantissa! : mantissa!.slice(0, dot) + mantissa!.slice(dot + 1);
  const fracLen = dot === -1 ? 0 : mantissa!.length - dot - 1;
  const clean = digits.replace(/^0+/, "") || "0";
  if (clean === "0") return 0;
  const shift = exp - fracLen;
  if (shift > 50) return undefined;
  if (shift < -50) return 0;
  let decimal: string;
  if (shift >= 0) {
    decimal = clean + "0".repeat(shift);
  } else {
    const pos = clean.length + shift;
    decimal = pos > 0 ? `${clean.slice(0, pos)}.${clean.slice(pos)}` : `0.${"0".repeat(-pos)}${clean}`;
  }
  const num = Number(decimal);
  return Number.isFinite(num) && num >= 0 ? num : undefined;
}

/** Parses a YYYY-MM-DD date string to UTC midnight epoch ms, rejecting impossible calendar dates. */
function parseIsoDateMs(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!match) return undefined;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const ms = Date.UTC(year, month - 1, day);
  const date = new Date(ms);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return undefined;
  return ms;
}

function withOptionalSupports(supports: { tools?: boolean; images?: boolean; reasoning?: boolean }): ProviderModel["supports"] | undefined {
  return supports.tools !== undefined || supports.images !== undefined || supports.reasoning !== undefined ? supports : undefined;
}

function parseOpenRouterModel(entry: Record<string, unknown>): ProviderModel | null {
  const id = nonEmptyString(entry.id);
  if (!id) return null;
  const name = nonEmptyString(entry.name);
  const contextLength = positiveInt(entry.context_length);
  const maxOutputTokens = isRecord(entry.top_provider) ? positiveInt(entry.top_provider.max_completion_tokens) : undefined;
  const supportsObj: { tools?: boolean; images?: boolean; reasoning?: boolean } = {};
  if (isRecord(entry.architecture) && Array.isArray(entry.architecture.input_modalities)) {
    supportsObj.images = entry.architecture.input_modalities.includes("image");
  }
  if (Array.isArray(entry.supported_parameters)) {
    supportsObj.tools = entry.supported_parameters.includes("tools");
    supportsObj.reasoning = entry.supported_parameters.includes("reasoning");
  }
  const supports = withOptionalSupports(supportsObj);
  let price: TokenPrice | undefined;
  let priceStepTokens: number | undefined;
  if (isRecord(entry.pricing)) {
    const inputPerMTok = perTokenToPerMTok(entry.pricing.prompt);
    const outputPerMTok = perTokenToPerMTok(entry.pricing.completion);
    if (inputPerMTok !== undefined && outputPerMTok !== undefined) {
      const cacheReadPerMTok = perTokenToPerMTok(entry.pricing.input_cache_read);
      const cacheWritePerMTok = perTokenToPerMTok(entry.pricing.input_cache_write);
      price = {
        inputPerMTok,
        outputPerMTok,
        ...(cacheReadPerMTok !== undefined ? { cacheReadPerMTok } : {}),
        ...(cacheWritePerMTok !== undefined ? { cacheWritePerMTok } : {}),
      };
    }
    if (Array.isArray(entry.pricing.overrides)) {
      for (const override of entry.pricing.overrides) {
        if (!isRecord(override)) continue;
        const step = positiveInt(override.min_prompt_tokens);
        if (step !== undefined && (priceStepTokens === undefined || step < priceStepTokens)) {
          priceStepTokens = step;
        }
      }
    }
  }
  const retiresAt = parseIsoDateMs(entry.expiration_date);
  return {
    id,
    ...(name !== undefined ? { name } : {}),
    ...(contextLength !== undefined ? { contextLength, workingTokens: recommendedWorkingTokens(contextLength, priceStepTokens) } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...(supports ? { supports } : {}),
    ...(price ? { price } : {}),
    ...(retiresAt !== undefined ? { retiresAt } : {}),
  };
}

function capabilitySupported(capabilities: Record<string, unknown>, key: string): boolean | undefined {
  const entry = capabilities[key];
  return isRecord(entry) && typeof entry.supported === "boolean" ? entry.supported : undefined;
}

function parseAnthropicModel(entry: Record<string, unknown>): ProviderModel | null {
  const id = nonEmptyString(entry.id);
  if (!id) return null;
  const name = nonEmptyString(entry.display_name) ?? nonEmptyString(entry.name);
  const contextLength = positiveInt(entry.max_input_tokens);
  const maxOutputTokens = positiveInt(entry.max_tokens);
  const supportsObj: { tools?: boolean; images?: boolean; reasoning?: boolean } = {};
  if (isRecord(entry.capabilities)) {
    const images = capabilitySupported(entry.capabilities, "image_input");
    if (images !== undefined) supportsObj.images = images;
    const reasoning = capabilitySupported(entry.capabilities, "thinking");
    if (reasoning !== undefined) supportsObj.reasoning = reasoning;
    const tools = capabilitySupported(entry.capabilities, "tools");
    if (tools !== undefined) supportsObj.tools = tools;
  }
  const supports = withOptionalSupports(supportsObj);
  const listed = listPrice("anthropic", id);
  const price = listed ? toTokenPrice(listed) : undefined;
  const priceStepTokens = listed?.long?.aboveInputTokens;
  return {
    id,
    ...(name !== undefined ? { name } : {}),
    ...(contextLength !== undefined ? { contextLength, workingTokens: recommendedWorkingTokens(contextLength, priceStepTokens) } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...(supports ? { supports } : {}),
    ...(price ? { price } : {}),
  };
}

const OPENAI_PRESETS = uniquePresetSpecs(PROVIDER_PRESETS.openai);

/**
 * OpenAI's own list carries only ids, so what Botyard knows about its recommended models fills the gaps.
 * Gateways that speak OpenAI's API often add a name and a context size themselves.
 */
function parseOpenAiModel(entry: Record<string, unknown>): ProviderModel | null {
  const model = parseGenericModel(entry);
  if (!model) return null;
  const known = OPENAI_PRESETS.find(spec => spec.model === model.id);
  const listed = listPrice("openai", model.id);
  return {
    ...(known ? {
      name: known.label, contextLength: known.contextTokens, supports: known.supports,
      workingTokens: known.workingTokens ?? recommendedWorkingTokens(known.contextTokens),
    } : {}),
    ...model,
    ...(listed ? { price: toTokenPrice(listed) } : {}),
  };
}

function parseGoogleModel(entry: Record<string, unknown>): ProviderModel | null {
  const rawName = nonEmptyString(entry.name);
  if (!rawName) return null;
  const id = rawName.replace(/^models\//, "");
  if (!id) return null;
  const name = nonEmptyString(entry.displayName);
  const contextLength = positiveInt(entry.inputTokenLimit);
  return {
    id,
    ...(name !== undefined ? { name } : {}),
    ...(contextLength !== undefined ? { contextLength, workingTokens: recommendedWorkingTokens(contextLength) } : {}),
  };
}

function parseGenericModel(entry: Record<string, unknown>): ProviderModel | null {
  const id = nonEmptyString(entry.id);
  if (!id) return null;
  const name = nonEmptyString(entry.name) ?? nonEmptyString(entry.display_name);
  const contextLength = positiveInt(entry.context_length) ?? positiveInt(entry.max_input_tokens);
  return {
    id,
    ...(name !== undefined ? { name } : {}),
    ...(contextLength !== undefined ? { contextLength, workingTokens: recommendedWorkingTokens(contextLength) } : {}),
  };
}

function parseModels(kind: Provider["kind"], raw: unknown): ProviderModel[] | null {
  if (!isRecord(raw)) return null;
  if (kind === "google") {
    const list = raw.models === undefined ? [] : raw.models;
    if (!Array.isArray(list)) return null;
    const out: ProviderModel[] = [];
    for (const item of list) {
      if (!isRecord(item)) continue;
      const model = parseGoogleModel(item);
      if (model) out.push(model);
    }
    return out;
  }
  if (!Array.isArray(raw.data)) return null;
  const parseEntry = kind === "openrouter"
    ? parseOpenRouterModel
    : kind === "anthropic"
      ? parseAnthropicModel
      : kind === "openai"
        ? parseOpenAiModel
        : parseGenericModel;
  const out: ProviderModel[] = [];
  for (const item of raw.data) {
    if (!isRecord(item)) continue;
    const model = parseEntry(item);
    if (model) out.push(model);
  }
  return out;
}

/** Why a provider check failed or how it passed, stable for the client to branch on. */
export type ProviderCheckCode = ProviderTestResult["code"];

/** A failed call to a provider, with a message that is safe to show: it never carries remote text. */
export class ProviderFailure extends HttpError {
  readonly reason: ProviderCheckCode;
  constructor(reason: ProviderCheckCode, message: string) {
    super(502, "provider_error", message);
    this.reason = reason;
  }
}

export const REQUEST_TIMEOUT_MS = 10_000;
const KEY_REJECTED = "The API key was rejected. Check that it's correct and active.";
const KEY_LIMITED = 'Connected. The key works, but it may not list models. Type model names by hand, or allow "List models" for this key on OpenAI.';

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
  if (status === 402) return new ProviderFailure("no_credit", "This provider account has no credit left or reached its spending limit. Add credit or raise the limit, then test again.");
  if (status === 429) return new ProviderFailure("rate_limited", "The provider is limiting requests right now (HTTP 429). Wait a minute and test again.");
  if (status >= 300 && status < 400) return new ProviderFailure("provider_error", `The provider answered with a redirect, ${label}. Check the base URL.`);
  if (status === 404) return new ProviderFailure("provider_error", `The provider returned ${label}. Check the base URL.`);
  if (status >= 500) return new ProviderFailure("provider_error", `The provider returned ${label}. It may be down; try again shortly.`);
  return new ProviderFailure("provider_error", `The provider returned ${label}.`);
}

/** Fetch exceptions, remote status text and response bodies may echo credentials: only the error's kind is reported. */
export function networkFailure(error: unknown, signal: AbortSignal): ProviderFailure {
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

async function isOpenAiMissingScope(response: Response, signal: AbortSignal): Promise<boolean> {
  try {
    const raw = JSON.parse(await readCapped(response, ERROR_BODY_MAX_BYTES, signal));
    if (!isRecord(raw) || !isRecord(raw.error)) return false;
    const code = typeof raw.error.code === "string" ? raw.error.code : undefined;
    const type = typeof raw.error.type === "string" ? raw.error.type : undefined;
    return code === "missing_scope" || code === "insufficient_permissions" || type === "insufficient_permissions";
  } catch {
    return false;
  }
}

/** Sends a GET to the provider's API under `path` without checking HTTP status. */
async function rawProviderGet(provider: Provider, path: string, key: string | undefined, signal: AbortSignal): Promise<Response> {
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
  try {
    return await fetch(url, { method: "GET", headers, signal, redirect: "manual" });
  } catch (error) {
    throw networkFailure(error, signal);
  }
}

async function ensureOk(provider: Provider, response: Response, signal: AbortSignal): Promise<Response> {
  if (response.ok) return response;
  if (provider.kind === "openai" && response.status === 403) {
    if (await isOpenAiMissingScope(response, signal)) {
      throw new ProviderFailure("key_limited", KEY_LIMITED);
    }
    throw statusFailure(provider.kind, response.status);
  }
  await response.body?.cancel();
  throw statusFailure(provider.kind, response.status);
}

/** Reads OpenRouter's GET /key body (capped). Never fails the connection test: returns undefined if unreadable or empty. */
async function readOpenRouterKeyStatus(response: Response, key: string | undefined, signal: AbortSignal): Promise<ProviderKeyStatus | undefined> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readCapped(response, KEY_STATUS_MAX_BYTES, signal));
  } catch {
    return undefined;
  }
  if (!isRecord(raw) || !isRecord(raw.data)) return undefined;
  const data = raw.data;
  const status: ProviderKeyStatus = {};
  if (typeof data.usage === "number" && Number.isFinite(data.usage) && data.usage >= 0) status.usedUsd = data.usage;
  if (typeof data.limit === "number" && Number.isFinite(data.limit) && data.limit >= 0) status.limitUsd = data.limit;
  if (typeof data.limit_remaining === "number" && Number.isFinite(data.limit_remaining)) status.remainingUsd = data.limit_remaining;
  if (typeof data.limit_reset === "string" && /^[a-z0-9_-]{1,32}$/i.test(data.limit_reset) && (!key || !data.limit_reset.includes(key))) {
    status.limitReset = data.limit_reset;
  }
  if (typeof data.expires_at === "string") {
    const ms = Date.parse(data.expires_at);
    if (Number.isFinite(ms)) status.expiresAt = ms;
  }
  return Object.keys(status).length ? status : undefined;
}

/** Reads the model list. `key` defaults to the saved key; pass null to ask without one. */
async function fetchModels(ctx: AppContext, provider: Provider, key: string | null | undefined = savedKey(ctx, provider)): Promise<ProviderModel[]> {
  if (provider.kind === "mock") return [{ id: "demo" }];
  const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  let response: Response;
  if (provider.kind === "openrouter") {
    response = await rawProviderGet(provider, "/models/user", key ?? undefined, signal);
    if (response.status === 404) {
      await response.body?.cancel();
      response = await rawProviderGet(provider, "/models", key ?? undefined, signal);
    }
    await ensureOk(provider, response, signal);
  } else {
    response = await ensureOk(provider, await rawProviderGet(provider, provider.kind === "google" ? "/v1beta/models" : "/models", key ?? undefined, signal), signal);
  }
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
  for (const model of parsed) {
    if (key && (model.id.includes(key) || model.name?.includes(key))) {
      throw new ProviderFailure("bad_response", "The provider returned an invalid model list.");
    }
  }
  return parsed;
}

type ModelCacheEntry = { version: number; expires: number; items: ProviderModel[] };
const modelCaches = new WeakMap<AppContext, Map<string, ModelCacheEntry>>();

function modelCacheFor(ctx: AppContext): Map<string, ModelCacheEntry> {
  let cache = modelCaches.get(ctx);
  if (!cache) {
    cache = new Map();
    modelCaches.set(ctx, cache);
  }
  return cache;
}

/** Reads a provider's model list using the per-app cache keyed on provider document version. */
export async function listProviderModels(ctx: AppContext, doc: Doc<Provider>): Promise<ProviderModel[]> {
  const cache = modelCacheFor(ctx);
  const cached = cache.get(doc.data.id);
  if (cached && cached.version === doc.version && cached.expires > ctx.now()) return cached.items;
  const items = await fetchModels(ctx, doc.data);
  cache.set(doc.data.id, { version: doc.version, expires: ctx.now() + MODEL_CACHE_TTL_MS, items });
  return items;
}

interface ProviderCheck extends Omit<ProviderTestResult, "latencyMs"> {
  /** The model list read along the way, when it was. */
  models?: ProviderModel[];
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
  let keyStatus: ProviderKeyStatus | undefined;
  try {
    key = savedKey(ctx, provider);
    if (!key && provider.kind !== "openai-compatible") return { ok: false, code: "no_key", message: "No API key is saved for this provider." };
    if (provider.kind === "openrouter") {
      const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
      const response = await ensureOk(provider, await rawProviderGet(provider, "/key", key, signal), signal);
      keyStatus = await readOpenRouterKeyStatus(response, key, signal);
      if (keyStatus?.remainingUsd !== undefined && keyStatus.remainingUsd <= 0) {
        return {
          ok: false,
          code: "no_credit",
          message: "This OpenRouter key has reached its spending limit. Raise the key's limit on OpenRouter to keep using it.",
          key: keyStatus,
        };
      }
    }
    const models = await fetchModels(ctx, provider, key);
    const available = `${models.length} ${models.length === 1 ? "model is" : "models are"} available`;
    if (provider.kind !== "openai-compatible") {
      return { ok: true, code: "ok", message: `Connected. The key works and ${available}.`, models, ...(keyStatus ? { key: keyStatus } : {}) };
    }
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
    if (error.reason === "key_limited") {
      return { ok: true, code: "key_limited", message: error.message };
    }
    if (error.reason === "key_rejected" && !key) {
      return { ok: false, code: "no_key", message: "This server requires an API key, and none is saved." };
    }
    return { ok: false, code: error.reason, message: error.message, ...(keyStatus ? { key: keyStatus } : {}) };
  }
}

export function registerProviders(app: Hono, ctx: AppContext) {
  const cache = modelCacheFor(ctx);
  async function get(id: string) {
    const doc = await ctx.docs.get<Provider>(keys.workspace, keys.provider(id));
    if (!doc) throw notFound("Provider");
    return doc;
  }
  // Fixed paths first so they never collide with /api/providers/:id routes.
  registerOpenRouterConnect(app, ctx, {
    clearCache: id => cache.delete(id),
    configureProvider,
    publicProvider,
    networkFailure,
    requestTimeoutMs: REQUEST_TIMEOUT_MS,
  });

  app.get("/api/providers", async c => {
    return c.json({ items: (await providersFor(ctx)).list().map(publicProvider) });
  });
  app.post("/api/providers", async c => {
    const input = await readJson(c, ProviderInput);
    const now = ctx.now();
    const provider = configureProvider(ctx, {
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
      return configureProvider(ctx, current, patch);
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
    ctx.events.publish({ type: "models.changed" });
    return c.json({ ok: true });
  });
  app.post("/api/providers/:id/test", async c => {
    const doc = await get(c.req.param("id"));
    const start = performance.now();
    const { models, ...result } = await checkProvider(ctx, doc.data);
    // A passing test has just read the list the model pickers are about to ask for.
    if (models) cache.set(doc.data.id, { version: doc.version, expires: ctx.now() + MODEL_CACHE_TTL_MS, items: models });
    return c.json({ ...result, latencyMs: Math.round(performance.now() - start) } satisfies ProviderTestResult);
  });
  app.get("/api/providers/:id/models", async c => {
    const doc = await get(c.req.param("id"));
    return c.json({ items: await listProviderModels(ctx, doc) });
  });
}
