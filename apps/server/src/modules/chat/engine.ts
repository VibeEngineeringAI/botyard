/**
 * One bot answering once: builds tools and prompt, streams the model through
 * the failover router, and stores the resulting assistant message whether the
 * turn finishes, fails or is aborted.
 */
import {
  convertToModelMessages,
  generateText,
  isStepCount,
  streamText,
  toUIMessageStream,
  type ToolSet,
  type UIMessage,
  type UIMessageChunk,
} from "ai";
import {
  newId,
  type Bot,
  type BotRunRequest,
  type BotRunResult,
  type BotRunner,
  type Conversation,
  type InstalledMcpServer,
  type InstalledSkill,
  type Message,
  type MessageAuthor,
} from "@botyard/core";
import { HttpError, notFound, type AppContext } from "../../context.ts";
import type { DemoContext } from "./demo.ts";
import { fitHistory, systemPrompt, transcriptFor } from "./prompt.ts";
import { describeModelError, ModelUnavailableError, providerKind, routeFor, type LanguageModelV4 } from "./router.ts";
import type { ModelRef, Provider } from "@botyard/core";
import {
  addSpend,
  changeConversation,
  createConversation,
  findOrCreateBotDm,
  getBot,
  getConversation,
  listBots,
  messageText,
  recentMessages,
  recordMessage,
  spentToday,
  TurnInProgressError,
  tryLock,
  type TurnLock,
} from "./store.ts";
import { computerTools, connectMcp, LeaseManager, messageableBots, messageBotTool, skillTools, withPlainErrors, type MessageBotResult } from "./tools.ts";

export interface ChatOptions {
  /** Used for model providers and MCP servers (tests pass an in-process fetch). */
  fetch?: typeof fetch;
  demoDelayMs?: number;
  firstChunkTimeoutMs?: number;
  heartbeatMs?: number;
  lockTtlMs?: number;
  maxSteps?: number;
  /** Test hook: use this model instead of the provider's. */
  resolveModel?: (provider: Provider, ref: ModelRef) => LanguageModelV4 | undefined;
}

export const UNATTENDED_DENIAL = "No one was present to approve this tool call.";
export const EXPIRED_DENIAL = "The user sent a new message instead of answering.";
const MAX_STORED_CHARS = 200_000;

export interface TurnRequest {
  conversation: Conversation;
  bot: Bot;
  /** `unattended`: approval-gated tools are denied automatically. */
  mode: "interactive" | "unattended";
  /** False: the stream has no reader; chunks are dropped and the turn runs to completion. */
  attached: boolean;
  useComputer: boolean;
  /** Bot ids already answering higher up a bot-to-bot chain, ending with this bot. */
  chain: string[];
  lock: TurnLock;
  group?: { queue: string[]; used: number };
  signal?: AbortSignal;
  trigger?: string;
  /** Extend this assistant message instead of starting a new one (after approvals). */
  continueMessageId?: string;
}

export interface TurnOutcome {
  message: Message;
  text: string;
  incomplete: boolean;
  aborted: boolean;
  error?: string;
  pendingApproval: boolean;
}

export interface Turn {
  stream: ReadableStream<UIMessageChunk>;
  done: Promise<TurnOutcome>;
}

type Part = Record<string, unknown>;

function isAbortError(error: unknown): boolean {
  return (error as { name?: string })?.name === "AbortError";
}

/** A plain sentence for an error that ends up in front of the user. */
export function errorSentence(error: unknown): string {
  const inner = (error as { lastError?: unknown })?.lastError ?? error;
  if (inner instanceof ModelUnavailableError || inner instanceof HttpError) return inner.message;
  if (isAbortError(inner)) return "The answer was stopped.";
  return `The model stopped with an error: ${describeModelError(inner)}`;
}

function shorten(parts: Part[]): Part[] {
  if (JSON.stringify(parts).length <= MAX_STORED_CHARS) return parts;
  return parts.map((part) => {
    if (part.state !== "output-available") return part;
    const json = JSON.stringify(part.output ?? null);
    return json.length > 2_000 ? { ...part, output: { note: "Output too large to store; shortened.", preview: json.slice(0, 2_000) } } : part;
  });
}

function settle(parts: Part[]): Part[] {
  return parts.map((part) => ((part.type === "text" || part.type === "reasoning") && part.state === "streaming" ? { ...part, state: "done" } : part));
}

function mcpName(part: Part): string | undefined {
  const name = part.type === "dynamic-tool" ? part.toolName : typeof part.type === "string" && part.type.startsWith("tool-") ? part.type.slice(5) : undefined;
  return typeof name === "string" && name.startsWith("mcp_") ? name : undefined;
}

const hasPendingApproval = (parts: Part[]) => parts.some((part) => part.state === "approval-requested");

export class ChatEngine {
  readonly ctx: AppContext;
  readonly options: Required<Omit<ChatOptions, "fetch" | "resolveModel">> & Pick<ChatOptions, "fetch" | "resolveModel">;
  private readonly inflight = new Set<Promise<unknown>>();
  /** Aborted on server shutdown; every turn listens to it. */
  readonly shutdown = new AbortController();

  constructor(ctx: AppContext, options: ChatOptions = {}) {
    this.ctx = ctx;
    const env = ctx.config.env;
    this.options = {
      demoDelayMs: options.demoDelayMs ?? Number(env.BOTYARD_DEMO_DELAY_MS ?? 25),
      firstChunkTimeoutMs: options.firstChunkTimeoutMs ?? 45_000,
      heartbeatMs: options.heartbeatMs ?? 30_000,
      lockTtlMs: options.lockTtlMs ?? 90_000,
      maxSteps: options.maxSteps ?? 10,
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(options.resolveModel ? { resolveModel: options.resolveModel } : {}),
    };
  }

  /** Runs background work (group follow-ups, approval continuations) and keeps track of it. */
  track(work: () => Promise<void>): void {
    const promise = work().catch((error) => this.ctx.log("chat", "background turn failed", { error: error instanceof Error ? (error.stack ?? error.message) : String(error) }));
    this.inflight.add(promise);
    void promise.finally(() => this.inflight.delete(promise));
  }

  /** Resolves when no background work is left. */
  async idle(): Promise<void> {
    while (this.inflight.size) await Promise.allSettled([...this.inflight]);
  }

  lock(conversationId: string, owner: string): Promise<TurnLock | null> {
    this.shutdown.signal.throwIfAborted();
    let finish!: () => void;
    const lifetime = new Promise<void>(resolve => { finish = resolve; });
    this.inflight.add(lifetime);
    const finished = () => {
      this.inflight.delete(lifetime);
      finish();
    };
    return tryLock(this.ctx, conversationId, this.options.lockTtlMs, owner).then(lock => {
      if (!lock) {
        finished();
        return null;
      }
      return { ...lock, release: () => lock.release().finally(finished) };
    }, error => {
      finished();
      throw error;
    });
  }

  private routerOptions() {
    return {
      demoDelayMs: this.options.demoDelayMs,
      firstChunkTimeoutMs: this.options.firstChunkTimeoutMs,
      ...(this.options.fetch ? { fetch: this.options.fetch } : {}),
      ...(this.options.resolveModel ? { resolveModel: this.options.resolveModel } : {}),
    };
  }

  /** Throws when the bot has spent its daily budget. Only providers that report cost (OpenRouter) count. */
  async checkBudget(bot: Bot): Promise<void> {
    const max = bot.routing.maxDailyUsd;
    if (max === undefined) return;
    const spent = await spentToday(this.ctx, bot.id);
    if (spent >= max) throw new HttpError(429, "budget_exceeded", `${bot.name} has reached its daily budget of $${max.toFixed(2)}. It can answer again tomorrow (UTC), or raise the budget in its routing.`);
  }

  async startTurn(request: TurnRequest): Promise<Turn> {
    const { ctx } = this;
    const { conversation, bot } = request;
    await this.checkBudget(bot);

    const controller = new AbortController();
    const abort = (reason?: unknown) => controller.abort(reason);
    const signals = [controller.signal, this.shutdown.signal, request.lock.signal];
    if (request.signal) signals.push(request.signal);
    const signal = AbortSignal.any(signals);
    signal.throwIfAborted();

    const allBots = await listBots(ctx);
    const byId = new Map(allBots.map((b) => [b.id, b]));
    const members = conversation.botIds.map((id) => byId.get(id)).filter((b): b is Bot => Boolean(b));
    const names = new Map(allBots.map((b) => [b.id, b.name]));
    const history = await recentMessages(ctx, conversation.id);
    const continued = request.continueMessageId ? history.find((m) => m.id === request.continueMessageId) : undefined;
    if (request.continueMessageId && !continued) throw notFound("Message");

    const notes: string[] = [];
    let skills: InstalledSkill[] = [];
    let mcpServers: InstalledMcpServer[] = [];
    const capabilities = ctx.services.capabilities;
    if (capabilities) {
      try {
        ({ skills, mcpServers } = await capabilities.forBot(bot.id));
      } catch (error) {
        ctx.log("chat", "could not load installed capabilities", { botId: bot.id, error: String(error) });
        notes.push("Installed skills and services could not be loaded for this answer.");
      }
    }

    const tools: ToolSet = {};
    const coordinator = ctx.services.coordinator;
    const computerOn = Boolean(coordinator && bot.computer.enabled && request.useComputer);
    const lease = computerOn ? new LeaseManager(ctx, coordinator!, bot.id, `chat:${conversation.id}`, this.options.heartbeatMs) : null;
    if (lease) {
      Object.assign(tools, withPlainErrors(computerTools(lease)));
      if (bot.computer.autoStart) coordinator!.start(bot.id).catch((error) => ctx.log("chat", "computer auto-start failed", { botId: bot.id, error: String(error) }));
    }
    const messageable = messageableBots(bot, allBots);
    if (messageable.length) {
      Object.assign(
        tools,
        withPlainErrors(messageBotTool({ bot, allBots, chain: request.chain, send: (target, text, signal) => this.messageBot(bot, target, text, request.chain, signal) })),
      );
    }
    if (skills.length) Object.assign(tools, withPlainErrors(skillTools(skills)));
    const mcp = await connectMcp(ctx, mcpServers, { ...(this.options.fetch ? { fetch: this.options.fetch } : {}), signal });
    Object.assign(tools, withPlainErrors(mcp.tools));
    notes.push(...mcp.notes);

    const cleanup = async () => {
      await lease?.release();
      await mcp.close();
    };

    try {
      const approvalTools = bot.requireApprovalFor.filter((name) => name in tools);
      const toolApproval = Object.fromEntries(
        approvalTools.map((name) => [name, request.mode === "unattended" ? ({ type: "denied", reason: UNATTENDED_DENIAL } as const) : ("user-approval" as const)]),
      );

      const demo: DemoContext = {
        botName: bot.name,
        role: bot.role,
        bots: [...new Map([...members, ...messageable].filter((b) => b.id !== bot.id).map((b) => [b.id, { id: b.id, name: b.name }])).values()],
        skills: skills.map((s) => s.name),
      };
      const model = routeFor(ctx, bot, "main", this.routerOptions(), demo);
      const system = systemPrompt({
        bot,
        conversation,
        members,
        messageable,
        skills,
        toolNames: Object.keys(tools),
        approvalTools,
        notes,
        unattended: request.mode === "unattended",
        computer: lease ? bot.computer : null,
        now: ctx.now(),
      });
      if (continued) {
        continued.parts = continued.parts.map(part => {
          const name = mcpName(part);
          const approval = part.approval as { approved?: boolean } | undefined;
          if (!name || part.state !== "approval-responded" || !approval?.approved) return part;
          if (part.botyardMcpBinding && part.botyardMcpBinding === mcp.bindings.get(name)) return part;
          return { ...part, approval: { ...approval, approved: false, reason: "The installed MCP tool changed after approval was requested." } };
        });
      }
      const view = fitHistory(transcriptFor(bot, history, names));
      const messages = await convertToModelMessages(view, { tools, ignoreIncompleteToolCalls: true });

      const messageId = continued?.id ?? newId("msg", ctx.now());
      const createdAt = continued?.createdAt ?? ctx.now();
      const hasTools = Object.keys(tools).length > 0;
      const result = streamText({
        model,
        instructions: system,
        messages,
        ...(hasTools ? { tools, toolApproval } : {}),
        stopWhen: isStepCount(this.options.maxSteps),
        // Failover replaces the SDK's retries: a failing model is skipped, not retried.
        maxRetries: 0,
        // The SDK default logs the raw provider error, including its response body.
        onError: ({ error }) => ctx.log("chat", "model stream failed", { botId: bot.id, error: errorSentence(error) }),
        abortSignal: signal,
      });

      let ended: { responseMessage: UIMessage; isAborted: boolean } | undefined;
      const primary = model.primary;
      const finishMetadata = () => ({
        botId: bot.id,
        createdAt,
        provider: model.answered?.provider ?? primary.provider,
        model: model.answered?.model ?? primary.model,
        fellBack: model.answered?.fellBack ?? false,
        inputTokens: model.usage.inputTokens,
        outputTokens: model.usage.outputTokens,
      });
      const ui = toUIMessageStream({
        stream: result.stream,
        ...(hasTools ? { tools } : {}),
        originalMessages: view,
        generateMessageId: () => messageId,
        messageMetadata: ({ part }) => {
          if (part.type === "start") return { botId: bot.id, createdAt, provider: primary.provider, model: primary.model };
          if (part.type === "finish") return finishMetadata();
          return undefined;
        },
        onError: errorSentence,
        redactToolErrors: false,
        onEnd: (event) => {
          ended = { responseMessage: event.responseMessage, isAborted: event.isAborted };
        },
      });

      let out: ReadableStreamDefaultController<UIMessageChunk> | undefined;
      let readerGone = !request.attached;
      const stream = new ReadableStream<UIMessageChunk>({
        start(c) {
          out = c;
          if (readerGone) c.close();
        },
        cancel(reason) {
          readerGone = true;
          abort(reason ?? new DOMException("The client disconnected.", "AbortError"));
        },
      });
      const forward = (chunk: UIMessageChunk) => {
        if (readerGone) return;
        try {
          out!.enqueue(chunk);
        } catch {
          readerGone = true;
        }
      };
      const noteParts: Part[] = notes.map((text) => ({ type: "data-botyard-note", data: { text } }));

      const done = (async (): Promise<TurnOutcome> => {
        let error: string | undefined;
        let sawAbort = false;
        try {
          const reader = ui.getReader();
          for (;;) {
            const next = await reader.read();
            if (next.done) break;
            const chunk = next.value;
            if (chunk.type === "error") error = chunk.errorText;
            if (chunk.type === "abort") sawAbort = true;
            if (chunk.type === "finish" && error) forward({ type: "message-metadata", messageMetadata: { incomplete: true } });
            forward(chunk);
            if (chunk.type === "start") for (const part of noteParts) forward(part as UIMessageChunk);
          }
        } catch (thrown) {
          error ??= errorSentence(thrown);
        } finally {
          await cleanup();
        }

        const aborted = sawAbort || signal.aborted || Boolean(ended?.isAborted);
        if (aborted && error === "The answer was stopped.") error = undefined;
        const incomplete = aborted || error !== undefined;
        let parts = settle((ended?.responseMessage.parts as Part[] | undefined) ?? (continued?.parts as Part[] | undefined) ?? []);
        const known = new Set(parts.filter((p) => p.type === "data-botyard-note").map((p) => JSON.stringify(p.data)));
        parts = [...noteParts.filter((p) => !known.has(JSON.stringify(p.data))), ...parts];
        if (incomplete) parts.push({ type: "data-botyard-status", data: { incomplete: true, reason: aborted ? "aborted" : "error", ...(error ? { error } : {}) } });
        if (hasPendingApproval(parts)) {
          parts = parts.map(part => {
            const name = mcpName(part);
            const binding = name && mcp.bindings.get(name);
            return binding && part.state === "approval-requested" ? { ...part, botyardMcpBinding: binding } : part;
          });
          parts.push({ type: "data-botyard-continuation", data: { useComputer: request.useComputer, group: request.group ?? null } });
        }
        const metadata = finishMetadata();
        const message: Message = {
          id: messageId,
          conversationId: conversation.id,
          author: { type: "bot", botId: bot.id },
          role: "assistant",
          parts: shorten(parts),
          meta: {
            provider: metadata.provider,
            model: metadata.model,
            fellBack: metadata.fellBack,
            inputTokens: metadata.inputTokens + (continued?.meta.inputTokens ?? 0),
            outputTokens: metadata.outputTokens + (continued?.meta.outputTokens ?? 0),
            ...(request.trigger ? { trigger: request.trigger } : (continued?.meta.trigger ? { trigger: continued.meta.trigger } : {})),
            ...(incomplete ? { incomplete: true } : {}),
          },
          createdAt,
        };
        try {
          await recordMessage(ctx, message, { lock: request.lock, updated: continued !== undefined });
          if (model.costUsd) await addSpend(ctx, bot.id, model.costUsd);
        } finally {
          if (!readerGone) {
            try {
              out!.close();
            } catch {
              // the reader went away while we were storing
            }
          }
        }
        if (model.failures.length) ctx.log("chat", "model failover", { botId: bot.id, failures: model.failures, answered: model.answered });
        return {
          message,
          text: messageText(message),
          incomplete,
          aborted,
          ...(error ? { error } : {}),
          pendingApproval: hasPendingApproval(parts),
        };
      })();
      return { stream, done };
    } catch (error) {
      await cleanup();
      throw error;
    }
  }

  /** A light model call (titles, routing). Returns null when it fails. */
  async cheapText(bot: Bot, prompt: string): Promise<string | null> {
    try {
      const model = routeFor(this.ctx, bot, "cheap", this.routerOptions(), { botName: bot.name, role: bot.role, bots: [], skills: [] });
      const result = await generateText({ model, prompt, maxOutputTokens: 40, maxRetries: 0, abortSignal: AbortSignal.timeout(20_000) });
      return result.text.trim() || null;
    } catch (error) {
      this.ctx.log("chat", "cheap model call failed", { botId: bot.id, error: errorSentence(error) });
      return null;
    }
  }

  /** True when a bot's light work goes to the built-in demo model (or nowhere), so heuristics should be used. */
  async cheapIsDemo(bot: Bot): Promise<boolean> {
    const kind = await providerKind(this.ctx, bot.routing.cheap ?? bot.routing.primary);
    return kind === undefined || kind === "mock";
  }

  // --- Unattended runs ------------------------------------------------------------

  /**
   * Stores `prompt` and runs `botId` on it to completion. Used by BotRunner
   * (routines, webhooks) and by message_bot (with `author` and `chain`).
   */
  async run(
    request: BotRunRequest,
    internal: { author?: MessageAuthor; chain?: string[]; conversation?: Conversation } = {},
  ): Promise<BotRunResult> {
    const { ctx } = this;
    const bot = await getBot(ctx, request.botId);
    if (!bot) throw new Error(`The bot "${request.botId}" does not exist.`);
    let conversation = internal.conversation ?? (request.conversationId ? await getConversation(ctx, request.conversationId) : null);
    if (request.conversationId && !conversation) throw new Error(`The conversation "${request.conversationId}" does not exist.`);
    if (!conversation) {
      const title = request.title ?? `${bot.name}: ${request.prompt.replace(/\s+/g, " ").trim().slice(0, 60)}`;
      conversation = await createConversation(ctx, { kind: "run", botIds: [bot.id], title: title.slice(0, 120) });
      ctx.events.publish({ type: "conversation.changed", conversationId: conversation.id });
    }
    const trigger = `${request.trigger.type}${request.trigger.ref ? `:${request.trigger.ref}` : ""}`;
    const lock = await this.lock(conversation.id, `run:${trigger}`);
    if (!lock) throw new TurnInProgressError();
    ctx.events.publish({ type: "bot.working", conversationId: conversation.id, botId: bot.id, active: true });
    try {
      await this.checkBudget(bot);
      await recordMessage(ctx, {
        id: newId("msg", ctx.now()),
        conversationId: conversation.id,
        author: internal.author ?? { type: "system" },
        role: "user",
        parts: [{ type: "text", text: request.prompt }],
        meta: { trigger },
        createdAt: ctx.now(),
      }, { lock });
      const turn = await this.startTurn({
        conversation,
        bot,
        lock,
        mode: "unattended",
        attached: false,
        useComputer: true,
        chain: internal.chain ?? [bot.id],
        ...(request.signal ? { signal: request.signal } : {}),
        trigger,
      });
      const outcome = await turn.done;
      if (outcome.incomplete) throw new Error(outcome.error ?? `${bot.name} was stopped before it finished.`);
      return { conversationId: conversation.id, messageId: outcome.message.id, text: outcome.text };
    } finally {
      ctx.events.publish({ type: "bot.working", conversationId: conversation.id, botId: bot.id, active: false });
      await lock.release();
    }
  }

  private async messageBot(from: Bot, to: Bot, text: string, chain: string[], signal: AbortSignal | undefined): Promise<MessageBotResult> {
    const { conversation } = await findOrCreateBotDm(this.ctx, from, to);
    try {
      const result = await this.run(
        { botId: to.id, conversationId: conversation.id, prompt: text, trigger: { type: "bot", ref: from.id }, ...(signal ? { signal } : {}) },
        { author: { type: "bot", botId: from.id }, chain: [...chain, to.id], conversation },
      );
      return { botId: to.id, botName: to.name, conversationId: conversation.id, reply: result.text };
    } catch (error) {
      if (error instanceof TurnInProgressError) throw new Error(`${to.name} is busy answering another message from ${from.name}. Try again shortly.`);
      throw error;
    }
  }

  runner(): BotRunner {
    return { run: (request) => {
      const running = this.run(request);
      this.inflight.add(running);
      const finished = () => this.inflight.delete(running);
      void running.then(finished, finished);
      return running;
    } };
  }

  /** Gives an untitled direct or group conversation a short title after its first exchange. */
  async titleIfNeeded(conversationId: string, bot: Bot, userText: string): Promise<void> {
    const conversation = await getConversation(this.ctx, conversationId);
    if (!conversation || conversation.title || (conversation.kind !== "direct" && conversation.kind !== "group")) return;
    let title = heuristicTitle(userText);
    if (!(await this.cheapIsDemo(bot))) {
      const answer = await this.cheapText(bot, `Write a title of 2 to 6 words for a conversation that starts with the message below. Reply with the title only, no quotes.\n\n${userText.slice(0, 2_000)}`);
      if (answer) title = answer.replace(/^["'“]+|["'”.]+$/g, "").replace(/\s+/g, " ").trim().slice(0, 80) || title;
    }
    if (!title) return;
    let changed = false;
    await changeConversation(this.ctx, conversationId, (current) => {
      if (current.title) return null;
      changed = true;
      return { ...current, title, updatedAt: this.ctx.now() };
    }).catch((error) => {
      if (!(error instanceof HttpError && error.status === 404)) throw error;
    });
    if (changed) this.ctx.events.publish({ type: "conversation.changed", conversationId });
  }
}

export function heuristicTitle(text: string): string {
  const words = text.replace(/[`*_#>\[\]()]/g, " ").replace(/\s+/g, " ").trim().split(" ").filter(Boolean).slice(0, 6);
  const title = words.join(" ").replace(/[.,;:!?-]+$/, "").slice(0, 60);
  return title ? title[0]!.toUpperCase() + title.slice(1) : "";
}
