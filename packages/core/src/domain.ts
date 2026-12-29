/**
 * Domain model. These zod schemas are the shape of what is stored and what the
 * HTTP API returns (see api.ts). Timestamps are epoch milliseconds.
 * Fields ending in `Enc` hold secrets encrypted by the server's Secrets
 * service; they never leave the server (see the `Public*` types).
 */
import { z } from "zod";
import {
  DEFAULT_COMPUTER_DISK_MIB,
  MAX_APPROVAL_TTL_SECONDS,
  MAX_MEMORY_CONTENT_CHARS,
  MAX_MEMORY_TAG_CHARS,
  MAX_MEMORY_TAGS,
  MAX_MEMORY_TITLE_CHARS,
  MIN_APPROVAL_TTL_SECONDS,
} from "./rules.ts";
import { ComplexityTier } from "./management.ts";

export const WORKSPACE_ID = "default";

// --- Models and providers ---------------------------------------------------

/**
 * `openai`, `anthropic`, `google`, `xai` and `subq` talk to those vendors' own APIs.
 * `openai-compatible` is for any other server that speaks OpenAI chat completions.
 */
export const ProviderKind = z.enum(["openrouter", "openai", "anthropic", "google", "xai", "subq", "openai-compatible", "mock"]);
export type ProviderKind = z.infer<typeof ProviderKind>;

export const Provider = z.object({
  id: z.string(),
  name: z.string().min(1).max(80),
  kind: ProviderKind,
  /** Required for openai-compatible (e.g. a vLLM, Ollama or LiteLLM endpoint). Optional override for the others (a gateway or proxy). */
  baseUrl: z.string().url().optional(),
  apiKeyEnc: z.string().optional(),
  /** Extra request headers (non-secret). */
  headers: z.record(z.string(), z.string()).default({}),
  /**
   * What the admin expects to spend here per UTC month, in US dollars, for vendors whose API does not tell a
   * key's limit. Informational: `ProviderBalance.budget` compares it with recorded usage; it never stops a call.
   */
  monthlyBudgetUsd: z.number().positive().max(10_000_000).optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type Provider = z.infer<typeof Provider>;
export type PublicProvider = Omit<Provider, "apiKeyEnc"> & { hasApiKey: boolean };

/** GET /api/providers/:id/balance: what is left to spend at a provider, in US dollars. Holds only what is known. */
export interface ProviderBalance {
  /** Reported by OpenRouter: the limit that would block this key first (its own, or a workspace or guardrail budget). Null: nothing limits it. */
  limit?: { limitUsd: number; remainingUsd: number; resets: "daily" | "weekly" | "monthly" | null } | null;
  /** Reported by OpenRouter: the account's unspent credit. Null when this key is not allowed to read it. */
  creditUsd?: number | null;
  /** The provider's `monthlyBudgetUsd` against the spend Botyard recorded this month. An estimate: other uses of the key are not in it. */
  budget?: {
    limitUsd: number;
    spentUsd: number;
    /** Calls on a model with no price: their cost is unknown and not in `spentUsd`. */
    unpricedRequests: number;
  };
  /** Why something the provider should report is missing: a plain sentence. */
  problem?: string;
}

export const ModelRef = z.object({
  /** Provider id. */
  provider: z.string(),
  /** Model slug as that provider names it, e.g. `anthropic/claude-sonnet-5.5` on OpenRouter. */
  model: z.string().min(1),
});
export type ModelRef = z.infer<typeof ModelRef>;

/** OpenRouter's own provider-routing preferences, passed through untouched. */
export const OpenRouterRouting = z.object({
  sort: z.enum(["price", "throughput", "latency"]).optional(),
  order: z.array(z.string()).optional(),
  only: z.array(z.string()).optional(),
  ignore: z.array(z.string()).optional(),
  allowFallbacks: z.boolean().optional(),
  dataCollection: z.enum(["allow", "deny"]).optional(),
});
export type OpenRouterRouting = z.infer<typeof OpenRouterRouting>;

export const ModelRouting = z.object({
  primary: ModelRef,
  /** Tried in order when the primary fails (error, rate limit, timeout). */
  fallbacks: z.array(ModelRef).max(8).default([]),
  /** Used for light work: titles, routing decisions, summaries. Falls back to primary. */
  cheap: ModelRef.optional(),
  /** When true, try this bot's pinned models before the workspace/assigned policy (policy stays as fallback). */
  overridePolicy: z.boolean().optional(),
  maxDailyUsd: z.number().nonnegative().optional(),
  openrouter: OpenRouterRouting.optional(),
});
export type ModelRouting = z.infer<typeof ModelRouting>;

// --- Approval policies & unified pending actions ----------------------------

export const ApprovalScope = z.enum(["all", "interactive", "background", "webhook"]);
export type ApprovalScope = z.infer<typeof ApprovalScope>;

export const ApprovalAction = z.enum(["ask", "deny", "allow"]);
export type ApprovalAction = z.infer<typeof ApprovalAction>;

export const ApprovalProfile = z.enum(["bot_default", "guarded", "strict"]);
export type ApprovalProfile = z.infer<typeof ApprovalProfile>;

export const ApprovalMode = z.enum(["deny", "pause"]);
export type ApprovalMode = z.infer<typeof ApprovalMode>;

export const ApprovalTimeoutAction = z.enum(["fail", "continue"]);
export type ApprovalTimeoutAction = z.infer<typeof ApprovalTimeoutAction>;

export const RoutineOverlapPolicy = z.enum(["skip", "cancel_previous", "allow"]);
export type RoutineOverlapPolicy = z.infer<typeof RoutineOverlapPolicy>;

/**
 * Deterministic, non-shell approval rule conditions.
 * Note: `computer_exec` is intentionally gated at the tool-name level (via `{ kind: "always" }`
 * or profile defaults) rather than by fragile shell-command-prefix regexes; shell isolation is
 * handled out-of-band.
 */
export const ApprovalCondition = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("always") }),
  /** Normalized POSIX path prefixes for computer_write_file / computer_read_file. */
  z.object({
    kind: z.literal("path"),
    prefixes: z.array(z.string().min(1).max(200)).min(1).max(20),
  }),
  /** Exact argument values or URL host suffixes for MCP tools. */
  z.object({
    kind: z.literal("mcp"),
    argValues: z.record(z.string(), z.array(z.string().max(120)).min(1).max(10)).optional(),
    urlHosts: z.array(z.string().min(1).max(120)).min(1).max(20).optional(),
  }),
]);
export type ApprovalCondition = z.infer<typeof ApprovalCondition>;

export const ApprovalRule = z.object({
  id: z.string().min(1).max(80),
  /** Exact tool name or linear `*` glob (e.g. `mcp_github__delete_*`). */
  tool: z.string().min(1).max(80),
  scope: ApprovalScope.default("all"),
  condition: ApprovalCondition,
  action: ApprovalAction.default("ask"),
  reason: z.string().max(200).optional(),
});
export type ApprovalRule = z.infer<typeof ApprovalRule>;

/** Unified pending-action kinds shared by tool approvals and background browser takeovers. */
export const PendingActionKind = z.enum(["tool_approval", "human_takeover"]);
export type PendingActionKind = z.infer<typeof PendingActionKind>;

export const WebhookSignatureScheme = z.enum(["none", "hmac-sha256", "github", "stripe", "standard-webhooks"]);
export type WebhookSignatureScheme = z.infer<typeof WebhookSignatureScheme>;

export const ApprovalSource = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("routine"),
    routineId: z.string(),
    runId: z.string(),
    name: z.string().max(120),
    trigger: z.enum(["schedule", "webhook", "manual"]),
  }),
  z.object({
    kind: z.literal("webhook"),
    endpointId: z.string(),
    deliveryId: z.string(),
    name: z.string().max(120),
    signatureScheme: WebhookSignatureScheme,
    senderSummary: z.string().max(200).optional(),
  }),
]);
export type ApprovalSource = z.infer<typeof ApprovalSource>;

export const PendingApprovalCall = z.object({
  toolCallId: z.string(),
  approvalId: z.string(),
  /** Truncated HMAC pin shown to clients and verified on submit. */
  approvalHash: z.string().max(64),
  toolName: z.string(),
  summary: z.string().max(240),
  requestReason: z.string().max(500).optional(),
});
export type PendingApprovalCall = z.infer<typeof PendingApprovalCall>;

/** Structured details for a future background browser human-takeover pause (`request_human_takeover`). */
export const HumanTakeoverRequest = z.object({
  id: z.string(),
  reason: z.string().max(500),
  url: z.string().max(2000).optional(),
  instructions: z.string().max(1000).optional(),
  computerId: z.string().optional(),
  requestedAt: z.number(),
});
export type HumanTakeoverRequest = z.infer<typeof HumanTakeoverRequest>;

// --- Bots -------------------------------------------------------------------

export const BotGlyph = z.enum(["circle", "triangle", "square", "hex", "bars", "diamond", "ring", "cross"]);
export type BotGlyph = z.infer<typeof BotGlyph>;

export const ComputerSpec = z.object({
  enabled: z.boolean().default(true),
  /** Boot the computer when the bot gets its first message instead of on first tool use. */
  autoStart: z.boolean().default(false),
  /** Overrides the coordinator policy's idle timeout for this bot. */
  idleShutdownSeconds: z.number().int().min(10).max(86_400).optional(),
  /**
   * Memory of the VM. On the host a running computer takes up to this plus about 190 MiB.
   * 1024 MiB keeps headless Chromium's executable pages resident without reclaim thrashing;
   * 512 MiB is the minimum Chromium loads pages with.
   */
  memoryMiB: z.number().int().min(64).max(4096).default(1024),
  /**
   * Size of the data disk, which holds everything the computer changes (installed packages
   * included). A disk grows to this on the next boot; it is never made smaller. The server's
   * own ceiling (BOTYARD_COMPUTER_MAX_DISK_MIB) applies at boot.
   */
  diskMiB: z.number().int().min(64).max(65_536).default(DEFAULT_COMPUTER_DISK_MIB),
  distro: z.enum(["alpine", "debian", "none"]).default("alpine"),
  network: z.boolean().default(true),
  /**
   * Browser profile scope when the bot uses the built-in browser tools:
   * - `conversation` (default): ephemeral in-memory BrowserContext per conversation (no cookies persisted).
   * - `bot`: shared persistent profile at `/data/browser/profile` on the computer's data disk (opt-in by manager).
   */
  browser: z.object({
    profile: z.enum(["conversation", "bot"]).default("conversation"),
  }).optional(),
});
export type ComputerSpec = z.infer<typeof ComputerSpec>;

/**
 * How a bot's instructions came to be. A new bot starts `pending` on generic
 * first-run instructions, asks its manager what it is for, and its instructions
 * are written from the answers. Its manager (creator or admin) may inspect and
 * edit the standing instructions directly, and an optional periodic review may
 * revise them when `BOTYARD_REVIEW_REWRITE_INSTRUCTIONS=1` is set.
 */
export const BotSetup = z.object({
  /** `pending`: still on the first-run instructions, asking what it is for. */
  state: z.enum(["pending", "ready"]),
  /** What the bot is set up to do, in a sentence or two. Everyone who sees the bot may read it. */
  purpose: z.string().max(400).default(""),
  /** Counts every change of the instructions. */
  revision: z.number().int().min(0).default(0),
  /** What wrote the instructions last. */
  source: z.enum(["seed", "setup", "review", "admin", "manager"]).optional(),
  updatedAt: z.number().optional(),
});
export type BotSetup = z.infer<typeof BotSetup>;

export const BotVoice = z.object({
  /** Preferred voice preset for live audio conversations (e.g. "alloy", "coral", "Puck", "eve"). */
  name: z.string().trim().min(1).max(60).optional(),
  /** Optional speaking-style guidance appended to the bot's instructions during live audio calls. */
  instructions: z.string().max(1000).optional(),
});
export type BotVoice = z.infer<typeof BotVoice>;

export const Bot = z.object({
  id: z.string(),
  name: z.string().min(1).max(40),
  /** One line under the name, e.g. "Research". */
  role: z.string().max(80).default(""),
  /**
   * System prompt. Written during setup and readable/editable by the bot's manager
   * (its creator or an admin); stripped from responses for non-manager members.
   */
  instructions: z.string().max(20_000).default(""),
  /** Absent on bots from before setup existed; they count as `ready`. */
  setup: BotSetup.optional(),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  glyph: BotGlyph,
  /**
   * A pinned model with fallbacks. Optional: a bot without it uses a model
   * policy (`modelPolicyId`, else the workspace default policy). When both are
   * set the policy decides and this is the last resort.
   */
  routing: ModelRouting.optional(),
  /** The admin-managed policy that picks this bot's models per task and complexity. */
  modelPolicyId: z.string().optional(),
  /** Admin override: always treat this bot's turns as this complexity tier. */
  pinnedTier: ComplexityTier.optional(),
  computer: ComputerSpec,
  /** Optional live audio voice preferences (speaking voice and style). */
  voice: BotVoice.optional(),
  /**
   * Which bots with the same creator this bot may message: all of them, or a list of bot ids.
   * Bots of other people are not covered by it (see `connectedBots`).
   */
  canMessage: z.union([z.literal("all"), z.array(z.string())]).default("all"),
  /**
   * Bots of other people (any other creator, workspace bots with no creator included) that this
   * bot's creator agrees it may talk with. Two such bots may message each other only while each
   * lists the other, so both creators agreed, and either can end it at any time by removing the
   * other. Absent on bots from before it existed: none.
   */
  connectedBots: z.array(z.string()).optional(),
  /** Tool calls that need the user's approval before they run. */
  requireApprovalFor: z.array(z.string()).default([]),
  /** Optional policy rules extending `requireApprovalFor` with scope, path, or MCP argument conditions. */
  approvalRules: z.array(ApprovalRule).max(50).optional(),
  /** Default approval profile for unattended/background runs of this bot. */
  backgroundApprovalProfile: ApprovalProfile.optional(),
  /**
   * The person who created the bot. Everyone may chat with a bot and use its
   * computer; changing or deleting it, and force-stopping its computer, need
   * its creator or an admin. Bots with no creator (seeded, or from before
   * accounts existed) can only be changed by an admin.
   */
  createdBy: z.string().optional(),
  /**
   * Set while the bot is archived: it answers nobody, its routines are paused
   * and its computer is stopped with its files saved. `POST /api/bots/:id/restore`
   * clears it; at `purgeAt` the bot is deleted for good, as by `DELETE`.
   */
  archived: z
    .object({
      at: z.number(),
      /** The user id of the person who archived it. */
      by: z.string(),
      /** Their name when they archived it, so everyone can be told who did without a user lookup. */
      byName: z.string(),
      purgeAt: z.number(),
    })
    .optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type Bot = z.infer<typeof Bot>;


// --- Conversations ----------------------------------------------------------

export const ConversationKind = z.enum([
  "direct", // the user and one bot
  "group", // the user and several bots
  "bot-dm", // two bots talking to each other
  "run", // a routine or webhook run with no human in it
]);
export type ConversationKind = z.infer<typeof ConversationKind>;

export const Conversation = z.object({
  id: z.string(),
  kind: ConversationKind,
  title: z.string().max(120),
  botIds: z.array(z.string()).min(1),
  /** Group chats: how many bot turns may follow one user message before the bots must wait. */
  maxBotTurns: z.number().int().min(1).max(12).default(3),
  /** The person who started it. Absent for bot-to-bot and unattended conversations, and for data from before accounts existed. */
  ownerId: z.string().optional(),
  /** Other people in a group chat. The owner is always a participant. */
  memberIds: z.array(z.string()).default([]),
  /** Admin override: always treat this conversation's turns as this complexity tier. */
  pinnedTier: ComplexityTier.optional(),
  /** Where the complexity router stands: the tier in force and how many lower assessments in a row it has seen. */
  complexity: z.object({ tier: ComplexityTier, lowerStreak: z.number().int().default(0) }).optional(),
  /** The same state per bot, for group chats where each bot's turns are assessed on their own. Takes precedence over `complexity`. */
  complexityByBot: z.record(z.string(), z.object({ tier: ComplexityTier, lowerStreak: z.number().int().default(0) })).optional(),
  /** For a bot-to-bot chat started from a person's conversation: that conversation. Whoever takes part in it takes part in this one. */
  sourceConversationId: z.string().optional(),
  /** The newest compaction checkpoint, if any (see `Checkpoint`). */
  latestCheckpointId: z.string().optional(),
  /** Bookkeeping for the periodic review (see `ReviewSettings`). Admins only. */
  review: z
    .object({
      /** Messages stored since the last review ran. */
      pending: z.number().int().min(0).default(0),
      /** When the count first reached the policy's `everyMessages`; cleared by a review. */
      dueSince: z.number().optional(),
      lastAt: z.number().optional(),
      /** What the last review concluded. Probabilities only; no conversation text. */
      last: z
        .object({
          instructions: z.number().optional(),
          compaction: z.number().optional(),
          /** What it did about it. */
          acted: z.array(z.enum(["instructions", "compaction"])).default([]),
          skipped: z.string().max(200).optional(),
        })
        .optional(),
    })
    .optional(),
  lastMessageAt: z.number().optional(),
  lastMessagePreview: z.string().max(200).optional(),
  /**
   * Set while a tool call or human-takeover action in this conversation waits for a person to answer;
   * cleared when no pending action is left open. `botId` is the bot that asked.
   */
  awaitingApproval: z
    .object({
      botId: z.string().optional(),
      since: z.number(),
      kind: PendingActionKind.optional(),
      generation: z.number().int().min(1).optional(),
      expiresAt: z.number().optional(),
      count: z.number().int().min(1).optional(),
      summary: z.string().max(240).optional(),
      source: ApprovalSource.optional(),
    })
    .optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type Conversation = z.infer<typeof Conversation>;

export const PendingApprovalItem = z.object({
  kind: PendingActionKind.default("tool_approval"),
  generation: z.number().int().min(1).default(1),
  conversationId: z.string(),
  conversationKind: ConversationKind,
  conversationTitle: z.string().max(120),
  messageId: z.string(),
  botId: z.string(),
  botName: z.string(),
  requestedAt: z.number(),
  expiresAt: z.number().optional(),
  source: ApprovalSource.optional(),
  calls: z.array(PendingApprovalCall).default([]),
  takeover: HumanTakeoverRequest.optional(),
});
export type PendingApprovalItem = z.infer<typeof PendingApprovalItem>;
export type PendingAction = PendingApprovalItem;

/** A row of GET /api/conversations: the conversation plus what is new in it for the person asking. */
export const ConversationListItem = Conversation.extend({
  /** Messages stored since this person last read the conversation, not counting their own. Capped at 99. */
  unread: z.number().int().min(0).max(99).default(0),
});
export type ConversationListItem = z.infer<typeof ConversationListItem>;

/**
 * One person's entry for one conversation in their inbox partition (`keys.inbox`). The list route pages
 * the activity rows and loads the conversations they name; this record says which activity row is current.
 */
export const InboxEntry = z.object({
  conversationId: z.string(),
  /** Sort key of the current activity row (`keys.inboxActivity`). Moved in the same transaction as this record. */
  activitySk: z.string(),
  unread: z.number().int().min(0).max(99).default(0),
  readAt: z.number().optional(),
  /** Outbox revision last applied to this entry; deliveries at or below it are skipped. */
  revision: z.number().int().optional(),
});
export type InboxEntry = z.infer<typeof InboxEntry>;

/** Default and largest page size of GET /api/conversations. */
export const CONVERSATION_PAGE_SIZE = 100;
export const CONVERSATION_PAGE_MAX = 200;

export const MessageAuthor = z.discriminatedUnion("type", [
  z.object({ type: z.literal("user") }),
  z.object({ type: z.literal("bot"), botId: z.string() }),
  z.object({ type: z.literal("system") }),
]);
export type MessageAuthor = z.infer<typeof MessageAuthor>;

export const Message = z.object({
  id: z.string(),
  conversationId: z.string(),
  author: MessageAuthor,
  role: z.enum(["user", "assistant", "system"]),
  /** AI SDK UIMessage parts, stored as produced (text, reasoning, tool-*, data-*, file ...). */
  parts: z.array(z.record(z.string(), z.unknown())),
  /** Always sent to the model verbatim, even after compaction. */
  pinned: z.boolean().optional(),
  /** The person who wrote it (user messages). */
  userId: z.string().optional(),
  meta: z
    .object({
      provider: z.string().optional(),
      model: z.string().optional(),
      /** True when a fallback model answered. */
      fellBack: z.boolean().optional(),
      inputTokens: z.number().optional(),
      /** Of `inputTokens`, how many the provider read from its prompt cache. */
      cacheReadTokens: z.number().optional(),
      outputTokens: z.number().optional(),
      trigger: z.string().optional(),
      /** Id of the `RoutingDecision` behind this answer. Admin-only, like the model fields above. */
      routingId: z.string().optional(),
      /** True when the answer stopped early (stopped by the user, an error, or a dropped connection). */
      incomplete: z.boolean().optional(),
      /** True when this message was transcribed from a live voice conversation. */
      voice: z.boolean().optional(),
      /** User id of the participant whose live voice session relayed this assistant transcript (for group provenance). */
      voiceReportedBy: z.string().optional(),
    })
    .default({}),
  createdAt: z.number(),
});
export type Message = z.infer<typeof Message>;

// --- Computers --------------------------------------------------------------

export const ScreenMode = z.enum(["idle", "bot-active", "human-control", "returning-to-bot"]);
export type ScreenMode = z.infer<typeof ScreenMode>;

export const BrowserProfileScope = z.enum(["conversation", "bot"]);
export type BrowserProfileScope = z.infer<typeof BrowserProfileScope>;

export const ScreenController = z.object({
  userId: z.string(),
  name: z.string(),
  since: z.number(),
  /** True while human takeover frames are strictly controller-only (always true on takeover). */
  private: z.boolean(),
});
export type ScreenController = z.infer<typeof ScreenController>;

export const ScreenSession = z.object({
  computerId: z.string(),
  conversationId: z.string(),
  profile: BrowserProfileScope.default("conversation"),
  mode: ScreenMode,
  /** Monotonic fencing epoch bumped on every control transition. */
  epoch: z.number().int().nonnegative(),
  controller: ScreenController.optional(),
  /** Authoritative browser-reported page URL (never bot-supplied). */
  url: z.string().optional(),
  /** Authoritative browser-reported page origin (never bot-supplied). */
  origin: z.string().optional(),
  /** Authoritative browser-reported page title. */
  title: z.string().optional(),
  /** Authoritative CDP target id bound to this screen session. */
  targetId: z.string().optional(),
  width: z.number().int().positive().default(1280),
  height: z.number().int().positive().default(800),
  updatedAt: z.number(),
});
export type ScreenSession = z.infer<typeof ScreenSession>;

/** Compact summary of an active browser screen session attached to a Computer view. */
export const ComputerScreenSummary = z.object({
  mode: ScreenMode,
  /** Present only for admins / bot managers; removed by `forMemberComputer`. */
  conversationId: z.string().optional(),
  updatedAt: z.number(),
});
export type ComputerScreenSummary = z.infer<typeof ComputerScreenSummary>;

export const TakeoverReason = z.enum(["login", "mfa", "captcha", "payment", "confirm", "other"]);
export type TakeoverReason = z.infer<typeof TakeoverReason>;

export const TakeoverRequest = z.object({
  requestId: z.string(),
  reason: TakeoverReason,
  message: z.string().max(300),
  /** Authoritative origin reported by the browser driver at request time. */
  origin: z.string().optional(),
  /** Authoritative URL reported by the browser driver at request time. */
  url: z.string().optional(),
  /** Authoritative title reported by the browser driver at request time. */
  title: z.string().optional(),
  /** Authoritative CDP target id bound to this consent request. */
  targetId: z.string().optional(),
  requestedAt: z.number(),
  status: z.enum(["pending", "active", "returned", "invalidated", "no_one_present"]).default("pending"),
});
export type TakeoverRequest = z.infer<typeof TakeoverRequest>;

export const ComputerState = z.enum(["stopped", "booting", "ready", "busy", "idle", "stopping", "failed"]);
export type ComputerState = z.infer<typeof ComputerState>;

export const Lease = z.object({
  id: z.string(),
  /** Who holds it, e.g. `chat:<conversationId>` or `routine:<runId>`. */
  holder: z.string(),
  /** Optional human-readable holder label so UI views do not need N+1 lookups. */
  holderLabel: z.string().optional(),
  acquiredAt: z.number(),
  /** A lease that is not renewed by this time is treated as released. */
  expiresAt: z.number(),
});
export type Lease = z.infer<typeof Lease>;

export const Computer = z.object({
  id: z.string(),
  botId: z.string(),
  /** Display name, e.g. `atlas-01`. */
  name: z.string(),
  state: ComputerState,
  provider: z.enum(["unkernel", "mock"]),
  memoryMiB: z.number(),
  /** Size of the data disk as of the last boot. Unset on computers last booted before disks had a size setting (64 MiB then). */
  diskMiB: z.number().optional(),
  distro: z.string(),
  /**
   * The base image the computer last booted, as the provider names it, e.g.
   * `alpine-chromium:<sha256>` or `debian:v<unkernel version>`. Unset for `distro: "none"`
   * and for computers last booted before images were recorded.
   */
  image: z.string().optional(),
  /**
   * Set on responses only, for a computer running on the server that answered: true when
   * that server now has a newer base image than the one it booted. Restarting it, or
   * `POST /api/computers/:id/update`, moves it onto the new image with its files kept.
   */
  updateAvailable: z.boolean().optional(),
  leases: z.array(Lease).default([]),
  /** Which coordinator process hosts the running VM. Unset when stopped. */
  hostId: z.string().optional(),
  startedAt: z.number().optional(),
  lastActivityAt: z.number().optional(),
  /** Set when the last lease was released and nothing is running. */
  idleSince: z.number().optional(),
  /** When the coordinator plans to stop it if it stays idle. */
  shutdownAt: z.number().optional(),
  /** True when local disk writes may be newer than `lastSnapshot`. */
  dirtyLocal: z.boolean().optional(),
  /** Current lifecycle phase (e.g. restoring, booting, stopping, snapshotting). */
  phase: z.string().optional(),
  phaseStartedAt: z.number().optional(),
  /** Live worker RSS in MiB when running. */
  rssMiB: z.number().optional(),
  /** Actual allocated sparse blocks on disk in bytes. */
  diskAllocatedBytes: z.number().optional(),
  /** Active browser screen sessions on this computer (responses only; conversation ids hidden for members). */
  screenSessions: z.array(ComputerScreenSummary).optional(),
  /** Whether the latest boot started fresh, booted from its saved disk, or resumed from saved memory. */
  bootKind: z.enum(["cold", "warm", "resumed"]).optional(),
  lastSnapshot: z.object({
    key: z.string(),
    at: z.number(),
    /** Size of the disk image the snapshot holds. */
    bytes: z.number(),
    /** Size of the stored object when the image was compressed for storage. Unset: stored as it is. */
    storedBytes: z.number().optional(),
    /** Immutable SHA-256 hex digest of the stored snapshot payload (independent of backend ETag). */
    sha256: z.string().optional(),
  }).optional(),
  error: z.string().optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type Computer = z.infer<typeof Computer>;

export const CoordinatorPolicy = z.object({
  /** Most computers running at once on one host. */
  maxConcurrent: z.number().int().min(1).max(64).default(4),
  /** Stop a computer after this long with no lease and no activity. */
  idleTimeoutSeconds: z.number().int().min(10).max(86_400).default(600),
  /** When full and a new computer is needed, stop the idle computer that was used least recently. */
  evictLruWhenFull: z.boolean().default(true),
  /** Save the computer's data disk to object storage when it stops, and restore it on the next boot. */
  snapshotOnShutdown: z.boolean().default(true),
  /** Stop a computer after this long no matter what, once it has no lease. 0 disables. */
  maxLifetimeSeconds: z.number().int().min(0).default(0),
  /** Default lease length; holders renew with a heartbeat. */
  leaseTtlSeconds: z.number().int().min(5).max(3600).default(120),
  /**
   * Restart an idle computer onto a newer base image without waiting for its idle shutdown.
   * Only on servers with a pre-update backup bucket (BOTYARD_COMPUTER_BACKUP_S3_BUCKET): its disk
   * is backed up there first, and the update is skipped while that backup fails.
   */
  autoUpdateIdle: z.boolean().default(true),
  /**
   * Idle computers whose disk takes more than this on the host are not updated automatically,
   * because their snapshot would be slow: they move to the new image when they next stop and start.
   */
  autoUpdateMaxDiskMiB: z.number().int().min(0).max(65_536).default(2048),
  /** Hard cap on one human browser takeover session in seconds (default 1800 / 30 min). */
  takeoverMaxSeconds: z.number().int().min(60).max(7_200).optional(),
});
export type CoordinatorPolicy = z.infer<typeof CoordinatorPolicy>;

export const ComputerEventType = z.enum([
  "booting",
  "booted",
  "restored",
  "leased",
  "released",
  "lease-expired",
  "idle",
  "snapshot",
  "stopping",
  "stopped",
  "evicted",
  "backed-up",
  "updating",
  "updated",
  "failed",
]);
export type ComputerEventType = z.infer<typeof ComputerEventType>;

export const ComputerEvent = z.object({
  id: z.string(),
  computerId: z.string(),
  botId: z.string(),
  type: ComputerEventType,
  at: z.number(),
  detail: z.string().optional(),
  hostId: z.string().optional(),
  durationMs: z.number().optional(),
});
export type ComputerEvent = z.infer<typeof ComputerEvent>;

/**
 * What `POST /api/computers/:id/update` did: `updated` restarted it onto the newest base image,
 * `current` found it already on it, `next-boot` found it stopped (it boots the newest image anyway).
 */
export const ComputerUpdateOutcome = z.enum(["updated", "current", "next-boot"]);
export type ComputerUpdateOutcome = z.infer<typeof ComputerUpdateOutcome>;

/** A copy of a computer's disk saved to the pre-update backup bucket before an update. Kept for a number of days. */
export const ComputerBackup = z.object({
  id: z.string(),
  computerId: z.string(),
  /** When it was taken. */
  at: z.number(),
  /** The base image the computer was running then (see `Computer.image`). */
  image: z.string().optional(),
  /** Size of the disk image it holds. */
  bytes: z.number(),
  /** Size of the stored, compressed object. */
  storedBytes: z.number(),
});
export type ComputerBackup = z.infer<typeof ComputerBackup>;

export const ComputerBackups = z.object({
  /** False on a server without a backup bucket: it takes no backups and updates no idle computer by itself. */
  configured: z.boolean(),
  /** How many days backups are kept, when `configured`. */
  retentionDays: z.number().int().positive().optional(),
  /** Newest first. */
  items: z.array(ComputerBackup),
});
export type ComputerBackups = z.infer<typeof ComputerBackups>;

export const ComputerUpdate = z.object({
  outcome: ComputerUpdateOutcome,
  computer: Computer,
  /** The backup taken before the update, on servers with a backup bucket. */
  backup: ComputerBackup.optional(),
});
export type ComputerUpdate = z.infer<typeof ComputerUpdate>;

// --- Routines ---------------------------------------------------------------

export const RoutineTrigger = z.discriminatedUnion("type", [
  z.object({ type: z.literal("schedule"), cron: z.string().min(1), timezone: z.string().default("UTC") }),
  z.object({ type: z.literal("webhook"), endpointId: z.string() }),
  z.object({ type: z.literal("manual") }),
]);
export type RoutineTrigger = z.infer<typeof RoutineTrigger>;

export const Routine = z.object({
  id: z.string(),
  name: z.string().min(1).max(80),
  botId: z.string(),
  /** What the bot is told to do. `{{payload}}` and `{{payload.some.path}}` expand from a webhook body. */
  prompt: z.string().min(1).max(20_000),
  trigger: RoutineTrigger,
  enabled: z.boolean().default(true),
  nextRunAt: z.number().optional(),
  lastRunAt: z.number().optional(),
  lastRunStatus: z.enum(["succeeded", "failed"]).optional(),
  /** Turned off because its bot was archived; restoring the bot turns it back on. Cleared when someone changes `enabled`. */
  pausedByArchive: z.literal(true).optional(),
  /** Whether approval-gated tools pause and notify the owner (`pause`, default) or auto-deny (`deny`). */
  approvalMode: ApprovalMode.optional(),
  /** How long a paused approval waits before expiring (seconds). */
  approvalTtlSeconds: z.number().int().min(MIN_APPROVAL_TTL_SECONDS).max(MAX_APPROVAL_TTL_SECONDS).optional(),
  /** What happens when a paused approval expires: fail the run (`fail`, default) or deny and continue (`continue`). */
  approvalTimeoutAction: ApprovalTimeoutAction.optional(),
  /** Approval policy profile for this routine (`bot_default` by default, `guarded` when webhook-triggered). */
  approvalProfile: ApprovalProfile.optional(),
  /** What happens when a scheduled tick fires while an earlier run is still active or awaiting approval. */
  overlapPolicy: RoutineOverlapPolicy.optional(),
  /** The person who created it. Only they and admins can see or change it; its run conversations belong to them. Absent on older data: admins only. */
  createdBy: z.string().optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type Routine = z.infer<typeof Routine>;

export const RoutineRunApproval = z.object({
  messageId: z.string().optional(),
  requestedAt: z.number(),
  expiresAt: z.number(),
  pendingCount: z.number().int().min(0),
  generation: z.number().int().min(1),
});
export type RoutineRunApproval = z.infer<typeof RoutineRunApproval>;

export const RoutineRun = z.object({
  id: z.string(),
  routineId: z.string(),
  botId: z.string(),
  status: z.enum(["queued", "running", "awaiting_approval", "succeeded", "failed"]),
  trigger: z.enum(["schedule", "webhook", "manual"]),
  /** Stops the same occurrence running twice, e.g. `sched:<routineId>:<scheduled time>` or `dlv:<deliveryId>`. */
  dedupeKey: z.string(),
  queuedAt: z.number(),
  startedAt: z.number().optional(),
  finishedAt: z.number().optional(),
  conversationId: z.string().optional(),
  approval: RoutineRunApproval.optional(),
  /** First ~500 characters of the bot's final answer. */
  resultPreview: z.string().optional(),
  error: z.string().optional(),
});
export type RoutineRun = z.infer<typeof RoutineRun>;

// --- Webhooks ---------------------------------------------------------------

export const WebhookSignature = z.object({
  /**
   * - `standard-webhooks`: Standard Webhooks v1 (`whsec_` base64 secret, `webhook-id`, `webhook-timestamp`, `webhook-signature: v1,<base64>`).
   * - `hmac-sha256`: hex HMAC-SHA256 over the raw body in `header` (default `x-signature`).
   * - `github`: `x-hub-signature-256: sha256=<hex>`.
   * - `stripe`: `stripe-signature: t=...,v1=...` with timestamp tolerance.
   * - `none`: unsigned (admin-only).
   */
  scheme: WebhookSignatureScheme,
  /** Header carrying the signature for `hmac-sha256` (hex of HMAC-SHA256 over the raw body). Default `x-signature`. */
  header: z.string().optional(),
  /** Reject signed timestamps older than this (`stripe` and `standard-webhooks` schemes). */
  toleranceSeconds: z.number().int().min(0).default(300),
});
export type WebhookSignature = z.infer<typeof WebhookSignature>;

export const WebhookIdempotency = z.object({
  /**
   * Where the idempotency key comes from:
   * - `header`: a request header (default `idempotency-key`; GitHub sends `x-github-delivery`).
   * - `json-path`: a dotted path in the JSON body (Stripe: `id`).
   * - `body-hash`: SHA-256 of the raw body.
   * `header` and `json-path` fall back to `body-hash` when the value is missing.
   */
  source: z.enum(["header", "json-path", "body-hash"]).default("header"),
  header: z.string().optional(),
  jsonPath: z.string().optional(),
  /** How long a key is remembered. A repeat inside this window is answered from the stored result and not processed again. */
  ttlSeconds: z.number().int().min(60).max(30 * 86_400).default(86_400),
});
export type WebhookIdempotency = z.infer<typeof WebhookIdempotency>;

export const WebhookTarget = z.discriminatedUnion("type", [
  z.object({ type: z.literal("routine"), routineId: z.string() }),
  z.object({ type: z.literal("bot"), botId: z.string(), promptTemplate: z.string().min(1).max(20_000) }),
]);
export type WebhookTarget = z.infer<typeof WebhookTarget>;

export const WebhookEndpoint = z.object({
  id: z.string(),
  name: z.string().min(1).max(80),
  secretEnc: z.string().optional(),
  signature: WebhookSignature,
  idempotency: WebhookIdempotency,
  target: WebhookTarget,
  enabled: z.boolean().default(true),
  maxAttempts: z.number().int().min(1).max(10).default(5),
  /** Post successful bot deliveries to the creator’s direct chat. Omitted means enabled. */
  postToChat: z.boolean().optional(),
  /** Whether approval-gated tools pause and notify the owner (`pause`, default) or auto-deny (`deny`). */
  approvalMode: ApprovalMode.optional(),
  /** How long a paused approval waits before expiring (seconds). */
  approvalTtlSeconds: z.number().int().min(MIN_APPROVAL_TTL_SECONDS).max(MAX_APPROVAL_TTL_SECONDS).optional(),
  /** What happens when a paused approval expires: fail (`fail`, default) or deny and continue (`continue`). */
  approvalTimeoutAction: ApprovalTimeoutAction.optional(),
  /** Approval policy profile for this webhook (`guarded` by default). */
  approvalProfile: ApprovalProfile.optional(),
  /** Set when this endpoint was auto-provisioned and is lifecycle-managed by a specific routine. */
  managedByRoutineId: z.string().optional(),
  /** The person who created it. Only they and admins can see or change it or read its deliveries. Absent on older data: admins only. */
  createdBy: z.string().optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type WebhookEndpoint = z.infer<typeof WebhookEndpoint>;
export type PublicWebhookEndpoint = Omit<WebhookEndpoint, "secretEnc"> & { hasSecret: boolean; url: string };

export const WebhookDeliveryApproval = z.object({
  conversationId: z.string().optional(),
  messageId: z.string().optional(),
  requestedAt: z.number(),
  expiresAt: z.number(),
  pendingCount: z.number().int().min(0),
  generation: z.number().int().min(1),
});
export type WebhookDeliveryApproval = z.infer<typeof WebhookDeliveryApproval>;

export const WebhookDelivery = z.object({
  id: z.string(),
  endpointId: z.string(),
  idempotencyKey: z.string(),
  status: z.enum(["received", "processing", "awaiting_approval", "processed", "retrying", "failed"]),
  /** How many later requests carried the same key and were answered from this delivery. */
  duplicateCount: z.number().int().default(0),
  lastDuplicateAt: z.number().optional(),
  attempts: z.number().int().default(0),
  maxAttempts: z.number().int(),
  nextAttemptAt: z.number().optional(),
  receivedAt: z.number(),
  processedAt: z.number().optional(),
  approval: WebhookDeliveryApproval.optional(),
  request: z.object({
    /** Lowercased names; authorization, cookie and signature headers are redacted. */
    headers: z.record(z.string(), z.string()),
    contentType: z.string().optional(),
    bodyBytes: z.number(),
    bodySha256: z.string(),
    /** First 2000 characters of the body, for display. */
    bodyPreview: z.string(),
    /** Object store key of the full raw body. */
    bodyKey: z.string().optional(),
  }),
  /** The outcome recorded once processing ended. */
  result: z.object({ ok: z.boolean(), runId: z.string().optional(), conversationId: z.string().optional(), summary: z.string().optional() }).optional(),
  error: z.string().optional(),
});
export type WebhookDelivery = z.infer<typeof WebhookDelivery>;

// --- Marketplace ------------------------------------------------------------

export const MarketplaceItemType = z.enum(["skill", "mcp", "bundle"]);
export type MarketplaceItemType = z.infer<typeof MarketplaceItemType>;

export const SecretSpec = z.object({
  name: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/),
  label: z.string(),
  description: z.string().optional(),
  required: z.boolean().default(true),
});
export type SecretSpec = z.infer<typeof SecretSpec>;

export const SkillSpec = z.object({
  /** A skill is a folder: SKILL.md (with name/description front matter) plus optional support files. */
  files: z.array(z.object({ path: z.string(), content: z.string() })).min(1),
});
export type SkillSpec = z.infer<typeof SkillSpec>;

export const McpSpec = z.discriminatedUnion("transport", [
  z.object({
    transport: z.literal("http"),
    url: z.string().url(),
    /** Header templates; `${NAME}` expands from the install's secrets. */
    headers: z.record(z.string(), z.string()).default({}),
  }),
  z.object({
    transport: z.literal("stdio"),
    command: z.string(),
    args: z.array(z.string()).default([]),
    /** Environment templates; `${NAME}` expands from the install's secrets. */
    env: z.record(z.string(), z.string()).default({}),
    /** Where the process runs: on the server host, or inside the bot's computer. */
    runsOn: z.enum(["host", "computer"]).default("computer"),
  }),
]);
export type McpSpec = z.infer<typeof McpSpec>;

export const MarketplaceItem = z.object({
  /** Stable slug, e.g. `github-mcp`. */
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/),
  type: MarketplaceItemType,
  name: z.string(),
  publisher: z.string(),
  description: z.string(),
  version: z.string(),
  categories: z.array(z.string()).default([]),
  icon: z.object({ glyph: BotGlyph, color: z.string() }),
  /** Markdown shown on the item page. */
  readme: z.string().default(""),
  /** Plain-language list of what installing it lets a bot do. */
  permissions: z.array(z.string()).default([]),
  /** Tool names it adds, for display. */
  tools: z.array(z.string()).default([]),
  secrets: z.array(SecretSpec).default([]),
  skill: SkillSpec.optional(),
  mcp: McpSpec.optional(),
  /** Ids of the items a bundle installs. */
  bundle: z.object({ items: z.array(z.string()).min(1) }).optional(),
  /** Which registry it came from. */
  source: z.string().default("builtin"),
});
export type MarketplaceItem = z.infer<typeof MarketplaceItem>;

export const Install = z.object({
  /** Same as itemId: one install record per item. */
  id: z.string(),
  itemId: z.string(),
  type: MarketplaceItemType,
  version: z.string(),
  botIds: z.union([z.literal("all"), z.array(z.string())]),
  /** The person who installed it. Changing its secrets or removing it needs them or an admin. */
  installedBy: z.string().optional(),
  secretsEnc: z.record(z.string(), z.string()).default({}),
  /** Set when the item was installed as part of a bundle. */
  viaBundle: z.string().optional(),
  installedAt: z.number(),
  updatedAt: z.number(),
});
export type Install = z.infer<typeof Install>;
export type PublicInstall = Omit<Install, "secretsEnc"> & { secretNames: string[] };

// --- Library -----------------------------------------------------------------

/** Where a Library file came from. */
export const LibraryFileSource = z.discriminatedUnion("type", [
  /** Saved by a bot from its computer. */
  z.object({ type: z.literal("computer"), botId: z.string(), path: z.string() }),
  /** Uploaded by the person on the web. */
  z.object({ type: z.literal("upload") }),
]);
export type LibraryFileSource = z.infer<typeof LibraryFileSource>;

/**
 * A file in a person's Library: bytes in the object store (`library/<ownerId>/<id>`), this record in the
 * document store. Only its owner sees it; bots use it in that person's chats and in their routines' runs.
 */
export const LibraryFile = z.object({
  id: z.string(),
  ownerId: z.string(),
  /** A file name, no folders: 1-255 characters, no "/" or "\\", not "." or "..". */
  name: z.string().min(1).max(255),
  contentType: z.string(),
  bytes: z.number().int().nonnegative(),
  /** Hex SHA-256 of the bytes. */
  sha256: z.string(),
  source: LibraryFileSource,
  /** Pinned files are kept until deleted; others are deleted at `expiresAt`. */
  pinned: z.boolean().default(false),
  expiresAt: z.number().optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type LibraryFile = z.infer<typeof LibraryFile>;

/**
 * Somewhere Library files can be sent, configured by the server's operator (BOTYARD_DESTINATIONS, JSON array).
 * - `folder`: a directory the server can write to (for example a media server's library folder mounted into the
 *   server). Files land in `<path>/<folder>/<name>`, never outside it, never overwriting.
 * - `http`: an upload endpoint. `url` may contain `{folder}` and `{name}`; header values may use `${SECRET}`
 *   templates filled from the stored secrets of the Marketplace install `install` (so a connection's token is
 *   reused and never leaves the server).
 */
export const FileDestination = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/),
  name: z.string().min(1).max(80),
  description: z.string().max(500).default(""),
  kind: z.enum(["folder", "http"]),
  /** Subfolders a file may be sent into, e.g. ["shows", "movies"]. Empty: only the destination's root. */
  folders: z.array(z.string().regex(/^[A-Za-z0-9 _.-]+(\/[A-Za-z0-9 _.-]+)*$/)).default([]),
  /** May the sender also create a new subfolder below one of `folders` (e.g. "shows/Danny Go!/Season 01")? */
  subfolders: z.boolean().default(false),
  folder: z.object({ path: z.string().min(1) }).optional(),
  http: z.object({
    url: z.string().url(),
    method: z.enum(["PUT", "POST"]).default("PUT"),
    headers: z.record(z.string(), z.string()).default({}),
    /** Marketplace item id whose install secrets fill `${NAME}` templates in `headers`. */
    install: z.string().optional(),
  }).optional(),
  /** The Marketplace item (connection) that works with what lands here, e.g. "ferrofin-mcp". */
  connection: z.string().optional(),
  /** Told to the bot after a send, e.g. "Call scan_library for the Shows library so the files appear." */
  afterSend: z.string().max(500).optional(),
  /** Who may send here. Default: admins only. */
  access: z.enum(["admins", "everyone"]).default("admins"),
  /** Whether a bot's send waits for the person's approval in chat. Unattended runs are denied while it does. */
  requireApproval: z.boolean().default(true),
  /** Largest file accepted, in MiB. Default 20480 (20 GiB). */
  maxFileMiB: z.number().int().min(1).default(20_480),
});
export type FileDestination = z.infer<typeof FileDestination>;
/** What clients see of a destination: no paths, URLs or headers. */
export type PublicDestination = Omit<FileDestination, "folder" | "http">;

/** Where a sent file went. */
export interface LibrarySendResult {
  destination: string;
  /** The destination's display name. */
  destinationName: string;
  /** Path relative to the destination's root, e.g. "shows/Danny Go!/Season 01/Episode 01.mp4". */
  path: string;
  bytes: number;
  /** The destination's `afterSend` hint, when it has one. */
  next?: string;
}

// --- Outbound notifications -------------------------------------------------

export const NotificationChannelKind = z.enum(["web-push", "webhook", "email"]);
export type NotificationChannelKind = z.infer<typeof NotificationChannelKind>;

export const NotificationWebhookFormat = z.enum(["generic", "slack", "discord", "ntfy"]);
export type NotificationWebhookFormat = z.infer<typeof NotificationWebhookFormat>;

export const NotificationChannel = z.object({
  id: z.string(),
  userId: z.string(),
  name: z.string().min(1).max(80),
  kind: NotificationChannelKind,
  enabled: z.boolean().default(true),
  /** Seconds to wait before delivering outbound alerts so an active reader can answer in-app first. */
  graceDelaySeconds: z.number().int().min(0).max(300).default(15),
  webhookFormat: NotificationWebhookFormat.optional(),
  /** Encrypted destination URL (never returned to clients). */
  urlEnc: z.string().optional(),
  /** Non-secret host display hint (e.g. `hooks.slack.com`). */
  urlHost: z.string().max(255).optional(),
  /** Optional encrypted bearer/signing secret (never returned to clients). */
  secretEnc: z.string().optional(),
  /** Encrypted Web Push subscription JSON (endpoint + p256dh + auth keys). */
  pushSubscriptionEnc: z.string().optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type NotificationChannel = z.infer<typeof NotificationChannel>;
export type PublicNotificationChannel = Omit<NotificationChannel, "urlEnc" | "secretEnc" | "pushSubscriptionEnc"> & {
  hasUrl: boolean;
  hasSecret: boolean;
  hasSubscription: boolean;
};

// --- Structured memory ------------------------------------------------------

export const MemoryScope = z.enum(["user", "bot", "workspace"]);
export type MemoryScope = z.infer<typeof MemoryScope>;

/**
 * Who wrote an entry. Stored entries always carry the writer; `userId` and `conversationId` are left out of
 * shared (`bot`, `workspace`) entries returned to someone who may not see who wrote them or where.
 */
export const MemorySource = z.discriminatedUnion("type", [
  z.object({ type: z.literal("manual"), userId: z.string().optional() }),
  z.object({
    type: z.literal("bot"),
    botId: z.string(),
    conversationId: z.string().optional(),
    userId: z.string().optional(),
  }),
]);
export type MemorySource = z.infer<typeof MemorySource>;

/**
 * A structured, inspectable, editable memory entry stored in one scope partition:
 * - `user`: private to `ownerId` (readable/editable only by that user, never admins or other users).
 * - `bot`: shared standing facts for `botId` (readable by everyone, editable by bot creator or admin).
 * - `workspace`: shared workspace facts (readable by everyone, editable by admins only).
 */
export const MemoryEntry = z.object({
  id: z.string(),
  scope: MemoryScope,
  ownerId: z.string().optional(),
  botId: z.string().optional(),
  title: z.string().trim().min(1).max(MAX_MEMORY_TITLE_CHARS),
  content: z.string().trim().min(1).max(MAX_MEMORY_CONTENT_CHARS),
  tags: z.array(z.string().trim().min(1).max(MAX_MEMORY_TAG_CHARS)).max(MAX_MEMORY_TAGS).default([]),
  pinned: z.boolean().default(false),
  source: MemorySource,
  revision: z.number().int().min(1).default(1),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type MemoryEntry = z.infer<typeof MemoryEntry>;

// --- Live events ------------------------------------------------------------

/** Pushed to clients over `GET /api/events` (server-sent events). Clients refetch what changed. */
export type WorkspaceEvent =
  | { type: "bot.changed"; botId: string }
  /**
   * `messageOnly`: only a message was stored, so who may see the conversation did not change and listeners need not
   * re-check access. Absent means anything may have changed, including the people in it.
   */
  | { type: "conversation.changed"; conversationId: string; messageOnly?: true }
  /** One person read a conversation in their inbox: delivered only to that person, so their other tabs clear the unread count. */
  | { type: "inbox.read"; conversationId: string; userId: string }
  /** A pending approval or human takeover was created, updated, or resolved. Delivered strictly to `userIds`. */
  | { type: "approval.changed"; conversationId: string; userIds: string[]; pending: boolean }
  | { type: "message.created"; conversationId: string; messageId: string }
  /** A stored message changed in place (an approval was answered, a partial answer was extended). */
  | { type: "message.updated"; conversationId: string; messageId: string }
  /** A bot started or stopped working on a reply outside the request stream (group follow-ups, routine runs, bot-to-bot messages). */
  | { type: "bot.working"; conversationId: string; botId: string; active: boolean }
  | { type: "computer.changed"; computerId: string; state: ComputerState }
  | { type: "computer.event"; event: ComputerEvent }
  /** Browser screen session mode changed; delivered only to readers of `conversationId`. */
  | { type: "screen.changed"; computerId: string; conversationId: string; mode: ScreenMode }
  | { type: "routine.changed"; routineId: string }
  | { type: "routine.run"; routineId: string; runId: string; status: RoutineRun["status"] }
  /** A Library file was added, changed or deleted. Delivered only to its owner. */
  | { type: "library.changed"; ownerId: string; fileId: string }
  /** A structured memory entry was added, changed or deleted (`entryId: "*"`: the whole scope was purged). User-scoped events go strictly to `ownerId`. */
  | { type: "memory.changed"; scope: MemoryScope; ownerId?: string; botId?: string; entryId: string }
  | { type: "webhook.changed"; endpointId: string }
  | { type: "webhook.delivery"; endpointId: string; deliveryId: string; status: WebhookDelivery["status"] | "duplicate" }
  | { type: "install.changed"; itemId: string }
  | { type: "checkpoint.created"; conversationId: string; checkpointId: string }
  /** Admin-only events: never delivered to members. */
  | { type: "routing.decision"; decisionId: string }
  | { type: "models.changed" }
  /** Which providers leave messages unanswered changed (see `ModelOutage`). */
  | { type: "model-outage.changed" };
