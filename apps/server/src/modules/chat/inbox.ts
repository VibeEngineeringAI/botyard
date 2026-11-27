import {
  ConditionFailedError, CONVERSATION_PAGE_MAX, CONVERSATION_PAGE_SIZE, decodeCursor, encodeCursor,
  inboxGroup, INBOX_WORKSPACE, KEY_PATTERN, keys, type Conversation, type Doc, type InboxEntry, type TransactOp, type Viewer,
} from "@botyard/core";
import { HttpError, type AppContext } from "../../context.ts";
import { SERVICE_VIEWER } from "../../lib/auth.ts";
import { deleteTranscript, finishRunRetirement, getConversation, listConversations, mayRead, ownerOf, type Participants } from "./store.ts";

const activity = (c: Conversation) => keys.inboxActivity(inboxGroup(c.kind), c.lastMessageAt ?? c.createdAt, c.id);
export const workPrefix = "inbox-work#";
const prefixFor = (id: string) => workPrefix + id + "#";

type LoadConversation = (id: string) => Promise<Conversation | null>;

async function readers(c: Participants, load: LoadConversation): Promise<string[]> {
  if (c.kind === "direct" || c.kind === "group") {
    return c.ownerId ? [...new Set([c.ownerId, ...(c.memberIds ?? [])])] : [INBOX_WORKSPACE];
  }
  const owner = await ownerOf(c, load);
  if (owner) return [owner];
  return await mayRead(c, SERVICE_VIEWER, load) ? [SERVICE_VIEWER.userId] : [];
}

// Commit delivery work beside the conversation. A crash or a failed inbox write
// can then be replayed without losing a message increment or a removed member.
interface Work {
  id: string;
  revision: number;
  activitySk?: string;
  current?: Participants;
  previous?: Participants;
  increment: boolean;
  authorId?: string;
}

function participants({ kind, ownerId, memberIds, sourceConversationId }: Conversation): Participants {
  return { kind, ownerId, memberIds, sourceConversationId };
}

export function inboxWork(revision: number, current: Conversation | null, previous?: Conversation, message?: { authorId?: string }): TransactOp {
  const id = (current ?? previous!).id;
  const data: Work = {
    id, revision, increment: !!message, authorId: message?.authorId,
    ...(current && { current: participants(current), activitySk: activity(current) }),
    ...(previous && (!current || current.memberIds !== previous.memberIds) && { previous: participants(previous) }),
  };
  return { type: "put", sk: prefixFor(id) + String(revision).padStart(16, "0"), data, condition: "absent" };
}

type Entry = InboxEntry & { revision?: number };

async function deliver(ctx: AppContext, work: Doc<Work>, person: string, remove: boolean) {
  const { id, revision, activitySk, increment, authorId } = work.data;
  const pk = keys.inbox(person);
  const sk = keys.inboxEntry(id);
  for (let attempt = 0; ; attempt++) {
    // Entry versions restart at one when a member leaves and rejoins. Fence
    // those lifetimes with one persistent generation per inbox.
    const generation = await ctx.docs.get(pk, "membership");
    const entry = await ctx.docs.get<Entry>(pk, sk);
    if ((entry?.data.revision ?? -1) >= revision) return;
    // Another worker may already have finished this work and a later removal.
    if (!(await ctx.docs.get(keys.workspace, work.sk))) return;
    const condition = generation ? { version: generation.version } : "absent" as const;
    const ops: TransactOp[] = [remove
      ? { type: "put", sk: "membership", data: {}, condition }
      : { type: "check", sk: "membership", condition }];
    if (entry && (remove || entry.data.activitySk !== activitySk)) ops.push({ type: "delete", sk: entry.data.activitySk });
    if (remove) {
      if (!entry) return;
      ops.push({ type: "delete", sk, condition: { version: entry.version } });
    } else {
      const unread = (entry?.data.unread ?? 0) + Number(increment && person !== authorId && person !== INBOX_WORKSPACE);
      const data: Entry = { ...entry?.data, conversationId: id, activitySk: activitySk!, revision, unread: Math.min(99, unread) };
      ops.push({ type: "put", sk: data.activitySk, data: { conversationId: id, unread: data.unread } },
        { type: "put", sk, data, condition: entry ? { version: entry.version } : "absent" });
    }
    try {
      await ctx.docs.transact(pk, ops);
      return;
    } catch (error) {
      if (!(error instanceof ConditionFailedError) || attempt >= 15) throw error;
    }
  }
}

export async function flushInbox(ctx: AppContext, id: string) {
  for (;;) {
    const [work] = (await ctx.docs.query<Work>(keys.workspace, { prefix: prefixFor(id), limit: 1 })).items;
    if (!work) return;
    const { current, previous } = work.data;
    if (!current && previous?.kind === "run") {
      await deleteTranscript(ctx, id);
      await finishRunRetirement(ctx, id);
    }
    const load = (sourceId: string) => getConversation(ctx, sourceId);
    const audience = current ? await readers(current, load) : [];
    const old = previous ? await readers(previous, load) : [];
    // A bot DM keeps its immutable source owner's id. Even if the source is
    // already gone, remove the entry that owner (or the service) used to have.
    const dm = previous?.kind === "bot-dm" ? previous : current?.kind === "bot-dm" ? current : undefined;
    if (dm) old.push(dm.ownerId ?? SERVICE_VIEWER.userId);
    const removed = [...new Set(old)].filter(person => !audience.includes(person));
    await Promise.all([...audience.map(person => deliver(ctx, work, person, false)),
      ...removed.map(person => deliver(ctx, work, person, true))]);
    await ctx.docs.delete(keys.workspace, work.sk);
  }
}

export async function syncInbox(ctx: AppContext, id: string) {
  try {
    await flushInbox(ctx, id);
  } catch (error) {
    ctx.log("chat", "Could not update the inbox. Delivery will be retried.", { conversationId: id, error: String(error) });
  }
}

// Backfill also serves mark-read during migration. Never supersede a live
// delivery at this revision, and never recreate work from an obsolete snapshot.
export async function indexExisting(ctx: AppContext, doc: Doc<Conversation>) {
  for (;;) {
    const op = inboxWork(doc.version, doc.data);
    try {
      await ctx.docs.transact(keys.workspace, [{ type: "check", sk: doc.sk, condition: { version: doc.version } }, op]);
      break;
    } catch (error) {
      if (!(error instanceof ConditionFailedError)) throw error;
      const latest = await ctx.docs.get<Conversation>(doc.pk, doc.sk);
      if (!latest || latest.version === doc.version) break;
      doc = latest;
    }
  }
  await flushInbox(ctx, doc.data.id);
}

export async function markRead(ctx: AppContext, c: Conversation, viewer: Viewer) {
  const shared = !c.ownerId && (c.kind === "direct" || c.kind === "group");
  const pk = keys.inbox(shared ? INBOX_WORKSPACE : viewer.userId);
  const sk = keys.inboxEntry(c.id);
  await flushInbox(ctx, c.id);
  if (!(await ctx.docs.get(pk, sk))) {
    const doc = await ctx.docs.get<Conversation>(keys.workspace, keys.conversation(c.id));
    if (doc) await indexExisting(ctx, doc);
  }
  for (;;) {
    const generation = await ctx.docs.get(pk, "membership");
    const entry = await ctx.docs.get<Entry>(pk, sk);
    if (!entry) break; // Source group members can open a bot DM through its parent.
    try {
      await ctx.docs.transact(pk, [
        { type: "check", sk: "membership", condition: generation ? { version: generation.version } : "absent" },
        { type: "put", sk, data: { ...entry.data, unread: 0, readAt: ctx.now() }, condition: { version: entry.version } },
        { type: "put", sk: entry.data.activitySk, data: { conversationId: c.id, unread: 0 } },
      ]);
      break;
    } catch (error) {
      if (!(error instanceof ConditionFailedError)) throw error;
    }
  }
  ctx.events.publish({ type: "conversation.changed", conversationId: c.id });
}

export async function listInbox(ctx: AppContext, viewer: Viewer, query: Record<string, string>) {
  const { kind, cursor } = query;
  if (kind !== undefined && kind !== "direct" && kind !== "group" && kind !== "bot-dm" && kind !== "run") {
    throw new HttpError(400, "invalid_request", "Choose a valid conversation kind.");
  }
  const limit = Number(query.limit ?? CONVERSATION_PAGE_SIZE);
  if (!Number.isInteger(limit) || limit < 1 || limit > CONVERSATION_PAGE_MAX) {
    throw new HttpError(400, "invalid_request", `Limit must be a whole number from 1 to ${CONVERSATION_PAGE_MAX}.`);
  }
  const shared = query.shared === "1";
  const person = shared ? INBOX_WORKSPACE : viewer.userId;
  const pk = keys.inbox(person);
  const group = inboxGroup(kind ?? "direct");
  const prefix = keys.inboxActivityPrefix(group);
  // A sort-key boundary remains valid if the backfill finishes between pages.
  const to = cursor ? decodeCursor(cursor) : undefined;
  if (to && (!to.startsWith(prefix) || !KEY_PATTERN.test(to))) throw new HttpError(400, "invalid_cursor", "Invalid conversation cursor.");
  const load = (id: string) => getConversation(ctx, id);
  const matches = (c: Conversation) => inboxGroup(c.kind) === group && (!kind || c.kind === kind)
    && shared === (!c.ownerId && (c.kind === "direct" || c.kind === "group"));
  const complete = await ctx.docs.get<{ done?: boolean }>(keys.workspace, keys.inboxBackfill);
  if (!complete?.data.done) {
    const all = await listConversations(ctx);
    const byId = new Map(all.map(c => [c.id, c]));
    const source = async (id: string) => byId.get(id) ?? null;
    const candidates = all.filter(matches).filter(c => !to || activity(c) < to);
    const included = await Promise.all(candidates.map(async c => (await readers(c, source)).includes(person) && await mayRead(c, viewer, source)));
    const sorted = candidates.filter((_, i) => included[i]).sort((a, b) => activity(a) > activity(b) ? -1 : 1);
    const items = await Promise.all(sorted.slice(0, limit).map(async c => ({
      ...c, unread: shared ? 0 : (await ctx.docs.get<Entry>(pk, keys.inboxEntry(c.id)))?.data.unread ?? 0,
    })));
    return { items, ...(sorted.length > limit && { cursor: encodeCursor(activity(items.at(-1)!)) }) };
  }
  const page = await ctx.docs.query<{ conversationId: string; unread: number }>(pk, { prefix, reverse: true, limit, to });
  const loaded = await Promise.all(page.items.map(async row => {
    const id = row.data.conversationId;
    const c = await load(id);
    if (!c || activity(c) !== row.sk || !matches(c) || !await mayRead(c, viewer, load)) return [];
    return [{ ...c, unread: shared ? 0 : row.data.unread }];
  }));
  return { items: loaded.flat(), ...(page.cursor && { cursor: encodeCursor(page.items.at(-1)!.sk) }) };
}
