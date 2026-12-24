/**
 * Persistence for conversations and messages, including oversized message parts.
 *
 * Keys are in keys.ts. Besides conversations and messages this module writes:
 *   directIndexFor(userId, botId)    -> { conversationId }   a person's direct chat with a bot (`chatidx#direct#<userId>#<botId>`)
 *   keys.directIndex(botId)          -> { conversationId }   legacy: the one direct chat with a bot from before accounts (read-only now)
 *   keys.botDmIndex(a, b)            -> { conversationId }   bot-to-bot chat
 *   keys.spendKey(botId, day)        -> { usd }              provider-reported spend per UTC day
 *   keys.turnLock, keys.turnHolder   -> { owner, at, holder, answer?, botId? }   one running turn per conversation (expires)
 *   STOP_SK                          -> { holder, by, at }   someone asked that holder's whole turn to stop (expires)
 *   answerStopKey(answer)            -> { holder, answer, by, at }   someone asked one answer in that holder's turn to stop (expires)
 *   waitingKey(id)                   -> WaitingMessage       a message sent while a turn was running, until the turn takes it
 *   keys.messageParts(conv, id)      (object store)          parts of a message too large for a document
 *   GONE_SK                          -> who took part in a deleted conversation, for a few minutes (expires)
 *   sentKey(userId, clientId)        -> SentRecord           a person's message by the id their client gave it, so a resend is not taken twice (expires)
 */
import {
  ConditionFailedError,
  KEY_PATTERN,
  MAX_DOC_BYTES,
  idTime,
  idTimePart,
  keys,
  newId,
  type Bot,
  type Conversation,
  type Doc,
  Message,
  type TransactOp,
  type Viewer,
} from "@botyard/core";
import { createHash } from "node:crypto";
import { HttpError, notFound, type AppContext } from "../../context.ts";
import { inboxWork, readers, scheduleInbox } from "./inbox.ts";
import { queryAll } from "../../lib/http.ts";
import { cleanupDeletedConversationApprovals } from "./approvals.ts";

export const MESSAGE_PREFIX = "msg#";
export const { retentionClaim: RETIREMENT, waitingPrefix: WAITING_PREFIX, turnStop: STOP_SK } = keys;
/** Stops for one answer each have their own record, so none overwrites another or a whole-turn stop. */
export const answerStopKey = (answer: string) => `stop#answer#${answer}`;
const HOLDER_ID = /^holder#turn_[0-9a-hjkmnp-tv-z]{26}$/;
const ANSWER_ID = /^answer_[0-9a-hjkmnp-tv-z]{26}$/;
const { directIndex, directIndexFor, botDmIndex, spendKey, turnLock: LOCK_SK, waiting: waitingKey } = keys;

/**
 * Strips server-only integrity pins and internal binding metadata from message parts
 * before returning messages to any HTTP client.
 */
export function sanitizeClientMessage(message: Message): Message {
  let changed = false;
  const parts = message.parts.map((part) => {
    if (!("botyardApprovalPin" in part) && !("botyardMcpBinding" in part) && !("botyardLibraryBinding" in part)) {
      return part;
    }
    changed = true;
    const {
      botyardApprovalPin: _pin,
      botyardMcpBinding: _mcp,
      botyardLibraryBinding: _lib,
      ...rest
    } = part;
    return rest;
  });
  return changed ? { ...message, parts } : message;
}

export async function getBot(ctx: AppContext, id: string): Promise<Bot | null> {
  return (await ctx.docs.get<Bot>(keys.workspace, keys.bot(id)))?.data ?? null;
}

export async function listBots(ctx: AppContext): Promise<Bot[]> {
  return (await queryAll<Bot>(ctx.docs, keys.workspace, { prefix: keys.bot("") })).map((doc) => doc.data);
}

export async function getConversation(ctx: AppContext, id: string): Promise<Conversation | null> {
  return (await ctx.docs.get<Conversation>(keys.workspace, keys.conversation(id)))?.data ?? null;
}

export async function requireConversation(ctx: AppContext, id: string): Promise<Conversation> {
  const conversation = await getConversation(ctx, id);
  if (!conversation) throw notFound("Conversation");
  return conversation;
}

export async function listConversations(ctx: AppContext): Promise<Conversation[]> {
  return (await queryAll<Conversation>(ctx.docs, keys.workspace, { prefix: keys.conversation("") })).map((doc) => doc.data);
}

function newConversation(ctx: AppContext, input: Pick<Conversation, "kind" | "botIds"> & Partial<Conversation>): Conversation {
  const now = ctx.now();
  return {
    id: newId("conv", now),
    title: "",
    maxBotTurns: 3,
    memberIds: [],
    ...input,
    createdAt: now,
    updatedAt: now,
  };
}

/** Creates a conversation and, for direct and bot-dm chats, its index entry, atomically. Returns the existing one on a race. */
async function createIndexed(ctx: AppContext, indexSk: string | null, conversation: Conversation): Promise<{ conversation: Conversation; created: boolean }> {
  const ops: TransactOp[] = [{ type: "put", sk: keys.conversation(conversation.id), data: conversation, condition: "absent" }];
  if (indexSk) ops.push({ type: "put", sk: indexSk, data: { conversationId: conversation.id }, condition: "absent" });
  try {
    ops.push(inboxWork(1, conversation));
    await ctx.docs.transact(keys.workspace, ops);
    scheduleInbox(ctx, conversation.id, conversation);
    return { conversation, created: true };
  } catch (error) {
    if (!(error instanceof ConditionFailedError) || !indexSk) throw error;
    const existing = await fromIndex(ctx, indexSk);
    if (!existing) throw error;
    return { conversation: existing, created: false };
  }
}

async function fromIndex(ctx: AppContext, indexSk: string): Promise<Conversation | null> {
  const index = await ctx.docs.get<{ conversationId: string }>(keys.workspace, indexSk);
  if (!index) return null;
  const conversation = await getConversation(ctx, index.data.conversationId);
  if (conversation) return conversation;
  // The conversation was deleted but its index entry was left behind.
  await ctx.docs.delete(keys.workspace, indexSk, { condition: { version: index.version } }).catch((error) => {
    if (!(error instanceof ConditionFailedError)) throw error;
  });
  return null;
}

async function findOrCreate(
  ctx: AppContext,
  indexSk: string,
  matches: (conversation: Conversation) => boolean,
  make: () => Conversation,
): Promise<{ conversation: Conversation; created: boolean }> {
  const indexed = await fromIndex(ctx, indexSk);
  if (indexed) return { conversation: indexed, created: false };
  // Conversations made before the index existed (e.g. the demo seed) are found by a scan once, then indexed.
  const scanned = (await listConversations(ctx)).filter(matches).sort((a, b) => a.createdAt - b.createdAt)[0];
  if (scanned) {
    try {
      await ctx.docs.put(keys.workspace, indexSk, { conversationId: scanned.id }, { condition: "absent" });
      return { conversation: scanned, created: false };
    } catch (error) {
      if (!(error instanceof ConditionFailedError)) throw error;
      const winner = await fromIndex(ctx, indexSk);
      if (winner) return { conversation: winner, created: false };
    }
  }
  return createIndexed(ctx, indexSk, make());
}

/**
 * The caller's direct conversation with a bot, created on first use. Each
 * person has their own. Ownerless direct conversations from before accounts
 * existed stay listed for everyone but are adopted only by the service
 * identity (the server's API token), which is who created them.
 */
const directWith = (viewer: Viewer, botId: string) => (c: Conversation) =>
  c.kind === "direct" && c.botIds.length === 1 && c.botIds[0] === botId &&
  (c.ownerId === viewer.userId || (viewer.via === "service" && !c.ownerId));

export function findOrCreateDirect(ctx: AppContext, viewer: Viewer, botId: string, title?: string) {
  return findOrCreate(
    ctx,
    directIndexFor(viewer.userId, botId),
    directWith(viewer, botId),
    () => newConversation(ctx, { kind: "direct", botIds: [botId], ownerId: viewer.userId, ...(title ? { title } : {}) }),
  );
}

/** The caller's direct conversation with a bot, if they have one; never creates it. */
export async function findDirect(ctx: AppContext, viewer: Viewer, botId: string): Promise<Conversation | null> {
  const indexed = await fromIndex(ctx, directIndexFor(viewer.userId, botId));
  if (indexed) return indexed;
  return (await listConversations(ctx)).filter(directWith(viewer, botId)).sort((a, b) => a.createdAt - b.createdAt)[0] ?? null;
}

/**
 * The chat between two bots, one per source conversation: one person's words
 * never reach another person (or another person's turns of the same bots).
 * It records `sourceConversationId` instead of copying people, so whoever
 * takes part in the source at read time takes part in it (see `mayRead`).
 */
export async function findOrCreateBotDm(ctx: AppContext, from: Bot, to: Bot, source: Conversation) {
  // `ownerId` copies the source's owner (who never changes) only so that code still
  // using the older owner-or-member check (lib/auth `isParticipant`) is never more
  // open than `mayRead`; access itself follows `sourceConversationId`.
  const ownerId = await ownerOf(source, (id) => getConversation(ctx, id));
  return findOrCreate(
    ctx,
    botDmIndexFor(from.id, to.id, source.id),
    () => false, // no such chats predate the index
    () => newConversation(ctx, {
      kind: "bot-dm", botIds: [from.id, to.id], title: `${from.name} ↔ ${to.name}`, sourceConversationId: source.id, ...(ownerId ? { ownerId } : {}),
    }),
  );
}

const botDmIndexFor = (from: string, to: string, sourceId: string) => `${botDmIndex(from, to)}#from#${sourceId}`;

// --- Who may read a conversation -------------------------------------------------

/** How deep a chain of bot-to-bot chats is followed back to the conversation people take part in. */
const MAX_SOURCE_DEPTH = 8;

export type Participants = Pick<Conversation, "kind" | "ownerId" | "memberIds" | "sourceConversationId">;

const takesPart = (conversation: Pick<Conversation, "ownerId" | "memberIds">, viewer: Viewer) =>
  conversation.ownerId === viewer.userId || (conversation.memberIds ?? []).includes(viewer.userId);

/**
 * Whether `viewer` may read `conversation`. Being an admin grants nothing.
 * - direct, group: the owner and members. Ownerless ones (from before accounts, the seed) are open to everyone, as before.
 * - run: its owner (the creator of the routine or webhook) only.
 * - bot-dm: whoever may read its source conversation now (looked up through `load`).
 *   Bot-to-bot chats with an owner but no source (made by an earlier version) follow the owner only.
 * - Ownerless runs and source-less ownerless bot-to-bot chats: nobody but the service token.
 */
export async function mayRead(
  conversation: Participants,
  viewer: Viewer,
  load: (id: string) => Promise<Conversation | null>,
  depth = 0,
): Promise<boolean> {
  switch (conversation.kind) {
    case "direct":
    case "group":
      return !conversation.ownerId || takesPart(conversation, viewer);
    case "run":
      return conversation.ownerId ? conversation.ownerId === viewer.userId : viewer.via === "service";
    case "bot-dm": {
      if (conversation.sourceConversationId) {
        if (depth >= MAX_SOURCE_DEPTH) return false;
        const source = await load(conversation.sourceConversationId);
        return Boolean(source && (await mayRead(source, viewer, load, depth + 1)));
      }
      return conversation.ownerId ? conversation.ownerId === viewer.userId : viewer.via === "service";
    }
  }
}

/** The person who may delete a conversation: its owner, or for a bot-to-bot chat the owner of the conversation it came from. */
export async function ownerOf(conversation: Participants, load: (id: string) => Promise<Conversation | null>, depth = 0): Promise<string | undefined> {
  if (conversation.kind !== "bot-dm" || !conversation.sourceConversationId) return conversation.ownerId;
  if (depth >= MAX_SOURCE_DEPTH) return undefined;
  const source = await load(conversation.sourceConversationId);
  return source ? ownerOf(source, load, depth + 1) : undefined;
}

/**
 * Who took part in a deleted conversation (conversation partition), kept for a few minutes so the
 * live event that announces the deletion still reaches them (`conversationVisibleTo`). Nothing they wrote is kept.
 */
export const GONE_SK = "gone#conversation";
const GONE_TTL_MS = 5 * 60_000;

/**
 * Live events and anything else that needs the same rule by id. A conversation deleted in the last
 * few minutes stays visible to whoever could read it, so they hear that it is gone; it is never readable.
 */
export async function conversationVisibleTo(ctx: AppContext, viewer: Viewer, conversationId: string): Promise<boolean> {
  const conversation: Participants | null =
    (await getConversation(ctx, conversationId)) ?? (await ctx.docs.get<Participants>(keys.messages(conversationId), GONE_SK))?.data ?? null;
  return Boolean(conversation && (await mayRead(conversation, viewer, (id) => getConversation(ctx, id))));
}

/** Loads a conversation the viewer may read, or answers 404 (never 403, so ids cannot be probed). */
export async function readableConversation(ctx: AppContext, viewer: Viewer, conversationId: string): Promise<Conversation> {
  const conversation = KEY_PATTERN.test(keys.conversation(conversationId)) ? await getConversation(ctx, conversationId) : null;
  if (!conversation || !(await mayRead(conversation, viewer, (id) => getConversation(ctx, id)))) throw notFound("Conversation");
  return conversation;
}

export async function createConversation(ctx: AppContext, input: Pick<Conversation, "kind" | "botIds"> & Partial<Conversation>): Promise<Conversation> {
  return (await createIndexed(ctx, null, newConversation(ctx, input))).conversation;
}

type ConversationChange = (current: Conversation) => Conversation | null;

/**
 * `known`: the conversation document as the caller just read it. The first attempt writes on its
 * version instead of reading it again; if it changed meanwhile, the write fails its condition and
 * the change is retried on a fresh read, as with any other conflict.
 */
export async function changeConversation(ctx: AppContext, id: string, change: ConversationChange, message?: Message, known?: Doc<Conversation>): Promise<Conversation> {
  const prefix = keys.inboxPendingPrefix;
  // Oldest first and bounded: while a delivery keeps failing, markers pile up,
  // and every change would otherwise read them all. Later changes take the rest.
  const { items: pending } = await ctx.docs.query(keys.messages(id), { prefix, limit: 25 });
  let first = known;
  for (const marker of pending) {
    const messageId = marker.sk.slice(prefix.length);
    if (messageId === message?.id) continue;
    // Claiming another message writes the conversation, so the known version is spent.
    first = undefined;
    await commitChange(ctx, id, () => null, messageId);
  }
  return commitChange(ctx, id, change, message?.id, message, first);
}

/** Tries at saving one conversation change before giving up with the conflict (a 409 over HTTP). */
const CHANGE_ATTEMPTS = 8;

// One revision and receipt per claimed message keeps recovery within the
// single-partition transaction limit, however many messages accumulated.
async function commitChange(ctx: AppContext, id: string, change: ConversationChange, messageId?: string, message?: Message, known?: Doc<Conversation>): Promise<Conversation> {
  const sk = keys.conversation(id);
  for (let attempt = 1; ; attempt++) {
    const receipt = messageId ? keys.inboxCounting(id, messageId) : undefined;
    // The conversation and the receipt are independent reads; only the marker must come after the receipt.
    const [doc, receiptDoc] = await Promise.all([
      attempt === 1 && known ? known : ctx.docs.get<Conversation>(keys.workspace, sk),
      receipt ? ctx.docs.get(keys.workspace, receipt) : null,
    ]);
    if (!doc) throw notFound("Conversation");
    let current = doc.data;
    const ops: TransactOp[] = [];
    let increment;
    let delivering = false;
    if (messageId && receipt) {
      // Delivery removes the transcript marker before releasing the receipt.
      // Read the receipt first, then recheck the marker even on a stale scan.
      delivering = !!receiptDoc;
      if (!delivering) {
        const marker = await ctx.docs.get<{ readers?: string[]; touch?: boolean }>(keys.messages(id), keys.inboxPending(messageId));
        if (marker) {
          const saved = message ?? (await getMessage(ctx, id, messageId))?.message;
          if (saved) {
            increment = { id: saved.id, authorId: saved.author.type === "user" ? saved.userId : undefined, readers: marker.data.readers };
            ops.push({ type: "put", sk: receipt, data: {}, condition: "absent" });
            if (marker.data.touch !== false && saved.createdAt >= (current.lastMessageAt ?? 0)) {
              const summary = messagePreview(saved);
              current = { ...current, lastMessageAt: saved.createdAt, ...(summary && { lastMessagePreview: summary }) };
            }
            // The stored copy is current: an answered request no longer asks.
            const approval = !message && approvalOf(saved);
            if (approval && approval.since >= (current.awaitingApproval?.since ?? 0)) current = { ...current, awaitingApproval: approval };
          }
        }
      }
    }
    const next = change(current) ?? (increment ? current : null);
    if (!next) return doc.data;
    ops.push({ type: "put", sk, data: next, condition: { version: doc.version } });
    if (increment || next.lastMessageAt !== doc.data.lastMessageAt || next.memberIds !== doc.data.memberIds) {
      ops.push(inboxWork(doc.version + 1, next, doc.data, increment));
    }
    try {
      await ctx.docs.transact(keys.workspace, ops);
    } catch (error) {
      if (!(error instanceof ConditionFailedError) || attempt >= CHANGE_ATTEMPTS) throw error;
      // Jittered, so writers that collided do not collide again in step.
      await new Promise((resolve) => setTimeout(resolve, Math.random() * Math.min(100, 5 * 2 ** attempt)));
      continue;
    }
    if (ops.length > 1 || delivering) scheduleInbox(ctx, id);
    // Only activity: who takes part did not change, so live-event filters need not check again.
    else if (message) ctx.events.publish({ type: "conversation.changed", conversationId: id, messageOnly: true });
    return next;
  }
}

export async function deleteTranscript(ctx: AppContext, id: string) {
  const pk = keys.messages(id);
  let cursor: string | undefined;
  do {
    const page = await ctx.docs.query(pk, { limit: 25, cursor });
    const content = page.items.filter(doc => doc.sk !== LOCK_SK && doc.sk !== RETIREMENT && !doc.sk.startsWith(keys.turnHolder("")));
    if (content.length) await ctx.docs.transact(pk, content.map(doc => ({ type: "delete", sk: doc.sk })));
    cursor = page.cursor;
  } while (cursor);
  for (;;) {
    const { items } = await ctx.objects.list(keys.messagePartsPrefix(id), { limit: 100 });
    if (!items.length) break;
    await Promise.all(items.map(item => ctx.objects.delete(item.key)));
  }
}

/** Release only a retention lock. A late worker cannot release a normal turn's lock. */
export async function finishRunRetirement(ctx: AppContext, id: string) {
  try {
    await ctx.docs.transact(keys.messages(id), [
      { type: "delete", sk: RETIREMENT, condition: "exists" },
      { type: "delete", sk: LOCK_SK },
    ]);
  } catch (error) {
    if (!(error instanceof ConditionFailedError)) throw error;
  }
}

export async function deleteConversation(ctx: AppContext, conversation: Conversation): Promise<void> {
  await cleanupDeletedConversationApprovals(ctx, conversation.id);
  if (conversation.kind !== "run") await deleteTranscript(ctx, conversation.id);
  const { kind, ownerId, memberIds, sourceConversationId } = conversation;
  const gone: Participants = { kind, memberIds, ...(ownerId ? { ownerId } : {}), ...(sourceConversationId ? { sourceConversationId } : {}) };
  await ctx.docs.put(keys.messages(conversation.id), GONE_SK, gone, { expiresAt: ctx.now() + GONE_TTL_MS });
  for (;;) {
    const doc = await ctx.docs.get<Conversation>(keys.workspace, keys.conversation(conversation.id));
    if (!doc) break;
    try {
      await ctx.docs.transact(keys.workspace, [
        { type: "delete", sk: doc.sk, condition: { version: doc.version } },
        inboxWork(doc.version + 1, null, doc.data),
      ]);
      break;
    } catch (error) {
      if (!(error instanceof ConditionFailedError)) throw error;
    }
  }
  scheduleInbox(ctx, conversation.id);
  const indexKeys: string[] = [];
  if (conversation.kind === "direct" && conversation.botIds.length === 1) {
    const botId = conversation.botIds[0]!;
    if (conversation.ownerId) indexKeys.push(directIndexFor(conversation.ownerId, botId));
    else indexKeys.push(directIndex(botId), directIndexFor("service", botId));
  } else if (conversation.kind === "bot-dm" && conversation.botIds.length === 2) {
    const [from, to] = conversation.botIds as [string, string];
    indexKeys.push(conversation.sourceConversationId ? botDmIndexFor(from, to, conversation.sourceConversationId) : botDmIndex(from, to));
  }
  for (const indexSk of indexKeys) {
    const index = await ctx.docs.get<{ conversationId: string }>(keys.workspace, indexSk);
    if (index?.data.conversationId === conversation.id) {
      await ctx.docs.delete(keys.workspace, indexSk, { condition: { version: index.version } }).catch((error) => {
        if (!(error instanceof ConditionFailedError)) throw error;
      });
    }
  }
}

// --- Messages -----------------------------------------------------------------

type StoredMessage = Message & { partsObject?: string };

/**
 * `fresh`: the message's id was just made, so it is written as new without first reading it
 * (when it does exist after all, the write fails its condition and is retried the usual way).
 */
/**
 * `conversation`: the conversation as the caller just read it (null: it does not exist), so a new
 * message's inbox marker takes its readers from it instead of reading it again.
 */
export async function putMessage(ctx: AppContext, message: Message, options: { lock?: TurnLock; updated?: boolean; touch?: boolean; version?: number; with?: TransactOp[]; fresh?: boolean; conversation?: Conversation | null } = {}) {
  let stored: StoredMessage = message;
  if (Buffer.byteLength(JSON.stringify(message)) > MAX_DOC_BYTES) {
    const partsObject = keys.messageParts(message.conversationId, newId("parts", ctx.now()));
    await ctx.objects.put(partsObject, Buffer.from(JSON.stringify(message.parts)), { contentType: "application/json" });
    stored = { ...message, parts: [], partsObject };
  }
  const pk = keys.messages(message.conversationId);
  const sk = keys.message(message.id);
  for (let attempt = 0; ; attempt++) {
    const current = attempt === 0 && options.fresh && options.version === undefined ? null : await ctx.docs.get<StoredMessage>(pk, sk);
    const version = options.version ?? current?.version;
    const data = current ? { ...stored, pinned: current.data.pinned } : stored;
    const write = { type: "put" as const, sk, data, condition: version === undefined ? "absent" as const : { version }, expiresAt: current?.expiresAt };
    try {
      const ops: TransactOp[] = [write, ...(options.with ?? [])];
      if (!current && !options.updated) {
        const conversation = options.conversation !== undefined ? options.conversation : await getConversation(ctx, message.conversationId);
        const audience = conversation ? await readers(conversation, id => getConversation(ctx, id)) : [];
        ops.push({ type: "put", sk: keys.inboxPending(message.id), data: { readers: audience, touch: options.touch }, condition: "absent" });
      }
      if (options.lock) ops.push({ type: "check", sk: options.lock.holder, condition: "exists" });
      if (ops.length > 1) await ctx.docs.transact(pk, ops);
      else await ctx.docs.put(pk, sk, data, write);
      // An older oversized answer keeps its approval parts in object storage.
      // Reconcile against the remaining transcript when that answer is replaced.
      const replacedApproval = current?.data.partsObject
        ? current.data.role === "assistant"
        : !!current && !!approvalOf(current.data);
      return { inserted: !current, replacedApproval };
    } catch (error) {
      if (!(error instanceof ConditionFailedError) || options.version !== undefined || attempt >= 7) throw error;
      // The lock check also uses ConditionFailedError. Retry only a message race.
      if ((await ctx.docs.get(pk, sk))?.version === version) throw error;
    }
  }
}

async function hydrate(ctx: AppContext, stored: StoredMessage): Promise<Message> {
  if (!stored.partsObject) return stored;
  const { partsObject, ...message } = stored;
  const object = await ctx.objects.get(partsObject);
  if (!object) throw new Error("The stored message content is missing.");
  return { ...message, parts: JSON.parse(new TextDecoder().decode(await object.bytes())) };
}

/**
 * Why a listed message's content could not be shown. `missing` and `damaged` are permanent (the
 * offloaded parts object is gone, or is not a list of parts that each have a `type`); `failed` is a read error that may pass.
 */
export type UnavailableReason = "missing" | "damaged" | "failed";
export const UNAVAILABLE_PART = "data-botyard-unavailable";

/**
 * The stored parts shape, with the `type` every UI message part has (member redaction and the
 * client switch on it). Unknown part types stay: they are records like any other.
 */
const StoredParts = Message.shape.parts.refine(
  (parts) => parts.every((part) => typeof part.type === "string"),
  "Every part needs a type.",
);

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * Like `hydrate`, for a transcript a person reads: an answer whose offloaded content cannot be
 * read comes back with only an `UNAVAILABLE_PART` saying so, so one bad message does not hide the
 * rest of its page. Never hand the result to a model or write it back: model prompts, approvals,
 * compaction and edits keep using `hydrate`, which throws.
 */
async function hydrateForReading(ctx: AppContext, stored: StoredMessage): Promise<Message> {
  if (!stored.partsObject) return stored;
  const { partsObject, ...message } = stored;
  let reason: UnavailableReason;
  let text: string | undefined;
  try {
    const object = await ctx.objects.get(partsObject);
    if (object) text = new TextDecoder().decode(await object.bytes());
    reason = "missing";
  } catch {
    // Not logged: a store's error text can carry request details (URLs, headers). The ids and the reason are enough.
    reason = "failed";
  }
  if (text !== undefined) {
    const parts = StoredParts.safeParse(parseJson(text));
    if (parts.success) return { ...message, parts: parts.data };
    reason = "damaged";
  }
  ctx.log("chat", "stored message content is unavailable", { conversationId: message.conversationId, messageId: message.id, reason });
  return { ...message, parts: [{ type: UNAVAILABLE_PART, data: { reason } }] };
}

export async function getMessage(ctx: AppContext, conversationId: string, id: string): Promise<{ message: Message; version: number } | null> {
  const doc = await ctx.docs.get<StoredMessage>(keys.messages(conversationId), keys.message(id));
  return doc ? { message: await hydrate(ctx, doc.data), version: doc.version } : null;
}

export async function pageMessages(
  ctx: AppContext,
  conversationId: string,
  options: { limit: number; cursor?: string; latest: boolean; forReading?: boolean },
): Promise<{ items: Message[]; cursor?: string }> {
  const page = await ctx.docs.query<StoredMessage>(keys.messages(conversationId), {
    prefix: MESSAGE_PREFIX,
    limit: options.limit,
    reverse: options.latest,
    ...(options.cursor ? { cursor: options.cursor } : {}),
  });
  const load = options.forReading ? hydrateForReading : hydrate;
  const items = await Promise.all(page.items.map(doc => load(ctx, doc.data)));
  if (options.latest) items.reverse();
  return page.cursor ? { items, cursor: page.cursor } : { items };
}

/** The newest `limit` messages, oldest first. */
export async function recentMessages(ctx: AppContext, conversationId: string, limit = 200): Promise<Message[]> {
  return (await pageMessages(ctx, conversationId, { limit, latest: true })).items;
}

/**
 * Every message after the newest assistant message, oldest first, however many there are:
 * unlike `recentMessages`, never cut off at a page.
 */
export async function messagesSinceAnswer(ctx: AppContext, conversationId: string): Promise<Message[]> {
  const newestFirst: Message[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await pageMessages(ctx, conversationId, { limit: 100, latest: true, ...(cursor ? { cursor } : {}) });
    for (const message of [...page.items].reverse()) {
      if (message.role === "assistant") return newestFirst.reverse();
      newestFirst.push(message);
    }
    if (!page.cursor) return newestFirst.reverse();
    cursor = page.cursor;
  }
}

export function messageText(message: Pick<Message, "parts">): string {
  return message.parts
    .filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => part.text as string)
    .join("\n\n")
    .trim();
}

export function preview(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > 200 ? `${flat.slice(0, 199)}…` : flat;
}

/** One-line preview for a message: its text, or a short label when it carries only attachments. */
export function messagePreview(message: Pick<Message, "parts">): string {
  const text = preview(messageText(message));
  if (text) return text;
  const files = message.parts.filter((part) => part.type === "file");
  if (!files.length) return "";
  if (files.every((part) => typeof part.mediaType === "string" && part.mediaType.startsWith("image/"))) {
    return files.length === 1 ? "Image" : `${files.length} images`;
  }
  if (files.length === 1) {
    const name = typeof files[0]!.filename === "string" ? preview(files[0]!.filename) : "";
    return name || "Attachment";
  }
  return `${files.length} attachments`;
}

/** Keeps appends ordered even if the previous writer's clock was ahead. */
export async function nextMessageId(ctx: AppContext, lock: TurnLock | string, proposed = newId("msg", ctx.now())): Promise<string> {
  const conversationId = typeof lock === "string" ? lock : lock.conversationId;
  const page = await ctx.docs.query(keys.messages(conversationId), { prefix: MESSAGE_PREFIX, reverse: true, limit: 1 });
  const last = page.items[0]?.sk.slice(MESSAGE_PREFIX.length);
  if (!last || proposed > last || !/^msg_[0-9a-hjkmnp-tv-z]{26}$/.test(last)) return proposed;
  return "msg_" + idTimePart(idTime(last) + 1) + proposed.slice(-16);
}

function approvalOf(message: Message): Conversation["awaitingApproval"] {
  const requested = message.parts.filter(part => part.state === "approval-requested" &&
    typeof part.type === "string" && (part.type === "dynamic-tool" || part.type.startsWith("tool-")));
  if (!requested.length) return undefined;
  const continuation = message.parts.find(p => p.type === "data-botyard-continuation")?.data as
    | { generation?: number; background?: { generation?: number; expiresAt?: number; run?: { source?: NonNullable<Conversation["awaitingApproval"]>["source"] } } }
    | undefined;
  const bg = continuation?.background;
  if (!bg) {
    return {
      since: message.createdAt,
      ...(message.author.type === "bot" && { botId: message.author.botId }),
      ...(requested.length > 1 ? { count: requested.length } : {}),
    };
  }
  return {
    since: message.createdAt,
    ...(message.author.type === "bot" && { botId: message.author.botId }),
    kind: "tool_approval",
    ...(bg.generation !== undefined ? { generation: bg.generation } : {}),
    ...(bg.expiresAt !== undefined ? { expiresAt: bg.expiresAt } : {}),
    count: requested.length,
    ...(bg.run?.source ? { source: bg.run.source } : {}),
  };
}

/**
 * The newest approval still open, looked for among recent messages only. A new user message denies the
 * open approvals in the last few messages (expirePendingApprovals), so an older one cannot be waiting.
 */
export async function newestApproval(ctx: AppContext, id: string) {
  const page = await ctx.docs.query<StoredMessage>(keys.messages(id), { prefix: MESSAGE_PREFIX, reverse: true, limit: 50 });
  for (const { data } of page.items) {
    if (data.role !== "assistant") continue;
    const approval = approvalOf(await hydrate(ctx, data));
    if (approval) return approval;
  }
  return undefined;
}

/**
 * Stores a message, moves the conversation's activity marker, and publishes the events:
 * `message.created` for a new message, `message.updated` when `updated` says it replaces a stored one.
 */
export async function recordMessage(ctx: AppContext, message: Message, options: { touch?: boolean; lock?: TurnLock; updated?: boolean; version?: number; with?: TransactOp[] } = {}): Promise<Message> {
  // Read beside the id ordering below: the new message's inbox marker and the conversation change both use it.
  const conversationDoc = ctx.docs.get<Conversation>(keys.workspace, keys.conversation(message.conversationId));
  // Settled here too, so a failure below never leaves it rejected and unobserved.
  conversationDoc.catch(() => undefined);
  // Assistant IDs are allocated before streaming so the client sees the same ID.
  if (options.lock && !options.updated && message.role !== "assistant") {
    const ordered = await nextMessageId(ctx, options.lock, message.id);
    if (ordered !== message.id && !await ctx.docs.get(keys.messages(message.conversationId), keys.message(message.id))) {
      // A client can retry the proposed ID even after successful delivery.
      // Keep the alias for the transcript's lifetime. deleteTranscript removes both.
      const aliasKey = keys.orderedMessage(message.id);
      const alias = await ctx.docs.get<{ id: string }>(keys.messages(message.conversationId), aliasKey);
      if (!alias) {
        options = { ...options, with: [...(options.with ?? []),
          { type: "put", sk: aliasKey, data: { id: ordered }, condition: "absent" }] };
      }
      message = { ...message, id: alias?.data.id ?? ordered };
    }
  }
  const known = await conversationDoc;
  const { replacedApproval } = await putMessage(ctx, message, { ...options, fresh: !options.updated, conversation: known?.data ?? null });
  const pending = approvalOf(message);
  // Approval decisions and continuations hold the conversation turn lock.
  // On resolution an older message, including one from before inboxes existed,
  // may still need a decision.
  const resolving = replacedApproval && !pending;
  const approval = resolving ? await newestApproval(ctx, message.conversationId) : pending;
  const touch = options.touch !== false;
  const summary = messagePreview(message);
  await changeConversation(ctx, message.conversationId, current => {
    const next = { ...current };
    if (approval) {
      if (resolving || !next.awaitingApproval || approval.since >= next.awaitingApproval.since) next.awaitingApproval = approval;
    } else if (resolving) {
      delete next.awaitingApproval;
    }
    if (touch) {
      next.lastMessageAt = Math.max(current.lastMessageAt ?? 0, message.createdAt);
      if (summary && message.createdAt >= (current.lastMessageAt ?? 0)) next.lastMessagePreview = summary;
      if (!options.updated) next.review = { ...current.review, pending: (current.review?.pending ?? 0) + 1 };
      next.updatedAt = ctx.now();
    }
    return next;
  }, message, known ?? undefined).catch(error => {
    if (!(error instanceof HttpError && error.status === 404)) throw error;
  });
  ctx.events.publish({ type: options.updated ? "message.updated" : "message.created", conversationId: message.conversationId, messageId: message.id });
  return message;
}

// --- Messages sent while a turn is running -------------------------------------


/**
 * A message a person sent while a bot was answering. It waits here, in the
 * shared store, so that whichever process runs the turn can take it at its
 * next step. It becomes a stored `Message` exactly once: at the place in the
 * conversation where a bot first saw it.
 */
export interface WaitingMessage {
  /** Time-ordered; also the id of the steering part in the turn's stream. */
  id: string;
  /** The id the client gave the message, for matching its optimistic copy. */
  clientId: string;
  /** Text and file parts, as sent. */
  parts: Message["parts"];
  /** Who sent it. Kept whole because a turn the message starts later answers this person. */
  viewer: Viewer;
  /**
   * `steer`: hand it to the running turn at its next step. `queue`: after the
   * bot has finished its current answer.
   */
  mode: "steer" | "queue";
  /** Bots the message names (`mentions`, else @Names), in order. Group chats only. */
  addressed: string[];
  useComputer: boolean;
  /** When true, store this message when the running turn settles without steering or starting a new turn. */
  noReply?: boolean;
  createdAt: number;
}

// The JPEG already lives in object storage. Its base64 copy can exceed the document limit.
type StoredWaitingMessage = WaitingMessage & { handbackImageId?: string };

export function handbackImagePart(id: string, jpeg: Uint8Array) {
  const url = `data:image/jpeg;base64,${Buffer.from(jpeg.buffer, jpeg.byteOffset, jpeg.byteLength).toString("base64")}`;
  return { type: "file", mediaType: "image/jpeg", filename: `${id}.jpg`, url };
}

async function hydrateWaiting(ctx: AppContext, conversationId: string, stored: StoredWaitingMessage): Promise<WaitingMessage> {
  if (!stored.handbackImageId) return stored;
  const { handbackImageId, ...waiting } = stored;
  const image = await ctx.objects.get(keys.messageParts(conversationId, handbackImageId));
  if (!image) throw new Error("The browser handback image is missing.");
  return { ...waiting, parts: [...waiting.parts, handbackImagePart(handbackImageId, await image.bytes())] };
}

/**
 * Leaves a message for the running turn. False when no turn holds the
 * conversation any more (the caller then starts a turn itself), or when a write
 * in `with_` failed its condition (the caller tells which). The check and
 * the write are one transaction, so a message is never left behind a turn
 * that has already released the conversation.
 */
export async function acceptWaiting(ctx: AppContext, conversationId: string, waiting: StoredWaitingMessage, with_: TransactOp[] = []): Promise<boolean> {
  try {
    await ctx.docs.transact(keys.messages(conversationId), [
      { type: "check", sk: LOCK_SK, condition: "exists" },
      { type: "put", sk: waitingKey(waiting.id), data: waiting, condition: "absent" },
      ...with_,
    ]);
    return true;
  } catch (error) {
    if (error instanceof ConditionFailedError) return false;
    throw error;
  }
}

// --- Messages a client sends again -----------------------------------------------

const SENT_PREFIX = "sent#";
/** Long enough to cover a resend after a lost response, a restart, or a phone that was offline for days. */
const SENT_TTL_MS = 7 * 24 * 60 * 60_000;

/**
 * A person's message, by the id their client gave it (`ChatRequest.message.id`). It is
 * written in the same transaction that accepts the message (as waiting or stored), on the
 * condition that it is absent, so the same message from the same person is taken once,
 * whichever process gets it and whenever it is sent again.
 */
export interface SentRecord {
  clientId: string;
  userId: string;
  /** Set when it was accepted as a waiting message; it is stored later under a new id. */
  waitingId?: string;
  /** SHA-256 of what was sent (parts and choices): a resend must match it to be taken for the same message. */
  fingerprint: string;
  at: number;
}

/** Scoped to the sender: another person reusing an id neither collides with nor reads this one. */
function sentKey(userId: string, clientId: string): string {
  return SENT_PREFIX + createHash("sha256").update(`${userId}\n${clientId}`).digest("hex");
}

/** The write that claims a client id; add it to the transaction that accepts the message. */
export function claimSent(ctx: AppContext, record: SentRecord): TransactOp {
  return { type: "put", sk: sentKey(record.userId, record.clientId), data: record, condition: "absent", expiresAt: ctx.now() + SENT_TTL_MS };
}

export async function findSent(ctx: AppContext, conversationId: string, userId: string, clientId: string): Promise<SentRecord | null> {
  return (await ctx.docs.get<SentRecord>(keys.messages(conversationId), sentKey(userId, clientId)))?.data ?? null;
}

export async function getWaiting(ctx: AppContext, conversationId: string, waitingId: string): Promise<WaitingMessage | null> {
  const doc = await ctx.docs.get<StoredWaitingMessage>(keys.messages(conversationId), waitingKey(waitingId));
  return doc ? hydrateWaiting(ctx, conversationId, doc.data) : null;
}

/** The client id a stored or waiting message was sent with. */
export function clientIdOf(message: Pick<Message, "parts">): string | undefined {
  const data = message.parts.find((part) => part.type === "data-botyard-client-id")?.data;
  return typeof data === "string" ? data : undefined;
}

/** Waiting messages, oldest first. */
export async function listWaiting(ctx: AppContext, conversationId: string): Promise<WaitingMessage[]> {
  const waiting = (await queryAll<StoredWaitingMessage>(ctx.docs, keys.messages(conversationId), { prefix: WAITING_PREFIX })).map((doc) => doc.data);
  if (!waiting.some((message) => message.handbackImageId)) return waiting;
  return Promise.all(waiting.map((message) => hydrateWaiting(ctx, conversationId, message)));
}

/** A waiting message in the shape of a stored one. `id` is still its waiting id. */
export function waitingAsMessage(conversationId: string, waiting: WaitingMessage): Message {
  return {
    id: waiting.id,
    conversationId,
    author: { type: "user" },
    role: "user",
    userId: waiting.viewer.userId,
    parts: [...waiting.parts, { type: "data-botyard-client-id", data: waiting.clientId }],
    meta: {},
    createdAt: waiting.createdAt,
  };
}

/**
 * Turns a waiting message into a stored one, at the end of the conversation as
 * it stands. It keeps the time it was sent; its id is given now, so it sorts
 * where the bot saw it. Removing it from the waiting list and storing it are
 * one transaction: it is stored once or not at all.
 */
export async function storeWaiting(ctx: AppContext, lock: TurnLock, waiting: WaitingMessage): Promise<Message> {
  return recordMessage(ctx, { ...waitingAsMessage(lock.conversationId, waiting), id: newId("msg", ctx.now()) }, {
    lock,
    with: [{ type: "delete", sk: waitingKey(waiting.id), condition: "exists" }],
  });
}

// --- Turn lock -----------------------------------------------------------------

export interface TurnLock {
  readonly conversationId: string;
  /** Aborts when the lock is lost, or when someone asked for the turn to stop (`requestStop`). */
  readonly signal: AbortSignal;
  readonly holder: string;
  /**
   * Records which bot is answering under this lock (null: none right now), for `turnState`. Resolves once
   * stored. Each change, to another bot or to none, starts a new answer id. If the write fails or the lock
   * is lost first, `signal` aborts, and the call rejects when it was starting an answer.
   * @param computer the person's choice about the computer the turn runs with; absent when no computers are set up.
   */
  answering(botId: string | null, computer?: boolean): Promise<void>;
  release(): Promise<void>;
}

export class TurnInProgressError extends HttpError {
  constructor() {
    super(409, "turn_in_progress", "A bot is still answering in this conversation. Try again when it has finished.");
  }
}

const lockReleaseListeners = new WeakMap<AppContext, Set<(conversationId: string) => void>>();

/** Subscribes to in-process turn-lock releases on this AppContext, called after the lock document is removed. */
export function onTurnLockReleased(ctx: AppContext, listener: (conversationId: string) => void): () => void {
  let set = lockReleaseListeners.get(ctx);
  if (!set) lockReleaseListeners.set(ctx, set = new Set());
  set.add(listener);
  return () => {
    set?.delete(listener);
    if (set?.size === 0) lockReleaseListeners.delete(ctx);
  };
}

function notifyTurnLockReleased(ctx: AppContext, conversationId: string): void {
  const listeners = lockReleaseListeners.get(ctx);
  if (!listeners) return;
  for (const listener of [...listeners]) {
    try {
      listener(conversationId);
    } catch {
      // A broken listener must not break lock release.
    }
  }
}

const STOP_TTL_MS = 10 * 60_000;

interface LockRecord {
  owner: string;
  at: number;
  /** Absent on locks written by a server from before stop requests existed. */
  holder?: string;
  /** Changes with each answer under the lock, so a stop can name one answer. */
  answer?: string;
  botId?: string;
  /** The person's choice about the computer the answering turn runs with; absent when no computers are set up. */
  computer?: boolean;
}

interface StopRecord {
  holder: string;
  /** Only on answer stops (`answerStopKey`). */
  answer?: string;
  /** Who asked (a user id). */
  by: string;
  at: number;
}

/**
 * Takes the conversation's turn lock, or returns null when it is held. The
 * lock expires after `ttlMs` so a crashed process cannot block a conversation
 * forever; the holder renews it until it releases.
 *
 * The holder also watches for a stop request: `requestStop` writes one into
 * the conversation's partition and publishes `conversation.changed`, which
 * reaches every server process (lib/events.ts). Each renewal looks again, so
 * a stop still arrives when that event is lost.
 */
export async function tryLock(ctx: AppContext, conversationId: string, ttlMs: number, owner: string): Promise<TurnLock | null> {
  const pk = keys.messages(conversationId);
  // Document versions restart at one after expiry. A unique companion key
  // fences renewal and release even when the next holder has the same version.
  const holder = keys.turnHolder(newId("turn", ctx.now()));
  let answer = newId("answer", ctx.now());
  let botId: string | undefined;
  let computer: boolean | undefined;
  const ended = new AbortController();
  let released = false;
  let lost = false;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let renew: ReturnType<typeof setInterval> | undefined;
  const lockLost = () => new Error("The conversation lock was lost.");
  // Settles pending `answering` calls once the lock is lost or released, whatever write they wait behind.
  let onEnd!: (error: Error) => void;
  const whenEnded = new Promise<never>((_resolve, reject) => { onEnd = reject; });
  whenEnded.catch(() => undefined);
  const loseLock = () => {
    if (lost) return;
    lost = true;
    clearInterval(renew);
    clearTimeout(expiry);
    ended.abort(new DOMException("The conversation lock was lost.", "AbortError"));
    onEnd(lockLost());
  };
  const write = async (initial: boolean) => {
    const at = ctx.now();
    const condition = initial ? "absent" : "exists";
    const data: LockRecord = { owner, at, holder, answer, ...(botId ? { botId } : {}), ...(botId && computer !== undefined ? { computer } : {}) };
    await ctx.docs.transact(pk, [
      { type: "put", sk: LOCK_SK, data, condition, expiresAt: at + ttlMs },
      { type: "put", sk: holder, data: {}, condition, expiresAt: at + ttlMs },
    ]);
    if (released || lost) return;
    // Past the lease the store last confirmed, another server may hold the lock, whatever this one still waits on.
    clearTimeout(expiry);
    expiry = setTimeout(() => {
      if (released) return;
      ctx.log("chat", "a conversation lock ran out before it was renewed", { conversationId });
      loseLock();
    }, Math.max(0, at + ttlMs - ctx.now()));
    expiry.unref?.();
  };
  try {
    await write(true);
  } catch (error) {
    if (error instanceof ConditionFailedError) return null;
    throw error;
  }
  // Renewals and answering writes go one at a time, so an older answer never lands after a newer one.
  // A failed write is dealt with (`onFailure`, or losing the lock when it is gone) before any write
  // queued behind it runs, so none of them stores what the failed one was refused.
  let writes: Promise<unknown> = Promise.resolve();
  const rewrite = (onFailure: (error: unknown) => void) => {
    if (lost) return Promise.reject(lockLost());
    const run = writes.then(() => {
      if (lost) throw lockLost();
      return released ? undefined : write(false);
    });
    writes = run.catch((error) => {
      if (lost) return;
      if (error instanceof ConditionFailedError) loseLock();
      else onFailure(error);
    });
    return run;
  };
  const abortTurn = () => ended.abort(new DOMException("The turn was stopped.", "AbortError"));
  // Each record is looked at on its own, so one failed read never hides a stop the other found.
  const checkStop = () => {
    if (released || ended.signal.aborted) return;
    const asked = answer;
    const failed = (error: unknown) => ctx.log("chat", "could not look for a stop request", { conversationId, error: String(error) });
    ctx.docs.get<StopRecord>(pk, STOP_SK).then((turn) => {
      if (!released && turn?.data.holder === holder) abortTurn();
    }, failed);
    ctx.docs.get<StopRecord>(pk, answerStopKey(asked)).then((one) => {
      if (!released && answer === asked && one?.data.holder === holder) abortTurn();
    }, failed);
  };
  const unsubscribe = ctx.events.subscribe((event) => {
    if (event.type === "conversation.changed" && event.conversationId === conversationId && !event.messageOnly) checkStop();
  });
  let renewing = false;
  renew = setInterval(() => {
    if (renewing || released || lost) return;
    renewing = true;
    rewrite((error) => {
      if (released) return;
      ctx.log("chat", "could not renew a conversation lock", { conversationId, error: String(error) });
      loseLock();
    }).then(checkStop, () => undefined).finally(() => { renewing = false; });
  }, Math.max(1, Math.floor(ttlMs / 3)));
  renew.unref?.();
  return {
    conversationId,
    signal: ended.signal,
    holder,
    async answering(id, uses) {
      if (released) return;
      if (lost) {
        if (id) throw lockLost();
        return;
      }
      const next = id ? uses : undefined;
      if (botId === (id ?? undefined) && computer === next) return;
      if (botId !== (id ?? undefined)) answer = newId("answer", ctx.now());
      botId = id ?? undefined;
      computer = next;
      const started = answer;
      // A start the store did not take is refused, and the lock goes back to no bot answering: an
      // answer the lock does not show could not be stopped by its id. A failed clear is written
      // again by the next renewal; only a lock that is gone ends the turn.
      const refuse = () => {
        if (answer !== started) return;
        botId = undefined;
        computer = undefined;
        answer = newId("answer", ctx.now());
      };
      try {
        await Promise.race([rewrite(id ? refuse : () => undefined), whenEnded]);
      } catch (error) {
        if (!lost && !released) ctx.log("chat", "could not record the answering bot", { conversationId, error: String(error) });
        if (id) throw error;
      }
    },
    async release() {
      const wasReleased = released;
      released = true;
      clearInterval(renew);
      clearTimeout(expiry);
      onEnd(new Error("The conversation lock was released."));
      unsubscribe();
      await ctx.docs.transact(pk, [
        { type: "delete", sk: holder, condition: "exists" },
        { type: "delete", sk: LOCK_SK },
      ]).catch((error) => {
        if (!(error instanceof ConditionFailedError)) throw error;
      });
      if (!wasReleased) notifyTurnLockReleased(ctx, conversationId);
    },
  };
}

/**
 * Asks the turn running in a conversation to stop; false when none is running or `only` declines it.
 * `only` is asked about the turn read from the lock, and the request is written only while that turn
 * still holds the lock. A stop `only` approved is acted on only while that answer runs (it then ends
 * the turn), and is declined on locks without an answer id (written by older servers). The caller
 * checks who may ask.
 */
export async function requestStop(
  ctx: AppContext,
  conversationId: string,
  userId: string,
  only?: (turn: { botId?: string; answer: string }) => boolean | Promise<boolean>,
): Promise<boolean> {
  const pk = keys.messages(conversationId);
  const lock = await ctx.docs.get<LockRecord>(pk, LOCK_SK);
  if (!lock) return false;
  const { holder, botId, answer } = lock.data;
  if (typeof holder !== "string" || !HOLDER_ID.test(holder)) return false;
  let sk: string = STOP_SK;
  let stop: Omit<StopRecord, "by" | "at"> = { holder };
  if (only) {
    if (typeof answer !== "string" || !ANSWER_ID.test(answer)) return false;
    if (!(await only({ ...(typeof botId === "string" && botId ? { botId } : {}), answer }))) return false;
    sk = answerStopKey(answer);
    stop = { holder, answer };
  }
  const at = ctx.now();
  try {
    await ctx.docs.transact(pk, [
      { type: "check", sk: holder, condition: "exists" },
      { type: "put", sk, data: { ...stop, by: userId, at } satisfies StopRecord, expiresAt: at + STOP_TTL_MS },
    ]);
  } catch (error) {
    if (error instanceof ConditionFailedError) return false;
    throw error;
  }
  // The holder reads the request when it hears this (see `tryLock`).
  ctx.events.publish({ type: "conversation.changed", conversationId });
  return true;
}

/**
 * Whether a turn is running in a conversation, and which bot is answering. `botId` is
 * absent while no bot is (the responder is being chosen, or one bot has finished and the next has not begun).
 */
export async function turnState(ctx: AppContext, conversationId: string): Promise<{ active: boolean; botId?: string }> {
  const lock = await ctx.docs.get<LockRecord>(keys.messages(conversationId), LOCK_SK);
  if (!lock) return { active: false };
  return { active: true, ...(lock.data.botId ? { botId: lock.data.botId } : {}) };
}

/** The bot answering now and the computer choice its turn runs with, for telling which waiting messages it can take. */
export async function runningTurn(ctx: AppContext, conversationId: string): Promise<{ botId?: string; computer?: boolean } | null> {
  const lock = await ctx.docs.get<LockRecord>(keys.messages(conversationId), LOCK_SK);
  if (!lock) return null;
  return { ...(lock.data.botId ? { botId: lock.data.botId } : {}), ...(lock.data.computer !== undefined ? { computer: lock.data.computer } : {}) };
}

export async function isLocked(ctx: AppContext, conversationId: string): Promise<boolean> {
  return (await ctx.docs.get(keys.messages(conversationId), LOCK_SK)) !== null;
}

// --- Spend ------------------------------------------------------------------------

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export async function spentToday(ctx: AppContext, botId: string): Promise<number> {
  return (await ctx.docs.get<{ usd: number }>(keys.workspace, spendKey(botId, day(ctx.now()))))?.data.usd ?? 0;
}

export async function addSpend(ctx: AppContext, botId: string, usd: number): Promise<void> {
  const now = ctx.now();
  const sk = spendKey(botId, day(now));
  for (let attempt = 0; attempt < 8; attempt++) {
    const current = await ctx.docs.get<{ usd: number }>(keys.workspace, sk);
    try {
      await ctx.docs.put(keys.workspace, sk, { usd: (current?.data.usd ?? 0) + usd }, {
        condition: current ? { version: current.version } : "absent",
        expiresAt: now + 3 * 86_400_000,
      });
      return;
    } catch (error) {
      if (!(error instanceof ConditionFailedError)) throw error;
    }
  }
  ctx.log("chat", "could not record spend after several attempts", { botId });
}
