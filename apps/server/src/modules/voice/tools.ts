/**
 * The tools a bot may use while on a live voice call, and running them when the
 * browser relays a call from the vendor. Besides `post_to_chat` (so the bot can
 * drop clickable links, code or lists into the thread instead of reading them
 * aloud), they are the chat module's own tools (memory, the Library's file list,
 * the bot's computer), so behaviour and permissions match text chat. Nobody can
 * approve anything mid-call, so a call the approval policy would stop for (`ask`)
 * or refuse (`deny`) never runs here.
 */
import { asSchema, tool, type ToolSet } from "ai";
import { z } from "zod";
import { ConditionFailedError, KEY_PATTERN, keys, newId, type Bot, type Conversation, type Message, type Viewer } from "@botyard/core";
import { HttpError, type AppContext } from "../../context.ts";
import { incrementCounter, limitRate } from "../../lib/ratelimit.ts";
import { evaluateToolApproval } from "../chat/approval-policy.ts";
import { ALWAYS_APPROVED } from "../chat/creation.ts";
import { libraryOwner, libraryTools } from "../chat/library-tools.ts";
import { memoryTools } from "../chat/memory-tools.ts";
import { recordMessage } from "../chat/store.ts";
import { cap, computerTools, connectMcp, credentialCheckForServers, LeaseManager, type McpConnection, ToolError, withPlainErrors } from "../chat/tools.ts";
import type { VoiceToolDeclaration } from "./adapters.ts";

export const VOICE_TOOL_OUTPUT_CHARS = 8_000;
export const POST_TO_CHAT_MAX_CHARS = 8_000;
export const APPROVAL_REFUSAL = "This action requires approval in text chat and cannot run automatically during a voice call.";
export const TOOL_TIMEOUT_MS = 60_000;
const LEASE_HEARTBEAT_MS = 30_000;
const POST_MARKER_FALLBACK_TTL_MS = 24 * 60 * 60_000;
const POSTED_CONFIRMATION = "Posted to the chat thread. Do not read the URLs or full text aloud; briefly tell the person you posted it in chat.";
export const POST_RATE_PER_SESSION = 5;
export const POST_RATE_PER_CONVERSATION = 10;
const POST_RATE_WINDOW_MS = 60_000;
export const POST_SESSION_CAP = 20;
export const POST_RATE_REFUSAL = "Too many messages were posted to chat during this call. Wait a moment before posting more.";
export const POST_CAP_REFUSAL = "This voice call has reached its limit for posting messages to chat.";
export const POST_FAILED = "Could not post the message to chat right now.";

/** A refusal that a retry of the same call may get past later, so its result must not be cached. */
export class RetryableToolError extends ToolError {}

/** Library tools that only read; sending a file has approval rules of its own, which need the text chat. */
const LIBRARY_VOICE_TOOLS = new Set(["library_list"]);
/** Computer tools that make sense in a call; `computer_update` restarts the computer and stays in text chat. */
const COMPUTER_VOICE_TOOLS = new Set(["computer_exec", "computer_read_file", "computer_write_file"]);

export interface VoiceToolScope {
  ctx: AppContext;
  bot: Bot;
  conversation: Conversation;
  viewer: Viewer;
  sessionId: string;
  /** When the call's session ends; the per-call post cap expires with it. */
  sessionExpiresAt?: number;
  providerId?: string;
  model?: string;
  /** Expiry timestamp for idempotency markers tied to this call. */
  callExpiresAt?: number;
}

function pick(tools: ToolSet, names: ReadonlySet<string>): ToolSet {
  return Object.fromEntries(Object.entries(tools).filter(([name]) => names.has(name)));
}

function postToChatTool(
  scope: VoiceToolScope,
  callId: string | undefined,
  containsCredential: ((value: unknown) => boolean) | undefined,
) {
  const { ctx, bot, conversation, viewer } = scope;
  return tool({
    description:
      "Post a written markdown message directly into this chat thread. Use this for clickable links ([Label](https://...)), URLs, code snippets, recipes, commands, or lists instead of reading them aloud.",
    inputSchema: z.object({
      text: z
        .string()
        .trim()
        .min(1)
        .max(POST_TO_CHAT_MAX_CHARS)
        .describe("Markdown text to post in the chat thread, such as clickable links ([Title](https://example.com)), URLs, code snippets, or lists."),
    }),
    execute: async ({ text }) => {
      if (containsCredential?.(text)) {
        throw new ToolError("The message contained a stored credential and was rejected. Never post secrets in chat.");
      }
      const pk = keys.messages(conversation.id);
      // Its own prefix: `voiceturn#` keys take a caller-chosen turnId and must never collide with these.
      const rawMarker = callId ? `voicetoolpost#${scope.sessionId}#${callId}` : undefined;
      const markerKey = rawMarker && KEY_PATTERN.test(rawMarker) ? rawMarker : undefined;
      if (markerKey) {
        const existing = await ctx.docs.get<{ messageId: string }>(pk, markerKey);
        if (existing?.data.messageId) return POSTED_CONFIRMATION;
      }
      await limitPosts(scope);
      const now = ctx.now();
      const message: Message = {
        id: newId("msg", now),
        conversationId: conversation.id,
        role: "assistant",
        author: { type: "bot", botId: bot.id },
        parts: [{ type: "text", text }],
        meta: {
          voice: true,
          voiceReportedBy: viewer.userId,
          ...(scope.providerId ? { provider: scope.providerId } : {}),
          ...(scope.model ? { model: scope.model } : {}),
        },
        createdAt: now,
      };
      try {
        await recordMessage(
          ctx,
          message,
          markerKey
            ? {
                with: [
                  {
                    type: "put",
                    sk: markerKey,
                    data: { messageId: message.id },
                    condition: "absent",
                    expiresAt: scope.callExpiresAt ?? now + POST_MARKER_FALLBACK_TTL_MS,
                  },
                ],
              }
            : {},
        );
      } catch (error) {
        if (markerKey && error instanceof ConditionFailedError) {
          const raced = await ctx.docs.get<{ messageId: string }>(pk, markerKey);
          if (raced?.data.messageId) return POSTED_CONFIRMATION;
        }
        if (error instanceof ToolError) throw error;
        // Storage errors can carry backend detail; the browser and the vendor's model get a plain sentence.
        ctx.log("voice", "Could not post a voice message to chat.", {
          sessionId: scope.sessionId,
          conversationId: conversation.id,
          error: error instanceof Error ? error.name : typeof error,
        });
        throw new ToolError(POST_FAILED, { cause: error });
      }
      return POSTED_CONFIRMATION;
    },
  });
}

/**
 * Counts one post against the per-minute rates (this call, and the whole
 * conversation so parallel calls cannot flood it) and the call's total cap.
 */
async function limitPosts(scope: VoiceToolScope): Promise<void> {
  const { ctx, conversation, sessionId } = scope;
  const pk = keys.messages(conversation.id);
  try {
    await limitRate(
      ctx,
      pk,
      [
        { key: `voicepostrate#${sessionId}`, max: POST_RATE_PER_SESSION },
        { key: "voicepostrate#conversation", max: POST_RATE_PER_CONVERSATION },
      ],
      POST_RATE_WINDOW_MS,
      () => new HttpError(429, "voice_post_rate", POST_RATE_REFUSAL),
    );
  } catch (error) {
    if (error instanceof HttpError && error.status === 429) throw new RetryableToolError(POST_RATE_REFUSAL);
    throw error;
  }
  const expiresAt = scope.sessionExpiresAt ?? ctx.now() + POST_MARKER_FALLBACK_TTL_MS;
  if ((await incrementCounter(ctx, pk, `voicepostcap#${sessionId}`, expiresAt)) > POST_SESSION_CAP) {
    throw new ToolError(POST_CAP_REFUSAL);
  }
}

/**
 * The tool set for one call. `lease` is only used when a computer tool actually
 * runs; building the set takes no computer.
 */
async function buildTools(scope: VoiceToolScope, lease: LeaseManager | null, includeCredentials: boolean, callId?: string): Promise<ToolSet> {
  const { ctx, bot, conversation, viewer } = scope;
  const tools: ToolSet = {};
  const library = ctx.services.library;
  const memory = ctx.services.memory;
  let containsCredential: ((value: unknown) => boolean) | undefined;
  if (includeCredentials && ctx.services.capabilities) {
    const { mcpServers } = await ctx.services.capabilities.forBot(bot.id);
    if (mcpServers.length) containsCredential = credentialCheckForServers(mcpServers);
  }
  tools.post_to_chat = postToChatTool(scope, callId, containsCredential);
  // Same rule as text chat: only the owner of a direct chat brings their Library and private memory.
  const owner = library || memory ? await libraryOwner(ctx, { attended: true, viewer, unattended: false, conversation }) : undefined;
  if (memory) {
    Object.assign(tools, memoryTools({
      memory,
      bot,
      conversation,
      mode: "interactive",
      actor: viewer,
      ...(owner ? { owner } : {}),
      ...(containsCredential ? { containsCredential } : {}),
    }));
  }
  if (library && owner) Object.assign(tools, pick(libraryTools(library, owner, bot.id, null), LIBRARY_VOICE_TOOLS));
  if (lease) Object.assign(tools, pick(computerTools(lease, containsCredential ? { containsCredential } : {}), COMPUTER_VOICE_TOOLS));
  return withPlainErrors(tools);
}

function computerAvailable(ctx: AppContext, bot: Bot): boolean {
  return Boolean(ctx.services.coordinator && bot.computer.enabled);
}

function newLease(scope: VoiceToolScope): LeaseManager | null {
  const coordinator = scope.ctx.services.coordinator;
  if (!coordinator || !computerAvailable(scope.ctx, scope.bot)) return null;
  return new LeaseManager(scope.ctx, coordinator, scope.bot.id, `voice:${scope.sessionId}`, LEASE_HEARTBEAT_MS, scope.conversation.title ? { holderLabel: scope.conversation.title } : {});
}

async function connectVoiceMcp(scope: VoiceToolScope, signal: AbortSignal, fetch?: typeof globalThis.fetch): Promise<McpConnection | undefined> {
  const { ctx, bot } = scope;
  const capabilities = ctx.services.capabilities;
  if (!capabilities) return;
  try {
    const { mcpServers } = await capabilities.forBot(bot.id);
    const servers = mcpServers.flatMap((server) => {
      if (server.spec.transport !== "http") return [];
      // Custom headers can carry credentials even if the install did not mark individual values as secrets.
      return [{ ...server, secretValues: server.secretValues ?? Object.values(server.spec.headers) }];
    });
    if (servers.length) return await connectMcp(ctx, servers, { scope: bot.id, signal, ...(fetch ? { fetch } : {}) });
  } catch {
    ctx.log("voice", "Could not load the bot's installed MCP tools.", { botId: bot.id });
  }
}

/** What the live model is told it may call. */
export async function voiceToolDeclarations(scope: VoiceToolScope, signal: AbortSignal, mcpFetch?: typeof fetch): Promise<{
  tools: VoiceToolDeclaration[];
  mcpBindings: Record<string, string>;
}> {
  const tools = await buildTools(scope, newLease(scope), false);
  // A post_to_chat the policy always stops would only teach the model to promise posts that never happen.
  if (decide(scope, "post_to_chat", { text: "" }).action !== "allow") delete tools.post_to_chat;
  const mcp = await connectVoiceMcp(scope, signal, mcpFetch);
  try {
    const mcpBindings: Record<string, string> = {};
    if (mcp) {
      for (const [name, definition] of Object.entries(mcp.tools)) {
        const binding = mcp.bindings.get(name);
        // Argument-specific rules are evaluated when the model actually calls the tool.
        if (!binding || decide(scope, name, {}).action !== "allow") continue;
        tools[name] = definition;
        mcpBindings[name] = binding;
      }
    }
    const declarations: VoiceToolDeclaration[] = [];
    for (const [name, definition] of Object.entries(tools)) {
      const { $schema: _schema, ...parameters } = await asSchema(definition.inputSchema).jsonSchema;
      const description = typeof definition.description === "string" ? definition.description : "";
      declarations.push({ name, description, parameters });
    }
    return { tools: declarations, mcpBindings };
  } finally {
    await mcp?.close();
  }
}

export interface VoiceToolResult {
  ok: boolean;
  output: string;
  /** The call was refused for now (a rate limit); a retry with the same callId may succeed, so do not cache it. */
  retryable?: boolean;
}

function decide(scope: VoiceToolScope, name: string, input: unknown) {
  return evaluateToolApproval(name, input, scope.bot, {
    scope: "interactive",
    profile: "bot_default",
    alwaysApproved: ALWAYS_APPROVED,
    multiParty: scope.conversation.kind === "group",
  });
}

function serialize(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return String(value);
  }
}

function parseArguments(raw: string | Record<string, unknown>): unknown {
  if (typeof raw !== "string") return raw;
  if (!raw.trim()) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

/** Runs one tool call from the live model. Never throws: every outcome is a sentence or output the model can say. */
export async function runVoiceTool(
  scope: VoiceToolScope,
  name: string,
  rawArguments: string | Record<string, unknown>,
  callId: string,
  mcpOptions: { binding?: string; fetch?: typeof fetch },
): Promise<VoiceToolResult> {
  const input = parseArguments(rawArguments);
  if (input === undefined) return { ok: false, output: "The tool arguments were not valid JSON." };

  // Before anything else, so a refused call does not even take the computer.
  const decision = decide(scope, name, input);
  if (decision.action !== "allow") return { ok: false, output: APPROVAL_REFUSAL };

  const binding = mcpOptions.binding;
  if (binding && (input === null || typeof input !== "object" || Array.isArray(input))) {
    return { ok: false, output: `The arguments for ${name} are not valid.` };
  }
  const lease = COMPUTER_VOICE_TOOLS.has(name) ? newLease(scope) : null;
  const signal = AbortSignal.any([AbortSignal.timeout(TOOL_TIMEOUT_MS), scope.ctx.shutdownSignal]);
  let mcp: McpConnection | undefined;
  try {
    let tools: ToolSet;
    if (binding) {
      mcp = await connectVoiceMcp(scope, signal, mcpOptions.fetch);
      const current = mcp?.bindings.get(name);
      if (!mcp || !current) return { ok: false, output: `The ${name} MCP tool is unavailable.`, retryable: true };
      if (current !== binding) return { ok: false, output: `The ${name} MCP tool changed. Start a new voice call to use it.` };
      tools = withPlainErrors(mcp.tools);
    } else {
      tools = await buildTools(scope, lease, true, callId);
    }
    const definition = tools[name];
    if (!definition?.execute) return { ok: false, output: `There is no tool called ${name} in this voice call.` };
    const schema = asSchema(definition.inputSchema);
    const valid = schema.validate ? await schema.validate(input) : { success: true as const, value: input };
    if (!valid.success) return { ok: false, output: `The arguments for ${name} are not valid.` };
    signal.throwIfAborted();
    const result = await definition.execute(valid.value as never, { toolCallId: callId, messages: [], context: {}, abortSignal: signal });
    const failed = Boolean(binding && result && typeof result === "object" && "isError" in result && result.isError === true);
    return { ok: !failed, output: cap(serialize(result), VOICE_TOOL_OUTPUT_CHARS).text };
  } catch (error) {
    const errorName = (error as { name?: string })?.name;
    if (errorName === "TimeoutError" || errorName === "AbortError") return { ok: false, output: `The ${name} tool took too long and was stopped.` };
    // withPlainErrors made tool failures plain sentences, as text chat shows them.
    const text = error instanceof Error ? error.message : "";
    return {
      ok: false,
      output: cap(text || `The ${name} tool failed.`, VOICE_TOOL_OUTPUT_CHARS).text,
      ...(error instanceof RetryableToolError ? { retryable: true } : {}),
    };
  } finally {
    try {
      await mcp?.close();
    } finally {
      await lease?.release();
    }
  }
}
