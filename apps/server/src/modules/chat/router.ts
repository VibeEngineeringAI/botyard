/**
 * Model routing: turns a bot's `ModelRouting` into one AI SDK language model
 * that tries the primary and then each fallback, and records which one answered.
 */
import type { LanguageModel } from "ai";
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { keys, type Bot, type ModelRef, type Provider } from "@botyard/core";
import type { AppContext } from "../../context.ts";
import { DemoModel, type DemoContext } from "./demo.ts";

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
}

/** A user-facing failure to resolve or call a model. The message is a plain sentence. */
export class ModelUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ModelUnavailableError";
  }
}

async function loadProvider(ctx: AppContext, id: string): Promise<Provider> {
  const doc = await ctx.docs.get<Provider>(keys.workspace, keys.provider(id));
  if (!doc) throw new ModelUnavailableError(`The model provider "${id}" does not exist. Pick another model in the bot's routing.`);
  return doc.data;
}

function apiKey(ctx: AppContext, provider: Provider): string | undefined {
  return provider.apiKeyEnc ? ctx.secrets.decrypt(provider.apiKeyEnc) : undefined;
}

/** Maps Botyard's camelCase OpenRouter preferences onto OpenRouter's request field names. */
function openRouterPreferences(routing: Bot["routing"]["openrouter"]) {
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
  ref: ModelRef;
  kind: Provider["kind"];
  model: LanguageModelV4;
}

export async function resolveModel(
  ctx: AppContext,
  ref: ModelRef,
  options: RouterOptions,
  extra: { bot: Bot; demo: DemoContext },
): Promise<ResolvedModel> {
  const provider = await loadProvider(ctx, ref.provider);
  const override = options.resolveModel?.(provider, ref);
  if (override) return { ref, kind: provider.kind, model: override };
  const fetchOption = options.fetch ? { fetch: options.fetch } : {};
  switch (provider.kind) {
    case "mock": {
      if (ref.model !== "demo") throw new ModelUnavailableError(`The built-in demo provider only has the model "demo", not "${ref.model}".`);
      return { ref, kind: provider.kind, model: new DemoModel(extra.demo, { delayMs: options.demoDelayMs }) };
    }
    case "openrouter": {
      const key = apiKey(ctx, provider);
      if (!key) throw new ModelUnavailableError(`The provider "${provider.name}" has no API key. Add one in Settings.`);
      const openrouter = createOpenRouter({
        apiKey: key,
        ...(provider.baseUrl ? { baseURL: provider.baseUrl } : {}),
        headers: provider.headers,
        compatibility: "strict",
        ...fetchOption,
      });
      const prefs = openRouterPreferences(extra.bot.routing.openrouter);
      // `usage.include` makes OpenRouter report the cost of each call, which the daily budget uses.
      const model = openrouter.chat(ref.model, { usage: { include: true }, ...(prefs ? { provider: prefs } : {}) } as Parameters<typeof openrouter.chat>[1]);
      return { ref, kind: provider.kind, model: model as LanguageModelV4 };
    }
    case "openai-compatible": {
      if (!provider.baseUrl) throw new ModelUnavailableError(`The provider "${provider.name}" has no base URL.`);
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

/** The kind of provider a ref points at, or undefined when it does not exist. */
export async function providerKind(ctx: AppContext, ref: ModelRef): Promise<Provider["kind"] | undefined> {
  const doc = await ctx.docs.get<Provider>(keys.workspace, keys.provider(ref.provider));
  return doc?.data.kind;
}

export interface Answered {
  provider: string;
  model: string;
  fellBack: boolean;
}

const NOT_CONTENT = new Set<StreamPart["type"]>(["stream-start", "response-metadata", "raw", "ping", "text-start", "reasoning-start"]);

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

/**
 * One language model over an ordered list of candidates. A candidate that fails
 * before producing any content (error, HTTP failure, unknown provider, no first
 * chunk within the timeout) is skipped for the next. Once a candidate has
 * produced content, the model is locked to it for the rest of the turn, so a
 * later failure surfaces as an error rather than switching models mid-answer.
 */
export class FailoverModel implements LanguageModelV4 {
  readonly specificationVersion = "v4";
  readonly provider = "botyard";
  readonly modelId: string;
  readonly supportedUrls: Record<string, RegExp[]> = {};
  answered?: Answered;
  readonly usage = { inputTokens: 0, outputTokens: 0 };
  /** Sum of the costs providers reported, in USD. Undefined when none did. */
  costUsd?: number;
  /** One line per failed candidate, for logs. */
  readonly failures: string[] = [];
  private locked?: ResolvedModel;
  private readonly candidates: ModelRef[];
  private readonly resolve: (ref: ModelRef) => Promise<ResolvedModel>;
  private readonly firstChunkTimeoutMs: number;

  constructor(candidates: ModelRef[], resolve: (ref: ModelRef) => Promise<ResolvedModel>, firstChunkTimeoutMs: number) {
    if (candidates.length === 0) throw new Error("FailoverModel needs at least one candidate");
    this.candidates = candidates;
    this.resolve = resolve;
    this.firstChunkTimeoutMs = firstChunkTimeoutMs;
    this.modelId = `${candidates[0]!.provider}/${candidates[0]!.model}`;
  }

  get primary(): ModelRef {
    return this.candidates[0]!;
  }

  private lock(resolved: ResolvedModel, index: number) {
    this.locked = resolved;
    this.answered = { provider: resolved.ref.provider, model: resolved.ref.model, fellBack: index > 0 };
  }

  private observe(part: StreamPart | { type: "finish"; usage: GenerateResult["usage"]; providerMetadata?: GenerateResult["providerMetadata"] }) {
    if (part.type !== "finish") return;
    this.usage.inputTokens += part.usage.inputTokens.total ?? 0;
    this.usage.outputTokens += part.usage.outputTokens.total ?? 0;
    const cost = (part.providerMetadata?.openrouter as { usage?: { cost?: unknown } } | undefined)?.usage?.cost;
    if (typeof cost === "number") this.costUsd = (this.costUsd ?? 0) + cost;
  }

  private allFailed(lastError: unknown): never {
    const detail = this.failures.length === 1 ? this.failures[0]!.replace(/^[^:]+: /, "") : this.failures.join(" ");
    throw new ModelUnavailableError(`No model could answer. ${detail}`, { cause: lastError });
  }

  async doGenerate(options: CallOptions): Promise<GenerateResult> {
    if (this.locked) {
      const result = await this.locked.model.doGenerate(options);
      this.observe({ type: "finish", usage: result.usage, ...(result.providerMetadata ? { providerMetadata: result.providerMetadata } : {}) });
      return result;
    }
    let lastError: unknown;
    for (const [index, ref] of this.candidates.entries()) {
      if (options.abortSignal?.aborted) throw abortError(options.abortSignal);
      try {
        const resolved = await this.resolve(ref);
        const result = await resolved.model.doGenerate(options);
        this.lock(resolved, index);
        this.observe({ type: "finish", usage: result.usage, ...(result.providerMetadata ? { providerMetadata: result.providerMetadata } : {}) });
        return result;
      } catch (error) {
        if (options.abortSignal?.aborted) throw error;
        lastError = error;
        this.failures.push(`${ref.provider}/${ref.model}: ${describeModelError(error)}`);
      }
    }
    this.allFailed(lastError);
  }

  async doStream(options: CallOptions): Promise<StreamResult> {
    if (this.locked) return this.passThrough(await this.locked.model.doStream(options), []);
    let lastError: unknown;
    for (const [index, ref] of this.candidates.entries()) {
      if (options.abortSignal?.aborted) throw abortError(options.abortSignal);
      const attempt = new AbortController();
      const onAbort = () => attempt.abort(options.abortSignal?.reason);
      options.abortSignal?.addEventListener("abort", onAbort, { once: true });
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const error = new ModelUnavailableError(`It did not start answering within ${Math.round(this.firstChunkTimeoutMs / 1000)} seconds.`);
          attempt.abort(error);
          reject(error);
        }, this.firstChunkTimeoutMs);
      });
      timedOut.catch(() => {}); // it is only awaited inside the races below
      let reader: ReadableStreamDefaultReader<StreamPart> | undefined;
      try {
        const resolved = await this.resolve(ref);
        const result = await Promise.race([resolved.model.doStream({ ...options, abortSignal: attempt.signal }), timedOut]);
        reader = result.stream.getReader();
        const buffered: StreamPart[] = [];
        for (;;) {
          const next = await Promise.race([reader.read(), timedOut]);
          if (next.done) throw new ModelUnavailableError("The provider closed the stream before answering.");
          if (next.value.type === "error") throw next.value.error;
          buffered.push(next.value);
          if (!NOT_CONTENT.has(next.value.type)) break;
        }
        clearTimeout(timer);
        this.lock(resolved, index);
        return this.passThrough({ ...result, stream: undefined as never }, buffered, reader, () =>
          options.abortSignal?.removeEventListener("abort", onAbort),
        );
      } catch (error) {
        clearTimeout(timer);
        options.abortSignal?.removeEventListener("abort", onAbort);
        reader?.cancel().catch(() => {});
        if (options.abortSignal?.aborted) throw error;
        lastError = error;
        this.failures.push(`${ref.provider}/${ref.model}: ${describeModelError(error)}`);
      }
    }
    this.allFailed(lastError);
  }

  private passThrough(
    result: StreamResult,
    buffered: StreamPart[],
    reader: ReadableStreamDefaultReader<StreamPart> = result.stream.getReader(),
    cleanup: () => void = () => {},
  ): StreamResult {
    let finished = false;
    const observe = (part: StreamPart) => {
      if (part.type === "finish" || part.type === "error") finished = true;
      this.observe(part);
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
            cleanup();
            if (!finished) controller.enqueue({ type: "error", error: new ModelUnavailableError("The provider closed the stream before finishing the answer.") });
            controller.close();
            return;
          }
          observe(next.value);
          controller.enqueue(next.value);
        } catch (error) {
          cleanup();
          controller.error(error);
        }
      },
      cancel(reason) {
        cleanup();
        return reader.cancel(reason);
      },
    });
    return { ...result, stream };
  }
}

/** Builds the failover model for a bot's main answers (`primary` + `fallbacks`) or light work (`cheap`, else primary). */
export function routeFor(
  ctx: AppContext,
  bot: Bot,
  use: "main" | "cheap",
  options: RouterOptions,
  demo: DemoContext,
): FailoverModel {
  const refs = use === "main" ? [bot.routing.primary, ...bot.routing.fallbacks] : [bot.routing.cheap ?? bot.routing.primary];
  return new FailoverModel(refs, (ref) => resolveModel(ctx, ref, options, { bot, demo }), options.firstChunkTimeoutMs);
}
