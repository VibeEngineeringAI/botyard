/**
 * Interfaces the server modules use to talk to each other. A module implements
 * one of these and puts it on the app context; other modules depend only on
 * the interface, never on another module's files.
 */
import type {
  ApprovalMode,
  ApprovalProfile,
  ApprovalSource,
  ApprovalTimeoutAction,
  BrowserProfileScope,
  Computer,
  ComputerBackup,
  ComputerBackups,
  ComputerEvent,
  ComputerScreenSummary,
  ComputerUpdate,
  CoordinatorPolicy,
  HumanTakeoverRequest,
  LibraryFile,
  LibrarySendResult,
  MarketplaceItem,
  MarketplaceItemType,
  McpSpec,
  MemoryEntry,
  MemorySource,
  Message,
  PendingActionKind,
  PendingApprovalCall,
  PendingApprovalItem,
  PublicDestination,
  PublicWebhookEndpoint,
  RoutineRun,
  ScreenMode,
  ScreenSession,
  SecretSpec,
  WebhookIdempotency,
  WebhookSignature,
  WorkspaceEvent,
} from "./domain.ts";
import type { Checkpoint, CompactionSettings, ModelChoice, ProviderOutage, TaskKind, Viewer } from "./management.ts";
import type { ObjectInfo, TransactOp } from "./storage.ts";

// --- Computers (implemented by the coordinator module) -----------------------

export interface ExecResult {
  stdout: string;
  stderr: string;
  /** Null when the program was killed by a signal or timed out. */
  exitCode: number | null;
  timedOut: boolean;
}

export interface ExecOptions {
  cwd?: string;
  env?: Record<string, string>;
  /** Default 60000. */
  timeoutMs?: number;
  /** Default the image's regular user. */
  user?: string;
  /** Written to stdin. */
  input?: string;
  /** Abort the command if signaled. */
  signal?: AbortSignal;
}

export interface SpawnProcessOptions {
  cwd?: string;
  env?: Record<string, string>;
  /** Abort spawning the process (does not kill an already-spawned process). */
  signal?: AbortSignal;
}

/**
 * A raw stdio byte-stream process running inside a leased computer (`pty: false`, no shell).
 * Always runs as the computer image's default unprivileged user without exposing any guest TCP port.
 */
export interface GuestProcess {
  readonly closed: boolean;
  /** Writes raw bytes to the process's stdin with bounded backpressure. */
  write(data: Uint8Array, options?: { signal?: AbortSignal }): Promise<void>;
  /** Subscribes to raw stdout chunks. Returns an unsubscribe function. */
  onData(listener: (chunk: Uint8Array) => void): () => void;
  /** Subscribes to bounded stderr chunks (optional). Returns an unsubscribe function. */
  onStderr?(listener: (chunk: Uint8Array) => void): () => void;
  /** Subscribes to process exit or pipe closure. Returns an unsubscribe function. */
  onClose(listener: (reason: string) => void): () => void;
  /** Kills the process and closes the pipe. Safe to call multiple times. */
  close(): Promise<void>;
}

export interface StoreFileOptions {
  maxBytes: number;
  contentType?: string;
  metadata?: Record<string, string>;
  /** Stops the copy; the partial object is removed. */
  signal?: AbortSignal;
}

// --- Browser & live screen (implemented by the coordinator module) -----------

export interface BrowserFence {
  actor: "bot" | "human";
  /** Monotonic control epoch / generation. */
  epoch: number;
  userId?: string;
  /** Session identifier of the active controller (fenced at runner/driver dispatch). */
  controllerSession?: string;
  /** Optional authoritative CDP target id to bind consent/dispatch. */
  targetId?: string;
  /** Optional AXTree refs epoch to prevent stale-ref confusion across takeover/navigation. */
  refsEpoch?: number;
}

export interface BrowserTab {
  index: number;
  title: string;
  url: string;
  active: boolean;
}

export interface BrowserObservation {
  url: string;
  origin?: string;
  title: string;
  targetId?: string;
  tabs: BrowserTab[];
  /** Filtered accessibility tree text with `[eN]` element refs (<= 6000 chars). */
  text: string;
  refsEpoch: number;
  /** Raw JPEG bytes when captured. */
  screenshot?: Uint8Array;
  width: number;
  height: number;
  /** Scale factor applied to screenshot relative to CSS viewport (1 when unscaled). */
  scale?: number;
  /** True when sensitive fields were redacted before capture (e.g. handback). */
  redacted?: boolean;
}

export type BrowserAction =
  | { kind: "open"; url: string; newTab?: boolean }
  | { kind: "click"; ref?: string; x?: number; y?: number; button?: "left" | "right" | "middle"; double?: boolean }
  | { kind: "type"; text: string; ref?: string; submit?: boolean; clear?: boolean }
  | { kind: "key"; keys: string }
  | { kind: "scroll"; dx?: number; dy?: number; ref?: string }
  | { kind: "wait"; ms?: number; text?: string }
  | { kind: "back" }
  | { kind: "tabs"; select?: number };

export type BrowserInputEvent =
  | { t: "move"; x: number; y: number }
  | { t: "down" | "up"; b: 0 | 1 | 2; x: number; y: number }
  | { t: "wheel"; dx: number; dy: number; x: number; y: number }
  | { t: "key"; code: string; key: string; down: boolean; mods?: number }
  | { t: "text"; s: string }
  | { t: "nav"; action: "back" | "forward" | "reload" };

export interface ScreenFrame {
  seq: number;
  w: number;
  h: number;
  ts: number;
  mode: ScreenMode;
  url?: string;
  origin?: string;
  title?: string;
  targetId?: string;
  jpeg?: Uint8Array;
  heartbeat?: boolean;
}

export interface HandbackDisclosure {
  url?: string;
  origin?: string;
  title?: string;
  screenshotIncluded: boolean;
  redacted: boolean;
  /** Observation captured on handback (already redacted). */
  observation?: BrowserObservation;
}

export interface BrowserHandle {
  observe(conversationId: string, options: {
    screenshot: boolean;
    fence: BrowserFence;
    profile?: BrowserProfileScope;
    redact?: boolean;
    signal?: AbortSignal;
  }): Promise<BrowserObservation>;
  act(conversationId: string, action: BrowserAction, fence: BrowserFence, options?: {
    profile?: BrowserProfileScope;
    signal?: AbortSignal;
  }): Promise<BrowserObservation>;
  /** Returns authoritative browser-reported location/target metadata without taking a screenshot. */
  info?(conversationId: string, options?: { profile?: BrowserProfileScope; signal?: AbortSignal }): Promise<{
    url?: string;
    origin?: string;
    title?: string;
    targetId?: string;
  }>;
}

export interface ScreenClaimOptions {
  userId: string;
  name: string;
  controllerSession: string;
  profile: BrowserProfileScope;
  /** Human takeover defaults to private (controller-only) streaming. */
  private?: boolean;
  /** When bound to a takeover request, must match the browser's authoritative origin. */
  expectedOrigin?: string;
  /** When bound to a takeover request, must match the browser's authoritative targetId. */
  expectedTargetId?: string;
  /** Whether a bot takeover request initiated this session (auto-continue on return). */
  fromBotRequest?: boolean;
  signal?: AbortSignal;
}

export interface ScreenReturnOptions {
  userId: string;
  controllerSession?: string;
  note?: string;
  continueBot?: boolean;
  reason?: string;
  signal?: AbortSignal;
}

export interface ScreenService {
  get(computerId: string, conversationId: string, viewer?: { userId: string; sessionId?: string }): Promise<ScreenSession | null>;
  listForComputer(computerId: string): ComputerScreenSummary[];
  /** Synchronously checks whether a human currently holds control of this conversation's browser. */
  isHumanControlled(computerId: string, conversationId: string): boolean;
  /** Returns current fencing epoch for a (computer, conversation) session. */
  currentEpoch(computerId: string, conversationId: string): number;
  /** Records a pending bot takeover request bound to the authoritative browser origin/target. */
  registerTakeoverRequest?(computerId: string, conversationId: string, request: {
    requestId: string;
    origin?: string;
    targetId?: string;
    url?: string;
    title?: string;
  }): void;
  /** Acquires human control (preempting bot actions, draining in-flight bot input, revoking other viewers, purging frames). */
  claim(computerId: string, botId: string, conversationId: string, options: ScreenClaimOptions): Promise<ScreenSession>;
  /** Hands control back, releasing held keys/buttons and returning a redacted observation + explicit disclosure. */
  returnControl(computerId: string, conversationId: string, options: ScreenReturnOptions): Promise<{
    session: ScreenSession;
    disclosure: HandbackDisclosure;
    shouldContinue: boolean;
    botRequest: boolean;
  }>;
  /** Extends controller activity timer and lease. */
  heartbeat(computerId: string, conversationId: string, userId: string, controllerSession?: string): Promise<ScreenSession>;
  /** Opens a live binary frame stream for a viewer. Enforces controller-only access during human takeover. */
  frames(computerId: string, conversationId: string, viewer: {
    userId: string;
    sessionId: string;
  }, signal: AbortSignal, options?: { profile?: BrowserProfileScope }): Promise<ReadableStream<ScreenFrame>>;
  /** Sends batched normalized human input events to the controlled session. */
  input(computerId: string, conversationId: string, options: {
    userId: string;
    controllerSession: string;
    epoch: number;
    events: BrowserInputEvent[];
    signal?: AbortSignal;
  }): Promise<{ ok: true; epoch: number }>;
  /** Executes a bot browser action/observation through the ScreenHub's fencing and state machine. */
  runBotAction(computerId: string, conversationId: string, options: {
    profile: BrowserProfileScope;
    handle: BrowserHandle;
    kind: "observe" | "act";
    screenshot?: boolean;
    action?: BrowserAction;
    refsEpoch?: number;
    signal?: AbortSignal;
  }): Promise<{ paused: true; by: string; epoch: number } | { paused: false; observation: BrowserObservation; epoch: number }>;
  /** Subscribes to human-control preemption for a (computer, conversation) so an active turn can stop promptly. */
  onPreempt?(computerId: string, conversationId: string, listener: (info: { by: string; epoch: number }) => void): () => void;
  /** Tick inactivity and max-duration takeover timeouts. */
  tick?(): Promise<void>;
}

/** A leased computer. The lease keeps the computer alive; release it when the work is done. */
export interface ComputerHandle {
  readonly computerId: string;
  readonly leaseId: string;
  /** Runs `sh -lc <command>` in the computer. Counts as activity. */
  exec(command: string, options?: ExecOptions): Promise<ExecResult>;
  writeFile(path: string, content: string | Uint8Array, options?: { signal?: AbortSignal }): Promise<void>;
  readFile(path: string, options?: { signal?: AbortSignal }): Promise<Uint8Array>;
  /**
   * Stores a regular file from the computer as the new object `key`, whatever its size up to
   * `maxBytes` (`readFile` is for small files only). Rejects when the file is missing, is not a
   * regular file, is larger than `maxBytes`, or `key` already exists. Counts as activity.
   */
  storeFile(path: string, key: string, options: StoreFileOptions): Promise<ObjectInfo>;
  /**
   * Writes object `key` to a new file at `path` in the computer, streaming it (any size up to `maxBytes`).
   * Rejects when the object is missing or larger than `maxBytes`, or a file already exists at `path`.
   * Counts as activity. Optional: providers without it cannot load large files.
   */
  loadFile?(key: string, path: string, options: { maxBytes: number; signal?: AbortSignal }): Promise<{ bytes: number }>;
  /** Built-in Chromium CDP browser driver attached to this running computer, when supported. */
  browser?: BrowserHandle;
  /**
   * Spawns a raw stdio process (`pty: false`, no shell) directly inside the computer.
   * Counts as activity. Optional: providers without it cannot host stdio MCP servers.
   */
  spawn?(command: string, args: string[], options?: SpawnProcessOptions): Promise<GuestProcess>;
  /** Extends the lease. Long-running holders call this well inside the lease TTL. */
  heartbeat(): Promise<void>;
  /** Gives the lease back. Safe to call twice. */
  release(): Promise<void>;
}

export interface ComputerCoordinator {
  /**
   * Returns a lease on the bot's computer, booting it (and restoring its last
   * snapshot) if it is not running. When the host is full it evicts an idle
   * computer per the policy, or rejects with CoordinatorError("capacity").
   */
  acquire(botId: string, options: { holder: string; ttlSeconds?: number; holderLabel?: string; signal?: AbortSignal }): Promise<ComputerHandle>;
  list(): Promise<Computer[]>;
  get(computerId: string): Promise<Computer | null>;
  getForBot(botId: string): Promise<Computer | null>;
  /** Boots the bot's computer without taking a lease. It will idle out per the policy. */
  start(botId: string, options?: { cold?: boolean; discardDirty?: boolean }): Promise<Computer>;
  /** Stops a computer. Rejects with CoordinatorError("leased") if it is leased, unless `force`. */
  stop(computerId: string, options?: { force?: boolean; snapshot?: boolean; reason?: string }): Promise<Computer>;
  /** Restarts a computer (optionally skipping snapshot restore with `cold: true`, or discarding unsaved local changes with `discardDirty: true`). */
  restart?(computerId: string, options?: { force?: boolean; snapshot?: boolean; cold?: boolean; discardDirty?: boolean }): Promise<Computer>;
  /** Saves the data disk to object storage now. */
  snapshot(computerId: string): Promise<Computer>;
  /**
   * Restarts a running computer onto the newest base image this host has, with its files kept:
   * a clean poweroff, a snapshot, a boot on the new image, and the snapshot restored on the next
   * boot if that boot fails. Rejects with CoordinatorError("leased") while it has leases, unless `force`.
   * Optional: providers without images have nothing to update.
   */
  update?(computerId: string, options?: { force?: boolean }): Promise<ComputerUpdate>;
  /** The computer's pre-update backups, newest first. `configured` is false on a server without a backup bucket. */
  backups?(computerId: string): Promise<ComputerBackups>;
  /**
   * Makes a pre-update backup the computer's saved disk, so its next boot, on any host, starts
   * from it. Only while it is stopped or failed (CoordinatorError("leased") otherwise).
   */
  restoreBackup?(computerId: string, backupId: string): Promise<Computer>;
  /**
   * Deletes a stopped or failed computer: its record, saved snapshot and local
   * disk on this host. Does nothing while it is running. Optional: callers fall
   * back to deleting the record and snapshot themselves.
   */
  remove?(computerId: string): Promise<void>;
  events(options?: { limit?: number; computerId?: string }): Promise<ComputerEvent[]>;
  getPolicy(): Promise<CoordinatorPolicy>;
  setPolicy(policy: CoordinatorPolicy): Promise<CoordinatorPolicy>;
  /** One pass of the reaper: expire leases, mark idle, stop what is due. The server calls it on a timer; tests call it directly. */
  tick(): Promise<void>;
  /** Stops every computer this host runs (snapshotting per policy). Called on server shutdown. */
  shutdown(budgetMs?: number): Promise<void>;
  /** Health/fencing status for readiness checks. */
  health?(): { ok: boolean; fenced?: boolean; closing?: boolean; reason?: string };
  /** Live browser screen view and human takeover arbitration service. */
  screens?: ScreenService;
}

export class CoordinatorError extends Error {
  /** `backup_failed`: the pre-update backup bucket could not store or return a disk. */
  readonly code: "capacity" | "leased" | "not_found" | "disabled" | "boot_failed" | "not_running" | "backup_failed";
  constructor(code: CoordinatorError["code"], message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "CoordinatorError";
    this.code = code;
  }
}

const spawnFailures = {
  not_found: "The command was not found on the computer.",
  permission_denied: "The command on the computer is not executable.",
  limit_exceeded: "Too many stdio processes are already open on the computer.",
  invalid: "The command or arguments are invalid.",
} as const;

/** Why a guest stdio process could not be started. The message holds no guest env, path, or secret. */
export class SpawnError extends Error {
  readonly reason: keyof typeof spawnFailures;
  constructor(reason: keyof typeof spawnFailures, options?: { cause?: unknown }) {
    super(spawnFailures[reason], options);
    this.name = "SpawnError";
    this.reason = reason;
  }
}

// --- Bot runs (implemented by the chat module) -------------------------------

export interface BackgroundRunContext {
  kind: "routine" | "webhook";
  /** Routine id (for routine runs) or webhook endpoint id (for direct bot webhooks). */
  resourceId: string;
  /** Run id (routines) or delivery id (webhooks). */
  executionId: string;
  source: ApprovalSource;
  timeoutAction: ApprovalTimeoutAction;
  /** Effective approval profile used when this background run paused, so approve/resume re-evaluates with the same profile. */
  approvalProfile?: ApprovalProfile;
}

export interface BotRunRequest {
  botId: string;
  /** Continue this conversation; omit to start a new `run` conversation. */
  conversationId?: string;
  /** Resume an existing assistant message after approvals were answered (skips appending a new user prompt). */
  continueMessageId?: string;
  prompt: string;
  trigger: { type: "routine" | "webhook" | "bot" | "manual"; ref?: string };
  /** Title for a new conversation. */
  title?: string;
  /** Who a new conversation belongs to (the creator of the routine or webhook). Without it the run is visible to admins only. */
  ownerId?: string;
  /** Whether approval-gated tools pause the run (`pause`) or auto-deny (`deny`, default). */
  approvalMode?: ApprovalMode;
  /** How long a paused approval waits before expiring (ms). */
  approvalTtlMs?: number;
  /** Policy profile applied to tool approval evaluation. */
  approvalProfile?: ApprovalProfile;
  /** Provenance and resume pointer when `approvalMode === "pause"`. */
  backgroundRun?: BackgroundRunContext;
  /** True whenever this run processes external webhook data (even if `approvalMode === "deny"` or ownerless), enforcing prompt-injection framing. */
  webhookTriggered?: boolean;
  /** Generation fence when resuming a paused run; stale workers exit without executing. */
  expectedGeneration?: number;
  signal?: AbortSignal;
}

export interface BotRunPendingApproval {
  messageId: string;
  requestedAt: number;
  expiresAt: number;
  generation: number;
  requests: PendingApprovalCall[];
}

export interface BotRunResult {
  conversationId: string;
  messageId: string;
  /** The bot's final text. */
  text: string;
  /** Set when the run paused waiting for owner approval and released all resources. */
  pendingApproval?: BotRunPendingApproval;
  /** True when a stale resume worker was fenced by `expectedGeneration` and did not execute. */
  fenced?: true;
}

/** Runs a bot to completion with no human watching (routines, webhooks, bot-to-bot messages). */
export interface BotRunner {
  run(request: BotRunRequest): Promise<BotRunResult>;
}

// --- Text turns for other modules (implemented by the chat module) -----------

export interface TextTurns {
  /**
   * Has a bot answer a person's message that is already stored in a direct or group chat, as an
   * ordinary text turn nobody streams (clients follow it through `bot.working` and the messages).
   * A turn starts only while nothing but messages from people came after that message and no bot
   * is answering in the conversation. Resolves to whether one started.
   */
  answerStored(request: { conversationId: string; messageId: string; botId: string; viewer: Viewer }): Promise<boolean>;
}

// --- Routine runs (implemented by the routines module) -----------------------

export interface RoutineTriggerRequest {
  trigger: "schedule" | "webhook" | "manual";
  /**
   * Identifies this occurrence. Triggering the same routine twice with the same
   * key queues it once and returns the first run.
   */
  dedupeKey: string;
  /** Webhook body (parsed JSON, or a string) made available to the prompt as `{{payload}}`. */
  payload?: unknown;
  /** Optional webhook provenance when triggered by a webhook endpoint. */
  webhookSource?: Extract<ApprovalSource, { kind: "webhook" }>;
}

/**
 * - `dispatched`: a resume job is queued for this generation.
 * - `already_active`: this generation already resumed, or a newer one superseded it.
 * - `retry`: the run has not reached `awaiting_approval` for this generation yet (its pausing job is
 *   still finishing); keep the resume outbox and try again later.
 * - `terminal`: the run is finished or gone.
 */
export type ResumeDispatchOutcome = "dispatched" | "already_active" | "retry" | "terminal";

export interface RoutineRunner {
  /** Queues a run of the routine and returns it. Rejects if the routine is missing or disabled. */
  trigger(routineId: string, request: RoutineTriggerRequest): Promise<{ run: RoutineRun; created: boolean }>;
  /** Resolves when the run has finished (succeeded or failed, or awaiting_approval when `stopOnApproval` is true), or rejects after `timeoutMs`. */
  waitFor(routineId: string, runId: string, timeoutMs?: number, signal?: AbortSignal, options?: { stopOnApproval?: boolean }): Promise<RoutineRun>;
  /** Reads a single run record directly without polling. */
  getRun?(routineId: string, runId: string): Promise<RoutineRun | null>;
  /** Idempotently queues a resume job for a paused run at `generation`. */
  resumeRun?(routineId: string, runId: string, resume: { generation: number; conversationId: string; messageId: string }): Promise<ResumeDispatchOutcome>;
  /** Idempotently fails a paused run at `generation` (e.g. cancelled, expired, or resource deleted). */
  failPausedRun?(routineId: string, runId: string, failure: { generation: number; error: string }): Promise<boolean>;
  /** Idempotently repairs the `awaiting_approval` projection on a routine run. */
  syncPausedRun?(routineId: string, runId: string, pending: { generation: number; conversationId: string; messageId: string; requestedAt: number; expiresAt: number; pendingCount: number }): Promise<boolean>;
}

// --- Webhook approval callbacks (implemented by the webhooks module) ---------

export interface RoutineWebhookProvisionInput {
  routineId: string;
  name: string;
  enabled: boolean;
  viewer: Viewer;
  /** Owner to record on the provisioned endpoint (defaults to `viewer.userId`, or the routine's creator when an admin edits another person's routine). */
  ownerId?: string;
  signature?: Partial<WebhookSignature>;
  idempotency?: Partial<WebhookIdempotency>;
  maxAttempts?: number;
  secret?: string;
  approvalMode?: ApprovalMode;
  approvalTtlSeconds?: number;
  approvalTimeoutAction?: ApprovalTimeoutAction;
  approvalProfile?: ApprovalProfile;
}

export interface WebhookApprovals {
  /** Idempotently queues a resume job for a paused direct-bot delivery at `generation`. */
  resumeDelivery(endpointId: string, deliveryId: string, resume: { generation: number; conversationId: string; messageId: string }): Promise<ResumeDispatchOutcome>;
  /** Idempotently fails a paused direct-bot delivery at `generation`. */
  failPausedDelivery(endpointId: string, deliveryId: string, failure: { generation: number; error: string }): Promise<boolean>;
  /** Idempotently repairs the `awaiting_approval` projection on a direct-bot delivery. */
  syncPausedDelivery(endpointId: string, deliveryId: string, pending: { generation: number; conversationId: string; messageId: string; requestedAt: number; expiresAt: number; pendingCount: number }): Promise<boolean>;
  /** Provisions and binds a webhook endpoint for a routine in one step (returns the endpoint plus its one-time signing secret). */
  provisionForRoutine?(input: RoutineWebhookProvisionInput): Promise<PublicWebhookEndpoint & { secret?: string; secretShown: boolean }>;
  /** Prepares a workspace transaction op to atomically provision a routine-managed webhook endpoint alongside the routine write. */
  prepareProvisionForRoutine?(input: RoutineWebhookProvisionInput): { op: TransactOp; endpoint: PublicWebhookEndpoint & { secret?: string; secretShown: boolean } };
  /** Validates that `endpointId` exists and is manageable by `viewer`, returning an optional workspace transaction op to retarget it to `routineId`. */
  prepareAttachForRoutine?(endpointId: string, routineId: string, viewer: Viewer): Promise<{ op?: TransactOp }>;
  /** Prepares a conditional delete op for an endpoint iff it is lifecycle-managed by `routineId` and still targets it. */
  prepareRevokeForRoutine?(endpointId: string, routineId: string): Promise<{ op?: TransactOp }>;
  /** Completes post-delete cleanup (partition tombstone, approval cancellation, event) after an atomic managed-endpoint removal commits. */
  finalizeRemovedForRoutine?(endpointId: string): Promise<void>;
  /** Ensures an existing endpoint targets `routineId` (when owned by the caller) and syncs enabled state if owned by the routine. */
  syncForRoutine?(endpointId: string, routineId: string, patch: { name?: string; enabled?: boolean; ensureTarget?: boolean; viewer: Viewer }): Promise<void>;
  /** Deletes a webhook endpoint managed by `routineId` when the routine is deleted (leaves independently created endpoints intact). */
  removeForRoutine?(endpointId: string, routineId: string): Promise<void>;
}

// --- Unified pending-action & approval protocol (implemented by chat) --------

export interface PendingActionService {
  /** Pending actions visible to `viewer`, repaired against authoritative conversation state. */
  listForViewer(viewer: Viewer): Promise<PendingApprovalItem[]>;
  /** Reconciles projections and pending resume/notify outboxes for one conversation. */
  reconcileConversation(conversationId: string): Promise<void>;
  /** Cancels a paused pending action in a conversation (idempotent, fenced by optional `expectedGeneration`). */
  cancelConversation(conversationId: string, reason: string, options?: { expectedGeneration?: number }): Promise<boolean>;
  /** Cancels all pending background actions owned by a deleted bot. */
  cancelForBot(botId: string, reason: string): Promise<number>;
  /** Cancels all pending background actions belonging to a deleted routine or webhook. */
  cancelForResource(kind: "routine" | "webhook", resourceId: string, reason: string): Promise<number>;
  /** Unified protocol hook for background browser human-takeover pauses (`request_human_takeover`). */
  pauseForHumanTakeover?(input: {
    conversationId: string;
    messageId: string;
    botId: string;
    request: HumanTakeoverRequest;
    expiresAt?: number;
    backgroundRun?: BackgroundRunContext;
  }): Promise<{ generation: number }>;
  /** Unified protocol hook to resolve a human-takeover pause. */
  resolveHumanTakeover?(input: {
    conversationId: string;
    generation: number;
    outcome: "completed" | "cancelled";
    note?: string;
  }): Promise<boolean>;
}

// --- Outbound notifications (implemented by the notifications module) --------

export interface PendingActionNotification {
  userIds: string[];
  kind: PendingActionKind;
  conversationId: string;
  messageId: string;
  generation: number;
  botName: string;
  /** Safe plain-text verb/summary (never raw arguments or webhook bodies). */
  actionLabel: string;
  source?: ApprovalSource;
  expiresAt?: number;
}

/** Bots are leaving messages unanswered because their model providers fail. Goes to admins. */
export interface ModelOutageNotification {
  kind: "model_outage";
  /** When this alert was raised; identifies it, so one alert is sent once per channel. */
  at: number;
  providers: Pick<ProviderOutage, "name" | "reason">[];
}

export interface NotificationService {
  notifyPendingAction(event: PendingActionNotification): Promise<void>;
  notifyModelOutage(event: ModelOutageNotification): Promise<void>;
}

// --- Installed capabilities (implemented by the marketplace module) ----------

export interface InstalledSkill {
  itemId: string;
  name: string;
  /** When to use it; goes into the system prompt. */
  description: string;
  /** Body of SKILL.md, loaded when the bot decides to use the skill. */
  instructions: string;
  /** Other files of the skill, path -> content. */
  files: Record<string, string>;
}

export interface InstalledMcpServer {
  itemId: string;
  name: string;
  /** The item's spec with `${SECRET}` templates already expanded. */
  spec: McpSpec;
  /** Decrypted secret values from the install's `secretsEnc`, for output/diagnostic redaction regardless of env/header names. */
  secretValues?: string[];
}

export interface BotCapabilities {
  forBot(botId: string): Promise<{ skills: InstalledSkill[]; mcpServers: InstalledMcpServer[] }>;
}

/** What `WorkspaceMarketplace.installOnBot` did. */
export interface InstallOnBotResult {
  item: MarketplaceItem;
  /** `needs_secrets`: nothing was installed, because a required secret has no stored value; it is entered on the item's page. */
  outcome: "installed" | "already_installed" | "needs_secrets";
  /** The required secrets with no stored value (empty unless `needs_secrets`). */
  missingSecrets: SecretSpec[];
}

/** The catalog and installs, for the chat tools that set things up when a person asks (implemented by the marketplace module). */
export interface WorkspaceMarketplace {
  /** Every catalog item (built-in, registries, bot-created) matching the filter, sorted by name. */
  search(filter: { q?: string; type?: MarketplaceItemType }): Promise<MarketplaceItem[]>;
  get(itemId: string): Promise<MarketplaceItem | null>;
  /** Required secrets of the item (and a bundle's members) that no install has a value for yet. */
  missingSecrets(itemId: string): Promise<SecretSpec[]>;
  /**
   * Puts the item on one more bot, by the same rules as `PUT /api/installs/:itemId` for `viewer`. Never takes
   * secrets: when one is missing nothing is installed and the outcome is `needs_secrets`.
   */
  installOnBot(itemId: string, botId: string, viewer: Viewer): Promise<InstallOnBotResult>;
  /** Why a bot's tool server at this address would be refused, resolving its name; null when it would be used. */
  toolServerProblem(url: string): Promise<string | null>;
}

// --- Library (implemented by the library module) -----------------------------

/** A person's Library, for the chat tools. Every call acts for `ownerId` only. */
export interface Library {
  list(ownerId: string, options?: { q?: string; limit?: number }): Promise<LibraryFile[]>;
  /** A file by id, or by exact name when exactly one of the owner's files has it; null when there is none. */
  find(ownerId: string, ref: string): Promise<LibraryFile | null>;
  /** Copies a file from the leased computer into the owner's Library. */
  saveFromComputer(computer: ComputerHandle, ownerId: string, input: { botId: string; path: string; name?: string; signal?: AbortSignal }): Promise<LibraryFile>;
  /** Copies a Library file onto the leased computer at `path`. */
  loadToComputer(computer: ComputerHandle, ownerId: string, fileId: string, path: string, signal?: AbortSignal): Promise<{ path: string; bytes: number }>;
  /** The destinations this person may send to. */
  destinations(viewer: Viewer): PublicDestination[];
  send(viewer: Viewer, fileId: string, input: { destination: string; folder?: string; name?: string; signal?: AbortSignal }): Promise<LibrarySendResult>;
}

// --- Structured memory (implemented by the memory module) --------------------

export type MemoryTarget =
  | { scope: "user"; ownerId: string }
  | { scope: "bot"; botId: string }
  | { scope: "workspace" };

export interface MemoryUsage {
  entries: number;
  maxEntries: number;
  bytes: number;
  maxBytes: number;
}

export interface MemoryService {
  list(target: MemoryTarget, options?: { q?: string; tag?: string; pinnedOnly?: boolean; limit?: number }): Promise<MemoryEntry[]>;
  get(target: MemoryTarget, entryId: string): Promise<MemoryEntry | null>;
  usage(target: MemoryTarget): Promise<MemoryUsage>;
  create(
    target: MemoryTarget,
    input: { title: string; content: string; tags?: string[]; pinned?: boolean; source: MemorySource },
  ): Promise<MemoryEntry>;
  update(
    target: MemoryTarget,
    entryId: string,
    patch: { title?: string; content?: string; tags?: string[]; pinned?: boolean; source?: MemorySource; ifRevision?: number },
  ): Promise<MemoryEntry>;
  remove(target: MemoryTarget, entryId: string, options?: { ifRevision?: number }): Promise<boolean>;
  /** Builds a bounded, plain-text summary of pinned memories for boundary-scoped prompt injection. */
  snapshot(options: { botId: string; userId?: string; maxEntries?: number; maxChars?: number }): Promise<string>;
  /**
   * A cheap token over the scopes a `snapshot()` with the same options reads. It changes only when text that was
   * pinned is taken back (a pinned entry edited, unpinned or deleted, or a scope purged), never when entries are
   * added or unpinned entries change, so a stored snapshot stays valid for as long as its token matches.
   */
  revocationToken(options: { botId: string; userId?: string }): Promise<string>;
  /** Deletes every memory entry belonging to a deleted bot. `failed` counts entries that could not be deleted. */
  deleteBotMemory(botId: string): Promise<MemoryPurgeResult>;
  /** Deletes every private memory entry of a permanently deleted user. */
  deleteUserMemory(userId: string): Promise<MemoryPurgeResult>;
}

export interface MemoryPurgeResult {
  deleted: number;
  failed: number;
}

/**
 * The `meta` document of a memory partition. `revocationVersion` only ever grows (see
 * `MemoryService.revocationToken`). `purged` marks the partition of a deleted bot or user: the document
 * stays behind as a tombstone so the version cannot restart at 0 and no late write can land there.
 */
export interface MemoryMeta {
  entries: number;
  bytes: number;
  revocationVersion?: number;
  purged?: true;
}

// --- Background jobs (implemented by @botyard/queue) -------------------------

export interface Job<T = unknown> {
  id: string;
  queue: string;
  payload: T;
  attempts: number;
  maxAttempts: number;
  status: "queued" | "running" | "done" | "failed";
  availableAt: number;
  createdAt: number;
  lastError?: string;
}

export interface EnqueueOptions {
  /** Jobs with the same id in the same queue are enqueued once; later calls return `created: false`. */
  id?: string;
  delayMs?: number;
  /** Default 5. */
  maxAttempts?: number;
}

export interface ProcessOptions {
  /** Default 2. */
  concurrency?: number;
  /** A job not finished within this time becomes available to other workers again. Default 300000. */
  visibilityTimeoutMs?: number;
  /** Default 1000. */
  pollMs?: number;
  /** Delay before attempt n+1. Default: exponential from 2s, capped at 5 minutes. */
  backoffMs?: (attempt: number) => number;
  /**
   * Called when a job has used all its attempts, before the job is stored as failed: the job is
   * still `running` and its claim is held (and renewed) while this runs. If it throws, the job
   * stays claimed and this is called again once the claim expires, until it returns, so it runs
   * at least once and must be idempotent. It must return, not throw, when there is nothing left
   * to record (for example the record it would update is gone), or it is retried forever.
   */
  onFailed?: (job: Job, error: unknown) => Promise<void> | void;
}

/**
 * Durable at-least-once job queue built on the DocumentStore, so it works on
 * every backend and across several server processes. Handlers must be
 * idempotent: a job can run more than once if a worker dies mid-job.
 */
export interface JobContext {
  /** Aborted when the job's lease is lost or the worker is stopping. */
  signal: AbortSignal;
}

export interface JobQueue {
  enqueue<T>(queue: string, payload: T, options?: EnqueueOptions): Promise<{ id: string; created: boolean }>;
  get<T = unknown>(queue: string, id: string): Promise<Job<T> | null>;
  /** Starts workers for a queue. `stop()` signals active handlers and waits for them to finish. */
  process<T>(queue: string, handler: (job: Job<T>, context: JobContext) => Promise<void>, options?: ProcessOptions): { stop(): Promise<void> };
  /** Claims and runs due jobs once, then returns how many ran. For tests. */
  drain(queue: string): Promise<number>;
}

// --- Internal model calls (implemented by the chat module) -------------------

export interface TextModel {
  /**
   * One-shot text generation for an internal task (summaries, titles, the
   * complexity judge), routed through the bot's model policy like any other
   * call and recorded as a RoutingDecision.
   */
  generate(request: {
    botId: string;
    conversationId: string;
    task: TaskKind;
    system?: string;
    prompt: string;
    maxOutputTokens?: number;
    /** How long the call may take. Default 20 seconds. */
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<{ text: string; choice: ModelChoice; inputTokens?: number; outputTokens?: number }>;
  /** The one token estimator every module budgets with (roughly 4 characters per token; no network). */
  estimateTokens(text: string): number;
}

// --- Compaction (implemented by the compaction module) -----------------------

/** What a bot is shown of a conversation: the newest checkpoint's summary, then everything after it. */
export interface ConversationContext {
  checkpoint?: Checkpoint;
  /** Messages newer than the checkpoint (all messages when there is none), oldest first. */
  messages: Message[];
  /** Pinned messages the checkpoint covers, oldest first. They are sent verbatim as well. */
  pinned: Message[];
}

export interface CompactOptions {
  /** Whose model policy writes the summary. */
  botId: string;
  /** Tokens the context may use (the trigger ratio already applied). */
  budgetTokens: number;
  settings: CompactionSettings;
}

/**
 * Compaction never edits or deletes messages: it adds Checkpoint records.
 * At most one compaction runs per conversation at a time, across processes.
 */
export interface Compactor {
  contextFor(conversationId: string): Promise<ConversationContext>;
  /**
   * Writes a new checkpoint if the context is over budget (or always, with
   * `force`). Resolves the checkpoint, or null when there was nothing to do.
   */
  compact(conversationId: string, options: CompactOptions & { reason: Checkpoint["reason"]; force?: boolean }): Promise<Checkpoint | null>;
  /** Queues a background check after a turn. Calls for the same conversation collapse into one job. */
  schedule(conversationId: string, options: CompactOptions): Promise<void>;
}

// --- Events and secrets (provided by the server skeleton) --------------------

export interface EventBus {
  publish(event: WorkspaceEvent): void;
  subscribe(listener: (event: WorkspaceEvent) => void): () => void;
}

export interface Secrets {
  encrypt(plain: string, options?: { aad?: string }): string;
  decrypt(encrypted: string, options?: { aad?: string; allowUnbound?: boolean }): string;
}
