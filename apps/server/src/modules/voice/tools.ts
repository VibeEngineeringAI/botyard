/**
 * The tools a bot may use while on a live voice call, and running them when the
 * browser relays a call from the vendor. They are the chat module's own tools
 * (memory, the Library's file list, the bot's computer), so behaviour and
 * permissions match text chat. Nobody can approve anything mid-call, so a call
 * the approval policy would stop for (`ask`) or refuse (`deny`) never runs here.
 */
import { asSchema, type ToolSet } from "ai";
import type { Bot, Conversation, Viewer } from "@botyard/core";
import type { AppContext } from "../../context.ts";
import { evaluateToolApproval } from "../chat/approval-policy.ts";
import { ALWAYS_APPROVED } from "../chat/creation.ts";
import { libraryOwner, libraryTools } from "../chat/library-tools.ts";
import { memoryTools } from "../chat/memory-tools.ts";
import { cap, computerTools, credentialCheckForServers, LeaseManager, withPlainErrors } from "../chat/tools.ts";
import type { VoiceToolDeclaration } from "./adapters.ts";

export const VOICE_TOOL_OUTPUT_CHARS = 8_000;
export const APPROVAL_REFUSAL = "This action requires approval in text chat and cannot run automatically during a voice call.";
export const TOOL_TIMEOUT_MS = 60_000;
const LEASE_HEARTBEAT_MS = 30_000;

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
}

function pick(tools: ToolSet, names: ReadonlySet<string>): ToolSet {
  return Object.fromEntries(Object.entries(tools).filter(([name]) => names.has(name)));
}

/**
 * The tool set for one call. `lease` is only used when a computer tool actually
 * runs; building the set takes no computer.
 */
async function buildTools(scope: VoiceToolScope, lease: LeaseManager | null, includeCredentials: boolean): Promise<ToolSet> {
  const { ctx, bot, conversation, viewer } = scope;
  const tools: ToolSet = {};
  const library = ctx.services.library;
  const memory = ctx.services.memory;
  let containsCredential: ((value: unknown) => boolean) | undefined;
  if (includeCredentials && ctx.services.capabilities && (memory || lease)) {
    const { mcpServers } = await ctx.services.capabilities.forBot(bot.id);
    if (mcpServers.length) containsCredential = credentialCheckForServers(mcpServers);
  }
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

/** What the live model is told it may call. */
export async function voiceToolDeclarations(scope: VoiceToolScope): Promise<VoiceToolDeclaration[]> {
  const tools = await buildTools(scope, newLease(scope), false);
  const declarations: VoiceToolDeclaration[] = [];
  for (const [name, definition] of Object.entries(tools)) {
    const { $schema: _schema, ...parameters } = (await asSchema(definition.inputSchema).jsonSchema) as Record<string, unknown>;
    const description = typeof definition.description === "string" ? definition.description : "";
    declarations.push({ name, description, parameters });
  }
  return declarations;
}

export interface VoiceToolResult {
  ok: boolean;
  output: string;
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
export async function runVoiceTool(scope: VoiceToolScope, name: string, rawArguments: string | Record<string, unknown>, callId?: string): Promise<VoiceToolResult> {
  const input = parseArguments(rawArguments);
  if (input === undefined) return { ok: false, output: "The tool arguments were not valid JSON." };

  // Before anything else, so a refused call does not even take the computer.
  const decision = evaluateToolApproval(name, input, scope.bot, {
    scope: "interactive",
    profile: "bot_default",
    alwaysApproved: ALWAYS_APPROVED,
    multiParty: scope.conversation.kind === "group",
  });
  if (decision.action !== "allow") return { ok: false, output: APPROVAL_REFUSAL };

  const lease = COMPUTER_VOICE_TOOLS.has(name) ? newLease(scope) : null;
  try {
    const tools = await buildTools(scope, lease, true);
    const definition = tools[name];
    if (!definition?.execute) return { ok: false, output: `There is no tool called ${name} in this voice call.` };
    const schema = asSchema(definition.inputSchema);
    const valid = schema.validate ? await schema.validate(input) : { success: true as const, value: input };
    if (!valid.success) return { ok: false, output: `The arguments for ${name} are not valid.` };
    const signal = AbortSignal.any([AbortSignal.timeout(TOOL_TIMEOUT_MS), scope.ctx.shutdownSignal]);
    const result = await definition.execute(valid.value as never, { toolCallId: callId || `voice_${scope.sessionId}`, messages: [], context: {}, abortSignal: signal });
    return { ok: true, output: cap(serialize(result), VOICE_TOOL_OUTPUT_CHARS).text };
  } catch (error) {
    const errorName = (error as { name?: string })?.name;
    if (errorName === "TimeoutError" || errorName === "AbortError") return { ok: false, output: `The ${name} tool took too long and was stopped.` };
    // withPlainErrors made tool failures plain sentences, as text chat shows them.
    const text = error instanceof Error ? error.message : "";
    return { ok: false, output: cap(text || `The ${name} tool failed.`, VOICE_TOOL_OUTPUT_CHARS).text };
  } finally {
    await lease?.release();
  }
}
