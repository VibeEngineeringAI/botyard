import { ConditionFailedError, keys, type Checkpoint, type Conversation, type Doc, type Message } from "@botyard/core";
import { HttpError, notFound, type AppContext } from "../../context.ts";
import { getMessage, MESSAGE_PREFIX } from "../chat/store.ts";

type Stored = Message & { partsObject?: string };
const PINS = "compaction#pins";
const PIN_LIMIT = 50;

export async function conversationDoc(ctx: AppContext, id: string) {
  const doc = await ctx.docs.get<Conversation>(keys.workspace, keys.conversation(id));
  if (!doc) throw notFound("Conversation");
  return doc;
}

export async function checkpoint(ctx: AppContext, id: string, pointer?: string) {
  if (!pointer) return undefined;
  return (await ctx.docs.get<Checkpoint>(keys.messages(id), keys.checkpoint(pointer)))?.data;
}

const invalidChain = () => new HttpError(409, "invalid_chain", "The checkpoint chain is incomplete.");

/** Up to this many links are followed one read at a time; longer walks page through the partition's checkpoints. */
const POINTER_WALK = 3;

/**
 * The checkpoints from the newest back, at most `limit` of them. A short walk
 * follows the pointers; a long one (the whole chain) reads the partition's
 * checkpoints with paged queries instead of one serial read per link.
 */
export async function chain(ctx: AppContext, conversation: Conversation, limit = Infinity) {
  const items: Checkpoint[] = [];
  const seen = new Set<string>();
  let pointer = conversation.latestCheckpointId;
  if (limit <= POINTER_WALK) {
    while (pointer && items.length < limit) {
      const item = await checkpoint(ctx, conversation.id, pointer);
      if (!item || seen.has(pointer)) throw invalidChain();
      seen.add(pointer);
      items.push(item);
      pointer = item.previousId;
    }
    return items;
  }
  // Checkpoints that lost the pointer race may sit beside the chain; they are never reached.
  const loaded = new Map<string, Checkpoint>();
  let cursor: string | undefined;
  let exhausted = !pointer;
  while (pointer && items.length < limit) {
    const item = loaded.get(pointer);
    if (item) {
      if (seen.has(pointer)) throw invalidChain();
      seen.add(pointer);
      items.push(item);
      pointer = item.previousId;
      continue;
    }
    if (exhausted) throw invalidChain();
    const page = await ctx.docs.query<Checkpoint>(keys.messages(conversation.id), { prefix: keys.checkpoint(""), reverse: true, limit: 100, cursor });
    for (const { data } of page.items) loaded.set(data.id, data);
    cursor = page.cursor;
    exhausted = !cursor;
  }
  return items;
}

async function* pages(ctx: AppContext, id: string, after?: string, through?: string) {
  let cursor: string | undefined;
  do {
    const page = await ctx.docs.query<Stored>(keys.messages(id), {
      prefix: MESSAGE_PREFIX, limit: 100, cursor,
      // '#' is the lowest permitted key character, so this excludes just the boundary.
      from: after && keys.message(after) + "#", to: through && keys.message(through) + "#",
    });
    yield page.items;
    cursor = page.cursor;
  } while (cursor);
}

export async function messages(ctx: AppContext, id: string, after?: string, through?: string) {
  const result: Message[] = [];
  for await (const page of pages(ctx, id, after, through)) {
    const hydrated = await Promise.all(page.map(async ({ data }) =>
      data.partsObject ? (await getMessage(ctx, id, data.id))?.message : data));
    for (const message of hydrated) if (message) result.push(message);
  }
  return result;
}

// Existing transcripts may predate the index. Bootstrap from document headers once,
// without opening parts objects. Every pin writer first obtains the same index.
async function pinIndex(ctx: AppContext, id: string): Promise<Doc<{ ids: string[] }>> {
  const pk = keys.messages(id);
  const existing = await ctx.docs.get<{ ids: string[] }>(pk, PINS);
  if (existing) return existing;
  const ids: string[] = [];
  for await (const page of pages(ctx, id)) {
    for (const { data } of page) if (data.pinned) ids.push(data.id);
  }
  try {
    return await ctx.docs.put(pk, PINS, { ids }, { condition: "absent" });
  } catch (error) {
    if (!(error instanceof ConditionFailedError)) throw error;
    return pinIndex(ctx, id);
  }
}

export async function context(ctx: AppContext, conversation: Conversation) {
  const id = conversation.id;
  const latest = await checkpoint(ctx, id, conversation.latestCheckpointId);
  if (!latest) return { checkpoint: undefined, messages: await messages(ctx, id), pinned: [] };
  const index = await pinIndex(ctx, id);
  const [later, pinned] = await Promise.all([
    messages(ctx, id, latest.coversThrough),
    Promise.all(index.data.ids.filter(key => key <= latest.coversThrough).map(key => getMessage(ctx, id, key))),
  ]);
  return { checkpoint: latest, messages: later, pinned: pinned.flatMap(doc => doc?.message.pinned ? [doc.message] : []) };
}

export async function setPin(ctx: AppContext, id: string, messageId: string, pinned: boolean) {
  const pk = keys.messages(id);
  const sk = keys.message(messageId);
  for (let attempt = 0; attempt < 12; attempt++) {
    const index = await pinIndex(ctx, id);
    const doc = await ctx.docs.get<Stored>(pk, sk);
    if (!doc) throw notFound("Message");
    const loaded = doc.data.partsObject ? await getMessage(ctx, id, messageId) : { message: doc.data, version: doc.version };
    if (!loaded || loaded.version !== doc.version) continue;
    let ids = index.data.ids.filter(key => key !== messageId);
    if (pinned) {
      if (ids.length >= PIN_LIMIT) {
        // Expired messages do not consume pin slots.
        const live = await Promise.all(ids.map(key => ctx.docs.get<Message>(pk, keys.message(key))));
        ids = live.flatMap(item => item?.data.pinned ? [item.data.id] : []);
        if (ids.length >= PIN_LIMIT) throw new HttpError(409, "pin_limit", "A conversation can have up to 50 pinned messages.");
      }
      ids.push(messageId);
      ids.sort();
    }
    try {
      await ctx.docs.transact(pk, [
        { type: "put", sk, data: { ...doc.data, pinned }, expiresAt: doc.expiresAt, condition: { version: doc.version } },
        { type: "put", sk: PINS, data: { ids }, condition: { version: index.version } },
      ]);
    } catch (error) {
      if (!(error instanceof ConditionFailedError)) throw error;
      continue;
    }
    ctx.events.publish({ type: "message.updated", conversationId: id, messageId });
    return { ...loaded.message, pinned };
  }
  throw new HttpError(409, "conflict", "The pinned messages changed. Please try again.");
}
