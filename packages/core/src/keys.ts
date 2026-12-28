/**
 * Where each kind of record lives in the DocumentStore (one logical table).
 * Everything is reached by partition + sort key; there are no secondary
 * indexes, so lookups that need another access path get their own index
 * document written alongside the record.
 *
 * Partition                  Sort key                    Record
 * ws#default                 provider#<id>               Provider
 * ws#default                 bot#<id>                    Bot
 * ws#default                 conv#<id>                   Conversation
 * conv#<conversationId>      msg#<messageId>             Message (ids sort by time)
 * ws#default                 chatidx#direct#<botId>      -> the direct conversation with that bot
 * ws#default                 chatidx#botdm#<a>#<b>       -> the conversation between two bots
 * ws#default                 spend#<botId>#<day>         a bot's model spend for one day
 * conv#<conversationId>      lock#turn, holder#<id>      one-turn-at-a-time lock
 * conv#<conversationId>      stop#turn                   request to stop the turn that holds the lock
 * conv#<conversationId>      retention#claimed           the run sweep's claim on the lock while it deletes a run conversation
 * conv#<conversationId>      waiting#<messageId>         a message sent while a bot was answering, not yet placed in the transcript
 * conv#<conversationId>      ordered-message#<id>        -> the stored id of a message whose id was moved forward to keep order
 * conv#<conversationId>      inbox-pending#<messageId>   marker: message stored, unread increment not yet claimed (with its readers)
 * conv#<conversationId>      compaction#retry            cooldown after a failed compaction
 * conv#<conversationId>      gone#conversation           who could see a deleted conversation (minutes), so they hear it is gone
 * ws#default                 computer#<id>               Computer (id = `cmp_<botId>`: one per bot)
 * computer-events            evt#<eventId>               ComputerEvent (ids sort by time)
 * computer-events#<id>       evt#<eventId>               the same ComputerEvent, under the computer it is about
 * computer-screens#<id>      conv#<conversationId>       ScreenSession mirror (expires with controller lease)
 * workspace-events           evt#<eventId>               WorkspaceEvent fan-out between server processes (expires within minutes)
 * ws#default                 policy#coordinator          CoordinatorPolicy
 * ws#default                 routine#<id>                Routine
 * ws#default                 routinequota#<userId>       short-lived lock serialising one person's routine creates
 * routine#<routineId>        run#<runId>                 RoutineRun (ids sort by time)
 * routine#<routineId>        dedupe#<dedupeKey>          marker so one occurrence runs once
 * ws#default                 hook#<id>                   WebhookEndpoint
 * hook#<endpointId>          idem#<sha256 of key>        idempotency record -> delivery id (with expiry)
 * hook#<endpointId>          dlv#<deliveryId>            WebhookDelivery (ids sort by time)
 * hook#<endpointId>          pending#<deliveryId>        marker: acknowledged delivery not yet enqueued
 * hook#<endpointId>          seen#<sha256 of body>       a signed body already accepted (replay guard for schemes without a signed time)
 * ws#default                 user#<id>                   User
 * ws#default                 useremail#<sha256>          -> user id (unique email)
 * ws#default                 useroidc#<sha256>           -> user id (identity provider subject)
 * session#<sha256 of token>  session                     Session (expires)
 * usersessions#<userId>      sess#<sha256 of token>      index of a user's sessions
 * ws#default                 mprofile#<id>               ModelProfile
 * ws#default                 mpolicy#<id>                ModelPolicy; mpolicy-default -> the default policy's id
 * ws#default                 model-outage                providers whose failures leave messages unanswered, and when admins were last alerted
 * routing#<YYYY-MM-DD>       dec#<decisionId>            RoutingDecision (expires)
 * usage#<YYYY-MM>            seen#<DD>#<decisionId>      marker: this decision is in the totals below (expires with the decision)
 * usage#<YYYY-MM>            h#<DD>#<userId>#<botId>     one person's calls to one bot that day, per hour, task and model (expires after a week)
 * usage#<YYYY-MM>            d#<DD>#<userId>#<botId>     the same per task and model for the day
 * usage#<YYYY-MM>            m#<userId>#<botId>          the same for the month
 * usage#<YYYY-MM>            u#<userId>, b#<botId>       one person's or one bot's totals for the month, with each day's share
 * ws#default                 usage#state                 since when usage is counted, and how far it has been checked against the decisions
 * ws#default                 cxh#<userId>#<botId>        recent complexity history
 * conv#<conversationId>      ckpt#<checkpointId>         Checkpoint
 * inbox#<userId>             entry#<conversationId>      InboxEntry: one person's unread count and current activity row
 * inbox#<userId>             act#<group>#<at>#<convId>   activity row, newest last; group is chat (direct, group), botdm or run
 * inbox#_workspace           (same)                      ownerless direct and group chats from before accounts, readable by everyone
 * inbox#<userId>             membership                  generation record, bumped on each removal so stale deliveries fail
 * ws#default                 inbox-work#<convId>#<rev>   outbox: an inbox update written with the conversation change, deleted once delivered
 * ws#default                 inbox-counting#<convId>#<messageId>  receipt: this message's unread increment was claimed
 * ws#default                 inbox#backfill              one-time backfill of inboxes from the conversation records
 * ws#default                 inbox#run-sweep             progress of the run-conversation retention sweep
 * catalog                    item#<itemId>               MarketplaceItem
 * ws#default                 install#<itemId>            Install
 * ws#default                 custom-item#<itemId>        CustomItemRecord: a tool server a bot added to the catalog from a chat
 * library#<ownerId>          file#<fileId>               LibraryFile
 * library#<ownerId>          usage                       { bytes, files }: the owner's total, kept in step with the files (quota)
 * library#<ownerId>          pending#<fileId>            an upload in progress
 * library#sweep              due#<expiresAt>#<ownerId>#<fileId>   index of unpinned files by expiry, for the retention sweep
 * memory#user#<userId>       mem#<entryId>, meta         private user memory entries and per-scope usage totals
 * memory#bot#<botId>         mem#<entryId>, meta         shared bot memory entries and per-scope usage totals
 * memory#workspace           mem#<entryId>, meta         shared workspace memory entries and per-scope usage totals
 * conv#<conversationId>      memsnap#<botId>#<boundary>  pinned-memory snapshot of the current boundary (conversation start or checkpoint); replaced when pinned text is revoked
 * queue#<name>               job#<jobId>                 Job
 * queue#<name>               due#<availableAt>#<jobId>   index of jobs waiting to run
 * audit#<YYYY-MM-DD>         aud#<auditId>               AuditEvent (append-only security/admin audit trail, expires)
 *
 * Object store prefixes
 * computers/<computerId>/disk.img                  computer snapshot
 * webhooks/<endpointId>/<deliveryId>/body          raw webhook body (deleted once processed)
 * routines/<routineId>/<runId>/payload.json        large routine payload
 * skills/<itemId>/<version>/<path>                 installed skill files
 * library/<ownerId>/<fileId>                       Library file bytes
 * marketplace/<itemId>/<version>/item.json         snapshot of an installed item
 * chat/<conversationId>/parts/<id>                 message parts too large for a document
 * pictures/<userId>/<pictureId>                    a person's profile picture
 */
import { WORKSPACE_ID } from "./domain.ts";
import { ID_TIME_ALPHABET } from "./rules.ts";

export const keys = {
  workspace: `ws#${WORKSPACE_ID}`,
  provider: (id: string) => `provider#${id}`,
  bot: (id: string) => `bot#${id}`,
  conversation: (id: string) => `conv#${id}`,
  messages: (conversationId: string) => `conv#${conversationId}`,
  message: (id: string) => `msg#${id}`,
  /** Lookup of the direct conversation with a bot (workspace partition). */
  directIndex: (botId: string) => `chatidx#direct#${botId}`,
  /** Lookup of one person's direct conversation with a bot (workspace partition). */
  directIndexFor: (userId: string, botId: string) => `chatidx#direct#${userId}#${botId}`,
  /** Lookup of the conversation between two bots (workspace partition). */
  botDmIndex: (a: string, b: string) => `chatidx#botdm#${[a, b].sort().join("#")}`,
  /** Lookup of the bot-to-bot conversation that belongs to one source conversation (workspace partition). */
  botDmIndexFor: (sourceConversationId: string, a: string, b: string) => `chatidx#botdm#${sourceConversationId}#${[a, b].sort().join("#")}`,
  /** A bot's model spend for one day, `day` as YYYY-MM-DD (workspace partition). */
  spendKey: (botId: string, day: string) => `spend#${botId}#${day}`,
  /** A bot's live voice spend and duration for one UTC day (tracked separately from text chat spend). */
  voiceSpendKey: (botId: string, day: string) => `voice-spend#${botId}#${day}`,
  /** Prefix for scanning all bots' voice spend for a given UTC day (`YYYY-MM-DD`). */
  voiceSpendPrefix: "voice-spend#",
  /** The one-turn-at-a-time lock of a conversation, and its expiring holder record (conversation partition). */
  turnLock: "lock#turn",
  turnHolder: (id: string) => `holder#${id}`,
  /** A request to stop the turn that holds the lock; it names the holder, so a late one cannot stop the next turn. */
  turnStop: "stop#turn",
  /** Authoritative single-partition pending-action / approval state in a conversation partition. */
  approvalState: "approval#state",
  /** Per-user pending-action projection partition (`approvals#<userId>`). */
  userApprovals: (userId: string) => `approvals#${userId}`,
  /** One conversation's pending-action projection inside `approvals#<userId>`. */
  userApprovalConv: (conversationId: string) => `conv#${conversationId}`,
  /** Expiry safety-net projection partition (`approvals#due`). */
  approvalsDue: "approvals#due",
  /** Sort key in `approvals#due`, ordered by expiry timestamp. */
  approvalDue: (expiresAt: number, conversationId: string, generation: number) =>
    `due#${String(Math.max(0, Math.floor(expiresAt))).padStart(15, "0")}#${conversationId}#${String(Math.max(0, Math.floor(generation))).padStart(6, "0")}`,
  /** The run sweep's claim on the turn lock while it deletes a run conversation (conversation partition). */
  retentionClaim: "retention#claimed",
  /** Messages sent while a bot was answering, waiting for the turn to place them (conversation partition). */
  waitingPrefix: "waiting#",
  waiting: (messageId: string) => `waiting#${messageId}`,
  /** A message stored under a later id to keep the transcript in order -> that id, so a retry finds it (conversation partition). */
  orderedMessage: (requestedId: string) => `ordered-message#${requestedId}`,
  /** Cooldown after a failed compaction (conversation partition). */
  compactionRetry: "compaction#retry",
  /** Object store: message parts too large for a document. */
  messagePartsPrefix: (conversationId: string) => `chat/${conversationId}/parts/`,
  messageParts: (conversationId: string, id: string) => `chat/${conversationId}/parts/${id}`,
  picture: (userId: string, pictureId: string) => `pictures/${userId}/${pictureId}`,
  computer: (id: string) => `computer#${id}`,
  computerEvents: "computer-events",
  computerEvent: (id: string) => `evt#${id}`,
  /** One computer's events, so reading them does not scan everyone's. */
  computerEventsOf: (computerId: string) => `computer-events#${computerId}`,
  /** Browser screen sessions of one computer (partition). */
  computerScreens: (computerId: string) => `computer-screens#${computerId}`,
  /** One conversation's browser screen session record (sort key under `computerScreens`). */
  screenSession: (conversationId: string) => `conv#${conversationId}`,
  coordinatorPolicy: "policy#coordinator",
  /** Live events published by each server process, tailed by the others. */
  workspaceEvents: "workspace-events",
  workspaceEvent: (id: string) => `evt#${id}`,
  /** One record per live server process that shares events: its address for wake-ups and its protocol version. */
  workspacePeers: "workspace-peers",
  workspacePeer: (hostId: string) => `peer#${hostId}`,
  /** A process from before presence that another process saw writing events (written by the one that saw it). */
  workspaceLegacyPeer: (hostId: string) => `legacy#${hostId}`,
  routine: (id: string) => `routine#${id}`,
  routineRuns: (routineId: string) => `routine#${routineId}`,
  routineRun: (id: string) => `run#${id}`,
  /** Active non-terminal runs of a routine, kept in `routine#<routineId>` for overlap tracking. */
  routineActive: "active",
  routineDedupe: (dedupeKey: string) => `dedupe#${dedupeKey}`,
  hook: (id: string) => `hook#${id}`,
  hookPartition: (endpointId: string) => `hook#${endpointId}`,
  /** Parked `awaiting_approval` deliveries counter in `hook#<endpointId>`, separate from active `backlog`. */
  hookParked: "parked",
  idempotency: (keyHash: string) => `idem#${keyHash}`,
  delivery: (id: string) => `dlv#${id}`,
  /** A delivery that was acknowledged but whose job may not be enqueued yet (endpoint partition). */
  deliveryPending: (deliveryId: string) => `pending#${deliveryId}`,
  /** Per-user outbound notification channels partition (`notify#<userId>`). */
  notifications: (userId: string) => `notify#${userId}`,
  notificationChannel: (id: string) => `channel#${id}`,
  /** Encrypted VAPID key pair in workspace partition (`ws#default`). */
  vapidConfig: "notify#vapid",
  // Accounts (see management.ts). Emails and identity-provider subjects are hashed: they contain characters keys may not.
  user: (id: string) => `user#${id}`,
  userByEmail: (emailSha256: string) => `useremail#${emailSha256}`,
  userByOidc: (issuerAndSubjectSha256: string) => `useroidc#${issuerAndSubjectSha256}`,
  /** One partition per session, read by key on every request. */
  sessionPartition: (tokenSha256: string) => `session#${tokenSha256}`,
  session: "session",
  /** A user's sessions, for sign-out everywhere (partition `usersessions#<userId>`). */
  userSessions: (userId: string) => `usersessions#${userId}`,
  userSession: (tokenSha256: string) => `sess#${tokenSha256}`,
  authSetup: "auth#setup",
  authThrottle: "auth-throttle",
  oidcState: (state: string) => `oidc-state#${state}`,
  // Models and routing
  modelProfile: (id: string) => `mprofile#${id}`,
  modelPolicy: (id: string) => `mpolicy#${id}`,
  defaultModelPolicy: "mpolicy-default",
  modelOutage: "model-outage",
  /** Routing decisions, one partition per UTC day (`day` as YYYY-MM-DD) so no partition grows without bound. */
  routingDay: (day: string) => `routing#${day}`,
  routingDecision: (id: string) => `dec#${id}`,
  /**
   * Usage totals, one partition per UTC month (`month` as YYYY-MM, `day` as DD). A call is added to every
   * record below in one transaction together with its `usageCounted` marker, so it is counted once.
   * `userId` is absent for calls that belong to nobody.
   */
  usageMonth: (month: string) => `usage#${month}`,
  usageCounted: (day: string, decisionId: string) => `seen#${day}#${decisionId}`,
  usageHours: (day: string, userId: string | undefined, botId: string) => `h#${day}#${userId ?? "-"}#${botId}`,
  usageDay: (day: string, userId: string | undefined, botId: string) => `d#${day}#${userId ?? "-"}#${botId}`,
  usagePair: (userId: string | undefined, botId: string) => `m#${userId ?? "-"}#${botId}`,
  usageUser: (userId: string) => `u#${userId}`,
  usageBot: (botId: string) => `b#${botId}`,
  /** Workspace partition: since when usage is counted, and the lease of the pass that checks it against the decisions. */
  usageState: "usage#state",
  usageCheckLease: "usage#check",
  /** Recent complexity history of one person with one bot (workspace partition). */
  complexityHistory: (userId: string, botId: string) => `cxh#${userId}#${botId}`,
  /**
   * One person's inbox (see InboxEntry). Readers of a conversation each get an entry: the owner and members of a direct or
   * group chat, the owner of the source chat of a bot-to-bot chat, and the owner of a run. Ownerless direct and group chats
   * go in `inbox(INBOX_WORKSPACE)`, which everyone reads. Conversations nobody may read get no entry.
   */
  inbox: (userId: string) => `inbox#${userId}`,
  inboxEntry: (conversationId: string) => `entry#${conversationId}`,
  /** `at` is the conversation's last activity (lastMessageAt, else createdAt). Query `inboxActivityPrefix(group)` reversed for newest first. */
  inboxActivity: (group: InboxGroup, at: number, conversationId: string) => `act#${group}#${String(at).padStart(15, "0")}#${conversationId}`,
  inboxActivityPrefix: (group: InboxGroup) => `act#${group}#`,
  /** Bumped on every removal from this inbox; deliveries check it, so one from before a removal cannot recreate the entry. */
  inboxMembership: "membership",
  /** Outbox of inbox updates (workspace partition), written in the conversation change's transaction. */
  inboxWorkPrefix: (conversationId: string) => `inbox-work#${conversationId}#`,
  inboxWork: (conversationId: string, revision: number) => `inbox-work#${conversationId}#${String(revision).padStart(16, "0")}`,
  /** A stored message whose unread increment is not yet claimed (conversation partition); holds the readers at the time. */
  inboxPendingPrefix: "inbox-pending#",
  inboxPending: (messageId: string) => `inbox-pending#${messageId}`,
  /** Receipt that a message's unread increment was claimed (workspace partition). */
  inboxCounting: (conversationId: string, messageId: string) => `inbox-counting#${conversationId}#${messageId}`,
  inboxBackfill: "inbox#backfill",
  inboxRunSweep: "inbox#run-sweep",
  /** Compaction checkpoints live in the conversation's partition. */
  checkpoint: (id: string) => `ckpt#${id}`,
  /** Active live voice session in a conversation's partition (expires automatically). */
  voiceSession: (sessionId: string) => `voice#${sessionId}`,
  /** Idempotency marker for a voice transcript turn in a conversation's partition. */
  voiceTranscript: (sessionId: string, turnId: string) => `voiceturn#${sessionId}#${turnId}`,
  /** Idempotency & replay guard for a voice tool call in a conversation's partition. */
  voiceToolCall: (sessionId: string, callId: string) => `voicetool#${sessionId}#${callId}`,
  catalog: "catalog",
  catalogItem: (id: string) => `item#${id}`,
  install: (itemId: string) => `install#${itemId}`,
  /** A person's Library (partition). */
  library: (ownerId: string) => `library#${ownerId}`,
  libraryFile: (fileId: string) => `file#${fileId}`,
  libraryUsage: "usage",
  /** An upload in progress (removed on commit; the sweep reaps abandoned ones). */
  libraryPending: (fileId: string) => `pending#${fileId}`,
  librarySweep: "library#sweep",
  libraryDue: (expiresAt: number, ownerId: string, fileId: string) => `due#${String(expiresAt).padStart(15, "0")}#${ownerId}#${fileId}`,
  libraryObject: (ownerId: string, fileId: string) => `library/${ownerId}/${fileId}`,
  /** Private structured memory for one user (partition). */
  userMemory: (userId: string) => `memory#user#${userId}`,
  /** Shared structured memory for one bot (partition). */
  botMemory: (botId: string) => `memory#bot#${botId}`,
  /** Shared workspace-wide structured memory (partition). */
  workspaceMemory: "memory#workspace",
  /** One structured memory entry inside a memory partition. */
  memoryEntry: (entryId: string) => `mem#${entryId}`,
  /** Per-scope entry count, byte total and revocation version (`MemoryMeta`), updated atomically with every memory write. */
  memoryMeta: "meta",
  /** Prompt-cache-safe memory snapshot captured once per conversation boundary (`initial` or checkpoint id) in `conv#<conversationId>`. */
  memorySnapshot: (botId: string, boundary: string) => `memsnap#${botId}#${boundary}`,
  /** A Marketplace item added from a chat (workspace partition). */
  customItem: (itemId: string) => `custom-item#${itemId}`,
  queue: (name: string) => `queue#${name}`,
  job: (id: string) => `job#${id}`,
  jobDue: (availableAt: number, id: string) => `due#${String(availableAt).padStart(15, "0")}#${id}`,
} as const;

/** Pseudo user id of the shared inbox for ownerless direct and group chats. */
export const INBOX_WORKSPACE = "_workspace";

/** Which inbox listing a conversation appears in: `chat` (direct and group), `botdm` or `run`. */
export type InboxGroup = "chat" | "botdm" | "run";
export function inboxGroup(kind: "direct" | "group" | "bot-dm" | "run"): InboxGroup {
  return kind === "bot-dm" ? "botdm" : kind === "run" ? "run" : "chat";
}

/** The computer id for a bot. One computer per bot. */
export function computerIdForBot(botId: string): string {
  return `cmp_${botId}`;
}

const CROCKFORD = ID_TIME_ALPHABET;
let lastTime = 0;
let lastRandom: number[] = [];

/** Encodes epoch milliseconds the way `newId` does, so `<prefix>_<timePart(t)>` sorts before every id made at or after `t`. */
export function idTimePart(time: number): string {
  let timePart = "";
  let rest = Math.max(0, Math.floor(time));
  for (let i = 0; i < 10; i++) {
    timePart = CROCKFORD[rest % 32]! + timePart;
    rest = Math.floor(rest / 32);
  }
  return timePart;
}

export { idTime } from "./rules.ts";

/**
 * A time-sortable id: `<prefix>_<10 chars of time><16 chars of randomness>`,
 * lowercase. Ids made in the same millisecond by one process still sort in the
 * order they were made. Safe to use inside storage keys.
 */
export function newId(prefix: string, now: number = Date.now()): string {
  let time = Math.max(now, lastTime);
  if (time === lastTime) {
    let i = lastRandom.length - 1;
    while (i >= 0 && lastRandom[i] === 31) lastRandom[i--] = 0;
    if (i >= 0) lastRandom[i]!++;
    else time = ++lastTime;
  }
  if (time !== lastTime || lastRandom.length === 0) {
    lastTime = time;
    const bytes = new Uint8Array(16);
    globalThis.crypto.getRandomValues(bytes);
    lastRandom = [...bytes].map((byte) => byte & 31);
  }
  return `${prefix}_${idTimePart(time)}${lastRandom.map((value) => CROCKFORD[value]).join("")}`;
}
