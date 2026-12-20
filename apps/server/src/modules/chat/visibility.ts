/**
 * Which bots' messages a bot may read in a group chat.
 *
 * The person who started a group chose every bot in it, so each bot may answer
 * the person. What one bot writes reaches another bot's prompt only where the
 * two could talk anyway: same creator, or connected by both creators
 * (`mayMessage` in core). Otherwise the reader gets a placeholder in its place.
 * People's messages and Botyard's notes are always shown.
 */
import { differentCreators, keys, mayMessage, type Bot, type Checkpoint, type Message } from "@botyard/core";
import type { AppContext } from "../../context.ts";
import { MESSAGE_PREFIX } from "./store.ts";

/** May `reader` read what `author` wrote? A bot that no longer exists has no creator to have agreed, so no. */
export function seesBot(reader: Pick<Bot, "id" | "createdBy" | "canMessage" | "connectedBots">, author: Pick<Bot, "id" | "createdBy" | "canMessage" | "connectedBots"> | undefined): boolean {
  if (!author) return false;
  if (author.id === reader.id) return true;
  return !differentCreators(reader, author) || mayMessage(reader, author) || mayMessage(author, reader);
}

/** The bots that wrote some of `messages`. */
export function botAuthors(messages: Pick<Message, "author">[]): Set<string> {
  const ids = new Set<string>();
  for (const message of messages) if (message.author.type === "bot") ids.add(message.author.botId);
  return ids;
}

/** Of `authorIds`, those whose messages `reader` must not see. `bots`: every bot as it is now, by id. */
export function hiddenAuthors(reader: Bot, authorIds: Iterable<string>, bots: ReadonlyMap<string, Bot>): Set<string> {
  const hidden = new Set<string>();
  for (const id of authorIds) if (!seesBot(reader, bots.get(id))) hidden.add(id);
  return hidden;
}

/**
 * The prompt line that stands in for a hidden message, so the conversation still
 * reads coherently. It names nothing the reader could not already see (the bot is
 * listed as a member of the group).
 */
export function hiddenReplyText(authorName: string): string {
  return `[Botyard] A reply from ${authorName} is hidden: ${authorName}'s creator and your creator have not connected your two bots.`;
}

const coveredAuthors = new Map<string, ReadonlySet<string>>();
const MAX_REMEMBERED = 500;

/**
 * The bots that wrote any message a checkpoint's summary was written from: every
 * message up to and including `coversThrough` (the summaries before it are part of
 * its material). Messages are never edited or removed by compaction and their
 * authors never change, so the answer for a checkpoint is remembered.
 */
export async function checkpointAuthors(ctx: AppContext, checkpoint: Pick<Checkpoint, "id" | "conversationId" | "coversThrough">): Promise<ReadonlySet<string>> {
  const key = `${checkpoint.conversationId}/${checkpoint.id}`;
  const known = coveredAuthors.get(key);
  if (known) return known;
  const ids = new Set<string>();
  let cursor: string | undefined;
  do {
    // Document headers are enough: a message whose parts are in the object store keeps its author here.
    const page = await ctx.docs.query<Pick<Message, "author">>(keys.messages(checkpoint.conversationId), {
      prefix: MESSAGE_PREFIX,
      // '#' is the lowest key character, so this upper bound still includes `coversThrough` itself.
      to: keys.message(checkpoint.coversThrough) + "#",
      limit: 1000,
      ...(cursor ? { cursor } : {}),
    });
    for (const doc of page.items) if (doc.data.author?.type === "bot") ids.add(doc.data.author.botId);
    cursor = page.cursor;
  } while (cursor);
  if (coveredAuthors.size >= MAX_REMEMBERED) coveredAuthors.delete(coveredAuthors.keys().next().value!);
  coveredAuthors.set(key, ids);
  return ids;
}
