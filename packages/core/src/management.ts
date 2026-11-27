/**
 * The management layer: accounts and roles, admin-managed models and policies,
 * complexity-based model choice, and compaction checkpoints.
 *
 * Rules that everything here follows
 * - Two roles. An `admin` manages the workspace. A `member` uses every section
 *   of the product but must never learn which models, providers or policies are
 *   configured, nor how a turn was routed. That is enforced on the server by
 *   returning reduced shapes (the `Member*` types and `forMember*` helpers), not
 *   by hiding things in a client.
 * - Admins see routing METADATA for every conversation (scores, signals, model,
 *   tokens) but not the text of conversations that are not theirs. Nothing in
 *   `RoutingDecision` or `ComplexityAssessment` may contain message text.
 * - Compaction never changes or deletes a message. It adds `Checkpoint` records.
 */
import { z } from "zod";
import type { Bot, Computer, Conversation, Message } from "./domain.ts";

// --- Accounts ---------------------------------------------------------------

export const Role = z.enum(["admin", "member"]);
export type Role = z.infer<typeof Role>;

/** The image types a profile picture may be. The server reads the type from the bytes, not from the upload's header. */
export const PICTURE_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;
/** Clients scale a picture down before sending it, so these are generous. */
export const MAX_PICTURE_BYTES = 512 * 1024;
export const MAX_PICTURE_PIXELS = 1024;

/** A profile picture the person uploaded. The bytes are in the object store under `pictures/<userId>/<id>`. */
export const UserPicture = z.object({
  /** New with every upload, so a changed picture has a new address. */
  id: z.string(),
  contentType: z.enum(PICTURE_TYPES),
  bytes: z.number().int().positive(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  updatedAt: z.number(),
});
export type UserPicture = z.infer<typeof UserPicture>;

export const User = z.object({
  id: z.string(),
  /** Lowercased. Unique in the workspace. */
  email: z.string().email().max(254),
  name: z.string().min(1).max(80),
  role: Role,
  /** `scrypt$<params>$<salt>$<hash>`. Absent for people who only sign in through single sign-on. */
  passwordHash: z.string().optional(),
  /** Set once the person has signed in through the identity provider. */
  oidc: z.object({ issuer: z.string(), subject: z.string() }).optional(),
  disabled: z.boolean().default(false),
  picture: UserPicture.optional(),
  lastLoginAt: z.number().optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type User = z.infer<typeof User>;
export type PublicUser = Omit<User, "passwordHash"> & { hasPassword: boolean };

/** Who is making a request. Attached to the request by the auth middleware. */
export interface Viewer {
  userId: string;
  role: Role;
  name: string;
  email: string;
  /** How this request was authenticated. `service` is the server's BOTYARD_API_TOKEN (acts as an admin). */
  via: "session" | "service";
}

export const Session = z.object({
  /** SHA-256 hex of the session token. The token itself is never stored. */
  id: z.string(),
  userId: z.string(),
  method: z.enum(["password", "oidc"]),
  userAgent: z.string().max(300).optional(),
  createdAt: z.number(),
  /** Sliding expiry: extended on use, capped by `absoluteExpiresAt`. */
  expiresAt: z.number(),
  absoluteExpiresAt: z.number(),
});
export type Session = z.infer<typeof Session>;

export interface AuthConfig {
  /** True when no user exists yet and the first admin must be created (see POST /api/auth/setup). */
  setupRequired: boolean;
  local: { enabled: boolean };
  oidc: { enabled: boolean; /** Button label, e.g. "Pocket ID". */ name: string };
}

export const LoginInput = z.object({ email: z.string().email(), password: z.string().min(1).max(1024) });
export type LoginInput = z.infer<typeof LoginInput>;

/** Returned by login, setup and the single sign-on exchange. Browsers also get an HttpOnly cookie. */
export interface LoginResult {
  /** Bearer token for clients that cannot use cookies (desktop and mobile apps). */
  token: string;
  expiresAt: number;
  user: PublicUser;
}

/**
 * App sign-in through single sign-on. The app makes a random verifier, sends
 * its SHA-256 (base64url) as `challenge` to GET /api/auth/oidc/start, and
 * later proves it started that flow by sending the verifier with the code.
 * A code cannot be traded without the verifier it was issued for.
 */
export const ExchangeInput = z.object({ code: z.string().min(1), verifier: z.string().min(32).max(200) });
export type ExchangeInput = z.infer<typeof ExchangeInput>;

/** A person as other participants of a conversation see them. */
export interface PersonSummary {
  id: string;
  name: string;
}

export const SetupInput = z.object({
  /** One-time code the server printed in its log on first start. */
  code: z.string().min(1),
  email: z.string().email(),
  name: z.string().min(1).max(80),
  password: z.string().min(10).max(1024),
});
export type SetupInput = z.infer<typeof SetupInput>;

export const UserInput = z.object({
  email: z.string().email(),
  name: z.string().min(1).max(80),
  role: Role,
  /** Omit to create an account that can only sign in through single sign-on. */
  password: z.string().min(10).max(1024).optional(),
});
export type UserInput = z.infer<typeof UserInput>;
export const UserPatch = z.object({
  name: z.string().min(1).max(80).optional(),
  role: Role.optional(),
  disabled: z.boolean().optional(),
  password: z.string().min(10).max(1024).optional(),
});
export type UserPatch = z.infer<typeof UserPatch>;

export const AccountPatch = z.object({
  name: z.string().min(1).max(80).optional(),
  currentPassword: z.string().optional(),
  newPassword: z.string().min(10).max(1024).optional(),
});
export type AccountPatch = z.infer<typeof AccountPatch>;

// --- Models an admin makes available ----------------------------------------

/** How capable (and costly) a model is. Policies map complexity tiers onto these. */
export const ModelTier = z.enum(["small", "medium", "large"]);
export type ModelTier = z.infer<typeof ModelTier>;

export const ModelProfile = z.object({
  id: z.string(),
  /** Name admins see, e.g. "Sonnet (OpenRouter)". */
  label: z.string().min(1).max(80),
  /** Provider id (see `Provider`). */
  provider: z.string(),
  /** Model slug as that provider names it. */
  model: z.string().min(1),
  tier: ModelTier,
  /** Context window in tokens. Compaction is planned against it. */
  contextTokens: z.number().int().min(1000).default(128_000),
  maxOutputTokens: z.number().int().min(1).optional(),
  supports: z
    .object({ tools: z.boolean().default(true), images: z.boolean().default(false), reasoning: z.boolean().default(false) })
    .default({ tools: true, images: false, reasoning: false }),
  /**
   * USD per million tokens. Used for cost estimates when the provider reports no cost. Absent: the
   * provider's published price for the model is used where one is known (see pricing.ts).
   */
  price: z
    .object({
      inputPerMTok: z.number().nonnegative(),
      outputPerMTok: z.number().nonnegative(),
      /** Input the provider read from its prompt cache, and input it wrote to it. Each defaults to the input price. */
      cacheReadPerMTok: z.number().nonnegative().optional(),
      cacheWritePerMTok: z.number().nonnegative().optional(),
    })
    .optional(),
  enabled: z.boolean().default(true),
  notes: z.string().max(500).default(""),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type ModelProfile = z.infer<typeof ModelProfile>;

/** What a model call is for. A policy lists the models allowed for each. */
export const TaskKind = z.enum([
  "chat", // answering a person
  "tool-use", // a turn that is using the bot's computer, skills or MCP tools
  "unattended", // routine and webhook runs, bot-to-bot messages
  "summarize", // writing compaction checkpoints
  "title", // naming a conversation
  "classify", // the complexity judge
  "route", // choosing which bot answers in a group
  "review", // the periodic check: do the bot's instructions or the conversation's history need rewriting?
  "instruct", // writing a bot's instructions
]);
export type TaskKind = z.infer<typeof TaskKind>;

/** Tasks whose model depends on the turn's complexity. The others use the `standard` list only. */
export const TIERED_TASKS: readonly TaskKind[] = ["chat", "tool-use", "unattended"];

export const ComplexityTier = z.enum(["simple", "standard", "complex"]);
export type ComplexityTier = z.infer<typeof ComplexityTier>;
export const COMPLEXITY_ORDER: readonly ComplexityTier[] = ["simple", "standard", "complex"];

/**
 * Model profile ids per complexity tier, each list in order of preference
 * (the rest of a list is the fallback chain).
 */
export const TaskRoute = z.object({
  simple: z.array(z.string()).max(8).default([]),
  standard: z.array(z.string()).max(8).default([]),
  complex: z.array(z.string()).max(8).default([]),
});
export type TaskRoute = z.infer<typeof TaskRoute>;

export const ComplexitySettings = z.object({
  /** Off: every turn is `standard`. */
  enabled: z.boolean().default(true),
  /** How many of the conversation's latest messages are inspected. */
  recentTurns: z.number().int().min(1).max(20).default(6),
  /** How many of this person's earlier conversations with the bot inform the starting tier. 0 turns that off. */
  recentConversations: z.number().int().min(0).max(20).default(5),
  /** A score at or above `standard` is standard; at or above `complex` is complex. */
  thresholds: z
    .object({ standard: z.number().min(0).max(1).default(0.35), complex: z.number().min(0).max(1).default(0.7) })
    .default({ standard: 0.35, complex: 0.7 }),
  /** When to ask the `classify` model: never, only when the score is within `uncertainBand` of a threshold, or every turn. */
  judge: z.enum(["off", "uncertain", "always"]).default("uncertain"),
  uncertainBand: z.number().min(0).max(0.5).default(0.1),
  /** Stepping UP is immediate. Stepping down needs this many consecutive lower assessments. */
  stepDownAfter: z.number().int().min(1).max(10).default(3),
});
export type ComplexitySettings = z.infer<typeof ComplexitySettings>;

export const CompactionSettings = z.object({
  enabled: z.boolean().default(true),
  /** Compact when the context to send exceeds this share of the smallest context window among the models the turn may use. */
  triggerRatio: z.number().min(0.2).max(0.95).default(0.7),
  /** The latest messages that are always sent verbatim. */
  keepRecentMessages: z.number().int().min(2).max(100).default(12),
  /** Tool output older than the kept messages is shortened to this many characters in what the model sees. */
  toolOutputChars: z.number().int().min(200).max(100_000).default(2000),
  /** Upper bound on a checkpoint summary, in tokens. */
  summaryMaxTokens: z.number().int().min(200).max(8000).default(1500),
});
export type CompactionSettings = z.infer<typeof CompactionSettings>;

/**
 * The periodic review of a conversation. Every so many messages a small model
 * is asked two yes/no questions: have the bot's instructions fallen behind what
 * its manager wants, and would older messages be served as well by a summary?
 * Both answers rewrite the start of the prompt, which throws away what the
 * model provider has cached. So a due review waits for a quiet moment, when
 * that cache has expired anyway, and acts only on a clear yes.
 */
export const ReviewSettings = z.object({
  enabled: z.boolean().default(true),
  /** A review becomes due after this many new messages in a conversation. */
  everyMessages: z.number().int().min(2).max(200).default(8),
  /** A due review waits until the conversation has been quiet this long (provider caches live about five minutes). */
  quietSeconds: z.number().int().min(0).max(86_400).default(330),
  /** ...unless this many messages have piled up since the last review; then it runs at once. */
  forceAfterMessages: z.number().int().min(2).max(2000).default(48),
  /** The reviewer's probability of "yes" at or above which the bot's instructions are rewritten. */
  instructionsThreshold: z.number().min(0).max(1).default(0.75),
  /** ...and at or above which older messages are compacted. */
  compactionThreshold: z.number().min(0).max(1).default(0.65),
  /** Compaction is not even asked about while fewer tokens than this would be replaced. */
  minCompactTokens: z.number().int().min(0).max(1_000_000).default(6000),
});
export type ReviewSettings = z.infer<typeof ReviewSettings>;
/** A policy's review settings, with the defaults for policies saved before reviews existed. */
export const reviewSettings = (policy: { review?: ReviewSettings | undefined } | undefined): ReviewSettings => policy?.review ?? ReviewSettings.parse({});

export const ModelPolicy = z.object({
  id: z.string(),
  name: z.string().min(1).max(80),
  description: z.string().max(500).default(""),
  /**
   * Allowed models per task. Resolution for (task, tier): that tier's enabled
   * profiles in order; if none, the nearest tier with any (higher first); if the
   * task has no entry at all, the `chat` entry. When a whole tier fails at call
   * time, the next tier up is tried.
   */
  tasks: z.partialRecord(TaskKind, TaskRoute),
  complexity: ComplexitySettings,
  compaction: CompactionSettings,
  /** Policies saved before reviews existed have none stored; read them with `reviewSettings()`. */
  review: ReviewSettings.optional(),
  /** Exactly one policy is the workspace default: bots with no policy and no pinned routing use it. */
  isDefault: z.boolean().default(false),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type ModelPolicy = z.infer<typeof ModelPolicy>;

export const ModelProfileInput = ModelProfile.omit({ id: true, createdAt: true, updatedAt: true }).partial({
  contextTokens: true,
  supports: true,
  enabled: true,
  notes: true,
});
export type ModelProfileInput = z.input<typeof ModelProfileInput>;
/** `price: null` removes the profile's own price, so the provider's published price applies again (see pricing.ts). */
export const ModelProfilePatch = ModelProfileInput.partial().extend({ price: ModelProfileInput.shape.price.nullable() });
export type ModelProfilePatch = z.input<typeof ModelProfilePatch>;

export const ModelPolicyInput = ModelPolicy.omit({ id: true, createdAt: true, updatedAt: true, isDefault: true }).partial({
  description: true,
  complexity: true,
  compaction: true,
});
export type ModelPolicyInput = z.input<typeof ModelPolicyInput>;
export const ModelPolicyPatch = ModelPolicyInput.partial();
export type ModelPolicyPatch = z.input<typeof ModelPolicyPatch>;

// --- Complexity and routing decisions ---------------------------------------

/** Facts about a turn. Numbers, flags and enums only: never message text. */
export const ComplexitySignals = z.object({
  requestChars: z.number().int(),
  hasCode: z.boolean(),
  hasAttachment: z.boolean(),
  /** The request asks for several steps or deliverables. */
  multiStep: z.boolean(),
  /** Tool calls and failed tool calls within the inspected messages. */
  recentToolCalls: z.number().int(),
  recentToolFailures: z.number().int(),
  /** The person signalled the last answer was not good enough (retried, corrected it). */
  dissatisfaction: z.boolean(),
  /** The previous answer stopped early or failed. */
  previousIncomplete: z.boolean(),
  /** Final tiers of this person's recent conversations with this bot, newest first. */
  recentConversationTiers: z.array(ComplexityTier),
  /** Share of recent turns across those conversations that had to step up a tier. */
  recentEscalationRate: z.number().min(0).max(1),
  /** 0..1 from the `classify` model, when it was asked. */
  judgeScore: z.number().min(0).max(1).optional(),
});
export type ComplexitySignals = z.infer<typeof ComplexitySignals>;

/** Fixed vocabulary of reasons, so a decision can be explained without quoting anyone. */
export const ComplexityReason = z.enum([
  "pinned-by-admin",
  "complexity-disabled",
  "long-request",
  "contains-code",
  "has-attachment",
  "multi-step-request",
  "heavy-tool-use",
  "tool-failures",
  "user-dissatisfied",
  "previous-answer-incomplete",
  "history-suggests-harder",
  "history-suggests-easier",
  "judge-raised",
  "judge-lowered",
  "held-by-step-down-rule",
  "short-simple-request",
]);
export type ComplexityReason = z.infer<typeof ComplexityReason>;

export const ComplexityAssessment = z.object({
  /** 0 (trivial) to 1 (hardest). */
  score: z.number().min(0).max(1),
  /** The tier used for this turn, after pins and the step-down rule. */
  tier: ComplexityTier,
  /** The tier the score alone would give. */
  rawTier: ComplexityTier,
  previousTier: ComplexityTier.optional(),
  method: z.enum(["pinned", "disabled", "heuristic", "judge"]),
  reasons: z.array(ComplexityReason),
  signals: ComplexitySignals,
  basedOn: z.object({ messages: z.number().int(), conversations: z.number().int() }),
});
export type ComplexityAssessment = z.infer<typeof ComplexityAssessment>;

export const ModelChoice = z.object({
  /** Absent when the bot used pinned routing instead of a policy. */
  profileId: z.string().optional(),
  provider: z.string(),
  model: z.string(),
});
export type ModelChoice = z.infer<typeof ModelChoice>;

/** Why and how one model call was routed. Admin-only. Contains no message text. */
export const RoutingDecision = z.object({
  id: z.string(),
  at: z.number(),
  task: TaskKind,
  botId: z.string(),
  conversationId: z.string(),
  /** The stored assistant message this call produced, when there is one. */
  messageId: z.string().optional(),
  /** Who asked. Absent for unattended runs. */
  userId: z.string().optional(),
  /**
   * When nobody asked: the person the conversation belongs to (for a routine or webhook run, whoever created the
   * routine or webhook; for a bot-to-bot chat, the person whose conversation started it). Set when the decision is stored.
   */
  ownerId: z.string().optional(),
  /** Absent when the bot used pinned routing. */
  policyId: z.string().optional(),
  assessment: ComplexityAssessment.optional(),
  chosen: ModelChoice,
  /** Every model tried, in order, including the one that answered. */
  attempts: z.array(
    ModelChoice.extend({ ok: z.boolean(), /** A short category, e.g. "rate_limited", never provider response text. */ error: z.string().max(80).optional(), ms: z.number().optional() }),
  ),
  inputTokens: z.number().optional(),
  /** Of `inputTokens`: read from the provider's prompt cache, and newly written to it. */
  cacheReadTokens: z.number().optional(),
  cacheWriteTokens: z.number().optional(),
  outputTokens: z.number().optional(),
  /** Reported by the provider, or estimated from the profile's price. */
  costUsd: z.number().optional(),
  /** True when `costUsd` was estimated from the profile's price because the provider reported none. */
  costEstimated: z.boolean().optional(),
  /** Context tokens sent, and whether a checkpoint summary stood in for older messages. */
  contextTokens: z.number().optional(),
  usedCheckpointId: z.string().optional(),
});
export type RoutingDecision = z.infer<typeof RoutingDecision>;

export interface RoutingSummary {
  days: number;
  decisions: number;
  /** Distinct bot answers. A turn that uses tools makes several model calls, so this is at most `decisions`. */
  turns?: number;
  byTier: Record<ComplexityTier, number>;
  byModel: { provider: string; model: string; profileId?: string; decisions: number; inputTokens: number; cacheReadTokens?: number; outputTokens: number; costUsd: number }[];
  /** Calls that needed a second model. */
  fallbacks: number;
  /** Turns that stepped up a tier compared with the turn before. */
  escalations: number;
}

/** Body of POST /api/models/policies/:id/preview: what would this policy pick? Text is used once and not stored. */
export const PolicyPreviewInput = z.object({
  task: TaskKind.default("chat"),
  text: z.string().max(20_000),
  botId: z.string().optional(),
  conversationId: z.string().optional(),
});
export type PolicyPreviewInput = z.infer<typeof PolicyPreviewInput>;
export interface PolicyPreview {
  assessment: ComplexityAssessment;
  candidates: ModelChoice[];
}

// --- Compaction -------------------------------------------------------------

/**
 * A summary that stands in for older messages when a bot's context is built.
 * The messages it covers stay stored and visible. Checkpoints form a chain
 * through `previousId`; only the newest is used, the rest are kept for audit.
 */
export const Checkpoint = z.object({
  id: z.string(),
  conversationId: z.string(),
  /** The newest message this checkpoint covers (inclusive). */
  coversThrough: z.string(),
  /** How many messages it covers in total, counting those covered by the checkpoints before it. */
  messagesCovered: z.number().int(),
  previousId: z.string().optional(),
  /** Conversation content: visible to the conversation's participants, not to other admins. */
  summary: z.string(),
  tokensBefore: z.number().int(),
  tokensAfter: z.number().int(),
  model: ModelChoice,
  reason: z.enum(["threshold", "overflow", "manual", "review"]),
  createdAt: z.number(),
});
export type Checkpoint = z.infer<typeof Checkpoint>;
/** What an admin who is not a participant may see. */
export type CheckpointInfo = Omit<Checkpoint, "summary">;

// --- Member-safe shapes -----------------------------------------------------

/** A bot as a member sees it: no routing, no policy. */
export type MemberBot = Omit<Bot, "routing" | "modelPolicyId" | "pinnedTier" | "instructions">;

const MEMBER_HIDDEN_META = ["provider", "model", "fellBack", "inputTokens", "cacheReadTokens", "outputTokens", "routingId"] as const;

/** Removes everything a member must not learn about models from a bot, and its instructions (nobody edits those by hand). */
export function forMemberBot<B extends Bot>(bot: B): MemberBot {
  const { routing: _routing, modelPolicyId: _policy, pinnedTier: _tier, instructions: _instructions, ...rest } = bot as B & { modelPolicyId?: unknown; pinnedTier?: unknown };
  return rest as unknown as MemberBot;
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
    leases: computer.leases.map((lease) => ({ ...lease, holder: "in-use" })),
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

// --- Who may call what --------------------------------------------------------

/** Routes that need no sign-in. Matched against the request path. */
export const PUBLIC_ROUTES: readonly RegExp[] = [
  /^\/api\/health$/,
  /^\/api\/auth\/(config|login|setup|exchange)$/,
  /^\/api\/auth\/oidc\/(start|callback)$/,
  /^\/hooks\//,
];

/** Routes only an admin may call. `methods: "*"` means every method. Everything else needs any signed-in user. */
export const ADMIN_ROUTES: readonly { methods: "*" | readonly string[]; pattern: RegExp }[] = [
  { methods: "*", pattern: /^\/api\/providers(\/|$)/ },
  { methods: "*", pattern: /^\/api\/models(\/|$)/ },
  { methods: "*", pattern: /^\/api\/routing(\/|$)/ },
  { methods: "*", pattern: /^\/api\/usage(\/|$)/ },
  { methods: "*", pattern: /^\/api\/users(\/|$)/ },
  { methods: "*", pattern: /^\/api\/settings(\/|$)/ },
  { methods: ["PUT"], pattern: /^\/api\/coordinator\/policy$/ },
  { methods: ["POST"], pattern: /^\/api\/marketplace\/refresh$/ },
  { methods: ["PUT"], pattern: /^\/api\/conversations\/[^/]+\/tier$/ },
];

export function isPublicRoute(path: string): boolean {
  return PUBLIC_ROUTES.some((pattern) => pattern.test(path));
}

export function isAdminRoute(method: string, path: string): boolean {
  return ADMIN_ROUTES.some((rule) => rule.pattern.test(path) && (rule.methods === "*" || rule.methods.includes(method.toUpperCase())));
}

/** Live events a member must not receive. */
export const ADMIN_EVENT_TYPES: readonly string[] = ["routing.decision", "models.changed"];

// --- Service other modules use (implemented by the `models` module) ----------

export interface ResolvedModels {
  /** The policy in force, or undefined when the bot uses pinned routing. */
  policy?: ModelPolicy;
  /** Models to try, in order. Never empty: ends with the bot's pinned routing or the built-in demo model. */
  candidates: (ModelChoice & { contextTokens: number; supports: ModelProfile["supports"]; price?: ModelProfile["price"] })[];
}

export interface ModelDirectory {
  /** The policy a bot uses: its own, else the workspace default, else none (pinned routing). */
  policyForBot(botId: string): Promise<ModelPolicy | undefined>;
  /** Candidates for a task at a tier, for this bot. Cached; cheap to call every turn. */
  resolve(botId: string, task: TaskKind, tier: ComplexityTier): Promise<ResolvedModels>;
  /** Stores a decision. Must never throw into the caller's turn: failures are logged. */
  record(decision: RoutingDecision): Promise<void>;
}
