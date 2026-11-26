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
import { keys, type Bot, type ComplexityTier, type ModelChoice, type ModelProfile, type ModelRef, type Provider, type TaskKind } from "@botyard/core";
import type { AppContext } from "../../context.ts";
import { DemoModel, type DemoContext } from "./demo.ts";
import { promptJson } from "./attachmentCost.ts";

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
  /** Test hook: return a model to use instead of the real provider. */
  resolveModel?: (provider: Provider, ref: ModelRef) => LanguageModelV4 | undefined;
  /** Test hook: return a decision model to use instead of the real provider's. */
  resolveDecision?: (provider: Provider, ref: ModelRef) => Experimental_DecisionModel | undefined;
}

/** Short, fixed error categories. They go into routing decisions; provider text never does. */
export type ErrorCategory = "rate_limited" | "auth" | "timeout" | "unavailable" | "bad_request" | "empty" | "not_configured" | "aborted" | "error";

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
  const e = inner as { name?: string; statusCode?: unknown; cause?: unknown };
  if (e?.name === "TimeoutError") return "timeout";
  if (e?.name === "AbortError") return (e.cause as { name?: string } | undefined)?.name === "TimeoutError" ? "timeout" : "aborted";
  const status = typeof e?.statusCode === "number" ? e.statusCode : undefined;
  if (status === 429) return "rate_limited";
  if (status === 401 || status === 402 || status === 403) return "auth";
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
  const doc = await ctx.docs.get<Provider>(keys.workspace, keys.provider(id));
  if (!doc) throw new ModelUnavailableError(`The model provider "${id}" does not exist. Pick another model in the bot's routing.`, { category: "not_configured" });
  return doc.data;
}

function apiKey(ctx: AppContext, provider: Provider): string | undefined {
  return provider.apiKeyEnc ? ctx.secrets.decrypt(provider.apiKeyEnc) : undefined;
}

/** Maps Botyard's camelCase OpenRouter preferences onto OpenRouter's request field names. */
function openRouterPreferences(routing: NonNullable<Bot["routing"]>["openrouter"]) {
  if (!routing) return undefined;
  const prefs: Record<string, unknown> = {};
  if (routing.sort) prefs.sort = routing.sort;
  if (routing.order) prefs.order = routing.order;
  if (routing.only) prefs.only = routing.only;
  if (routing.ignore) prefs.ignore = routing.ignore;
  if (routing.allowFallbacks !== undefined) prefs.allow_fallbacks = routing.allowFallbacks;
  if (routing.dataCollection) prefs.data_collection = routing.dataCollection;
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
  if (ref.profileId) {
    const profile = (await ctx.docs.get<ModelProfile>(keys.workspace, keys.modelProfile(ref.profileId)))?.data;
    if (!profile?.enabled || profile.provider !== ref.provider || profile.model !== ref.model) {
      throw new ModelUnavailableError("The model profile is no longer available.", { category: "not_configured" });
    }
    ref = { ...ref, supports: profile.supports, price: profile.price, contextTokens: profile.contextTokens, maxOutputTokens: profile.maxOutputTokens };
  }
  const provider = await loadProvider(ctx, ref.provider);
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
      const prefs = openRouterPreferences(extra.bot.routing?.openrouter);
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
  }
}

/**
 * A model that answers yes/no, choice and score questions with probabilities
 * (OpenAI's Decisions API; on Anthropic, the SDK's adapter over structured
 * output). Undefined for providers that have no such thing.
 */
export async function resolveDecisionModel(ctx: AppContext, ref: ModelRef, options: Pick<RouterOptions, "fetch" | "resolveDecision">): Promise<Experimental_DecisionModel | undefined> {
  const provider = (await ctx.docs.get<Provider>(keys.workspace, keys.provider(ref.provider)))?.data;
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
  const doc = await ctx.docs.get<Provider>(keys.workspace, keys.provider(ref.provider));
  return doc?.data.kind;
}

/** A model the router may use, with what is known about it. */
export interface Candidate extends ModelChoice {
  contextTokens?: number;
  maxOutputTokens?: number;
  supports?: ModelProfile["supports"];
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

/** Approximate tokenizer headroom for serialized prompts without a model-specific vocabulary. */
export function estimateTokens(text: string): number {
  let tokens = 0;
  for (const match of text.matchAll(/[A-Za-z0-9+/=_-]+|\s+|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+|[^]/gu)) {
    const run = match[0];
    if (/^\s/u.test(run)) tokens += Math.max(Buffer.byteLength(run) / 6, (run.match(/[\n\t]/g)?.length ?? 0) / 2);
    else if (/^[A-Za-z0-9+/=_-]/.test(run)) {
      const opaque = run.length >= 24 && /[\d+/=_-]|[a-z][A-Z]/.test(run);
      tokens += opaque ? run.length * 0.9 : Math.ceil(run.length / 4);
    } else if (/^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(run)) tokens += 2 * [...run].length;
    else tokens += Math.max(1, Buffer.byteLength(run) * 0.8);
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
 * What a call costs at a profile's rates. Input read from the provider's cache
 * and input written to it have their own rates; each falls back to the plain
 * input rate when the profile has none.
 */
export function estimateCharge(price: NonNullable<ModelProfile["price"]>, tokens: { input: number; cacheRead: number; cacheWrite: number; output: number }): number {
  const fresh = Math.max(0, tokens.input - tokens.cacheRead - tokens.cacheWrite);
  return (fresh * price.inputPerMTok
    + tokens.cacheRead * (price.cacheReadPerMTok ?? price.inputPerMTok)
    + tokens.cacheWrite * (price.cacheWritePerMTok ?? price.inputPerMTok)
    + tokens.output * price.outputPerMTok) / 1_000_000;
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
function reasoningSummaryOptions(kind: "openai" | "anthropic", candidate: Candidate): NonNullable<CallOptions["providerOptions"]>[string] {
  if (candidate.supports?.reasoning !== true) return {};
  if (kind === "openai") return { reasoningSummary: "auto" };
  // `display` is only accepted with adaptive thinking; a Claude model without it would reject the call.
  return anthropicCapabilities(candidate.model).supportsAdaptiveThinking ? { thinking: { type: "adaptive", display: "summarized" } } : {};
}

/** Adjusts a call for the vendor it goes to. */
function vendorOptions({ ref: candidate, kind }: ResolvedModel, options: CallOptions): CallOptions {
  if (kind !== "openai" && kind !== "anthropic") return options;
  const adjusted = options.maxOutputTokens !== undefined && options.maxOutputTokens < REASONING_OUTPUT_FLOOR
    ? { ...options, maxOutputTokens: REASONING_OUTPUT_FLOOR }
    : options;
  const summaries = reasoningSummaryOptions(kind, candidate);
  if (kind === "anthropic") {
    return {
      ...adjusted,
      prompt: markAnthropicCache(adjusted.prompt),
      providerOptions: { ...adjusted.providerOptions, anthropic: { ...summaries, ...adjusted.providerOptions?.anthropic } },
    };
  }
  // Stateless: OpenAI keeps no copy of the exchange to continue from later. The history is sent each time.
  return {
    ...adjusted,
    providerOptions: { ...adjusted.providerOptions, openai: { store: false, promptCacheKey: openaiCacheKey(adjusted.prompt), ...summaries, ...adjusted.providerOptions?.openai } },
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
    m.content.some(p => p.type === "file" && p.mediaType.startsWith("image/")))) {
    throw new ModelUnavailableError("This model does not support the image in this request.", { category: "bad_request" });
  }
  if (!candidate.contextTokens) return options;
  const remaining = Math.floor(candidate.contextTokens * 0.9) - inputTokens;
  if (remaining < 1) throw new ModelUnavailableError("The request exceeds the model's context window.", { category: "bad_request" });
  const requested = options.maxOutputTokens ?? candidate.maxOutputTokens ?? defaultOutputBudget(candidate.contextTokens);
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
  newCallId: () => string;
  /** Called once per model call when it has finished (or failed). Must not throw. */
  onCall?: (record: CallRecord) => void;
}

/**
 * One language model over ordered candidates. Within a call, a candidate that
 * fails before producing any content (error, HTTP failure, unknown provider,
 * no first chunk within the timeout) is skipped for the next; the list already
 * continues into the next tier's candidates, so a tier that fails entirely
 * steps up. Once a candidate has produced content it answers the rest of the
 * turn: a later failure surfaces as an error rather than switching models
 * mid-answer. The only planned switch is at a step boundary, when a chat turn
 * starts using tools and the tool-use list does not include the current model.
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

  private candidatesFor(task: TaskKind): Promise<Candidate[]> {
    let plan = this.plans.get(task);
    if (!plan) {
      plan = this.options.plan(task);
      this.plans.set(task, plan);
    }
    return plan;
  }

  private begin(task: TaskKind, options: CallOptions): CallRecord {
    const record: CallRecord = { id: this.options.newCallId(), task, attempts: [], inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, contextTokens: estimateTokens(promptJson(options.prompt)) + (options.tools?.length ? estimateTokens(JSON.stringify(options.tools)) : 0) };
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

  private lock(candidate: Candidate, task: TaskKind, index: number, record: CallRecord) {
    this.locked = { candidate, task };
    record.chosen = candidate;
    record.chosenIndex = index;
    this.answered = { provider: candidate.provider, model: candidate.model, fellBack: index > 0 };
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
    const cost = (part.providerMetadata?.openrouter as { usage?: { cost?: unknown } } | undefined)?.usage?.cost;
    const price = record.chosen?.price;
    const charge = typeof cost === "number" ? cost : price ? estimateCharge(price, { input, cacheRead, cacheWrite, output }) : undefined;
    if (charge !== undefined) {
      record.costEstimated = record.costEstimated === true || typeof cost !== "number";
      record.costUsd = (record.costUsd ?? 0) + charge;
      this.costUsd = (this.costUsd ?? 0) + charge;
    }
  }

  private failed(record: CallRecord, candidate: Candidate, error: unknown, started: number) {
    record.attempts.push({ ...choiceOf(candidate), ok: false, error: errorCategory(error), ms: Math.round(performance.now() - started) });
    this.failures.push(`${candidate.provider}/${candidate.model}: ${describeModelError(error)}`);
  }

  private allFailed(record: CallRecord, lastError: unknown): never {
    this.finish(record);
    const detail = this.failures.length === 1 ? this.failures[0]!.replace(/^[^:]+: /, "") : this.failures.join(" ");
    throw new ModelUnavailableError(`No model could answer. ${detail}`, { cause: lastError, category: errorCategory(lastError) });
  }

  /** Whether the locked model keeps answering this call (same task, or the new task's list includes it). */
  private async keepLocked(task: TaskKind): Promise<boolean> {
    const locked = this.locked;
    if (!locked) return false;
    if (locked.task === task) return true;
    const keep = (await this.candidatesFor(task)).some((candidate) => sameModel(candidate, locked.candidate));
    if (keep) locked.task = task;
    return keep;
  }

  async doGenerate(options: CallOptions): Promise<GenerateResult> {
    const task = this.taskFor(options.prompt);
    const record = this.begin(task, options);
    if (await this.keepLocked(task)) {
      const { candidate } = this.locked!;
      const started = performance.now();
      try {
        const resolved = await this.options.resolve(candidate);
        const result = await generateOnce(resolved.model, optionsFor(resolved, options, record.contextTokens));
        record.attempts.push({ ...choiceOf(candidate), ok: true, ms: Math.round(performance.now() - started) });
        record.chosen = resolved.ref;
        record.chosenIndex = 0;
        this.observe(record, { type: "finish", usage: result.usage, ...(result.providerMetadata ? { providerMetadata: result.providerMetadata } : {}) },
          record.chosen?.price && result.usage.outputTokens.total === undefined ? estimateTokens(JSON.stringify(result.content)) : 0);
        return result;
      } catch (error) {
        this.failed(record, candidate, error, started);
        throw error;
      } finally {
        this.finish(record);
      }
    }
    let lastError: unknown;
    for (const [index, candidate] of (await this.candidatesFor(task)).entries()) {
      if (options.abortSignal?.aborted) {
        this.finish(record);
        throw abortError(options.abortSignal);
      }
      const started = performance.now();
      try {
        const resolved = await this.options.resolve(candidate);
        const result = await generateOnce(resolved.model, optionsFor(resolved, options, record.contextTokens));
        record.attempts.push({ ...choiceOf(candidate), ok: true, ms: Math.round(performance.now() - started) });
        this.lock(resolved.ref, task, index, record);
        this.observe(record, { type: "finish", usage: result.usage, ...(result.providerMetadata ? { providerMetadata: result.providerMetadata } : {}) },
          record.chosen?.price && result.usage.outputTokens.total === undefined ? estimateTokens(JSON.stringify(result.content)) : 0);
        this.finish(record);
        return result;
      } catch (error) {
        this.failed(record, candidate, error, started);
        if (options.abortSignal?.aborted) {
          this.finish(record);
          throw error;
        }
        lastError = error;
      }
    }
    this.allFailed(record, lastError);
  }

  async doStream(options: CallOptions): Promise<StreamResult> {
    const task = this.taskFor(options.prompt);
    const record = this.begin(task, options);
    if (await this.keepLocked(task)) {
      const { candidate } = this.locked!;
      const started = performance.now();
      try {
        const resolved = await this.options.resolve(candidate);
        const result = await resolved.model.doStream(optionsFor(resolved, options, record.contextTokens));
        record.attempts.push({ ...choiceOf(candidate), ok: true, ms: Math.round(performance.now() - started) });
        record.chosen = resolved.ref;
        record.chosenIndex = 0;
        return this.passThrough(record, result, []);
      } catch (error) {
        this.failed(record, candidate, error, started);
        this.finish(record);
        throw error;
      }
    }
    let lastError: unknown;
    const { firstChunkTimeoutMs } = this.options;
    for (const [index, candidate] of (await this.candidatesFor(task)).entries()) {
      if (options.abortSignal?.aborted) {
        this.finish(record);
        throw abortError(options.abortSignal);
      }
      const started = performance.now();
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
        const resolved = await this.options.resolve(candidate);
        const result = await Promise.race([resolved.model.doStream({ ...optionsFor(resolved, options, record.contextTokens), abortSignal: attempt.signal }), timedOut]);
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
        record.attempts.push({ ...choiceOf(candidate), ok: true, ms: Math.round(performance.now() - started) });
        this.lock(resolved.ref, task, index, record);
        return this.passThrough(record, { ...result, stream: undefined as never }, buffered, reader, () =>
          options.abortSignal?.removeEventListener("abort", onAbort),
        );
      } catch (error) {
        clearTimeout(timer);
        options.abortSignal?.removeEventListener("abort", onAbort);
        reader?.cancel().catch(() => {});
        this.failed(record, candidate, error, started);
        if (options.abortSignal?.aborted) {
          this.finish(record);
          throw error;
        }
        lastError = error;
      }
    }
    this.allFailed(record, lastError);
  }

  private passThrough(
    record: CallRecord,
    result: StreamResult,
    buffered: StreamPart[],
    reader: ReadableStreamDefaultReader<StreamPart> = result.stream.getReader(),
    cleanup: () => void = () => {},
  ): StreamResult {
    let finished = false;
    let reported = false;
    const report = () => {
      if (reported) return;
      reported = true;
      cleanup();
      this.finish(record);
    };
    let outputEstimate = 0;
    const observe = (part: StreamPart) => {
      if (record.chosen?.price) {
        if (part.type === "text-delta" || part.type === "reasoning-delta") outputEstimate += estimateTokens(part.delta);
        if (part.type === "tool-call") outputEstimate += estimateTokens(part.toolName + part.input);
      }
      if (part.type === "finish" || part.type === "error") finished = true;
      if (part.type === "error") {
        record.failedAfterContent = errorCategory(part.error);
        const last = record.attempts.at(-1);
        if (last) Object.assign(last, { ok: false, error: record.failedAfterContent });
      }
      this.observe(record, part, outputEstimate);
    };
    const stream = new ReadableStream<StreamPart>({
      start(controller) {
        for (const part of buffered) {
          observe(part);
          controller.enqueue(part);
        }
      },
      async pull(controller) {
        try {
          const next = await reader.read();
          if (next.done) {
            if (!finished) {
              const error = new ModelUnavailableError("The provider closed the stream before finishing the answer.", { category: "unavailable" });
              observe({ type: "error", error });
              controller.enqueue({ type: "error", error });
            }
            report();
            controller.close();
            return;
          }
          observe(next.value);
          controller.enqueue(next.value);
        } catch (error) {
          observe({ type: "error", error });
          report();
          controller.error(error);
        }
      },
      cancel(reason) {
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
