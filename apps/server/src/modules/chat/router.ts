/**
 * Model calls: resolves a candidate (provider + model) into an AI SDK model,
 * and wraps an ordered candidate list into one language model that fails over
 * before content and records every attempt of every call.
 */
import { createHash } from "node:crypto";
import type { Experimental_DecisionModel, LanguageModel } from "ai";
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { createAnthropic } from "@ai-sdk/anthropic";
import { getModelCapabilities as anthropicCapabilities } from "@ai-sdk/anthropic/internal";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { keys, listPrice, mergeOpenRouterRouting, tokenCharge, type Bot, type ComplexityTier, type ModelChoice, type ModelProfile, type ModelRef, type OpenRouterRouting, type Provider, type TaskKind } from "@botyard/core";
import { providersFor } from "../bots/provider-store.ts";
import type { AppContext } from "../../context.ts";
import { secretAad } from "../../lib/secret-rotation.ts";
import { DemoModel, type DemoContext } from "./demo.ts";
import { measurePrompt } from "./attachmentCost.ts";

export type LanguageModelV4 = Extract<LanguageModel, { specificationVersion: "v4" }>;
export type CallOptions = Parameters<LanguageModelV4["doStream"]>[0];
type StreamResult = Awaited<ReturnType<LanguageModelV4["doStream"]>>;
type GenerateResult = Awaited<ReturnType<LanguageModelV4["doGenerate"]>>;
export type StreamPart = StreamResult["stream"] extends ReadableStream<infer P> ? P : never;

export interface RouterOptions {
  fetch?: typeof fetch;
  /** Delay between demo model chunks. */
  demoDelayMs: number;
  /** How long a model may take to produce its first chunk before the next one is tried. */
  firstChunkTimeoutMs: number;
  /** Test hook: wait before retrying a transient failure. Defaults to a real abortable timer. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Test hook: return a model to use instead of the real provider. */
  resolveModel?: (provider: Provider, ref: ModelRef) => LanguageModelV4 | undefined;
  /** Test hook: return a decision model to use instead of the real provider's. */
  resolveDecision?: (provider: Provider, ref: ModelRef) => Experimental_DecisionModel | undefined;
}

/** Short, fixed error categories. They go into routing decisions; provider text never does. */
export type ErrorCategory = "rate_limited" | "no_credit" | "auth" | "timeout" | "unavailable" | "bad_request" | "empty" | "not_configured" | "aborted" | "error";

const NO_CREDIT_OPENAI_CODES = new Set([
  "insufficient_quota",
  "credit_balance_exhausted",
  "organization_spend_limit_exceeded",
  "project_spend_limit_exceeded",
  "api_key_spend_limit_exceeded",
]);
const NO_CREDIT_ANTHROPIC_CODES = new Set(["enforced_spend_limit_reached"]);
const MAX_ERROR_BODY_CHARS = 16_384;

function hasNoCreditMarker(payload: unknown): boolean {
  if (!payload || typeof payload !== "object") return false;
  const err = (payload as Record<string, unknown>).error;
  if (!err || typeof err !== "object") return false;
  const record = err as Record<string, unknown>;
  if (typeof record.code === "string" && NO_CREDIT_OPENAI_CODES.has(record.code)) return true;
  if (record.type === "insufficient_quota") return true;
  const details = record.details;
  if (details && typeof details === "object") {
    const code = (details as Record<string, unknown>).error_code;
    if (typeof code === "string" && NO_CREDIT_ANTHROPIC_CODES.has(code)) return true;
  }
  return false;
}

/** OpenRouter holds back credit for calls still running. This refusal ends when they do, unlike an empty account. */
function hasInFlightBudgetMarker(payload: unknown): boolean {
  const metadata = (payload as { error?: { metadata?: { limit_source?: unknown } | null } | null } | null | undefined)?.error?.metadata;
  return metadata?.limit_source === "openrouter_in_flight_budget";
}

/** Whether a provider's error body, parsed by the SDK or still text, carries a marker. */
function errorBodyHas(error: { data?: unknown; responseBody?: unknown }, marker: (payload: unknown) => boolean): boolean {
  if (marker(error.data)) return true;
  if (typeof error.responseBody === "string" && error.responseBody.length > 0 && error.responseBody.length <= MAX_ERROR_BODY_CHARS) {
    try {
      return marker(JSON.parse(error.responseBody));
    } catch {
      return false;
    }
  }
  return false;
}

/** A user-facing failure to resolve or call a model. The message is a plain sentence (for admins: it may name the provider). */
export class ModelUnavailableError extends Error {
  readonly category: ErrorCategory;
  constructor(message: string, options?: { cause?: unknown; category?: ErrorCategory }) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = "ModelUnavailableError";
    this.category = options?.category ?? "unavailable";
  }
}

export function errorCategory(error: unknown): ErrorCategory {
  const inner = (error as { lastError?: unknown })?.lastError ?? error;
  if (inner instanceof ModelUnavailableError) return inner.category;
  const e = inner as { name?: string; statusCode?: unknown; cause?: unknown; data?: unknown; responseBody?: unknown };
  if (e?.name === "TimeoutError") return "timeout";
  if (e?.name === "AbortError") return (e.cause as { name?: string } | undefined)?.name === "TimeoutError" ? "timeout" : "aborted";
  const status = typeof e?.statusCode === "number" ? e.statusCode : undefined;
  if (status === 402) return errorBodyHas(e, hasInFlightBudgetMarker) ? "rate_limited" : "no_credit";
  if (status === 429) return errorBodyHas(e, hasNoCreditMarker) ? "no_credit" : "rate_limited";
  if (status === 401 || status === 403) return "auth";
  if (status === 408 || status === 504) return "timeout";
  if (status !== undefined && status >= 400 && status < 500) return "bad_request";
  if (status !== undefined && status >= 500) return "unavailable";
  if (e?.name === "AI_APICallError" || e?.name === "AI_RetryError") return "unavailable";
  if (e?.name === "AI_NoContentGeneratedError" || e?.name === "AI_NoOutputGeneratedError") return "empty";
  return "error";
}

/** What a member is told when a model fails: a plain category sentence that names no provider or model. */
export function memberErrorSentence(category: ErrorCategory | string | undefined): string {
  switch (category) {
    case "rate_limited":
      return "The bot is busy right now. Try again in a moment.";
    case "no_credit":
      return "The bot's model is out of credit. Ask an admin to check it.";
    case "auth":
    case "not_configured":
      return "The bot's model is not set up correctly. Ask an admin to check it.";
    case "timeout":
      return "The bot took too long to answer. Try again.";
    case "unavailable":
    case "empty":
      return "The bot could not answer right now. Try again in a moment.";
    case "bad_request":
      return "The bot could not process this request.";
    case "aborted":
      return "The answer was stopped.";
    default:
      return "Something went wrong while the bot was answering.";
  }
}

async function loadProvider(ctx: AppContext, id: string): Promise<Provider> {
  const provider = (await providersFor(ctx)).get(id);
  if (!provider) throw new ModelUnavailableError(`The model provider "${id}" does not exist. Pick another model in the bot's routing.`, { category: "not_configured" });
  return provider;
}

function apiKey(ctx: AppContext, provider: Provider): string | undefined {
  return provider.apiKeyEnc ? ctx.secrets.decrypt(provider.apiKeyEnc, { aad: secretAad.provider(provider.id), allowUnbound: true }) : undefined;
}

/**
 * Model profiles as the models service sees them: read through for as long as its own snapshot
 * (`directory.ts`) is kept, and dropped as soon as the catalog changes (`models.changed`, which
 * reaches every server process). A turn's candidates come from that snapshot, so checking them
 * against a fresher read than this would not make them any fresher.
 */
const PROFILE_CACHE_MS = 2_000;
const profileCaches = new WeakMap<AppContext, Map<string, { until: number; value: Promise<ModelProfile | undefined> }>>();

function cachedProfile(ctx: AppContext, id: string): Promise<ModelProfile | undefined> {
  let cache = profileCaches.get(ctx);
  if (!cache) {
    const created = new Map<string, { until: number; value: Promise<ModelProfile | undefined> }>();
    cache = created;
    profileCaches.set(ctx, created);
    ctx.onShutdown(ctx.events.subscribe((event) => {
      if (event.type === "models.changed") created.clear();
    }));
  }
  const now = ctx.now();
  const old = cache.get(id);
  if (old && now < old.until) return old.value;
  if (cache.size >= 256) cache.delete(cache.keys().next().value!);
  const value = ctx.docs.get<ModelProfile>(keys.workspace, keys.modelProfile(id)).then((doc) => doc?.data);
  const entry = { until: now + PROFILE_CACHE_MS, value };
  cache.set(id, entry);
  void value.catch(() => {
    if (cache.get(id) === entry) cache.delete(id);
  });
  return value;
}

/** Maps Botyard's camelCase OpenRouter preferences onto OpenRouter's request field names. */
function openRouterPreferences(routing: OpenRouterRouting | undefined) {
  if (!routing) return undefined;
  const prefs: Record<string, unknown> = {};
  if (routing.sort) prefs.sort = routing.sort;
  if (routing.order) prefs.order = routing.order;
  if (routing.only) prefs.only = routing.only;
  if (routing.ignore) prefs.ignore = routing.ignore;
  if (routing.allowFallbacks !== undefined) prefs.allow_fallbacks = routing.allowFallbacks;
  if (routing.dataCollection) prefs.data_collection = routing.dataCollection;
  if (routing.zdr !== undefined) prefs.zdr = routing.zdr;
  return Object.keys(prefs).length ? prefs : undefined;
}

export interface ResolvedModel {
  ref: Candidate;
  kind: Provider["kind"];
  model: LanguageModelV4;
}

export async function resolveModel(
  ctx: AppContext,
  ref: Candidate,
  options: RouterOptions,
  extra: { bot: Bot; demo: DemoContext },
): Promise<ResolvedModel> {
  const [profile, provider] = await Promise.all([
    ref.profileId ? cachedProfile(ctx, ref.profileId) : undefined,
    loadProvider(ctx, ref.provider),
  ]);
  if (ref.profileId) {
    if (!profile?.enabled || profile.provider !== ref.provider || profile.model !== ref.model) {
      throw new ModelUnavailableError("The model profile is no longer available.", { category: "not_configured" });
    }
    ref = {
      ...ref,
      supports: profile.supports,
      price: profile.price,
      contextTokens: profile.contextTokens,
      workingTokens: profile.workingTokens,
      maxOutputTokens: profile.maxOutputTokens,
      effort: profile.effort,
    };
  }
  // A model without a price of its own is charged at the provider's published price, where one is known.
  if (!ref.price) {
    const published = listPrice(provider.kind, ref.model);
    if (published) ref = { ...ref, price: published };
  }
  const override = options.resolveModel?.(provider, ref);
  if (override) return { ref, kind: provider.kind, model: override };
  const fetchOption = options.fetch ? { fetch: options.fetch } : {};
  switch (provider.kind) {
    case "mock": {
      if (ref.model !== "demo") throw new ModelUnavailableError(`The built-in demo provider only has the model "demo", not "${ref.model}".`, { category: "not_configured" });
      return { ref, kind: provider.kind, model: new DemoModel(extra.demo, { delayMs: options.demoDelayMs }) };
    }
    case "openrouter": {
      const key = apiKey(ctx, provider);
      if (!key) throw new ModelUnavailableError(`The provider "${provider.name}" has no API key. Add one in Settings.`, { category: "auth" });
      const openrouter = createOpenRouter({
        apiKey: key,
        ...(provider.baseUrl ? { baseURL: provider.baseUrl } : {}),
        headers: provider.headers,
        compatibility: "strict",
        ...fetchOption,
      });
      const prefs = openRouterPreferences(mergeOpenRouterRouting(provider.openrouter, extra.bot.routing?.openrouter));
      // `usage.include` makes OpenRouter report the cost of each call, which the daily budget uses.
      const model = openrouter.chat(ref.model, { usage: { include: true }, ...(prefs ? { provider: prefs } : {}) } as Parameters<typeof openrouter.chat>[1]);
      return { ref, kind: provider.kind, model: model as LanguageModelV4 };
    }
    case "openai": {
      const key = apiKey(ctx, provider);
      if (!key) throw new ModelUnavailableError(`The provider "${provider.name}" has no API key. Add one in Settings.`, { category: "auth" });
      const openai = createOpenAI({
        apiKey: key,
        ...(provider.baseUrl ? { baseURL: provider.baseUrl } : {}),
        headers: provider.headers,
        ...fetchOption,
      });
      // The Responses API: OpenAI's current models keep their reasoning between tool calls only there.
      return { ref, kind: provider.kind, model: openai.responses(ref.model) };
    }
    case "anthropic": {
      const key = apiKey(ctx, provider);
      if (!key) throw new ModelUnavailableError(`The provider "${provider.name}" has no API key. Add one in Settings.`, { category: "auth" });
      const anthropic = createAnthropic({
        apiKey: key,
        ...(provider.baseUrl ? { baseURL: provider.baseUrl } : {}),
        headers: provider.headers,
        ...fetchOption,
      });
      return { ref, kind: provider.kind, model: anthropic.languageModel(ref.model) };
    }
    case "openai-compatible": {
      if (!provider.baseUrl) throw new ModelUnavailableError(`The provider "${provider.name}" has no base URL.`, { category: "not_configured" });
      const key = apiKey(ctx, provider);
      const compatible = createOpenAICompatible({
        name: provider.id,
        baseURL: provider.baseUrl,
        ...(key ? { apiKey: key } : {}),
        headers: provider.headers,
        includeUsage: true,
        ...fetchOption,
      });
      return { ref, kind: provider.kind, model: compatible.chatModel(ref.model) as LanguageModelV4 };
    }
    // xAI and Google both serve OpenAI chat completions, so text turns need no vendor SDK of their own.
    case "xai":
    case "google": {
      const key = apiKey(ctx, provider);
      if (!key) throw new ModelUnavailableError(`The provider "${provider.name}" has no API key. Add one in Settings.`, { category: "auth" });
      const baseURL = provider.kind === "xai"
        ? (provider.baseUrl ?? "https://api.x.ai/v1")
        : `${(provider.baseUrl ?? "https://generativelanguage.googleapis.com").replace(/\/+$/, "")}/v1beta/openai`;
      const compatible = createOpenAICompatible({
        name: provider.id,
        baseURL,
        apiKey: key,
        headers: provider.headers,
        includeUsage: true,
        ...fetchOption,
      });
      return { ref, kind: provider.kind, model: compatible.chatModel(ref.model) as LanguageModelV4 };
    }
  }
}

/**
 * A model that answers yes/no, choice and score questions with probabilities
 * (OpenAI's Decisions API; on Anthropic, the SDK's adapter over structured
 * output). Undefined for providers that have no such thing.
 */
export async function resolveDecisionModel(ctx: AppContext, ref: ModelRef, options: Pick<RouterOptions, "fetch" | "resolveDecision">): Promise<Experimental_DecisionModel | undefined> {
  const provider = (await providersFor(ctx)).get(ref.provider);
  const override = provider && options.resolveDecision?.(provider, ref);
  if (override) return override;
  const key = provider && apiKey(ctx, provider);
  if (!provider || !key) return undefined;
  const settings = { apiKey: key, ...(provider.baseUrl ? { baseURL: provider.baseUrl } : {}), headers: provider.headers, ...(options.fetch ? { fetch: options.fetch } : {}) };
  if (provider.kind === "openai") return createOpenAI(settings).decisionModel(ref.model);
  if (provider.kind === "anthropic") return createAnthropic(settings).decisionModel(ref.model);
  return undefined;
}

/** The kind of provider a ref points at, or undefined when it does not exist. */
export async function providerKind(ctx: AppContext, ref: ModelRef): Promise<Provider["kind"] | undefined> {
  return (await providersFor(ctx)).kindOf(ref.provider);
}

/** A model the router may use, with what is known about it. */
export interface Candidate extends ModelChoice {
  contextTokens?: number;
  workingTokens?: number;
  maxOutputTokens?: number;
  supports?: ModelProfile["supports"];
  effort?: ModelProfile["effort"];
  price?: ModelProfile["price"];
  /** The complexity tier whose list it came from (policies only). */
  tier?: ComplexityTier;
}

export const sameModel = (a: ModelChoice, b: ModelChoice) => a.provider === b.provider && a.model === b.model && a.profileId === b.profileId;

export interface Attempt extends ModelChoice {
  ok: boolean;
  error?: ErrorCategory;
  ms?: number;
}

/** One model call (one step of a turn, or one generation): what was tried and what it used. Contains no text. */
export interface CallRecord {
  id: string;
  task: TaskKind;
  attempts: Attempt[];
  chosen?: Candidate;
  /** Index of `chosen` in the call's candidate list. */
  chosenIndex?: number;
  inputTokens: number;
  /** Of `inputTokens`: read from the provider's prompt cache, and newly written to it. */
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  /** Provider charge, or estimated from profile rates and token usage. */
  costUsd?: number;
  /** True when any of `costUsd` came from profile rates rather than from the provider. */
  costEstimated?: boolean;
  /** Estimated tokens of the prompt sent. */
  contextTokens: number;
  /** Category of a failure after content had streamed. */
  failedAfterContent?: ErrorCategory;
}

export interface Answered {
  provider: string;
  model: string;
  fellBack: boolean;
}

const NOT_CONTENT = new Set<StreamPart["type"]>(["stream-start", "response-metadata", "raw", "ping", "text-start", "reasoning-start", "text-end", "reasoning-end"]);

export function describeModelError(error: unknown): string {
  if (error instanceof ModelUnavailableError) return error.message;
  if (errorCategory(error) === "no_credit") {
    return "The provider account is out of credit or reached its spending limit. Add credit or raise the limit with the provider.";
  }
  const e = error as { name?: string; message?: string; statusCode?: number };
  const status = typeof e?.statusCode === "number" ? ` (HTTP ${e.statusCode})` : "";
  // Provider error bodies can echo Authorization. Retain the HTTP status,
  // which distinguishes bad credentials, rate limits and upstream outages.
  if (e?.name === "AI_APICallError") return status ? `The provider rejected the request${status}.` : "The provider could not be reached.";
  const message = (e?.message ?? String(error)).replace(/\s+/g, " ").slice(0, 300);
  return `${message}${status}`;
}

function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

const MAX_RETRIES = 2;
const MAX_RETRY_WAIT_MS = 20_000;
const NETWORK_ERROR_CODES = new Set([
  "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN",
  "EHOSTUNREACH", "ENETUNREACH", "EPIPE", "ERR_SOCKET_CLOSED",
  "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "UND_ERR_SOCKET", "UND_ERR_CLOSED",
]);

function responseHeader(error: unknown, name: string): string | undefined {
  const inner = (error as { lastError?: unknown })?.lastError ?? error;
  const headers = (inner as { responseHeaders?: unknown })?.responseHeaders;
  if (!headers || typeof headers !== "object") return undefined;
  if (headers instanceof Headers) return headers.get(name) ?? undefined;
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers as Record<string, unknown>)) {
    if (k.toLowerCase() === lower && typeof v === "string") return v;
  }
  return undefined;
}

function isNetworkError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const e = error as { name?: string; code?: unknown; cause?: unknown };
  if (e.name === "AI_APICallError" || e.name === "AI_RetryError") return true;
  if (error instanceof TypeError) return true;
  if (typeof e.code === "string" && NETWORK_ERROR_CODES.has(e.code)) return true;
  return e.cause !== undefined && e.cause !== error && isNetworkError(e.cause);
}

function isTransientError(error: unknown): boolean {
  const inner = (error as { lastError?: unknown })?.lastError ?? error;
  if (inner instanceof ModelUnavailableError) return false;
  const e = inner as { name?: string; statusCode?: unknown };
  if (e?.name === "AbortError" || e?.name === "TimeoutError") return false;
  if (responseHeader(inner, "x-should-retry")?.trim().toLowerCase() === "false") return false;
  const status = typeof e?.statusCode === "number" ? e.statusCode : undefined;
  if (status !== undefined) {
    if (status === 408 || status === 409 || status >= 500) return true;
    if (status === 429 || status === 402) return errorCategory(inner) === "rate_limited";
    return false;
  }
  return isNetworkError(inner);
}

function parseRetryAfterMs(error: unknown, nowMs = Date.now()): number | undefined {
  const rawMs = responseHeader(error, "retry-after-ms")?.trim();
  if (rawMs !== undefined && rawMs !== "") {
    const ms = Number(rawMs);
    if (Number.isFinite(ms)) return Math.max(0, ms);
  }
  const raw = responseHeader(error, "retry-after")?.trim();
  if (raw !== undefined && raw !== "") {
    const seconds = Number(raw);
    if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
    const dateMs = Date.parse(raw);
    if (Number.isFinite(dateMs)) return Math.max(0, dateMs - nowMs);
  }
  return undefined;
}

function retryWaitMs(error: unknown, retryIndex: number): number {
  const headerMs = parseRetryAfterMs(error);
  if (headerMs !== undefined) return headerMs;
  const base = 500 * 2 ** retryIndex;
  return Math.round(base * (0.75 + Math.random() * 0.5));
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError(signal));
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      clearTimeout(timer);
      timer = undefined;
      reject(abortError(signal!));
    };
    timer = setTimeout(() => {
      timer = undefined;
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** [A-Za-z0-9+/=_-] */
const isWordCode = (c: number) => (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c === 43 || c === 47 || c === 61 || c === 95 || c === 45;
/** Inside a word: a digit or one of +/=_- (what makes a long run look like an id, key or hash). */
const isMarkCode = (c: number) => (c >= 48 && c <= 57) || c === 43 || c === 47 || c === 61 || c === 95 || c === 45;
/** What `\s` matches in a Unicode regular expression. */
const isSpaceCode = (c: number) =>
  (c >= 9 && c <= 13) || c === 32 || c === 0xa0 || c === 0x1680 || (c >= 0x2000 && c <= 0x200a) ||
  c === 0x2028 || c === 0x2029 || c === 0x202f || c === 0x205f || c === 0x3000 || c === 0xfeff;
const utf8Length = (codePoint: number) => (codePoint < 0x80 ? 1 : codePoint < 0x800 ? 2 : codePoint < 0x10000 ? 3 : 4);
const CJK_AT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/uy;

/** `estimateTokens(promptJson(value))`: inline files count for what the model reads, added as numbers. */
export function promptTokens(value: unknown): number {
  const { json, fillerChars } = measurePrompt(value);
  return estimateTokens(json) + Math.ceil(fillerChars / 4);
}

/**
 * Approximate tokenizer headroom for serialized prompts without a model-specific vocabulary.
 * Runs of ASCII word characters count a quarter token per character (nearly one per character
 * for long opaque ids, keys and hashes), whitespace a sixth per byte (half per newline or tab),
 * CJK two per character, and anything else about one per character. One pass, no allocation.
 */
export function estimateTokens(text: string): number {
  let tokens = 0;
  const length = text.length;
  let i = 0;
  while (i < length) {
    const code = text.charCodeAt(i);
    if (isWordCode(code)) {
      const start = i;
      let marked = false;
      let previous = 0;
      for (; i < length; i++) {
        const next = text.charCodeAt(i);
        if (!isWordCode(next)) break;
        // A lowercase letter followed by an uppercase one (camelCase, base64) also marks it.
        if (!marked && (isMarkCode(next) || (previous >= 97 && previous <= 122 && next >= 65 && next <= 90))) marked = true;
        previous = next;
      }
      const run = i - start;
      tokens += run >= 24 && marked ? run * 0.9 : Math.ceil(run / 4);
      continue;
    }
    const codePoint = text.codePointAt(i)!;
    if (isSpaceCode(codePoint)) {
      let bytes = 0;
      let breaks = 0;
      for (; i < length; i++) {
        const space = text.charCodeAt(i);
        if (!isSpaceCode(space)) break;
        bytes += utf8Length(space);
        if (space === 10 || space === 9) breaks++;
      }
      tokens += Math.max(bytes / 6, breaks / 2);
      continue;
    }
    const width = codePoint > 0xffff ? 2 : 1;
    if (codePoint >= 0x80) {
      CJK_AT.lastIndex = i;
      if (CJK_AT.test(text)) {
        tokens += 2;
        i += width;
        continue;
      }
    }
    tokens += Math.max(1, utf8Length(codePoint) * 0.8);
    i += width;
  }
  return Math.ceil(tokens);
}

/** Reserve one eighth of a known window for an answer when the profile has no explicit output cap. */
export function defaultOutputBudget(window: number): number {
  return Math.min(4096, Math.ceil(window / 8));
}

/**
 * On OpenAI and Anthropic the output limit also pays for the model's reasoning, and their current
 * models reason by default. A limit sized for a one-word answer would be spent before any text.
 */
export const REASONING_OUTPUT_FLOOR = 1024;

/**
 * The output limit for a call when neither the call nor the profile sets one. A model that reasons
 * gets more room, or a long think would use up the whole limit and leave no answer.
 */
const REASONING_OUTPUT_BUDGET = 16_384;
function outputBudgetFor({ ref, kind }: ResolvedModel, window: number): number {
  const paysForReasoning = ref.supports?.reasoning === true && (kind === "openai" || kind === "anthropic" || kind === "openrouter");
  return paysForReasoning ? Math.min(REASONING_OUTPUT_BUDGET, Math.ceil(window / 8)) : defaultOutputBudget(window);
}

/**
 * What a call costs at a candidate's price: the profile's own, or the
 * provider's published one (which may charge more for a long prompt).
 */
export function estimateCharge(price: NonNullable<ModelProfile["price"]>, tokens: { input: number; cacheRead: number; cacheWrite: number; output: number }): number {
  return tokenCharge(price, tokens);
}

type PromptMessage = CallOptions["prompt"][number];

/**
 * Anthropic caches a prompt up to each marked block. Two marks: the end of the
 * system prompt (tools and instructions, the same for every conversation of a
 * bot) and the end of the prompt (so the next call, which only appends, reads
 * everything sent so far from the cache).
 */
function markAnthropicCache(prompt: CallOptions["prompt"]): CallOptions["prompt"] {
  const lastSystem = prompt.findLastIndex((message) => message.role === "system");
  const last = prompt.length - 1;
  const mark = (message: PromptMessage): PromptMessage => ({
    ...message,
    providerOptions: { ...message.providerOptions, anthropic: { ...message.providerOptions?.anthropic, cacheControl: { type: "ephemeral" } } },
  });
  return prompt.map((message, index) => (index === lastSystem || index === last ? mark(message) : message));
}

/**
 * OpenAI caches prompt prefixes on its own and uses this key to send calls
 * with the same start to the same cache. Every conversation of a bot starts
 * with the same system prompt, so the key also takes the first message, which
 * tells conversations apart and stays put until a compaction rewrites it.
 */
function openaiCacheKey(prompt: CallOptions["prompt"]): string {
  const firstTurn = prompt.findIndex((message) => message.role !== "system");
  return createHash("sha256").update(JSON.stringify(prompt.slice(0, firstTurn < 0 ? prompt.length : firstTurn + 1))).digest("hex").slice(0, 32);
}

/**
 * Current OpenAI and Anthropic models reason before they answer and, unless asked, return that
 * reasoning sealed: a part with no text. For a profile marked as reasoning, each call asks for a
 * summary, so a reader has something to follow. On Claude that includes the notes it writes
 * between tool calls, which arrive as reasoning too. The reasoning is done and billed either way.
 *
 * Providers treat these settings as part of what they cache, so they must not vary between the
 * calls of a conversation: they depend only on the provider kind and the profile, never on the
 * task, the step or who is reading.
 */
function reasoningOptions(kind: "openai" | "anthropic" | "openrouter", candidate: Candidate): NonNullable<CallOptions["providerOptions"]>[string] {
  if (candidate.supports?.reasoning !== true) return {};
  if (kind === "openai") {
    return { reasoningSummary: "auto", ...(candidate.effort ? { reasoningEffort: candidate.effort } : {}) };
  }
  if (kind === "anthropic") {
    // `display` and `effort` are only accepted with adaptive thinking; a Claude model without it would reject the call.
    return anthropicCapabilities(candidate.model).supportsAdaptiveThinking
      ? { thinking: { type: "adaptive", display: "summarized" }, ...(candidate.effort ? { effort: candidate.effort } : {}) }
      : {};
  }
  return candidate.effort ? { reasoning: { effort: candidate.effort } } : {};
}

/** Adjusts a call for the vendor it goes to. */
function vendorOptions({ ref: candidate, kind }: ResolvedModel, options: CallOptions): CallOptions {
  if (kind !== "openai" && kind !== "anthropic" && kind !== "openrouter") return options;
  const adjusted = options.maxOutputTokens !== undefined && options.maxOutputTokens < REASONING_OUTPUT_FLOOR
    ? { ...options, maxOutputTokens: REASONING_OUTPUT_FLOOR }
    : options;
  const reasoning = reasoningOptions(kind, candidate);
  if (kind === "anthropic") {
    return {
      ...adjusted,
      prompt: markAnthropicCache(adjusted.prompt),
      providerOptions: { ...adjusted.providerOptions, anthropic: { ...reasoning, ...adjusted.providerOptions?.anthropic } },
    };
  }
  if (kind === "openrouter") {
    const openrouter: NonNullable<CallOptions["providerOptions"]>[string] = {
      ...(candidate.model.startsWith("anthropic/") ? { cache_control: { type: "ephemeral" } } : {}),
      ...reasoning,
    };
    return Object.keys(openrouter).length
      ? { ...adjusted, providerOptions: { ...adjusted.providerOptions, openrouter: { ...openrouter, ...adjusted.providerOptions?.openrouter } } }
      : adjusted;
  }
  // Stateless: OpenAI keeps no copy of the exchange to continue from later. The history is sent each time.
  return {
    ...adjusted,
    providerOptions: { ...adjusted.providerOptions, openai: { store: false, promptCacheKey: openaiCacheKey(adjusted.prompt), ...reasoning, ...adjusted.providerOptions?.openai } },
  };
}

function optionsFor(resolved: ResolvedModel, call: CallOptions, inputTokens: number): CallOptions {
  const { ref: candidate } = resolved;
  const options = vendorOptions(resolved, call);
  if (candidate.supports?.tools === false && (options.tools?.length || options.prompt.some(m =>
    m.role === "tool" || (m.role === "assistant" && m.content.some(p => p.type === "tool-call" || p.type === "tool-result"))))) {
    throw new ModelUnavailableError("This model does not support the tools in this request.", { category: "bad_request" });
  }
  if (candidate.supports?.images === false && options.prompt.some(m => m.role !== "system" &&
    m.content.some(p => {
      if (p.type === "file" && p.mediaType.startsWith("image/")) return true;
      if (p.type === "tool-result" && p.output.type === "content") {
        return p.output.value.some(v =>
          (v.type === "file" && v.mediaType.startsWith("image/"))
          || (v as { type?: string }).type === "image-data",
        );
      }
      return false;
    }))) {
    throw new ModelUnavailableError("This model does not support the image in this request.", { category: "bad_request" });
  }
  if (!candidate.contextTokens) return options;
  const remaining = Math.floor(candidate.contextTokens * 0.9) - inputTokens;
  if (remaining < 1) throw new ModelUnavailableError("The request exceeds the model's context window.", { category: "bad_request" });
  const requested = options.maxOutputTokens ?? candidate.maxOutputTokens ?? outputBudgetFor(resolved, candidate.contextTokens);
  return { ...options, maxOutputTokens: Math.min(remaining, requested, candidate.maxOutputTokens ?? requested) };
}

async function generateOnce(model: LanguageModelV4, options: CallOptions): Promise<GenerateResult> {
  const signal = options.abortSignal;
  if (!signal) return model.doGenerate(options);
  signal.throwIfAborted();
  let onAbort!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(abortError(signal));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([model.doGenerate(options), aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

export interface FailoverOptions {
  /** The call's task. A `chat` turn becomes `tool-use` for calls that follow tool results. */
  task: TaskKind;
  /** The request clearly asks for tools: every call of a `chat` turn is `tool-use`. */
  toolUse?: boolean;
  /** Candidates for a task, in order (already including stepped-up tiers). Never empty. */
  plan: (task: TaskKind) => Promise<Candidate[]>;
  /** Candidates for `task`, known up front (used for the first call and for `primary`). */
  initial: Candidate[];
  resolve: (candidate: Candidate) => Promise<ResolvedModel>;
  firstChunkTimeoutMs: number;
  /**
   * How long an answer that has started may go without a chunk before it is ended with a timeout
   * error. Without it a provider that stops mid-answer holds the turn (its conversation lock and
   * computer lease) until the turn's own limit. Default 90 seconds.
   */
  chunkTimeoutMs?: number;
  /** Test hook: wait before retrying a transient failure. Defaults to a real abortable timer. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  newCallId: () => string;
  /** Called once per model call when it has finished (or failed). Must not throw. */
  onCall?: (record: CallRecord) => void;
}

/**
 * One language model over ordered candidates. Within a call, a candidate that
 * fails before producing any content (error, HTTP failure, unknown provider,
 * no first chunk within the timeout) is skipped for the next; the list already
 * continues into the next tier's candidates, so a tier that fails entirely
 * steps up. On the last candidate of a call, transient failures are retried up
 * to twice (honouring Retry-After within a 20 s call cap). Once a candidate has
 * produced content it becomes the locked model for later steps of the turn: if
 * it fails on a later step before that step streams any content, it is retried
 * first and then the task's other candidates are tried, locking onto whichever
 * answers. A step that has already streamed content is never restarted. A
 * planned switch still happens at a step boundary when a chat turn starts using
 * tools and the tool-use list does not include the current model.
 */
export class FailoverModel implements LanguageModelV4 {
  readonly specificationVersion = "v4";
  readonly provider = "botyard";
  readonly modelId: string;
  readonly supportedUrls: Record<string, RegExp[]> = {};
  answered?: Answered;
  /** Totals over every call of the turn. */
  readonly usage = { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 };
  /** Total reported or estimated cost in USD. */
  costUsd?: number;
  /** One line per failed candidate, for logs and for admins' error text. */
  readonly failures: string[] = [];
  readonly calls: CallRecord[] = [];
  private locked?: { candidate: Candidate; task: TaskKind };
  private readonly options: FailoverOptions;
  private readonly plans = new Map<TaskKind, Promise<Candidate[]>>();
  /**
   * Resolved models by candidate, for the steps of this turn: resolving reads the profile and the
   * provider, decrypts its key and builds a client, none of which changes between steps.
   */
  private readonly models = new Map<string, Promise<ResolvedModel>>();

  constructor(options: FailoverOptions) {
    if (options.initial.length === 0) throw new Error("FailoverModel needs at least one candidate");
    this.options = options;
    this.plans.set(options.task === "chat" && options.toolUse ? "tool-use" : options.task, Promise.resolve(options.initial));
    this.modelId = `${options.initial[0]!.provider}/${options.initial[0]!.model}`;
  }

  get primary(): Candidate {
    return this.options.initial[0]!;
  }

  /** The record of the last call that reached a model, if any. */
  get lastCall(): CallRecord | undefined {
    return this.calls.at(-1);
  }

  /** The candidate that is answering the turn, once one has produced content. */
  get current(): Candidate | undefined {
    return this.locked?.candidate;
  }

  private taskFor(prompt: CallOptions["prompt"]): TaskKind {
    const { task, toolUse } = this.options;
    if (task !== "chat") return task;
    if (toolUse) return "tool-use";
    return prompt.at(-1)?.role === "tool" ? "tool-use" : "chat";
  }

  private resolve(candidate: Candidate): Promise<ResolvedModel> {
    const key = JSON.stringify([candidate.provider, candidate.model, candidate.profileId ?? null]);
    let resolved = this.models.get(key);
    if (!resolved) {
      resolved = this.options.resolve(candidate);
      this.models.set(key, resolved);
      // A candidate that could not be resolved may be fixed by the next step (a key added meanwhile).
      resolved.catch(() => {
        if (this.models.get(key) === resolved) this.models.delete(key);
      });
    }
    return resolved;
  }

  private candidatesFor(task: TaskKind): Promise<Candidate[]> {
    let plan = this.plans.get(task);
    if (!plan) {
      plan = this.options.plan(task);
      this.plans.set(task, plan);
    }
    return plan;
  }

  private begin(task: TaskKind, options: CallOptions): CallRecord {
    const record: CallRecord = { id: this.options.newCallId(), task, attempts: [], inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, contextTokens: promptTokens(options.prompt) + (options.tools?.length ? estimateTokens(JSON.stringify(options.tools)) : 0) };
    this.calls.push(record);
    return record;
  }

  private finish(record: CallRecord): void {
    try {
      this.options.onCall?.(record);
    } catch {
      // Recording is best effort and must never break a turn.
    }
  }

  private lock(candidate: Candidate, task: TaskKind, index: number, record: CallRecord, wasLocked: boolean) {
    this.locked = { candidate, task };
    record.chosen = candidate;
    record.chosenIndex = index;
    const fellBack = index > 0 || (wasLocked && (this.answered?.fellBack ?? false));
    this.answered = { provider: candidate.provider, model: candidate.model, fellBack };
  }

  private observe(record: CallRecord, part: StreamPart | { type: "finish"; usage: GenerateResult["usage"]; providerMetadata?: GenerateResult["providerMetadata"] }, outputEstimate = 0) {
    if (part.type !== "finish") return;
    const input = part.usage.inputTokens.total ?? (record.chosen?.price ? record.contextTokens : 0);
    const output = part.usage.outputTokens.total ?? outputEstimate;
    const cacheRead = part.usage.inputTokens.cacheRead ?? 0;
    const cacheWrite = part.usage.inputTokens.cacheWrite ?? 0;
    record.inputTokens += input;
    record.cacheReadTokens += cacheRead;
    record.cacheWriteTokens += cacheWrite;
    record.outputTokens += output;
    this.usage.inputTokens += input;
    this.usage.cacheReadTokens += cacheRead;
    this.usage.cacheWriteTokens += cacheWrite;
    this.usage.outputTokens += output;
    const orUsage = (part.providerMetadata?.openrouter as { usage?: { cost?: unknown; costDetails?: { upstreamInferenceCost?: unknown } } } | undefined)?.usage;
    const rawIsByok = (part.usage.raw as { is_byok?: unknown } | undefined)?.is_byok === true;
    const upstreamCost = rawIsByok && typeof orUsage?.costDetails?.upstreamInferenceCost === "number" ? orUsage.costDetails.upstreamInferenceCost : undefined;
    const providerCost = typeof orUsage?.cost === "number" ? orUsage.cost + (upstreamCost ?? 0) : upstreamCost;
    const price = record.chosen?.price;
    const charge = providerCost !== undefined ? providerCost : price ? estimateCharge(price, { input, cacheRead, cacheWrite, output }) : undefined;
    if (charge !== undefined) {
      record.costEstimated = record.costEstimated === true || providerCost === undefined;
      record.costUsd = (record.costUsd ?? 0) + charge;
      this.costUsd = (this.costUsd ?? 0) + charge;
    }
  }

  private failed(record: CallRecord, candidate: Candidate, error: unknown, started: number, callFailures: string[]) {
    record.attempts.push({ ...choiceOf(candidate), ok: false, error: errorCategory(error), ms: Math.round(performance.now() - started) });
    const line = `${candidate.provider}/${candidate.model}: ${describeModelError(error)}`;
    this.failures.push(line);
    callFailures.push(line);
  }

  private allFailed(record: CallRecord, lastError: unknown, callFailures: string[]): never {
    this.finish(record);
    const unique = [...new Set(callFailures)];
    const detail = unique.length === 1 ? unique[0]!.replace(/^[^:]+: /, "") : unique.join(" ");
    throw new ModelUnavailableError(`No model could answer. ${detail}`, { cause: lastError, category: errorCategory(lastError) });
  }

  /** Ordered candidates to try for this call: locked model first when kept, followed by the rest of the task's list. */
  private async candidatesToTry(task: TaskKind): Promise<{ ordered: Candidate[]; wasLocked: boolean }> {
    const list = await this.candidatesFor(task);
    const locked = this.locked;
    if (!locked) return { ordered: list, wasLocked: false };
    if (locked.task !== task) {
      if (!list.some((candidate) => sameModel(candidate, locked.candidate))) {
        return { ordered: list, wasLocked: false };
      }
      locked.task = task;
    }
    return {
      ordered: [locked.candidate, ...list.filter((candidate) => !sameModel(candidate, locked.candidate))],
      wasLocked: true,
    };
  }

  private async runWithFailover<T>(
    options: CallOptions,
    execute: (resolved: ResolvedModel, callOptions: CallOptions, record: CallRecord) => Promise<() => T>,
  ): Promise<T> {
    const task = this.taskFor(options.prompt);
    const record = this.begin(task, options);
    const { ordered, wasLocked } = await this.candidatesToTry(task);
    const sleep = this.options.sleep ?? defaultSleep;
    const callFailures: string[] = [];
    let lastError: unknown;
    let totalWaitMs = 0;

    for (const [index, candidate] of ordered.entries()) {
      if (options.abortSignal?.aborted) {
        this.finish(record);
        throw abortError(options.abortSignal);
      }
      let resolved: ResolvedModel;
      let callOptions: CallOptions;
      const resolveStarted = performance.now();
      try {
        resolved = await this.resolve(candidate);
        callOptions = optionsFor(resolved, options, record.contextTokens);
      } catch (error) {
        this.failed(record, candidate, error, resolveStarted, callFailures);
        if (options.abortSignal?.aborted) {
          this.finish(record);
          throw error;
        }
        lastError = error;
        continue;
      }
      const canRetry = (wasLocked && index === 0) || index === ordered.length - 1;
      for (let retries = 0; ; ) {
        if (options.abortSignal?.aborted) {
          this.finish(record);
          throw abortError(options.abortSignal);
        }
        const started = performance.now();
        try {
          const finalize = await execute(resolved, callOptions, record);
          record.attempts.push({ ...choiceOf(candidate), ok: true, ms: Math.round(performance.now() - started) });
          this.lock(resolved.ref, task, index, record, wasLocked);
          return finalize();
        } catch (error) {
          this.failed(record, candidate, error, started, callFailures);
          if (options.abortSignal?.aborted) {
            this.finish(record);
            throw error;
          }
          lastError = error;
          if (!canRetry || retries >= MAX_RETRIES || !isTransientError(error)) break;
          const waitMs = retryWaitMs(error, retries);
          if (waitMs > MAX_RETRY_WAIT_MS || totalWaitMs + waitMs > MAX_RETRY_WAIT_MS) {
            lastError = errorCategory(error) === "rate_limited"
              ? error
              : new ModelUnavailableError(describeModelError(error), { cause: error, category: "rate_limited" });
            break;
          }
          totalWaitMs += waitMs;
          retries++;
          try {
            await sleep(waitMs, options.abortSignal);
          } catch (sleepError) {
            this.finish(record);
            throw sleepError;
          }
        }
      }
    }
    this.allFailed(record, lastError, callFailures);
  }

  async doGenerate(options: CallOptions): Promise<GenerateResult> {
    return this.runWithFailover(options, async (resolved, callOptions, record) => {
      const result = await generateOnce(resolved.model, callOptions);
      return () => {
        this.observe(
          record,
          { type: "finish", usage: result.usage, ...(result.providerMetadata ? { providerMetadata: result.providerMetadata } : {}) },
          record.chosen?.price && result.usage.outputTokens.total === undefined ? estimateTokens(JSON.stringify(result.content)) : 0,
        );
        this.finish(record);
        return result;
      };
    });
  }

  async doStream(options: CallOptions): Promise<StreamResult> {
    const { firstChunkTimeoutMs } = this.options;
    return this.runWithFailover(options, async (resolved, callOptions, record) => {
      // Its own signal, so a stalled answer can be cut off without aborting the turn.
      const attempt = new AbortController();
      const onAbort = () => attempt.abort(options.abortSignal?.reason);
      options.abortSignal?.addEventListener("abort", onAbort, { once: true });
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const error = new ModelUnavailableError(`It did not start answering within ${Math.round(firstChunkTimeoutMs / 1000)} seconds.`, { category: "timeout" });
          attempt.abort(error);
          reject(error);
        }, firstChunkTimeoutMs);
      });
      timedOut.catch(() => {}); // it is only awaited inside the races below
      let reader: ReadableStreamDefaultReader<StreamPart> | undefined;
      try {
        const result = await Promise.race([resolved.model.doStream({ ...callOptions, abortSignal: attempt.signal }), timedOut]);
        reader = result.stream.getReader();
        const buffered: StreamPart[] = [];
        for (;;) {
          const next = await Promise.race([reader.read(), timedOut]);
          if (next.done) throw new ModelUnavailableError("The provider closed the stream before answering.", { category: "empty" });
          if (next.value.type === "error") throw next.value.error;
          if (next.value.type === "finish") throw new ModelUnavailableError("The provider finished without answering.", { category: "empty" });
          buffered.push(next.value);
          if ((next.value.type === "text-delta" || next.value.type === "reasoning-delta") && !next.value.delta) continue;
          if (!NOT_CONTENT.has(next.value.type)) break;
        }
        clearTimeout(timer);
        return () => this.passThrough(record, { ...result, stream: undefined as never }, buffered, {
          reader,
          cleanup: () => options.abortSignal?.removeEventListener("abort", onAbort),
          abort: (reason) => attempt.abort(reason),
        });
      } catch (error) {
        clearTimeout(timer);
        options.abortSignal?.removeEventListener("abort", onAbort);
        reader?.cancel().catch(() => {});
        throw error;
      }
    });
  }

  private passThrough(
    record: CallRecord,
    result: StreamResult,
    buffered: StreamPart[],
    hooks: { reader?: ReadableStreamDefaultReader<StreamPart>; cleanup?: () => void; abort?: (reason: unknown) => void } = {},
  ): StreamResult {
    const reader = hooks.reader ?? result.stream.getReader();
    const chunkTimeoutMs = this.options.chunkTimeoutMs ?? 90_000;
    let finished = false;
    let reported = false;
    const report = () => {
      if (reported) return;
      reported = true;
      hooks.cleanup?.();
      this.finish(record);
    };
    // Output is estimated only when the provider reports no usage, from text kept until the call finishes.
    const output: string[] = [];
    const observe = (part: StreamPart) => {
      if (record.chosen?.price) {
        if (part.type === "text-delta" || part.type === "reasoning-delta") output.push(part.delta);
        if (part.type === "tool-call") output.push(part.toolName + part.input);
      }
      if (part.type === "finish" || part.type === "error") finished = true;
      if (part.type === "error") {
        record.failedAfterContent = errorCategory(part.error);
        const last = record.attempts.at(-1);
        if (last) Object.assign(last, { ok: false, error: record.failedAfterContent });
      }
      const estimate = part.type === "finish" && output.length && part.usage.outputTokens.total === undefined ? estimateTokens(output.join("")) : 0;
      this.observe(record, part, estimate);
    };
    const end = (controller: ReadableStreamDefaultController<StreamPart>, error: unknown) => {
      if (!finished) {
        observe({ type: "error", error });
        controller.enqueue({ type: "error", error });
      }
      report();
      controller.close();
    };
    let stallTimer: ReturnType<typeof setTimeout> | undefined;
    let waiting = false;
    let stall!: (value: "stalled") => void;
    const stalled = new Promise<"stalled">((resolve) => { stall = resolve; });
    const stream = new ReadableStream<StreamPart>({
      start(controller) {
        for (const part of buffered) {
          observe(part);
          controller.enqueue(part);
        }
      },
      async pull(controller) {
        // One timer for the whole stream, restarted per read. It only counts while a read waits:
        // a reader that is slow to pull is not the provider stalling.
        waiting = true;
        if (stallTimer) stallTimer.refresh();
        else stallTimer = setTimeout(() => { if (waiting) stall("stalled"); }, chunkTimeoutMs);
        try {
          const next = await Promise.race([reader.read(), stalled]);
          if (next === "stalled") {
            const error = new ModelUnavailableError(`It stopped answering for ${Math.round(chunkTimeoutMs / 1000)} seconds.`, { category: "timeout" });
            hooks.abort?.(error);
            reader.cancel(error).catch(() => {});
            end(controller, error);
            return;
          }
          if (next.done) {
            end(controller, new ModelUnavailableError("The provider closed the stream before finishing the answer.", { category: "unavailable" }));
            return;
          }
          observe(next.value);
          controller.enqueue(next.value);
        } catch (error) {
          observe({ type: "error", error });
          report();
          controller.error(error);
        } finally {
          waiting = false;
          if (finished || reported) {
            clearTimeout(stallTimer);
            stallTimer = undefined;
          }
        }
      },
      cancel(reason) {
        clearTimeout(stallTimer);
        stallTimer = undefined;
        if (!finished) observe({ type: "error", error: new DOMException("The answer was stopped.", "AbortError") });
        report();
        return reader.cancel(reason);
      },
    });
    return { ...result, stream };
  }
}

export function choiceOf(candidate: ModelChoice): ModelChoice {
  return { ...(candidate.profileId ? { profileId: candidate.profileId } : {}), provider: candidate.provider, model: candidate.model };
}
