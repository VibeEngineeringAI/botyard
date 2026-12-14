import {
  ConditionFailedError, CONVERSATION_PAGE_MAX, CONVERSATION_PAGE_SIZE, decodeCursor, encodeCursor,
  inboxGroup, INBOX_WORKSPACE, KEY_PATTERN, keys, type Conversation, type Doc, type InboxEntry, type TransactOp, type Viewer,
} from "@botyard/core";
import { HttpError, type AppContext } from "../../context.ts";
import { SERVICE_VIEWER } from "../../lib/auth.ts";
import { deleteTranscript, finishRunRetirement, getConversation, listConversations, mayRead, ownerOf, type Participants } from "./store.ts";

const activity = (c: Conversation) => keys.inboxActivity(inboxGroup(c.kind), c.lastMessageAt ?? c.createdAt, c.id);
export const workPrefix = "inbox-work#";
const prefixFor = keys.inboxWorkPrefix;

type LoadConversation = (id: string) => Promise<Conversation | null>;

export async function readers(c: Participants, load: LoadConversation): Promise<string[]> {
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
  messageId?: string;
  messageReaders?: string[];
  /** A change of an existing conversation that leaves who may read it as it was (a message, a title). */
  sameReaders?: boolean;
}

function participants({ kind, ownerId, memberIds, sourceConversationId }: Conversation): Participants {
  return { kind, ownerId, memberIds, sourceConversationId };
}

export function inboxWork(revision: number, current: Conversation | null, previous?: Conversation, message?: { id: string; authorId?: string; readers?: string[] }): TransactOp {
  const id = (current ?? previous!).id;
  const data: Work = {
    id, revision, increment: !!message, authorId: message?.authorId, messageId: message?.id, messageReaders: message?.readers,
    ...(current && { current: participants(current), activitySk: activity(current) }),
    ...(previous && (!current || current.memberIds !== previous.memberIds) && { previous: participants(previous) }),
    ...(previous && current && !participantsChanged(participants(previous), participants(current)) && { sameReaders: true }),
  };
  return { type: "put", sk: keys.inboxWork(id, revision), data, condition: "absent" };
}

type Entry = InboxEntry & { revision?: number };

async function deliver(ctx: AppContext, work: Doc<Work>, person: string, remove: boolean) {
  const { id, revision, activitySk, increment, authorId } = work.data;
  const pk = keys.inbox(person);
  const sk = keys.inboxEntry(id);
  for (let attempt = 0; ; attempt++) {
    // Entry versions restart at one when a member leaves and rejoins. Fence
    // those lifetimes with one persistent generation per inbox. Read it strictly
    // before the entry: read the other way round, a leave and rejoin between the
    // two reads would pass the check below with the old lifetime's entry.
    const generation = await ctx.docs.get(pk, keys.inboxMembership);
    const entry = await ctx.docs.get<Entry>(pk, sk);
    if ((entry?.data.revision ?? -1) >= revision) return;
    // A surviving entry carries its revision; a concurrent removal after the
    // generation read fails the transaction below. Only an absent entry has
    // lost its revision and could be recreated by obsolete work.
    if (!entry && !remove && !(await ctx.docs.get(keys.workspace, work.sk))) return;
    const condition = generation ? { version: generation.version } : "absent" as const;
    const ops: TransactOp[] = [remove
      ? { type: "put", sk: keys.inboxMembership, data: {}, condition }
      : { type: "check", sk: keys.inboxMembership, condition }];
    if (entry && (remove || entry.data.activitySk !== activitySk)) ops.push({ type: "delete", sk: entry.data.activitySk });
    if (remove) {
      if (!entry) return;
      ops.push({ type: "delete", sk, condition: { version: entry.version } });
    } else {
      const unread = (entry?.data.unread ?? 0) + Number(increment && person !== authorId && person !== INBOX_WORKSPACE
        && (!work.data.messageReaders || work.data.messageReaders.includes(person)));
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


/** Whether who may read the conversation can have changed between two of its states. */
function participantsChanged(previous: Participants | undefined, current: Participants | undefined): boolean {
  if (!previous || !current) return true;
  return previous.kind !== current.kind || previous.ownerId !== current.ownerId || previous.sourceConversationId !== current.sourceConversationId
    || [...previous.memberIds].sort().join() !== [...current.memberIds].sort().join();
}

/** What a run of `drainInbox` passes did, announced once when they are done (`flushInbox`). */
interface Drained { applied: boolean; membersChanged: boolean }

async function drainInbox(ctx: AppContext, id: string, drained: Drained) {
  for (let more = true; more;) {
    // Two at a time: the second says whether to look again, so the last pass does not end on an empty read.
    // Work committed after this read schedules its own delivery (`flushInbox` runs the drain again).
    const { items } = await ctx.docs.query<Work>(keys.workspace, { prefix: prefixFor(id), limit: 2 });
    const work = items[0];
    if (!work) return;
    more = items.length > 1;
    const { current, previous } = work.data;
    // Work written before `sameReaders` existed says nothing about it unless it carries both states.
    if (!(work.data.sameReaders ?? !participantsChanged(previous, current))) drained.membersChanged = true;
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
    const results = await Promise.allSettled([...audience.map(person => deliver(ctx, work, person, false)),
      ...removed.map(person => deliver(ctx, work, person, true))]);
    for (const result of results) if (result.status === "rejected") throw result.reason;
    const messageId = work.data.messageId;
    if (messageId) {
      // An ID belongs to one transcript row for life. Clear its pending flag
      // before releasing the workspace receipt so a replay cannot reclaim it.
      const pk = keys.messages(id);
      try {
        await ctx.docs.delete(pk, keys.inboxPending(messageId), { condition: "exists" });
      } catch (error) {
        if (!(error instanceof ConditionFailedError)) throw error;
      }
    }
    try {
      const ops: TransactOp[] = [{ type: "delete", sk: work.sk, condition: { version: work.version } }];
      if (messageId) ops.push({ type: "delete", sk: keys.inboxCounting(id, messageId), condition: "exists" });
      await ctx.docs.transact(keys.workspace, ops);
      drained.applied = true;
    } catch (error) {
      if (!(error instanceof ConditionFailedError)) throw error;
    }
  }
}

interface Delivery { again: boolean; done: Promise<void>; created?: Conversation }
const deliveries = new WeakMap<AppContext, Map<string, Delivery>>();

export function flushInbox(ctx: AppContext, id: string): Promise<void> {
  let active = deliveries.get(ctx);
  if (!active) deliveries.set(ctx, active = new Map());
  const running = active.get(id);
  if (running) {
    running.again = true;
    return running.done;
  }
  const delivery = { again: false, done: Promise.resolve() };
  active.set(id, delivery);
  delivery.done = (async () => {
    const drained: Drained = { applied: false, membersChanged: false };
    try {
      do {
        delivery.again = false;
        try {
          await drainInbox(ctx, id, drained);
        } catch (error) {
          if (!delivery.again) throw error;
          ctx.log("chat", "Retrying inbox delivery.", { conversationId: id, error: String(error) });
        }
      } while (delivery.again);
    } finally {
      // Once for every pass of this delivery. Only activity: live-event filters need not check who may see it again.
      if (drained.applied) ctx.events.publish({ type: "conversation.changed", conversationId: id, ...(drained.membersChanged ? {} : { messageOnly: true as const }) });
      active.delete(id);
    }
  })();
  return delivery.done;
}

export function scheduleInbox(ctx: AppContext, id: string, created?: Conversation) {
  const done = flushInbox(ctx, id);
  const delivery = deliveries.get(ctx)?.get(id);
  if (created && delivery) delivery.created = created;
  void done.catch(error => {
    ctx.log("chat", "Could not update the inbox. Delivery will be retried.", { conversationId: id, error: String(error) });
  });
}

export async function inboxIdle(ctx: AppContext) {
  const active = deliveries.get(ctx);
  while (active?.size) await Promise.allSettled([...active.values()].map(job => job.done));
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
  const person = shared ? INBOX_WORKSPACE : viewer.userId;
  const pk = keys.inbox(person);
  const sk = keys.inboxEntry(c.id);
  await flushInbox(ctx, c.id);
  if (!(await ctx.docs.get(pk, sk))) {
    const doc = await ctx.docs.get<Conversation>(keys.workspace, keys.conversation(c.id));
    if (doc && (await readers(doc.data, id => getConversation(ctx, id))).includes(person)) await indexExisting(ctx, doc);
  }
  for (;;) {
    const generation = await ctx.docs.get(pk, keys.inboxMembership);
    const entry = await ctx.docs.get<Entry>(pk, sk);
    if (!entry) break; // Source group members can open a bot DM through its parent.
    try {
      await ctx.docs.transact(pk, [
        { type: "check", sk: keys.inboxMembership, condition: generation ? { version: generation.version } : "absent" },
        { type: "put", sk, data: { ...entry.data, unread: 0, readAt: ctx.now() }, condition: { version: entry.version } },
        { type: "put", sk: entry.data.activitySk, data: { conversationId: c.id, unread: 0 } },
      ]);
      break;
    } catch (error) {
      if (!(error instanceof ConditionFailedError)) throw error;
    }
  }
  ctx.events.publish({ type: "inbox.read", conversationId: c.id, userId: viewer.userId });
}

const migrationLists = new WeakMap<AppContext, { until: number; list: Promise<Map<string, Conversation>> }>();

export function watchMigrationList(ctx: AppContext) {
  return ctx.events.subscribe(event => {
    if (event.type === "conversation.changed") migrationLists.delete(ctx);
  });
}

function migrationList(ctx: AppContext) {
  const cached = migrationLists.get(ctx);
  if (cached && ctx.now() < cached.until) return cached.list;
  const scan = {
    until: Infinity,
    list: listConversations(ctx).then(all => {
      const byId = new Map(all.map(c => [c.id, c]));
      scan.until = ctx.now() + 5_000;
      return byId;
    }).catch(error => {
      if (migrationLists.get(ctx) === scan) migrationLists.delete(ctx);
      throw error;
    }),
  };
  migrationLists.set(ctx, scan);
  return scan.list;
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
  // A local caller may create a chat and immediately open their list before
  // its first inbox row exists. Only wait for matching pending creations.
  const creating = [...(deliveries.get(ctx)?.values() ?? [])].filter(({ created }) => created && matches(created)
    && (created.ownerId === person || created.memberIds?.includes(person) || !created.ownerId));
  await Promise.allSettled(creating.map(job => job.done));
  const complete = await ctx.docs.get<{ done?: boolean }>(keys.workspace, keys.inboxBackfill);
  if (!complete?.data.done) {
    const byId = await migrationList(ctx);
    const source = async (id: string) => byId.get(id) ?? null;
    const candidates = [...byId.values()].filter(matches).filter(c => !to || activity(c) < to);
    const included = await Promise.all(candidates.map(async c => (await readers(c, source)).includes(person) && await mayRead(c, viewer, source)));
    const sorted = candidates.filter((_, i) => included[i]).sort((a, b) => activity(a) > activity(b) ? -1 : 1);
    const page = sorted.slice(0, limit);
    // Cached candidates determine the page boundary only. Another process may
    // have removed a reader or changed the source of a bot DM since the scan.
    const loaded = await Promise.all(page.map(async snapshot => {
      const c = await load(snapshot.id);
      if (!c || activity(c) !== activity(snapshot) || !matches(c) || !(await readers(c, load)).includes(person)
        || !await mayRead(c, viewer, load)) return [];
      return [{ ...c, unread: shared ? 0 : (await ctx.docs.get<Entry>(pk, keys.inboxEntry(c.id)))?.data.unread ?? 0 }];
    }));
    return { items: loaded.flat(), ...(sorted.length > limit && { cursor: encodeCursor(activity(page.at(-1)!)) }) };
  }
  migrationLists.delete(ctx);
  const page = await ctx.docs.query<{ conversationId: string; unread: number }>(pk, { prefix, reverse: true, limit, to });
  const loaded = await Promise.all(page.items.map(async row => {
    const id = row.data.conversationId;
    const c = await load(id);
    if (!c || activity(c) !== row.sk || !matches(c) || !await mayRead(c, viewer, load)) return [];
    return [{ ...c, unread: shared ? 0 : row.data.unread }];
  }));
  return { items: loaded.flat(), ...(page.cursor && { cursor: encodeCursor(page.items.at(-1)!.sk) }) };
}
