/**
 * Rules and constants with no zod in them, for the web client: `@botyard/core/rules` loads none of the
 * schemas, which the main entry builds when it is imported. Everything here is also exported from
 * `@botyard/core`. Only type imports from the schema modules, so nothing of theirs runs.
 */
import type { Bot, Computer, Conversation, Message, ProviderKind } from "./domain.ts";
import type { Checkpoint, ComplexityTier, Viewer } from "./management.ts";

export * from "./pricing.ts";
export * from "./presets.ts";
export * from "./usage.ts";

/** How the web app shows clock times when a person has not chosen (see `TimeFormat`). */
export const DEFAULT_TIME_FORMAT = "12h" as const;

/** The alphabet of the time part of ids made by `newId` (keys.ts). */
export const ID_TIME_ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";

/** The epoch milliseconds encoded in an id made by `newId`. */
export function idTime(id: string): number {
  const timePart = id.slice(id.lastIndexOf("_") + 1, id.lastIndexOf("_") + 11);
  let time = 0;
  for (const char of timePart) time = time * 32 + ID_TIME_ALPHABET.indexOf(char);
  return time;
}

/** Data disk size of a bot that has none set: bots saved before the setting existed, and new ones. */
export const DEFAULT_COMPUTER_DISK_MIB = 2048;

/** How long an archived bot can be restored before it is deleted for good. */
export const BOT_ARCHIVE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
/** Routine and webhook run conversations are deleted, with their messages, this long after their last activity. */
export const RUN_CONVERSATION_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** Approval pause defaults and caps for background runs (routines and webhooks). */
export const DEFAULT_APPROVAL_TTL_SECONDS = 24 * 60 * 60;
export const MIN_APPROVAL_TTL_SECONDS = 5 * 60;
export const MAX_APPROVAL_TTL_SECONDS = 7 * 24 * 60 * 60;
export const DEFAULT_APPROVAL_TTL_MS = DEFAULT_APPROVAL_TTL_SECONDS * 1000;
export const MAX_RUN_APPROVAL_PAUSES = 5;
export const MAX_PENDING_APPROVALS_PER_ROUTINE = 5;

/** Structured memory entry and per-scope quota bounds. */
export const MAX_MEMORY_TITLE_CHARS = 120;
export const MAX_MEMORY_CONTENT_CHARS = 2_000;
export const MAX_MEMORY_TAGS = 8;
export const MAX_MEMORY_TAG_CHARS = 32;
export const DEFAULT_MEMORY_MAX_ENTRIES = 100;
export const DEFAULT_MEMORY_MAX_BYTES = 128 * 1024;

/** Deterministic JSON serialization with sorted object keys and undefined properties omitted. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** True while a bot is archived (whether or not the purge has run yet). */
export function isArchived(bot: { archived?: Bot["archived"] }): boolean {
  return bot.archived !== undefined;
}

/** What a model call is for (`TaskKind` in management.ts is built from this list). */
export const TASK_KINDS = [
  "chat", // answering a person
  "tool-use", // a turn that is using the bot's computer, skills or MCP tools
  "unattended", // routine and webhook runs, bot-to-bot messages
  "summarize", // writing compaction checkpoints
  "title", // naming a conversation
  "classify", // the complexity judge
  "route", // choosing which bot answers in a group
  "review", // the periodic check: do the bot's instructions or the conversation's history need rewriting?
  "instruct", // writing a bot's instructions
  "voice", // live audio-to-audio conversation with a bot
] as const;

export type LiveVoiceProtocol = "openai-webrtc" | "gemini-live-ws" | "xai-realtime-ws" | "mock";
export type LiveVoiceTransportKind = "webrtc" | "websocket" | "mock";

export interface LiveProviderDefaults {
  protocol: LiveVoiceProtocol;
  transport: LiveVoiceTransportKind;
  defaultModel: string;
  models: readonly string[];
  defaultVoice: string;
  voices: readonly string[];
}

/** Built-in live audio model and voice defaults per live-capable provider kind (zero-zod, safe for web bundle). */
export const LIVE_PROVIDER_DEFAULTS: Partial<Record<ProviderKind, LiveProviderDefaults>> = {
  openai: {
    protocol: "openai-webrtc",
    transport: "webrtc",
    defaultModel: "gpt-realtime-2.1",
    models: [
      "gpt-realtime-2.1",
      "gpt-realtime-2.1-mini",
      "gpt-live-1",
      "gpt-live-1-mini",
      "gpt-realtime",
      "gpt-4o-realtime-preview",
    ],
    defaultVoice: "alloy",
    voices: ["alloy", "ash", "ballad", "cedar", "coral", "echo", "marin", "sage", "shimmer", "verse"],
  },
  google: {
    protocol: "gemini-live-ws",
    transport: "websocket",
    defaultModel: "gemini-3.8-live",
    models: [
      "gemini-3.8-live",
      "gemini-2.5-flash-native-audio-preview-12-2025",
    ],
    defaultVoice: "Puck",
    voices: ["Puck", "Charon", "Kore", "Fenrir", "Aoede"],
  },
  xai: {
    protocol: "xai-realtime-ws",
    transport: "websocket",
    defaultModel: "grok-voice-latest",
    models: ["grok-voice-latest", "grok-voice-think-fast-1.0"],
    defaultVoice: "eve",
    voices: ["eve", "ara", "rex", "sal", "leo"],
  },
  mock: {
    protocol: "mock",
    transport: "mock",
    defaultModel: "demo",
    models: ["demo"],
    defaultVoice: "demo",
    voices: ["demo"],
  },
};

export const LIVE_PROVIDER_KINDS: readonly ProviderKind[] = ["openai", "google", "xai", "mock"];

export function isLiveProviderKind(kind: ProviderKind | undefined): kind is "openai" | "google" | "xai" | "mock" {
  return kind !== undefined && Object.hasOwn(LIVE_PROVIDER_DEFAULTS, kind);
}

/** Tasks whose model depends on the turn's complexity. The others use the `standard` list only. */
export const TIERED_TASKS: readonly (typeof TASK_KINDS)[number][] = ["chat", "tool-use", "unattended"];

export const COMPLEXITY_ORDER: readonly ComplexityTier[] = ["simple", "standard", "complex"];

/** A bot as a non-manager member sees it: no routing, no policy, no instructions. */
export type MemberBot = Omit<Bot, "routing" | "modelPolicyId" | "pinnedTier" | "instructions">;

/** A bot as its creator (when a member) sees it: no model or policy fields, but standing instructions stay readable and editable. */
export type MemberManagedBot = Omit<Bot, "routing" | "modelPolicyId" | "pinnedTier">;

const MEMBER_HIDDEN_META = ["provider", "model", "fellBack", "inputTokens", "cacheReadTokens", "outputTokens", "routingId"] as const;

/** Removes everything a member must not learn about models from a bot, and its instructions (for non-managers). */
export function forMemberBot<B extends Bot>(bot: B): MemberBot {
  const { routing: _routing, modelPolicyId: _policy, pinnedTier: _tier, instructions: _instructions, voice, ...rest } = bot as B & { modelPolicyId?: unknown; pinnedTier?: unknown };
  const safeVoice = voice?.name ? { name: voice.name } : undefined;
  return (safeVoice ? { ...rest, voice: safeVoice } : rest) as unknown as MemberBot;
}

/** Removes model and routing fields from a bot while keeping standing instructions for its creator. */
export function forMemberManagedBot<B extends Bot>(bot: B): MemberManagedBot {
  const { routing: _routing, modelPolicyId: _policy, pinnedTier: _tier, ...rest } = bot as B & { modelPolicyId?: unknown; pinnedTier?: unknown };
  return rest as unknown as MemberManagedBot;
}

/** A conversation as a member sees it: without the routing state an admin may have pinned. */
export type MemberConversation = Omit<Conversation, "pinnedTier" | "complexity" | "complexityByBot" | "review">;

export function forMemberConversation<C extends Conversation>(conversation: C): MemberConversation {
  const { pinnedTier: _pinned, complexity: _complexity, complexityByBot: _byBot, review: _review, ...rest } = conversation;
  return rest as unknown as MemberConversation;
}

/** A checkpoint as a member sees it: the summary, without the model that wrote it or token counts. */
export type MemberCheckpoint = Omit<Checkpoint, "model" | "tokensBefore" | "tokensAfter">;

export function forMemberCheckpoint(checkpoint: Checkpoint): MemberCheckpoint {
  const { model: _model, tokensBefore: _before, tokensAfter: _after, ...rest } = checkpoint;
  return rest;
}

/**
 * A computer as a member sees it: who holds each lease is replaced by a plain
 * marker (holders embed other people's conversation ids), and host details and
 * raw error text are removed.
 */
export function forMemberComputer<C extends Computer>(computer: C): C {
  const { hostId: _host, ...rest } = computer;
  return {
    ...rest,
    leases: computer.leases.map(({ holderLabel: _label, ...lease }) => ({ ...lease, holder: "in-use" })),
    ...(computer.screenSessions
      ? { screenSessions: computer.screenSessions.map(({ conversationId: _conv, ...session }) => session) }
      : {}),
    ...(computer.error ? { error: "The computer reported a problem. Ask an admin for details." } : {}),
  } as unknown as C;
}

/** May this viewer change or delete something a person created? Its creator or an admin; things with no creator are admin-only. */
export function mayManage(viewer: Pick<Viewer, "userId" | "role">, createdBy: string | undefined): boolean {
  return viewer.role === "admin" || (createdBy !== undefined && createdBy === viewer.userId);
}

/** Do two bots belong to different creators? A workspace bot (no creator) belongs to nobody, so it differs from every person's. */
export function differentCreators(a: Pick<Bot, "createdBy">, b: Pick<Bot, "createdBy">): boolean {
  return a.createdBy !== b.createdBy;
}

/**
 * May bot `from` message bot `to` (message_bot, or a person picking `to` in a
 * chat with `from`)? Bots with one creator follow the sender's `canMessage`.
 * Bots of different creators talk only while each lists the other in
 * `connectedBots`: both creators agreed, and either one can end it.
 */
export function mayMessage(
  from: Pick<Bot, "id" | "createdBy" | "canMessage" | "connectedBots" | "archived">,
  to: Pick<Bot, "id" | "createdBy" | "connectedBots" | "archived">,
): boolean {
  if (from.id === to.id) return false;
  // An archived bot neither sends nor answers.
  if (from.archived || to.archived) return false;
  if (!differentCreators(from, to)) return from.canMessage === "all" || from.canMessage.includes(to.id);
  return (from.connectedBots ?? []).includes(to.id) && (to.connectedBots ?? []).includes(from.id);
}

const isProviderKey = (key: string) => /providermetadata$/i.test(key);

/**
 * Removes model, provider, token and routing details from a message: from its
 * metadata, and from its parts, where providers leave their own marks (a
 * `providerMetadata` object keyed by vendor, and `custom` parts named after one).
 */
export function forMemberMessage<M extends Pick<Message, "meta"> & Partial<Pick<Message, "parts">>>(message: M): M {
  const meta: Record<string, unknown> = { ...message.meta };
  for (const key of MEMBER_HIDDEN_META) delete meta[key];
  if (!message.parts) return { ...message, meta };
  const parts = message.parts
    .filter((part) => part.type !== "custom")
    .map((part) => (Object.keys(part).some(isProviderKey) ? Object.fromEntries(Object.entries(part).filter(([key]) => !isProviderKey(key))) : part));
  return { ...message, meta, parts };
}

/**
 * The same rule for the metadata object the chat stream attaches to a message
 * (`{ botId, createdAt, model, provider, ... }`).
 */
export function forMemberStreamMetadata(metadata: Record<string, unknown>): Record<string, unknown> {
  const safe: Record<string, unknown> = { ...metadata };
  for (const key of MEMBER_HIDDEN_META) delete safe[key];
  delete safe.routing;
  delete safe.usage;
  return safe;
}

/** What a failing provider is doing, to follow its name: "Anthropic rejected its API key". */
export function outageReason(reason: string): string {
  switch (reason) {
    case "auth":
      return "rejected its API key";
    case "no_credit":
      return "is out of credit";
    case "rate_limited":
      return "is limiting requests";
    case "not_configured":
      return "is not set up correctly";
    case "bad_request":
      return "is refusing requests";
    default:
      return "is not responding";
  }
}

/** One sentence naming every failing provider and why. */
export function outageSentence(providers: readonly { name: string; reason: string }[]): string {
  const parts = providers.map(({ name, reason }) => `${name} ${outageReason(reason)}`);
  const last = parts.pop();
  if (last === undefined) return "";
  return `${parts.length ? `${parts.join(", ")} and ${last}` : last}.`;
}
