/**
 * The chat runtime: conversations, the streaming chat endpoint, tool approvals,
 * group-chat follow-ups and the BotRunner service. Wire contract: PROTOCOL.md.
 */
import { createHash } from "node:crypto";
import { createUIMessageStreamResponse } from "ai";
import { stream as honoStream } from "hono/streaming";
import { z } from "zod";
import {
  ApprovalCancelInput,
  ApprovalInput,
  BrowserControlInput,
  BrowserInputRequest,
  ChatRequest,
  ConversationInput,
  ConversationPatch,
  computerIdForBot,
  keys,
  newId,
  type BackgroundRunContext,
  type Bot,
  type ScreenFrame,
  type BrowserProfileScope,
  type Conversation,
  type Message,
  type PersonSummary,
  type TransactOp,
  type User,
  type Viewer,
  ConditionFailedError,
  CoordinatorError,
  KEY_PATTERN,
  MAX_CONVERSATION_BOTS,
  mayManage,
  mayMessage,
} from "@botyard/core";
import { HttpError, need, notFound, type AppContext, type ServerModule } from "../../context.ts";
import { isParticipant, sessionIdOf, viewerOf } from "../../lib/auth.ts";
import { encodeScreenFrame } from "../coordinator/screen-hub.ts";
import { formatUntrustedBrowserText, sanitizeDisplayName, sanitizeHandbackUrl, scrubBrowserTitle } from "./browser-tools.ts";
import { emailKey } from "../auth/users.ts";
import { readJson } from "../../lib/http.ts";
import { inboxIdle, listInbox, markRead, watchMigrationList } from "./inbox.ts";
import { startChatMaintenance } from "./maintenance.ts";
import { adminRoutes } from "./admin.ts";
import { serveSharedFile } from "./computer-file.ts";
import { ChatEngine, EXPIRED_DENIAL, type ChatOptions, type Turn, type TurnOutcome } from "./engine.ts";
import { startReviewer } from "./review.ts";
import { inSetup, setupNotice } from "./setup.ts";
import { chooseResponders, mentionedBots } from "./group.ts";
import { checkHandoffs, HANDOFF_RESULT_PART, handoffPart } from "./handoff.ts";
import { notAllowedToMessage, registerMcpClientCache } from "./tools.ts";
import { McpClientCache } from "../marketplace/toolservers.ts";
import { isMemberViewer, memberConversation, memberMessage } from "./member.ts";
import { readableInlineFile } from "./prompt.ts";
import { LIBRARY_BINDING } from "./library-tools.ts";
import { evaluateToolApproval, verifyApprovalHash, verifyApprovalPin } from "./approval-policy.ts";
import {
  CANCEL_DENIAL,
  createApprovalsManager,
  EXPIRY_DENIAL,
  extractPendingCalls,
  extractToolName,
  flushApprovalOutboxes,
  getApprovalState,
  settlePendingUnderLock,
  syncApprovalProjections,
  type StoredApprovalState,
} from "./approvals.ts";
import { creatorRefusal } from "../webhooks/owners.ts";
import {
  acceptWaiting,
  changeConversation,
  claimSent,
  clientIdOf,
  findSent,
  getWaiting,
  createConversation,
  deleteConversation,
  findDirect,
  findOrCreateDirect,
  getBot,
  getConversation,
  getMessage,
  handbackImagePart,
  listBots,
  listWaiting,
  mayRead,
  ownerOf,
  readableConversation,
  messageText,
  pageMessages,
  putMessage,
  recentMessages,
  recordMessage,
  requestStop,
  requireConversation,
  runningTurn,
  sanitizeClientMessage,
  storeWaiting,
  TurnInProgressError,
  turnState,
  waitingAsMessage,
  type SentRecord,
  type TurnLock,
  type WaitingMessage,
} from "./store.ts";

export type { ChatOptions } from "./engine.ts";
/** For the event stream (settings module): the same read rule as every conversation route. */
import { conversationVisibleTo } from "./store.ts";
import { conversationReader } from "./access.ts";
export { conversationVisibleTo };

const MAX_USER_MESSAGE_CHARS = 200_000;
const MAX_MEMBERS = 50;

/**
 * Validates people for a group chat: each must exist; the owner is a participant anyway and is left out.
 * `present` are already in the chat and may be kept even if their account was deleted since, so a
 * replacement can send back the list it read, and an addition can name someone already there.
 */
async function checkMembers(ctx: AppContext, ids: string[], ownerId: string, present: readonly string[] = []): Promise<string[]> {
  const unique = [...new Set(ids)].filter((id) => id !== ownerId);
  const found = await Promise.all(unique.map((id) => present.includes(id) || (KEY_PATTERN.test(keys.user(id)) && ctx.docs.get(keys.workspace, keys.user(id)))));
  const missing = unique.filter((_, i) => !found[i]);
  if (missing.length) throw new HttpError(400, "invalid_request", `Unknown person: ${missing.join(", ")}`);
  if (unique.length > MAX_MEMBERS) throw new HttpError(400, "invalid_request", `A group chat can include at most ${MAX_MEMBERS} other people.`);
  return unique;
}

/**
 * Resolves addresses to user ids. Unknown and disabled accounts get the same
 * answer, so the response tells a caller no more than whether they could add
 * that person: a working colleague's address resolves, nothing else does.
 */
const emailLookups = new Map<string, { count: number; resetAt: number }>();
const EMAIL_LOOKUPS_PER_HOUR = 40;

/** Adding people by address answers "is this a colleague?", so each person gets a modest hourly allowance of lookups. */
function allowEmailLookups(ctx: AppContext, userId: string, count: number): void {
  const now = ctx.now();
  let entry = emailLookups.get(userId);
  if (!entry || entry.resetAt <= now) emailLookups.set(userId, (entry = { count: 0, resetAt: now + 3_600_000 }));
  if (entry.count + count > EMAIL_LOOKUPS_PER_HOUR) {
    throw new HttpError(429, "too_many_lookups", "You have added people by email too many times in the last hour. Try again later.");
  }
  entry.count += count;
  if (emailLookups.size > 5000) for (const [key, value] of emailLookups) if (value.resetAt <= now) emailLookups.delete(key);
}

async function idsForEmails(ctx: AppContext, emails: string[], viewer: Viewer): Promise<string[]> {
  const unique = [...new Set(emails.map((email) => email.trim().toLowerCase()))];
  if (viewer.role !== "admin") allowEmailLookups(ctx, viewer.userId, unique.length);
  const ids = await Promise.all(unique.map(async (email) => {
    const index = await ctx.docs.get<{ userId: string }>(keys.workspace, emailKey(email));
    if (!index) return null;
    const user = await ctx.docs.get<User>(keys.workspace, keys.user(index.data.userId));
    return user && !user.data.disabled ? user.data.id : null;
  }));
  const missing = unique.filter((_, i) => !ids[i]);
  if (missing.length === 1) throw new HttpError(400, "unknown_email", `No one in this workspace has the address ${missing[0]}.`);
  if (missing.length) throw new HttpError(400, "unknown_email", `No one in this workspace has these addresses: ${missing.join(", ")}.`);
  return ids as string[];
}

/** `memberIds` and `memberEmails` together, or undefined when the request names neither. */
async function requestedMembers(ctx: AppContext, viewer: Viewer, input: { memberIds?: string[] | undefined; memberEmails?: string[] | undefined }): Promise<string[] | undefined> {
  if (input.memberIds === undefined && input.memberEmails === undefined) return undefined;
  return [...(input.memberIds ?? []), ...(input.memberEmails?.length ? await idsForEmails(ctx, input.memberEmails, viewer) : [])];
}

/** The most files one message can carry. Their total size is capped with the message (MAX_USER_MESSAGE_CHARS). */
export const MAX_ATTACHMENTS = 10;

/**
 * Attachments travel inside the message as `data:` URLs (that is all the web client sends).
 * A link would make the server, or every reader's client, fetch something the sender chose.
 */
function checkAttachments(parts: Record<string, unknown>[]): void {
  const files = parts.filter((part) => part.type === "file");
  if (files.length > MAX_ATTACHMENTS) throw new HttpError(400, "invalid_attachment", `A message can carry at most ${MAX_ATTACHMENTS} files.`);
  for (const part of files) {
    if (typeof part.url !== "string" || !part.url.startsWith("data:")) {
      throw new HttpError(400, "invalid_attachment", "Attach the file itself. Links can't be sent as attachments.");
    }
    if (!readableInlineFile(part)) {
      throw new HttpError(400, "invalid_attachment", `${typeof part.filename === "string" && part.filename ? part.filename : "An attachment"} could not be read. Attach it again.`);
    }
  }
}

/** A conversation as this viewer may see it (members get no routing state). */
const shapeConversation = (viewer: Viewer, conversation: Conversation) => (isMemberViewer(viewer) ? memberConversation(conversation) : conversation);
export const WAITING_NOTICE = "The bots are waiting for you before they continue.";

/**
 * `POST /api/chat` with what to do when a bot is already answering (PROTOCOL.md §15).
 * Lives here until `ChatRequest` in core has the field (contract request).
 */
const ChatBody = ChatRequest.extend({
  whenBusy: z.enum(["steer", "queue", "refuse"]).optional(),
  /** Never answer with a stream: a turn this message starts runs on the server. */
  detached: z.boolean().optional(),
});

/**
 * A waiting message as clients see it: a user message under its waiting id, marked as not stored yet.
 * `ownTurn`: the running turn will not take it (see `heldForOwnTurn`); it is answered in a turn of its own.
 */
function waitingView(conversationId: string, waiting: WaitingMessage, ownTurn = false): Message {
  const message = waitingAsMessage(conversationId, waiting);
  const data = { mode: waiting.mode, addressed: waiting.addressed, ...(ownTurn ? { ownTurn: true } : {}) };
  return { ...message, parts: [...message.parts, { type: "data-botyard-waiting", data }] };
}

/**
 * Ids of the waiting messages the running turn will not take, as engine.ts decides: those for the
 * answering bot that chose differently about its computer, and every later one for that bot, which
 * waits behind them to keep the order. They are answered in a turn of their own once it ends.
 */
function heldForOwnTurn(conversation: Pick<Conversation, "kind">, waiting: WaitingMessage[], running: { botId?: string; computer?: boolean } | null): Set<string> {
  const apart = new Set<string>();
  if (!running?.botId || running.computer === undefined) return apart;
  let blocked = false;
  for (const message of waiting) {
    if (conversation.kind !== "direct" && !(message.addressed.length === 1 && message.addressed[0] === running.botId)) continue;
    blocked ||= message.useComputer !== running.computer;
    if (blocked) apart.add(message.id);
  }
  return apart;
}

/** Waiting messages as clients see them, each marked with what the running turn will do with it. */
async function waitingViews(ctx: AppContext, conversation: Pick<Conversation, "id" | "kind">, waiting: WaitingMessage[]): Promise<Message[]> {
  if (!waiting.length) return [];
  const apart = heldForOwnTurn(conversation, waiting, await runningTurn(ctx, conversation.id));
  return waiting.map((message) => waitingView(conversation.id, message, apart.has(message.id)));
}

/** What a client sent, as compared when the same client id comes again: the parts, and the choices that shape the answer. */
function fingerprintOf(parts: Message["parts"], body: { mentions?: string[] | undefined; useComputer?: boolean | undefined; whenBusy?: string | undefined }): string {
  const choices = { mentions: [...new Set(body.mentions ?? [])], useComputer: body.useComputer ?? true, whenBusy: body.whenBusy ?? "steer" };
  return createHash("sha256").update(JSON.stringify({ parts, ...choices })).digest("hex");
}

const reusedClientId = () =>
  new HttpError(409, "client_id_reused", "This message was already sent with different content or options, so it was not sent again. Send it as a new message.");

/** A bot's reply that ended with an error (the engine marks it with a `data-botyard-status` part). */
const failedWithError = (message: Message) =>
  message.parts.some((part) => part.type === "data-botyard-status" && (part.data as { reason?: unknown } | undefined)?.reason === "error");

/**
 * Whether a message that was already stored should be answered again when its sender
 * retries it: nothing came after it but answers that failed with an error (or nothing at
 * all, when the turn could not start). An answer that finished, a stop, or a newer
 * message from anyone means the retry only repeats a send whose response was lost.
 */
async function retriesAnswer(ctx: AppContext, conversationId: string, clientId: string, userId: string): Promise<boolean> {
  const recent = await recentMessages(ctx, conversationId, 50);
  const at = recent.findLastIndex((message) => message.role === "user" && message.userId === userId && clientIdOf(message) === clientId);
  if (at < 0) return false;
  // The note a bot picked with @ left (its reply, passed on before the answer) is part of that answer, not news.
  return recent.slice(at + 1).every((message) =>
    (message.role === "system" && message.parts.some((part) => part.type === HANDOFF_RESULT_PART))
    || (message.role !== "user" && failedWithError(message)));
}

/** How many times kickoff may start a new bot again after its first reply failed. Past that, the person writes to it. */
const MAX_KICKOFF_TRIES = 20;

/** A setup chat nobody has written in and the bot has not answered: at most its notice and replies that failed. */
const notStartedYet = (messages: Message[]) =>
  messages.length < MAX_KICKOFF_TRIES && messages.every((message) => message.role === "system" || (message.role === "assistant" && failedWithError(message)));

/** How many of the oldest waiting messages made the same choice about the computer. */
function sameComputer(waiting: WaitingMessage[]): number {
  const end = waiting.findIndex((message) => message.useComputer !== waiting[0]?.useComputer);
  return end < 0 ? waiting.length : end;
}

/**
 * The screen hub hands the same frame object to every viewer of a screen (`screen-hub.ts`), so each
 * frame is encoded once and the same bytes go to all of them. Nothing writes to the bytes after.
 */
const encodedFrames = new WeakMap<ScreenFrame, Uint8Array>();
export function encodedFrame(frame: ScreenFrame): Uint8Array {
  let bytes = encodedFrames.get(frame);
  if (!bytes) encodedFrames.set(frame, bytes = encodeScreenFrame(frame));
  return bytes;
}

/** The latest messages with a tool call waiting for approval. */
const awaitingApproval = async (ctx: AppContext, conversationId: string) =>
  (await recentMessages(ctx, conversationId, 5)).filter((message) => message.parts.some((part) => part.state === "approval-requested"));

const approvalPending = async (ctx: AppContext, conversationId: string) => (await awaitingApproval(ctx, conversationId)).length > 0;

/** The bots a conversation holds. Conversations stored before the cap may name more; the rest are ignored. */
const botIdsOf = (conversation: Conversation) => conversation.botIds.slice(0, MAX_CONVERSATION_BOTS);

/** Deleted, or archived with its time up: a DELETE sets that first, and the purge is on its way. */
const deletedBot = (ctx: AppContext, bot: Bot | null) => !bot || (bot.archived !== undefined && bot.archived.purgeAt <= ctx.now());

/** A group chat stays read-only once one of its bots is deleted, even for the bots still in it. */
const groupClosed = (ctx: AppContext, conversation: Conversation, bots: (Bot | null)[]) =>
  conversation.kind === "group" && bots.some((bot) => deletedBot(ctx, bot));

const readOnlyGroup = () => new HttpError(409, "read_only", "A bot in this group chat was deleted, so the chat is read-only now.");

async function requireOpenGroup(ctx: AppContext, conversation: Conversation): Promise<void> {
  if (conversation.kind !== "group") return;
  if (groupClosed(ctx, conversation, await Promise.all(botIdsOf(conversation).map((id) => getBot(ctx, id))))) throw readOnlyGroup();
}

/** The conversation's bots that can answer: archived and deleted ones are left out, and nobody answers in a closed group. */
async function membersOf(ctx: AppContext, conversation: Conversation): Promise<Bot[]> {
  const bots = await Promise.all(botIdsOf(conversation).map((id) => getBot(ctx, id)));
  if (groupClosed(ctx, conversation, bots)) return [];
  return bots.filter((bot): bot is Bot => Boolean(bot) && !bot!.archived);
}

/** Why nobody can answer in a conversation whose bots are all archived or deleted, or a group one of whose bots was deleted. */
async function noOneAnswers(ctx: AppContext, conversation: Conversation): Promise<HttpError> {
  const all = await Promise.all(botIdsOf(conversation).map((id) => getBot(ctx, id)));
  if (groupClosed(ctx, conversation, all)) return readOnlyGroup();
  const bots = all.filter((bot): bot is Bot => Boolean(bot));
  if (!bots.length) return notFound("Bot");
  return conversation.kind === "direct"
    ? botArchived(bots[0]!)
    : new HttpError(409, "bot_archived", "Every bot in this group chat is archived, so none of them can answer.");
}

const botArchived = (bot: Bot) => new HttpError(409, "bot_archived", `${bot.name} is archived and can't answer. Restore it to chat with it again.`);

/** Bots that must exist and be active; `kept` may stay even if archived (they were already in the conversation). */
async function requireBots(ctx: AppContext, ids: string[], kept: string[] = []): Promise<Bot[]> {
  const bots = await Promise.all(ids.map((id) => getBot(ctx, id)));
  const missing = ids.filter((_, i) => !bots[i]);
  if (missing.length) {
    const named = missing.slice(0, 3).join(", ");
    throw new HttpError(400, "invalid_request", missing.length > 3 ? `Unknown bots: ${named} and ${missing.length - 3} more.` : `Unknown bot: ${named}`);
  }
  const archived = (bots as Bot[]).find((bot) => bot.archived && !kept.includes(bot.id));
  if (archived) throw new HttpError(409, "bot_archived", `${archived.name} is archived. Restore it before adding it to a chat.`);
  return bots as Bot[];
}

/** Pending approvals the user walked past (`awaitingApproval`) are denied so the history stays consistent. */
async function expirePendingApprovals(ctx: AppContext, pending: Message[], lock: TurnLock): Promise<void> {
  if (pending.length === 0) return;
  // Only interactive conversations take user messages, so this state never has a background run.
  const existing = await getApprovalState(ctx, lock.conversationId);
  let clearedState: StoredApprovalState | undefined;
  for (const [i, message] of pending.entries()) {
    const parts = message.parts.map((part) =>
      part.state === "approval-requested"
        ? { ...part, state: "output-denied", approval: { ...(part.approval as object), approved: false, reason: EXPIRED_DENIAL } }
        : part,
    );
    const ops: TransactOp[] = [];
    if (i === pending.length - 1 && existing && existing.data.status === "pending") {
      clearedState = { ...existing.data, status: "expired", calls: [], updatedAt: ctx.now() };
      delete clearedState.notifyOutbox;
      ops.push({ type: "put", sk: keys.approvalState, data: clearedState, condition: { version: existing.version } });
    }
    await recordMessage(ctx, { ...message, parts }, { touch: false, lock, updated: true, ...(ops.length ? { with: ops } : {}) });
  }
  if (clearedState) await syncApprovalProjections(ctx, clearedState, { publishEvent: true, enqueueExpiry: false });
}

export interface ChatModule extends ServerModule {
  /** The engine of the last `setup` (tests use it to wait for background turns). */
  engine?: ChatEngine;
  /** Resolves when background turns and their inbox deliveries have finished. */
  idle(): Promise<void>;
}

export function createChatModule(options: ChatOptions = {}): ChatModule {
  const chat: ChatModule = {
    name: "chat",
    async idle() {
      const engine = chat.engine;
      if (engine) {
        await engine.idle();
        await inboxIdle(engine.ctx);
      }
    },
    setup(app, ctx) {
      const engine = new ChatEngine(ctx, options);
      chat.engine = engine;
      // Remote MCP clients outlive a turn; an install change drops that server's clients.
      const mcpClients = new McpClientCache({
        now: ctx.now,
        events: ctx.events,
        onCloseError: (error) => ctx.log("chat", "MCP client close failed", { error: String(error) }),
      });
      registerMcpClientCache(ctx, mcpClients);
      ctx.services.runner = engine.runner();
      ctx.services.conversationAccess = { visibleTo: (viewer, conversationId) => conversationVisibleTo(ctx, viewer, conversationId), readerFor: (conversationId) => conversationReader(ctx, conversationId) };
      ctx.services.text = engine.text;
      const approvals = createApprovalsManager(ctx);
      ctx.services.approvals = approvals.service;
      ctx.onShutdown(watchMigrationList(ctx));
      const maintenance = startChatMaintenance(ctx);
      const reviewer = startReviewer(ctx, engine);
      const stopTurns = () => {
        if (!engine.shutdown.signal.aborted) engine.shutdown.abort(new DOMException("The server is shutting down.", "AbortError"));
      };
      // Registered before the "signal" step: a server that runs hooks in reverse order without phases still stops turns first.
      ctx.onShutdown(async () => {
        stopTurns();
        await approvals.stop();
        await maintenance.stop();
        await reviewer.stop();
        await engine.idle();
        await inboxIdle(ctx);
        // Only once no turn holds a lease any more.
        await mcpClients.close();
      }, "drain");
      // Running turns stop before queue workers drain and computers shut down, so none waits on a computer that is going away.
      ctx.onShutdown(stopTurns, "signal");

      /** Runs bot turns after the streamed one in a group chat, while the caller still holds the lock. */
      /**
       * `from`: for bots queued because another bot mentioned them, that bot. Whether it may
       * message them is checked when their turn comes, with the bots as they are then.
       */
      async function followUps(conversationId: string, queue: string[], used: number, useComputer: boolean, lock: TurnLock, first: { bot: Bot; outcome: TurnOutcome }, viewer: Viewer | undefined, from: Record<string, string> = {}): Promise<void> {
        const enqueueMentions = (author: Bot, outcome: TurnOutcome, members: Bot[]) => {
          for (const bot of mentionedBots(outcome.text, members)) {
            if (bot.id === author.id || queue.includes(bot.id)) continue;
            queue.push(bot.id);
            from[bot.id] = author.id;
          }
        };
        if (first.outcome.incomplete || first.outcome.pendingApproval) return;
        enqueueMentions(first.bot, first.outcome, await membersOf(ctx, await requireConversation(ctx, conversationId)));
        while (queue.length) {
          // Someone asked for the bots to stop (or the lock was lost) between two answers.
          if (lock.signal.aborted) return;
          const conversation = await requireConversation(ctx, conversationId);
          const id = queue.shift()!;
          const authorId = from[id];
          delete from[id];
          // A bot of the group was deleted meanwhile: the chat is read-only, so nobody else answers either.
          if ((await membersOf(ctx, conversation)).length === 0) return;
          const bot = botIdsOf(conversation).includes(id) ? await getBot(ctx, id) : null;
          // Archived after it was queued: the bots after it still answer.
          if (!bot || bot.archived) continue;
          // A bot that mentions another hands it the conversation: only where it may message that bot.
          const author = authorId ? await getBot(ctx, authorId) : null;
          if (authorId && (!author || !mayMessage(author, bot))) {
            if (author) {
              await recordMessage(ctx, {
                id: newId("msg", ctx.now()), conversationId, author: { type: "system" }, role: "system",
                parts: [{ type: "text", text: `${bot.name} did not take over from ${author.name}. ${notAllowedToMessage(author, bot)}` }], meta: {}, createdAt: ctx.now(),
              }, { lock });
            }
            continue;
          }
          if (used >= conversation.maxBotTurns) {
            await recordMessage(ctx, {
              id: newId("msg", ctx.now()), conversationId, author: { type: "system" }, role: "system",
              parts: [{ type: "text", text: WAITING_NOTICE }], meta: {}, createdAt: ctx.now(),
            }, { lock });
            return;
          }
          used++;
          await engine.checkBudget(bot, viewer);
          const turn = await engine.startTurn({ conversation, bot, mode: "interactive", attached: false, useComputer, lock, group: { queue, used, from }, chain: [bot.id], ...(viewer ? { viewer } : {}) });
          const outcome = await turn.done;
          if (outcome.incomplete || outcome.pendingApproval) return;
          enqueueMentions(bot, outcome, await membersOf(ctx, conversation));
        }
      }

      /** Says in the conversation that a turn nobody streams could not start, since no response carries the error. */
      async function couldNotStart(conversationId: string, bot: Bot, error: unknown, lock: TurnLock): Promise<void> {
        ctx.log("chat", "could not start answering a stored message", { conversationId, error: error instanceof Error ? error.message : String(error) });
        const notice = error instanceof HttpError && error.status === 429 ? error.message : `${bot.name} could not start answering. Send another message to try again.`;
        await recordMessage(ctx, {
          id: newId("msg", ctx.now()), conversationId, author: { type: "system" }, role: "system",
          parts: [{ type: "text", text: notice }], meta: {}, createdAt: ctx.now(),
        }, { lock });
      }

      /**
       * Runs the bots on messages that waited and have just been stored, as if they had just been sent.
       */
      async function answerWaiting(conversation: Conversation, waiting: WaitingMessage[], lock: TurnLock): Promise<void> {
        const members = await membersOf(ctx, conversation);
        if (members.length === 0) return;
        const newest = waiting.at(-1)!;
        const viewer = newest.viewer;
        const text = waiting.map((message) => messageText(message)).join("\n\n");
        const group = conversation.kind === "group";
        const responders = group
          ? await chooseResponders(engine, members, text, waiting.flatMap((message) => message.addressed), { conversationId: conversation.id, userId: viewer.userId })
          : [members[0]!];
        const first = responders[0]!;
        const queue = responders.slice(1).map((bot) => bot.id);
        let outcome: TurnOutcome;
        try {
          // Everyone in the conversation reads the notice, so it is the sentence without the amount.
          await engine.checkBudget(first);
          const turn = await engine.startTurn({
            conversation, bot: first, mode: "interactive", attached: false, useComputer: newest.useComputer, lock,
            ...(group ? { group: { queue, used: 1 } } : {}), chain: [first.id], viewer, waitingTaken: true,
          });
          outcome = await turn.done;
        } catch (error) {
          await couldNotStart(conversation.id, first, error, lock);
          return;
        }
        if (group && !outcome.aborted) await followUps(conversation.id, queue, 1, newest.useComputer, lock, { bot: first, outcome }, viewer);
      }

      /**
       * Ends a round of turns. Messages that were sent meanwhile and did not join a turn start
       * the next round by themselves; when none are left the conversation is released.
       * `stopped`: the person stopped the bot, so what waited is stored but not answered.
       * While a tool call waits for approval the messages keep waiting: they join the turn
       * when it continues.
       */
      async function settle(conversationId: string, held: TurnLock, stopped: boolean): Promise<void> {
        let lock = held;
        for (;;) {
          let progressed = false;
          let failed = false;
          const stoppedBefore = lock.signal.aborted;
          try {
            const waiting = await listWaiting(ctx, conversationId);
            const conversation = waiting.length ? await getConversation(ctx, conversationId) : null;
            if (conversation && !(await approvalPending(ctx, conversationId))) {
              // One turn answers messages that agree on using the computer; the rest start the next round.
              const round = stopped ? waiting : waiting.slice(0, sameComputer(waiting));
              for (const message of round) {
                const stored = await storeWaiting(ctx, lock, message);
                if (stopped && conversation.kind === "direct") await engine.settleStoppedHandoffs(conversation, stored, lock);
              }
              progressed = true;
              const answerable = round.filter((message) => !message.noReply);
              if (!stopped && answerable.length) await answerWaiting(conversation, answerable, lock);
            }
          } catch (error) {
            failed = true;
            ctx.log("chat", "could not answer waiting messages", { conversationId, error: error instanceof Error ? (error.stack ?? error.message) : String(error) });
          }
          // Only what was waiting when the bot was stopped goes unanswered: after this round, that is
          // what waits now if a stop request (POST .../stop) arrived while this round's bots answered.
          stopped = !stoppedBefore && lock.signal.aborted;
          // A lock that was asked to stop starts no more turns (its signal stays aborted). What is
          // sent from here on is answered under a new one, taken below.
          if (progressed && !failed && !lock.signal.aborted) continue;
          await lock.release();
          if (failed) return;
          // A message accepted just before the release has nobody to answer it: look once more.
          try {
            if (!(await listWaiting(ctx, conversationId)).length || (await approvalPending(ctx, conversationId))) return;
            const next = await engine.lock(conversationId, "waiting");
            if (!next) return; // whoever holds it now settles when done
            lock = next;
          } catch (error) {
            ctx.log("chat", "could not look for waiting messages", { conversationId, error: String(error) });
            return;
          }
        }
      }

      // A message another module stored (a spoken turn of a voice call that ended before the bot
      // answered) is answered like one that waited: by a turn nobody streams.
      ctx.services.turns = {
        async answerStored({ conversationId, messageId, botId, viewer }) {
          const conversation = await readableConversation(ctx, viewer, conversationId);
          if (conversation.kind !== "direct" && conversation.kind !== "group") return false;
          const bot = (await membersOf(ctx, conversation)).find((member) => member.id === botId);
          if (!bot) return false;
          const lock = await engine.lockWhenFree(conversation.id, "chat", engine.options.busyGraceMs);
          // A bot is answering right now: no second turn is started beside it.
          if (!lock) return false;
          let turn: Turn | undefined;
          let text = "";
          try {
            // Read under the lock, so two requests for one message start one turn: the second finds the answer after it.
            const recent = await recentMessages(ctx, conversation.id, 50);
            const at = recent.findIndex((message) => message.id === messageId);
            if (at < 0 || recent.slice(at).some((message) => message.role !== "user")) return false;
            text = messageText(recent[at]!);
            // Like a typed message, it walks past a tool call that was waiting for approval.
            await expirePendingApprovals(ctx, await awaitingApproval(ctx, conversation.id), lock);
            try {
              // Everyone in the conversation reads the notice, so it is the sentence without the amount.
              await engine.checkBudget(bot);
              turn = await engine.startTurn({
                conversation, bot, mode: "interactive", attached: false, useComputer: true, lock,
                ...(conversation.kind === "group" ? { group: { queue: [], used: 1 } } : {}), chain: [bot.id], viewer,
              });
            } catch (error) {
              await couldNotStart(conversation.id, bot, error, lock);
            }
            return Boolean(turn);
          } finally {
            const started = turn;
            // Messages sent while this held the conversation wait for it: `settle` answers them before letting go.
            engine.track(async () => {
              let stopped = false;
              try {
                if (started) {
                  const outcome = await started.done;
                  stopped = outcome.aborted;
                  if (conversation.kind === "group" && !outcome.aborted) await followUps(conversation.id, [], 1, true, lock, { bot, outcome }, viewer);
                }
              } finally {
                await settle(conversation.id, lock, stopped);
              }
              if (started && !conversation.title) await engine.titleIfNeeded(conversation.id, bot, text, viewer.userId);
            });
          }
        },
      };

      // --- Conversations ------------------------------------------------------------

      // Admin routes first: PUT .../:id/tier must not be taken for a participant route.
      adminRoutes(app, ctx, engine);

      app.get("/api/conversations", async (c) => {
        const viewer = viewerOf(c);
        const page = await listInbox(ctx, viewer, c.req.query());
        return c.json({ ...page, items: page.items.map(item => ({ ...shapeConversation(viewer, item), unread: item.unread })) });
      });

      app.post("/api/conversations/:id/read", async c => {
        const viewer = viewerOf(c);
        const conversation = await readableConversation(ctx, viewer, c.req.param("id"));
        await markRead(ctx, conversation, viewer);
        return c.json({ ok: true });
      });

      app.post("/api/conversations", async (c) => {
        const viewer = viewerOf(c);
        const input = await readJson(c, ConversationInput);
        const botIds = [...new Set(input.botIds)];
        const bots = await requireBots(ctx, botIds, input.kind === "direct" ? botIds : []);
        if (input.kind === "direct") {
          if (botIds.length !== 1) throw new HttpError(400, "invalid_request", "A direct conversation has exactly one bot.");
          if (input.memberIds?.length || input.memberEmails?.length) throw new HttpError(400, "invalid_request", "Only a group chat can include other people.");
          // An archived bot's existing chat still opens, so its history can be read; no new one starts.
          if (bots[0]!.archived) {
            const existing = await findDirect(ctx, viewer, botIds[0]!);
            if (!existing) throw botArchived(bots[0]!);
            return c.json(shapeConversation(viewer, existing), 200);
          }
          const { conversation, created } = await findOrCreateDirect(ctx, viewer, botIds[0]!, input.title);
          return c.json(shapeConversation(viewer, conversation), created ? 201 : 200);
        }
        if (botIds.length < 2) throw new HttpError(400, "invalid_request", "A group conversation needs at least two different bots.");
        const memberIds = await checkMembers(ctx, (await requestedMembers(ctx, viewer, input)) ?? [], viewer.userId);
        const conversation = await createConversation(ctx, {
          kind: "group",
          botIds,
          ownerId: viewer.userId,
          memberIds,
          ...(input.title ? { title: input.title } : {}),
          ...(input.maxBotTurns ? { maxBotTurns: input.maxBotTurns } : {}),
        });
        return c.json(shapeConversation(viewer, conversation), 201);
      });

      app.get("/api/conversations/:id/images/:imageId", async (c) => {
        const { id, imageId } = c.req.param();
        await readableConversation(ctx, viewerOf(c), id);
        if (!/^img_[0-9a-hjkmnp-tv-z]{26}$/.test(imageId)) throw notFound("Image");
        const image = await ctx.objects.get(keys.messageParts(id, imageId));
        if (!image) throw notFound("Image");
        const rawType = image.contentType?.split(";")[0]?.trim().toLowerCase();
        const contentType = rawType === "image/jpeg" ? "image/jpeg" : "image/png";
        return c.body(image.body, 200, {
          "Content-Type": contentType, "X-Content-Type-Options": "nosniff",
          "Cache-Control": "private, no-store", "Content-Security-Policy": "default-src 'none'; sandbox",
        });
      });

      // --- Browser live screen & human takeover routes ------------------------------

      /** Resolves which bot's computer serves a conversation's browser session. */
      const resolveBrowserBot = async (conversation: Conversation, requestedBotId?: string): Promise<{ bot: Bot; computerId: string; profile: BrowserProfileScope }> => {
        const ids = botIdsOf(conversation);
        let bot: Bot | null = null;
        if (requestedBotId) {
          if (!ids.includes(requestedBotId)) throw new HttpError(400, "invalid_request", "That bot is not in this conversation.");
          bot = await getBot(ctx, requestedBotId);
        } else {
          const all = await Promise.all(ids.map((bid) => getBot(ctx, bid)));
          bot = all.find((b): b is Bot => Boolean(b && !b.archived && b.computer.enabled)) ?? all.find((b): b is Bot => Boolean(b)) ?? null;
        }
        if (!bot) throw notFound("Bot");
        if (!bot.computer.enabled) throw new HttpError(409, "computer_disabled", `${bot.name} does not have a computer enabled.`);
        return {
          bot,
          computerId: computerIdForBot(bot.id),
          profile: bot.computer.browser?.profile ?? "conversation",
        };
      };

      // Per-controller sliding-window rate limiter for browser input (<= 50 POSTs/s) and control ops.
      const inputRates = new Map<string, { windowStart: number; count: number }>();
      const MAX_INPUT_POSTS_PER_SEC = 50;
      const checkInputRate = (key: string) => {
        const now = ctx.now();
        let entry = inputRates.get(key);
        if (!entry || now - entry.windowStart >= 1000) {
          entry = { windowStart: now, count: 0 };
          inputRates.set(key, entry);
        }
        entry.count++;
        if (entry.count > MAX_INPUT_POSTS_PER_SEC) {
          throw Object.assign(new HttpError(429, "rate_limited", "Too many browser input requests. Slow down slightly."), { retryAfter: 1 });
        }
        if (inputRates.size > 1000) {
          for (const [k, v] of inputRates) if (now - v.windowStart >= 5000) inputRates.delete(k);
        }
      };

      const controlRates = new Map<string, { windowStart: number; count: number }>();
      const checkControlRate = (key: string, limitPerMin: number) => {
        const now = ctx.now();
        let entry = controlRates.get(key);
        if (!entry || now - entry.windowStart >= 60_000) {
          entry = { windowStart: now, count: 0 };
          controlRates.set(key, entry);
        }
        entry.count++;
        if (entry.count > limitPerMin) {
          throw Object.assign(new HttpError(429, "rate_limited", "Too many browser control requests. Please wait a moment and try again."), { retryAfter: 10 });
        }
        if (controlRates.size > 1000) {
          for (const [k, v] of controlRates) if (now - v.windowStart >= 120_000) controlRates.delete(k);
        }
      };

      app.get("/api/conversations/:id/browser", async (c) => {
        const id = c.req.param("id");
        const viewer = viewerOf(c);
        const conversation = await readableConversation(ctx, viewer, id);
        const coordinator = ctx.services.coordinator;
        if (!coordinator?.screens) return c.json(null);
        const requestedBotId = c.req.query("botId") || undefined;
        let target: { bot: Bot; computerId: string; profile: BrowserProfileScope };
        try {
          target = await resolveBrowserBot(conversation, requestedBotId);
        } catch (error) {
          if (error instanceof HttpError && (error.code === "computer_disabled" || error.status === 404)) return c.json(null);
          throw error;
        }
        if (target.profile === "bot" && !mayManage(viewer, target.bot.createdBy)) {
          throw new HttpError(403, "not_owner", "Only the bot's creator or an admin can view a shared persistent browser profile.");
        }
        const sessionId = sessionIdOf(c) ?? viewer.userId;
        const session = await coordinator.screens.get(target.computerId, id, { userId: viewer.userId, sessionId });
        return c.json(session);
      });

      app.get("/api/conversations/:id/browser/stream", async (c) => {
        const id = c.req.param("id");
        const viewer = viewerOf(c);
        const conversation = await readableConversation(ctx, viewer, id);
        const coordinator = need(ctx, "coordinator");
        if (!coordinator.screens) {
          throw new HttpError(501, "unsupported", "Live browser streaming is not available on this server.");
        }
        const requestedBotId = c.req.query("botId") || undefined;
        const { bot, computerId, profile } = await resolveBrowserBot(conversation, requestedBotId);
        if (profile === "bot" && !mayManage(viewer, bot.createdBy)) {
          throw new HttpError(403, "not_owner", "Only the bot's creator or an admin can watch a shared persistent browser profile.");
        }
        const sessionId = sessionIdOf(c) ?? viewer.userId;
        const frameStream = await coordinator.screens.frames(
          computerId,
          id,
          { userId: viewer.userId, sessionId },
          c.req.raw.signal,
          { profile },
        );

        c.header("Content-Type", "application/vnd.botyard.frames");
        c.header("Cache-Control", "private, no-store");
        c.header("X-Content-Type-Options", "nosniff");
        c.header("X-Accel-Buffering", "no");

        return honoStream(c, async (stream) => {
          const reader = frameStream.getReader();
          stream.onAbort(() => { void reader.cancel().catch(() => {}); });
          try {
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              await stream.write(encodedFrame(value));
            }
          } finally {
            reader.releaseLock();
          }
        });
      });

      app.post("/api/conversations/:id/browser/control", async (c) => {
        const id = c.req.param("id");
        const viewer = viewerOf(c);
        // Authorize BEFORE reading/parsing body so non-readers always get 404 instead of 400.
        const conversation = await readableConversation(ctx, viewer, id);
        if (conversation.kind !== "direct" && conversation.kind !== "group") {
          throw new HttpError(403, "read_only", "Only participants of an interactive chat can control the browser.");
        }
        if (!isParticipant(conversation, viewer)) {
          throw new HttpError(403, "forbidden", "Only participants of this conversation can control the browser.");
        }
        const input = await readJson(c, BrowserControlInput);
        const coordinator = need(ctx, "coordinator");
        if (!coordinator.screens) {
          throw new HttpError(501, "unsupported", "Browser control is not available on this server.");
        }
        const { bot, computerId, profile } = await resolveBrowserBot(conversation, input.botId);
        if (bot.archived) throw botArchived(bot);
        await requireOpenGroup(ctx, conversation);
        if (profile === "bot" && !mayManage(viewer, bot.createdBy)) {
          throw new HttpError(403, "not_owner", "Only the bot's creator or an admin can control a shared persistent browser profile.");
        }
        const controllerSession = sessionIdOf(c) ?? viewer.userId;
        checkControlRate(`${viewer.userId}:${computerId}:${input.action}`, input.action === "take" ? 6 : 30);

        if (input.action === "take") {
          const session = await coordinator.screens.claim(computerId, bot.id, id, {
            userId: viewer.userId,
            name: viewer.name,
            controllerSession,
            profile,
            private: true,
            ...(input.expectedOrigin !== undefined ? { expectedOrigin: input.expectedOrigin } : {}),
            ...(input.expectedTargetId !== undefined ? { expectedTargetId: input.expectedTargetId } : {}),
            signal: c.req.raw.signal,
          });
          return c.json(session);
        }

        if (input.action === "heartbeat") {
          const session = await coordinator.screens.heartbeat(computerId, id, viewer.userId, controllerSession);
          return c.json(session);
        }

        // Take the lock if free, but never wait for a running command before releasing control.
        let lock = await engine.lock(id, "handback");

        let handedOff = false;
        try {
          const { session, disclosure, shouldContinue } = await coordinator.screens.returnControl(computerId, id, {
            userId: viewer.userId,
            controllerSession,
            ...(input.note !== undefined ? { note: input.note } : {}),
            ...(input.continue !== undefined ? { continueBot: input.continue } : {}),
            signal: c.req.raw.signal,
          });

          // Only persist/attach the full AX tree and handback screenshot in private 1:1 direct chats.
          // In shared group chats, persisting them would expose the controller's private post-takeover view
          // to every other group member, undoing controller-only takeover privacy.
          const includePrivateSnapshot = conversation.kind === "direct";
          const obs = disclosure.observation;
          let attachImage = false;
          let handbackImageId: string | undefined;
          if (includePrivateSnapshot && obs?.screenshot && obs.screenshot.byteLength > 0) {
            // An inline image would break subsequent turns for a model without vision.
            attachImage = await engine.supportsImages(bot);
            handbackImageId = newId("img", ctx.now());
            await ctx.objects.put(keys.messageParts(id, handbackImageId), obs.screenshot, {
              contentType: "image/jpeg",
              ifAbsent: true,
            });
          }

          // Strip query strings and fragments (OAuth codes, magic-link tokens) from persisted handback URLs,
          // scrub sensitive tokens/cards/OTPs from titles, and keep untrusted content strictly inside delimiters.
          const safeOrigin = disclosure.origin ? disclosure.origin.replace(/[\r\n<>]+/g, "") : undefined;
          const safeDisclosureUrl = includePrivateSnapshot ? sanitizeHandbackUrl(disclosure.url) : safeOrigin;
          const safeDisclosureTitle = disclosure.title !== undefined ? scrubBrowserTitle(disclosure.title) : undefined;
          const safeActorName = sanitizeDisplayName(viewer.name);
          const noteSegment = input.note?.trim() ? ` Note: ${JSON.stringify(input.note.trim())}.` : "";
          const originSegment = safeOrigin ? ` Current origin: ${safeOrigin}.` : "";
          const obsBlock = includePrivateSnapshot
            ? (obs
              ? `\n\n${formatUntrustedBrowserText({
                url: sanitizeHandbackUrl(obs.url) ?? obs.origin ?? "",
                origin: obs.origin,
                title: obs.title,
                tabs: obs.tabs.map((t) => ({ ...t, url: sanitizeHandbackUrl(t.url) ?? "" })),
                text: obs.text,
                refsEpoch: obs.refsEpoch,
              })}`
              : "")
            : (safeOrigin || safeDisclosureTitle
              ? `\n\n${formatUntrustedBrowserText({
                url: safeOrigin ?? "",
                ...(safeOrigin !== undefined ? { origin: safeOrigin } : {}),
                title: safeDisclosureTitle ?? "",
                tabs: [],
                text: "(Page snapshot omitted in shared group chat.)",
                refsEpoch: obs?.refsEpoch ?? 0,
              })}`
              : "");
          const screenshotIncluded = includePrivateSnapshot && disclosure.screenshotIncluded;
          const handbackText = `[Botyard] ${safeActorName} gave the browser back.${noteSegment}${originSegment}${obsBlock}`;
          const handbackParts: Message["parts"] = [
            { type: "text", text: handbackText },
            {
              type: "data-handback",
              data: {
                by: safeActorName,
                ...(safeDisclosureUrl !== undefined ? { url: safeDisclosureUrl } : {}),
                ...(safeOrigin !== undefined ? { origin: safeOrigin } : {}),
                ...(safeDisclosureTitle !== undefined ? { title: safeDisclosureTitle } : {}),
                screenshotIncluded,
                redacted: disclosure.redacted,
                ...(handbackImageId ? { imageId: handbackImageId } : {}),
              },
            },
          ];

          const createdAt = ctx.now();
          // acceptWaiting checks the lock atomically. If its holder finished during the
          // handback, take the lock ourselves or leave the message for the next holder.
          while (!lock) {
            const waiting = {
              id: newId("wait", createdAt),
              clientId: newId("handback", createdAt),
              parts: handbackParts,
              ...(attachImage && handbackImageId ? { handbackImageId } : {}),
              viewer,
              mode: shouldContinue ? "steer" : "queue",
              addressed: conversation.kind === "group" ? [bot.id] : [],
              useComputer: true,
              ...(!shouldContinue ? { noReply: true } : {}),
              createdAt,
            } satisfies WaitingMessage;
            if (await acceptWaiting(ctx, id, waiting)) {
              ctx.events.publish({ type: "message.created", conversationId: id, messageId: waiting.id });
              break;
            }
            lock = await engine.lock(id, "handback");
          }

          if (lock) {
            if (attachImage && handbackImageId && obs?.screenshot) handbackParts.push(handbackImagePart(handbackImageId, obs.screenshot));
            const msg: Message = {
              id: newId("msg", createdAt),
              conversationId: id,
              author: { type: "user" },
              role: "user",
              userId: viewer.userId,
              parts: handbackParts,
              meta: {},
              createdAt,
            };
            await recordMessage(ctx, msg, { lock });
            if (shouldContinue) {
              const turnLock = lock;
              handedOff = true;
              engine.track(async () => {
                let stopped = false;
                try {
                  await engine.checkBudget(bot, viewer);
                  const turn = await engine.startTurn({
                    conversation,
                    bot,
                    mode: "interactive",
                    attached: false,
                    useComputer: true,
                    lock: turnLock,
                    chain: [bot.id],
                    viewer,
                  });
                  stopped = (await turn.done).aborted;
                } finally {
                  await settle(id, turnLock, stopped);
                }
              });
            }
          }

          return c.json({
            ...session,
            disclosure: {
              ...(safeDisclosureUrl !== undefined ? { url: safeDisclosureUrl } : {}),
              ...(safeOrigin !== undefined ? { origin: safeOrigin } : {}),
              ...(safeDisclosureTitle !== undefined ? { title: safeDisclosureTitle } : {}),
              screenshotIncluded,
              redacted: disclosure.redacted,
              ...(handbackImageId ? { imageId: handbackImageId } : {}),
            },
          });
        } finally {
          if (lock && !handedOff) {
            // A chat message may have queued behind this handback while the snapshot was taken.
            const held = lock;
            engine.track(() => settle(id, held, false));
          }
        }
      });

      // Never log input POST bodies (may contain passwords, MFA codes, or card numbers entered during takeover).
      app.post("/api/conversations/:id/browser/input", async (c) => {
        const id = c.req.param("id");
        const viewer = viewerOf(c);
        // Authorize BEFORE reading/parsing input body so non-readers cannot probe validation or force JSON parsing.
        const conversation = await readableConversation(ctx, viewer, id);
        if ((conversation.kind !== "direct" && conversation.kind !== "group") || !isParticipant(conversation, viewer)) {
          throw new HttpError(403, "forbidden", "Only participants of this conversation can send browser input.");
        }
        const input = await readJson(c, BrowserInputRequest);
        const coordinator = need(ctx, "coordinator");
        if (!coordinator.screens) {
          throw new HttpError(501, "unsupported", "Browser input is not available on this server.");
        }
        const { bot, computerId, profile } = await resolveBrowserBot(conversation, input.botId);
        if (bot.archived) throw botArchived(bot);
        await requireOpenGroup(ctx, conversation);
        if (profile === "bot" && !mayManage(viewer, bot.createdBy)) {
          throw new HttpError(403, "not_owner", "Only the bot's creator or an admin can send input to a shared persistent browser profile.");
        }
        checkInputRate(`${viewer.userId}:${computerId}:${id}`);
        const controllerSession = sessionIdOf(c) ?? viewer.userId;
        try {
          const result = await coordinator.screens.input(computerId, id, {
            userId: viewer.userId,
            controllerSession,
            epoch: input.epoch,
            events: input.events,
            signal: c.req.raw.signal,
          });
          return c.json(result);
        } catch (error) {
          if (error instanceof HttpError) throw error;
          if (error instanceof CoordinatorError && error.code === "not_running") {
            throw new HttpError(409, "not_running", "The computer is not running.");
          }
          // Scrub unexpected driver errors so raw keystroke/input payloads can never reach 500 stack logs.
          throw new HttpError(500, "input_failed", "Could not deliver browser input.");
        }
      });

      app.get("/api/conversations/:id/files/:fileId", async (c) => {
        const { id, fileId } = c.req.param();
        await readableConversation(ctx, viewerOf(c), id);
        return serveSharedFile(c, ctx, id, fileId);
      });

      app.get("/api/conversations/:id", async (c) => c.json(shapeConversation(viewerOf(c), await readableConversation(ctx, viewerOf(c), c.req.param("id")))));

      app.get("/api/conversations/:id/people", async (c) => {
        const conversation = await readableConversation(ctx, viewerOf(c), c.req.param("id"));
        // A bot-to-bot chat's people are those of the conversation it came from.
        let root = conversation;
        for (let depth = 0; root.kind === "bot-dm" && root.sourceConversationId && depth < 8; depth++) {
          const source = await getConversation(ctx, root.sourceConversationId);
          if (!source) break;
          root = source;
        }
        const ids = [...new Set([...(root.ownerId ? [root.ownerId] : []), ...(root.kind === "run" ? [] : root.memberIds ?? [])])];
        const users = await Promise.all(ids.map((id) => ctx.docs.get<User>(keys.workspace, keys.user(id))));
        const items: PersonSummary[] = ids.map((id, i) => ({ id, name: users[i]?.data.name ?? "Deleted account" }));
        return c.json({ items });
      });

      app.patch("/api/conversations/:id", async (c) => {
        const viewer = viewerOf(c);
        const patch = await readJson(c, ConversationPatch);
        const id = c.req.param("id");
        const existing = await readableConversation(ctx, viewer, id);
        // A conversation's settings (title, bots, turn limit, people) belong to whoever started it.
        // Other participants take part; they do not reconfigure it. Conversations with no owner (older data) stay open.
        if (existing.ownerId && existing.ownerId !== viewer.userId) {
          throw new HttpError(403, "not_owner", "Only the person who started this chat can change its settings.");
        }
        const replacing = patch.memberIds !== undefined || patch.memberEmails !== undefined;
        const adding = patch.addMemberIds !== undefined || patch.addMemberEmails !== undefined;
        if (replacing && adding) throw new HttpError(400, "invalid_request", "Either add people or replace the member list, not both in one request.");
        let memberIds: string[] | undefined;
        let joining: string[] = [];
        if (replacing || adding) {
          if (existing.kind !== "group" || !existing.ownerId) throw new HttpError(400, "invalid_request", "Only a group chat someone started can include other people.");
          if (existing.ownerId !== viewer.userId) throw new HttpError(403, "forbidden", "Only the person who started this group chat can change who is in it.");
          const people = replacing ? patch : { memberIds: patch.addMemberIds, memberEmails: patch.addMemberEmails };
          const requested = await checkMembers(ctx, (await requestedMembers(ctx, viewer, people)) ?? [], existing.ownerId, existing.memberIds);
          if (replacing) memberIds = requested;
          // Only people who were not in the chat when this request read it: one who was and leaves before
          // the write below has left, and the invitation must not bring them back.
          else joining = requested.filter((person) => !existing.memberIds.includes(person));
        }
        let botIds: string[] | undefined;
        if (patch.botIds) {
          botIds = [...new Set(patch.botIds)];
          if (existing.kind !== "group") throw new HttpError(400, "invalid_request", "Only a group conversation's bots can be changed.");
          if (botIds.length < 2) throw new HttpError(400, "invalid_request", "A group conversation needs at least two different bots.");
          // Taking the deleted bot out would open the chat again.
          await requireOpenGroup(ctx, existing);
          await requireBots(ctx, botIds, existing.botIds);
        }
        let membersChanged = false;
        const conversation = await changeConversation(ctx, id, (current) => {
          // Additions apply to the list as stored, inside the conditional write: when another request
          // (a leave, another invitation) wrote first, the retry starts again from what it saved.
          const joined = joining.filter((person) => !current.memberIds.includes(person));
          if (joined.length && current.memberIds.length + joined.length > MAX_MEMBERS) {
            throw new HttpError(400, "invalid_request", `A group chat can include at most ${MAX_MEMBERS} other people.`);
          }
          const nextMembers = memberIds ?? (joined.length ? [...current.memberIds, ...joined] : undefined);
          membersChanged = nextMembers !== undefined;
          return {
            ...current,
            ...(patch.title !== undefined ? { title: patch.title } : {}),
            ...(botIds ? { botIds } : {}),
            ...(patch.maxBotTurns !== undefined ? { maxBotTurns: patch.maxBotTurns } : {}),
            ...(nextMembers ? { memberIds: nextMembers } : {}),
            updatedAt: ctx.now(),
          };
        });
        // A membership change publishes once the inbox has caught up (inbox.ts).
        if (!membersChanged) ctx.events.publish({ type: "conversation.changed", conversationId: id });
        return c.json(shapeConversation(viewer, conversation));
      });

      app.delete("/api/conversations/:id", async (c) => {
        const id = c.req.param("id");
        const viewer = viewerOf(c);
        const conversation = KEY_PATTERN.test(keys.conversation(id)) ? await getConversation(ctx, id) : null;
        if (!conversation) throw notFound("Conversation");
        const load = (sourceId: string) => getConversation(ctx, sourceId);
        const owner = await ownerOf(conversation, load);
        // Nobody else could ever delete a chat whose owner's account is gone, so an admin may: delete it, never read it.
        const orphaned = viewer.role === "admin" && owner !== undefined && owner !== viewer.userId && !(await ctx.docs.get(keys.workspace, keys.user(owner)));
        if (!orphaned && !(await mayRead(conversation, viewer, load))) throw notFound("Conversation");
        // Ownerless direct and group chats (older data) stay deletable by anyone who can read them, as before.
        const allowed = orphaned || (owner ? owner === viewer.userId : conversation.kind === "direct" || conversation.kind === "group" || viewer.via === "service");
        if (!allowed) {
          throw new HttpError(403, "forbidden", "Only the person who started this conversation can delete it.");
        }
        const lock = await engine.lock(id, "delete");
        if (!lock) throw new TurnInProgressError();
        try {
          await deleteConversation(ctx, conversation);
        } finally {
          await lock.release();
        }
        return c.json({ ok: true });
      });

      /** A person leaves a group chat someone else started. Only they are removed; the chat goes on. */
      app.post("/api/conversations/:id/leave", async (c) => {
        const viewer = viewerOf(c);
        const conversation = await readableConversation(ctx, viewer, c.req.param("id"));
        if (conversation.ownerId === viewer.userId) {
          throw new HttpError(409, "owner_cannot_leave", "You started this chat, so you can't leave it. Delete it instead.");
        }
        if (conversation.kind !== "group" || !conversation.memberIds.includes(viewer.userId)) throw notFound("Conversation");
        await changeConversation(ctx, conversation.id, (current) =>
          current.memberIds.includes(viewer.userId)
            ? { ...current, memberIds: current.memberIds.filter((id) => id !== viewer.userId), updatedAt: ctx.now() }
            : null,
        );
        ctx.events.publish({ type: "conversation.changed", conversationId: conversation.id });
        return c.json({ ok: true });
      });

      app.get("/api/conversations/:id/messages", async (c) => {
        const id = c.req.param("id");
        const conversation = await readableConversation(ctx, viewerOf(c), id);
        const member = isMemberViewer(viewerOf(c));
        const rawLimit = c.req.query("limit");
        const limit = rawLimit === undefined ? 100 : Number(rawLimit);
        if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new HttpError(400, "invalid_request", "limit must be a whole number from 1 to 200.");
        const cursor = c.req.query("cursor");
        const latest = c.req.query("latest") === "1" || c.req.query("latest") === "true";
        // For reading only: an answer whose stored content cannot be read is listed with a part saying
        // so instead of failing the page (and every older page behind its cursor).
        const page = await pageMessages(ctx, id, { limit, latest, forReading: true, ...(cursor ? { cursor } : {}) });
        // Messages sent while a bot was answering that no turn has taken yet. With the first page only.
        const waiting = cursor ? [] : await waitingViews(ctx, conversation, await listWaiting(ctx, id));
        const items = page.items.map((item) => sanitizeClientMessage(member ? memberMessage(item) : item));
        return c.json({ ...page, items, ...(waiting.length ? { waiting } : {}) });
      });

      // --- Chat -----------------------------------------------------------------------

      app.post("/api/chat", async (c) => {
        const viewer = viewerOf(c);
        const body = await readJson(c, ChatBody);
        const conversation = await readableConversation(ctx, viewer, body.id);
        if (conversation.kind !== "direct" && conversation.kind !== "group") {
          throw new HttpError(400, "read_only", "This conversation is between bots or from a run; it cannot be replied to.");
        }
        const sent = body.message.parts.filter(
          (part) => (part.type === "text" && typeof part.text === "string" && part.text.trim().length > 0) || part.type === "file",
        );
        checkAttachments(sent);
        const text = messageText({ parts: sent });
        const hasFiles = sent.some((part) => part.type === "file");
        if (!text && !hasFiles) throw new HttpError(400, "invalid_request", "The message has no text or attachments.");
        if (Buffer.byteLength(JSON.stringify(sent)) + Buffer.byteLength(JSON.stringify(body.message.id)) > MAX_USER_MESSAGE_CHARS) throw new HttpError(413, "too_large", "The message is too large. Attachments over about 150 KB are not supported yet.");
        const members = await membersOf(ctx, conversation);
        if (members.length === 0) throw await noOneAnswers(ctx, conversation);
        // In a direct chat, bots picked with @ are hand-offs the chat's bot must make (handoff.ts).
        const handoffs = conversation.kind === "direct" && body.mentions?.length ? checkHandoffs(members[0]!, await listBots(ctx), body.mentions) : [];
        const useComputer = body.useComputer ?? true;
        const parts = [...sent, ...handoffPart(handoffs, useComputer)];
        const clientId = body.message.id;
        // Bound to the client id: the same id with other content or choices is refused, never confirmed as accepted.
        const fingerprint = fingerprintOf(sent, body);
        /**
         * The answer to a message this person sent before (a resend after a lost response):
         * 202 with the message as it was accepted, and no second copy or turn. Its choices
         * (computer, mentions) are the ones it was first sent with.
         */
        const replay = async (earlier: SentRecord): Promise<Response> => {
          const waiting = earlier.waitingId ? await getWaiting(ctx, conversation.id, earlier.waitingId) : null;
          // Stored already: what was sent is what this request carries (the fingerprints match).
          const view = waiting
            ? (await waitingViews(ctx, conversation, await listWaiting(ctx, conversation.id))).find((m) => m.id === waiting.id) ?? waitingView(conversation.id, waiting)
            : waitingView(conversation.id, { id: earlier.waitingId ?? newId("wait", earlier.at), clientId, parts, viewer, mode: "steer", addressed: [], useComputer, createdAt: earlier.at });
          return c.json({ waiting: view }, 202, { "Idempotent-Replayed": "true" });
        };
        // A turn that is just finishing frees the conversation within moments: wait that long for it.
        let lock = body.whenBusy === "refuse" ? await engine.lock(conversation.id, "chat") : await engine.lockWhenFree(conversation.id, "chat", engine.options.busyGraceMs);
        // A bot is answering: leave the message for its turn (§15). The turn may end at any moment,
        // so either the message is accepted while the turn still holds the conversation, or this
        // request takes the conversation and starts a turn itself.
        const explicit = [...new Set(body.mentions ?? [])].filter((id) => members.some((bot) => bot.id === id));
        const leave = async (): Promise<Response | null> => {
          const waiting: WaitingMessage = {
            id: newId("wait", ctx.now()),
            clientId: body.message.id,
            parts,
            viewer,
            // Picked bots are asked before a turn starts, so such a message waits for the current answer.
            mode: body.whenBusy === "queue" || handoffs.length ? "queue" : "steer",
            addressed: conversation.kind !== "group" ? [] : explicit.length ? explicit : mentionedBots(text, members).map((bot) => bot.id),
            useComputer,
            createdAt: ctx.now(),
          };
          if (!(await acceptWaiting(ctx, conversation.id, waiting, [claimSent(ctx, { clientId, userId: viewer.userId, waitingId: waiting.id, fingerprint, at: waiting.createdAt })]))) {
            // Either no turn holds the conversation any more, or this client id got here first.
            const first = await findSent(ctx, conversation.id, viewer.userId, clientId);
            if (!first) return null;
            if (first.fingerprint !== fingerprint) throw reusedClientId();
            return replay(first);
          }
          ctx.events.publish({ type: "message.created", conversationId: conversation.id, messageId: waiting.id });
          const view = (await waitingViews(ctx, conversation, await listWaiting(ctx, conversation.id))).find((m) => m.id === waiting.id) ?? waitingView(conversation.id, waiting);
          return c.json({ waiting: view }, 202);
        };
        for (let attempt = 0; !lock && body.whenBusy !== "refuse" && attempt < 8; attempt++) {
          if (conversation.kind === "direct") await engine.checkBudget(members[0]!, viewer);
          const accepted = await leave();
          if (accepted) return accepted;
          lock = await engine.lock(conversation.id, "chat");
        }
        if (!lock) throw new TurnInProgressError();
        let handedOff = false;
        /** Gives up the conversation; messages left for it meanwhile are answered first (they may be another copy of this one). */
        const handOn = (held: TurnLock) => {
          handedOff = true;
          engine.track(() => settle(conversation.id, held, false));
        };
        try {
          if (body.detached) {
            // The sender thought a bot was answering and reads no stream. Take the message as if the
            // turn had just ended: it waits for a pending approval, or starts the next turn on the server.
            if (conversation.kind === "direct") await engine.checkBudget(members[0]!, viewer);
            let accepted: Response | null;
            try {
              accepted = await leave();
            } catch (error) {
              // This request holds the conversation: whatever waits (perhaps the first copy) is answered when it lets go.
              handOn(lock);
              throw error;
            }
            if (!accepted) throw new TurnInProgressError();
            handOn(lock);
            return accepted;
          }
          const responders = conversation.kind === "group" ? await chooseResponders(engine, members, text, body.mentions, { conversationId: conversation.id, userId: viewer.userId }) : [members[0]!];
          const first = responders[0]!;
          await engine.checkBudget(first, viewer);
          // Messages still waiting (the bot was stopped, its server went away, or they wait with an approval) come before this one.
          const [leftover, pending] = await Promise.all([listWaiting(ctx, conversation.id), awaitingApproval(ctx, conversation.id)]);
          const isThis = (waiting: WaitingMessage) => waiting.clientId === clientId && waiting.viewer.userId === viewer.userId;
          // A message sent before finds the conversation as it left it: its client id is checked before a pending approval
          // is denied or anything waiting is stored (§2). A first send pays that read only when there is something to lose.
          let retry = false;
          if (leftover.length || pending.length) {
            const earlier = await findSent(ctx, conversation.id, viewer.userId, clientId);
            if (earlier) {
              if (earlier.fingerprint !== fingerprint) {
                handOn(lock);
                throw reusedClientId();
              }
              // Answered here only as the copy still waiting, or when its answer failed (Retry); never past an approval.
              retry = !pending.length && !leftover.some(isThis) && (await retriesAnswer(ctx, conversation.id, clientId, viewer.userId));
              if (pending.length || !(retry || leftover.some(isThis))) {
                handOn(lock);
                return await replay(earlier);
              }
            }
          }
          await expirePendingApprovals(ctx, pending, lock);
          // Waiting messages are answered in the order sent. When one chose differently about the computer, this
          // message waits behind it too, and `settle` answers them round by round, as if a turn had just ended.
          if (leftover.some((waiting) => waiting.useComputer !== useComputer)) {
            let accepted: Response | null;
            try {
              accepted = await leave();
            } finally {
              handOn(lock);
            }
            if (!accepted) throw new TurnInProgressError();
            return accepted;
          }
          // A copy of this very message accepted while this request waited is stored as itself.
          let stored = false;
          for (const waiting of leftover) {
            await storeWaiting(ctx, lock, waiting);
            if (isThis(waiting)) stored = true;
          }
          const queue = responders.slice(1).map(bot => bot.id);
          if (!stored && !retry) {
            const userMessage: Message = {
              id: newId("msg", ctx.now()),
              conversationId: conversation.id,
              author: { type: "user" },
              role: "user",
              userId: viewer.userId,
              parts: [...parts, { type: "data-botyard-client-id", data: clientId }],
              meta: {},
              createdAt: ctx.now(),
            };
            try {
              await recordMessage(ctx, userMessage, { lock, with: [claimSent(ctx, { clientId, userId: viewer.userId, fingerprint, at: userMessage.createdAt })] });
            } catch (error) {
              // The claim on the client id is checked only here, in the write: a first send costs no extra read.
              const first = error instanceof ConditionFailedError ? await findSent(ctx, conversation.id, viewer.userId, clientId) : null;
              if (!first) throw error;
              if (first.fingerprint !== fingerprint) {
                handOn(lock);
                throw reusedClientId();
              }
              // Sent before. Only a stored message whose answer failed is answered again (the Retry button);
              // otherwise this is a resend after a lost response. A copy still waiting is answered when this
              // request lets go of the conversation.
              if (!(await retriesAnswer(ctx, conversation.id, clientId, viewer.userId))) {
                handOn(lock);
                return await replay(first);
              }
            }
          }
          // No request signal: the turn outlives this connection. It stops through POST .../stop (the lock's signal).
          const turn = await engine.startTurn({
            conversation,
            bot: first,
            mode: "interactive",
            attached: true,
            useComputer,
            lock,
            ...(conversation.kind === "group" ? { group: { queue, used: 1 } } : {}),
            chain: [first.id],
            viewer,
            waitingTaken: true,
          });
          handedOff = true;
          engine.track(async () => {
            let stopped = false;
            let replyText = "";
            try {
              const outcome = await turn.done;
              stopped = outcome.aborted;
              replyText = outcome.text;
              if (conversation.kind === "group" && !outcome.aborted) await followUps(conversation.id, queue, 1, useComputer, lock, { bot: first, outcome }, viewer);
            } finally {
              await settle(conversation.id, lock, stopped);
            }
            // Titling is a model call and needs no lock; holding it here would refuse the user's next message.
            if (!conversation.title) await engine.titleIfNeeded(conversation.id, first, text || replyText, viewer.userId);
          });
          // Comment lines keep an idle connection open while a tool runs; the client's stream parser skips them.
          return createUIMessageStreamResponse({ stream: turn.stream, keepAliveMs: engine.options.keepAliveMs });
        } finally {
          if (!handedOff) await lock.release();
        }
      });

      /**
       * Stops the turn running in a conversation. Anyone who may read the conversation may stop it:
       * its owner, and in a group chat every person in it, whoever sent the message being answered.
       * The request is written to the store, so it reaches the turn on whichever server process runs it.
       */
      app.post("/api/conversations/:id/stop", async (c) => {
        const viewer = viewerOf(c);
        const conversation = await readableConversation(ctx, viewer, c.req.param("id"));
        return c.json({ stopped: await requestStop(ctx, conversation.id, viewer.userId) });
      });

      /** Whether a bot is answering in a conversation right now: what a client asks after it lost its stream or its events. */
      app.get("/api/conversations/:id/turn", async (c) => {
        const conversation = await readableConversation(ctx, viewerOf(c), c.req.param("id"));
        return c.json(await turnState(ctx, conversation.id));
      });

      /**
       * A bot in setup speaks first: its manager opens an empty chat with it and it asks what it is for.
       * Until anyone writes or the bot answers, the chat holds at most the setup notice and replies
       * that failed, and kickoff may start the bot again (the client's Retry). Failures answer with
       * the turn's own codes: `not_configured` (no model the bot can use), `budget_exceeded`, `bot_archived`.
       */
      app.post("/api/conversations/:id/kickoff", async (c) => {
        const viewer = viewerOf(c);
        const conversation = await readableConversation(ctx, viewer, c.req.param("id"));
        const bot = conversation.kind === "direct" ? (await membersOf(ctx, conversation))[0] : undefined;
        if (!bot || !inSetup(bot) || !mayManage(viewer, bot.createdBy)) return c.json({ started: false });
        const lock = await engine.lock(conversation.id, "chat");
        if (!lock) return c.json({ started: false });
        let handedOff = false;
        try {
          const recent = await recentMessages(ctx, conversation.id, MAX_KICKOFF_TRIES);
          if (!notStartedYet(recent)) return c.json({ started: false });
          await engine.checkBudget(bot, viewer);
          if (!recent.length) {
            await recordMessage(ctx, {
              id: newId("msg", ctx.now()), conversationId: conversation.id, author: { type: "system" }, role: "system",
              parts: [{ type: "text", text: setupNotice(bot.name) }], meta: {}, createdAt: ctx.now(),
            }, { lock });
          }
          const turn = await engine.startTurn({ conversation, bot, mode: "interactive", attached: false, useComputer: true, lock, chain: [bot.id], viewer });
          handedOff = true;
          engine.track(async () => {
            let stopped = false;
            try {
              stopped = (await turn.done).aborted;
            } finally {
              await settle(conversation.id, lock, stopped);
            }
          });
          return c.json({ started: true });
        } finally {
          if (!handedOff) await lock.release();
        }
      });

      app.get("/api/approvals", async (c) => {
        const viewer = viewerOf(c);
        const items = await approvals.service.listForViewer(viewer);
        return c.json({ items });
      });

      app.post("/api/conversations/:id/approvals/cancel", async (c) => {
        const viewer = viewerOf(c);
        const body = (await c.req.text()).trim() ? await readJson(c, ApprovalCancelInput) : {};
        const conversation = await readableConversation(ctx, viewer, c.req.param("id"));
        if (conversation.kind === "run") {
          // Strict owner-only authorization for background runs (non-owner admins get 404).
          if (!conversation.ownerId || conversation.ownerId !== viewer.userId) throw notFound("Conversation");
          const refusal = await creatorRefusal(ctx, conversation.ownerId, "routine");
          if (refusal) throw new HttpError(403, "forbidden", refusal);
        }
        const lock = await engine.lock(conversation.id, "approval");
        if (!lock) throw new TurnInProgressError();
        let settledState: StoredApprovalState | undefined;
        try {
          const res = await settlePendingUnderLock(ctx, lock, {
            kind: "cancel",
            reason: body.reason?.trim() || CANCEL_DENIAL,
          });
          if (!res.settled) throw new HttpError(409, "already_answered", "There is no pending approval to cancel.");
          settledState = res.state;
        } finally {
          await lock.release();
        }
        if (settledState) {
          await syncApprovalProjections(ctx, settledState, { publishEvent: true, enqueueExpiry: false });
          await flushApprovalOutboxes(ctx, conversation.id);
        }
        return c.json({ ok: true });
      });

      app.post("/api/conversations/:id/approvals", async (c) => {
        const viewer = viewerOf(c);
        const input = await readJson(c, ApprovalInput);
        const conversation = await readableConversation(ctx, viewer, c.req.param("id"));
        if (conversation.kind === "run") {
          // Strict owner-only authorization for background runs: non-owner admins cannot approve or probe.
          if (!conversation.ownerId || conversation.ownerId !== viewer.userId) throw notFound("Conversation");
          const refusal = await creatorRefusal(ctx, conversation.ownerId, "routine");
          if (refusal) throw new HttpError(403, "forbidden", refusal);
        }
        const lock = await engine.lock(conversation.id, "approval");
        if (!lock) throw new TurnInProgressError();
        let handedOff = false;
        let postLockSync: StoredApprovalState | undefined;
        let postLockFlush = false;
        let deferredError: HttpError | undefined;
        try {
          const recent = await recentMessages(ctx, conversation.id, 20);
          const index = recent.findLastIndex((message) => message.parts.some((part) => part.toolCallId === input.toolCallId));
          if (index === -1) throw new HttpError(404, "not_found", "There is no tool call with that id in this conversation.");
          const found = await getMessage(ctx, conversation.id, recent[index]!.id);
          if (!found) throw new HttpError(404, "not_found", "There is no tool call with that id in this conversation.");
          const { message, version } = found;
          const approvalIdOf = (p: Message["parts"][number]) => (p.approval as { id?: string } | undefined)?.id;
          // With an approval id the decision is bound to that exact request, even if the provider reused the call id.
          const part = input.approvalId !== undefined
            ? message.parts.find((p) => p.toolCallId === input.toolCallId && approvalIdOf(p) === input.approvalId)
            : message.parts.find((p) => p.toolCallId === input.toolCallId);
          if (!part) throw new HttpError(409, "already_answered", "This approval belongs to a different tool call.");
          if (part.state !== "approval-requested") throw new HttpError(409, "already_answered", "This tool call is not waiting for approval.");
          if (message.author.type !== "bot") throw new HttpError(409, "already_answered", "This tool call is not waiting for approval.");
          if (input.approvalId === undefined) {
            // Older clients send only the provider's call id. Refuse an ambiguous decision.
            let cursor: string | undefined;
            do {
              const page = await pageMessages(ctx, conversation.id, { latest: true, limit: 100, ...(cursor ? { cursor } : {}) });
              if (page.items.some(m => m.id !== message.id && m.author.type === "bot" && m.parts.some(p => p.toolCallId === input.toolCallId))) {
                throw new HttpError(409, "ambiguous_approval", "The provider reused this tool call id. Reload with an updated client to answer.");
              }
              cursor = page.cursor;
            } while (cursor);
          }
          const candidates = message.parts.filter(p => p.toolCallId === input.toolCallId && (input.approvalId === undefined || approvalIdOf(p) === input.approvalId));
          if (candidates.length !== 1 || index !== recent.length - 1) {
            throw new HttpError(409, "ambiguous_approval", "This decision cannot be matched to a unique current tool call.");
          }
          const continuation = message.parts.find(p => p.type === "data-botyard-continuation")?.data as
            | {
                useComputer: boolean;
                group?: { queue: string[]; used: number; from?: Record<string, string> } | null;
                generation?: number;
                background?: {
                  run: BackgroundRunContext;
                  generation: number;
                  expiresAt: number;
                  timeoutAction: "fail" | "continue";
                };
              }
            | undefined;
          const bg = continuation?.background;
          const approvalDoc = await getApprovalState(ctx, conversation.id);

          // For background runs, enforce synchronous expiry & resource existence before accepting an answer.
          if (bg) {
            if (bg.expiresAt <= ctx.now()) {
              const expired = await settlePendingUnderLock(ctx, lock, {
                kind: "expire",
                reason: EXPIRY_DENIAL,
                expectedGeneration: bg.generation,
              });
              if (expired.settled) {
                postLockSync = expired.state;
                postLockFlush = true;
              }
              deferredError = new HttpError(409, "approval_expired", "This approval request has expired.");
              return c.json({}); // unreachable; deferredError is thrown after finally
            }
            const resourceExists = bg.run.kind === "routine"
              ? Boolean(await ctx.docs.get(keys.workspace, keys.routine(bg.run.resourceId)))
              : Boolean(
                  (await ctx.docs.get(keys.workspace, keys.hook(bg.run.resourceId))) &&
                  !(await ctx.docs.get(keys.hookPartition(bg.run.resourceId), "deleted")),
                );
            if (!resourceExists) {
              const cancelled = await settlePendingUnderLock(ctx, lock, {
                kind: "cancel",
                reason: bg.run.kind === "routine" ? "The routine was deleted." : "The webhook endpoint was deleted.",
                expectedGeneration: bg.generation,
              });
              if (cancelled.settled) {
                postLockSync = cancelled.state;
                postLockFlush = true;
              }
              deferredError = new HttpError(409, "resource_deleted", `The ${bg.run.kind} that started this run was deleted.`);
              return c.json({});
            }
          }

          // For background runs, require authoritative approval#state to still be pending at this generation.
          if (bg && (!approvalDoc || approvalDoc.data.status !== "pending" || approvalDoc.data.generation !== bg.generation)) {
            throw new HttpError(409, "already_answered", "This approval request was already answered or settled.");
          }

          // Checked before the decision is stored, so the approval stays open for after a restore.
          const author = await getBot(ctx, message.author.botId);
          if (!author) {
            // Cancel deleted-bot pending approvals for ALL conversation kinds so inbox rows are never orphaned.
            const cancelled = await settlePendingUnderLock(ctx, lock, {
              kind: "cancel",
              reason: "The bot was deleted.",
              ...(bg ? { expectedGeneration: bg.generation } : {}),
            });
            if (cancelled.settled) {
              postLockSync = cancelled.state;
              postLockFlush = true;
            }
            deferredError = new HttpError(409, "bot_deleted", "The bot that requested this approval was deleted.");
            return c.json({});
          }
          if (author.archived) throw botArchived(author);
          await requireOpenGroup(ctx, conversation);

          // Verify cryptographic approval pin (timingSafeEqual) on submit — fail-closed across all current-server requests
          // while allowing pre-upgrade interactive messages that lack continuation.generation.
          const toolName = extractToolName(part);
          const partApprovalId = approvalIdOf(part) ?? input.toolCallId;
          const generation = bg?.generation ?? continuation?.generation ?? approvalDoc?.data.generation ?? 1;
          const pinRequired = Boolean(bg || conversation.kind === "run" || continuation?.generation !== undefined);
          if (part.botyardApprovalPin === undefined) {
            if (pinRequired) {
              throw new HttpError(409, "approval_mismatch", "This approval request is missing its integrity pin.");
            }
          } else {
            if (conversation.kind === "run" && !input.approvalHash) {
              throw new HttpError(400, "invalid_request", "An approvalHash is required when answering background run approvals.");
            }
            if (input.approvalHash !== undefined && !verifyApprovalHash(part.botyardApprovalPin, input.approvalHash)) {
              throw new HttpError(409, "approval_mismatch", "This approval request no longer matches what was shown on screen.");
            }
            if (
              toolName &&
              !verifyApprovalPin(
                ctx.secrets,
                {
                  source: bg?.run.source ?? null,
                  generation,
                  expiresAt: bg?.expiresAt ?? null,
                  conversationId: conversation.id,
                  messageId: message.id,
                  botId: message.author.botId,
                  ownerId: conversation.ownerId ?? "",
                  toolCallId: input.toolCallId,
                  approvalId: partApprovalId,
                  toolName,
                  input: part.input,
                  mcpBinding: typeof part.botyardMcpBinding === "string" ? part.botyardMcpBinding : null,
                  libraryBinding: part[LIBRARY_BINDING] ?? null,
                },
                part.botyardApprovalPin,
              )
            ) {
              throw new HttpError(409, "approval_mismatch", "The stored tool call failed integrity verification.");
            }
          }
          // Re-evaluate the bot's current approval policy on approve using the exact profile used at pause time.
          if (input.approved && toolName) {
            const scope =
              conversation.kind !== "run"
                ? "interactive"
                : bg?.run.source.kind === "webhook" || (bg?.run.source.kind === "routine" && bg.run.source.trigger === "webhook")
                  ? "webhook"
                  : "background";
            const profile =
              bg?.run.approvalProfile ??
              (scope === "webhook" || scope === "background"
                ? (author.backgroundApprovalProfile ?? "bot_default")
                : "bot_default");
            const currentDecision = evaluateToolApproval(toolName, part.input, author, {
              scope,
              profile,
              alwaysApproved: [],
            });
            if (currentDecision.action === "deny") {
              throw new HttpError(409, "approval_denied_by_policy", currentDecision.reason ?? "This tool call is now blocked by the bot's approval policy.");
            }
          }

          const answered = {
            ...part,
            state: "approval-responded",
            approval: { ...(part.approval as object), approved: input.approved, ...(input.reason ? { reason: input.reason } : {}) },
          };
          const updated: Message = { ...message, parts: message.parts.map((p) => (p === part ? answered : p)) };
          const stillPending = updated.parts.some((p) => p.state === "approval-requested");

          // Commit the answered part AND authoritative approval#state + resume outbox atomically in conv#<id>.
          const stateOps: TransactOp[] = [];
          let nextState: StoredApprovalState | undefined;
          if (approvalDoc && approvalDoc.data.status === "pending") {
            const now = ctx.now();
            if (stillPending) {
              nextState = {
                ...approvalDoc.data,
                calls: extractPendingCalls(updated.parts),
                updatedAt: now,
              };
            } else if (bg) {
              nextState = {
                ...approvalDoc.data,
                status: "resuming",
                calls: [],
                resumeOutbox: { generation: bg.generation, conversationId: conversation.id, messageId: message.id },
                updatedAt: now,
              };
              delete nextState.notifyOutbox;
            } else {
              nextState = {
                ...approvalDoc.data,
                status: "resolved",
                calls: [],
                updatedAt: now,
              };
              delete nextState.notifyOutbox;
            }
            stateOps.push({
              type: "put",
              sk: keys.approvalState,
              data: nextState,
              condition: { version: approvalDoc.version },
            });
          }

          await recordMessage(ctx, updated, {
            lock,
            version,
            touch: false,
            updated: true,
            ...(stateOps.length ? { with: stateOps } : {}),
          });

          if (stillPending) {
            postLockSync = nextState;
            return c.json({ ok: true });
          }

          // Background run: never run the continuation in-process inside the HTTP handler.
          // Release TurnLock first, sync projections, and hand off via durable resume outbox -> queue.
          if (bg && conversation.kind === "run") {
            postLockSync = nextState;
            postLockFlush = true;
            return c.json({ ok: true });
          }

          if (nextState) await syncApprovalProjections(ctx, nextState, { publishEvent: true, enqueueExpiry: false });

          const bot = author;
          const useComputer = continuation?.useComputer ?? message.parts.some(p => typeof p.type === "string" && p.type.startsWith("tool-computer_"));
          let group = continuation?.group;
          if (!group && conversation.kind === "group") {
            // Older messages lack the explicit responder queue. New mentions can
            // still be followed within the budget of the original user message.
            const lastUser = recent.findLastIndex(m => m.author.type === "user");
            const used = lastUser < 0 ? conversation.maxBotTurns : recent.slice(lastUser + 1).filter(m => m.role === "assistant").length;
            group = { queue: [], used };
          }
          handedOff = true;
          engine.track(async () => {
            let continued = false;
            let stopped = false;
            try {
              await engine.checkBudget(bot, viewer);
              const turn = await engine.startTurn({
                conversation,
                bot,
                mode: "interactive",
                attached: false,
                useComputer,
                lock,
                ...(group ? { group } : {}),
                chain: [bot.id],
                continueMessageId: message.id,
                viewer,
              });
              const outcome = await turn.done;
              continued = true;
              stopped = outcome.aborted;
              if (group) await followUps(conversation.id, group.queue, group.used, useComputer, lock, { bot, outcome }, viewer, group.from ?? {});
            } catch (error) {
              if (continued) throw error;
              // Leave the decision recorded but say the continuation failed, so the user is not left waiting.
              const status = { type: "data-botyard-status", data: { incomplete: true, reason: "error", error: error instanceof Error ? error.message : String(error), category: "error" } };
              await putMessage(ctx, { ...updated, parts: [...updated.parts, status], meta: { ...updated.meta, incomplete: true } }, { lock });
              ctx.events.publish({ type: "message.updated", conversationId: conversation.id, messageId: message.id });
              throw error;
            } finally {
              await settle(conversation.id, lock, stopped);
            }
          });
          return c.json({ ok: true });
        } finally {
          if (!handedOff) await lock.release();
          if (postLockSync) await syncApprovalProjections(ctx, postLockSync, { publishEvent: true, enqueueExpiry: false });
          if (postLockFlush) await flushApprovalOutboxes(ctx, conversation.id);
          if (deferredError) throw deferredError;
        }
      });
    },
  };
  return chat;
}

export default createChatModule();
