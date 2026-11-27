/**
 * Hand-offs a person asks for in a direct chat by picking bots with @ in the
 * composer. Botyard makes them itself, before the chat's bot answers: it passes
 * the person's message to each picked bot (through message_bot's bot-to-bot
 * chat) and stores the reply, or why there is none, as a Botyard note in the
 * chat. The chat's bot then answers with those replies in front of it.
 *
 * Done by the server, not by asking the model, so the bot that was picked is
 * the one that is asked, with every provider: a forced tool choice is not
 * honoured by every model (Claude with thinking turns it back into "auto").
 * A typed @Name that was not picked is left to the bot's judgment (prompt.ts).
 *
 * Picks ride on the stored user message as a data part, and each note names
 * the message and bot it answers. A note is written before the bot is asked and
 * completed after, so every pick gets exactly one note and each bot is asked at
 * most once, even when a turn is stopped or the server restarts part-way.
 *
 * Picking a bot is the person's own request to message it, so it does not wait
 * for the approval a bot may need before it calls message_bot by itself. Whether
 * the bot may message a pick at all (`mayMessage`) is checked when it is asked.
 */
import type { Bot, Message } from "@botyard/core";
import { HttpError } from "../../context.ts";

/** On a user message: the bots picked with @. */
export const HANDOFF_PART = "data-botyard-handoff";
/** On a Botyard note: which pick it answers, and where the bots talked. */
export const HANDOFF_RESULT_PART = "data-botyard-handoff-result";

export interface HandoffResult {
  /** The user message whose pick this answers. */
  for: string;
  botId: string;
  /**
   * `asking`: written just before the bot is asked, so a server that stops part-way never asks
   * it twice; the next turn settles it (`unsettledHandoffs`). `done`: the outcome is in the note.
   */
  state: "asking" | "done";
  ok: boolean;
  /** The bot-to-bot chat, when the message got there. */
  conversationId?: string;
}

/** At most this many bots can be picked in one message. */
const MAX_PICKS = 8;

/**
 * The bots a message picks, without repeats. Only picking the chat's own bot is refused here:
 * whether the bot may message each pick is decided when it is asked (`passOnHandoffs`), and a pick
 * it may not reach gets a note saying why. Refusing the message instead would strand it when it was
 * sent while the bot was answering, since sending it again would be refused the same way.
 */
export function checkHandoffs(bot: Bot, requested: readonly string[]): string[] {
  const ids = [...new Set(requested)];
  if (ids.includes(bot.id)) throw new HttpError(400, "invalid_request", `${bot.name} is the bot in this chat already.`);
  if (ids.length > MAX_PICKS) throw new HttpError(400, "invalid_request", `Pick at most ${MAX_PICKS} bots in one message.`);
  if (ids.some((id) => !/^[\w-]{1,64}$/.test(id))) throw new HttpError(400, "invalid_request", "A bot you mentioned does not exist. Remove the mention and send again.");
  return ids;
}

export function handoffPart(botIds: readonly string[]): { type: typeof HANDOFF_PART; data: { botIds: string[] } }[] {
  return botIds.length ? [{ type: HANDOFF_PART, data: { botIds: [...botIds] } }] : [];
}

type LoosePart = { type: string; data?: unknown; text?: string };

/** Bot ids a message's parts pick. */
export function handoffsOf(parts: readonly LoosePart[]): string[] {
  const out: string[] = [];
  for (const part of parts) {
    if (part.type !== HANDOFF_PART) continue;
    const ids = (part.data as { botIds?: unknown } | undefined)?.botIds;
    if (Array.isArray(ids)) for (const id of ids) if (typeof id === "string" && !out.includes(id)) out.push(id);
  }
  return out;
}

export interface OwedHandoff {
  messageId: string;
  botId: string;
  text: string;
  /** The message's attachments, passed on with its words. */
  files: Message["parts"][number][];
}

/** The id the sender's client gave a message, kept on messages that waited (store.ts `waitingAsMessage`). */
function clientIdOf(parts: readonly LoosePart[]): string | undefined {
  const part = parts.find((p) => p.type === "data-botyard-client-id");
  return typeof part?.data === "string" ? part.data : undefined;
}

/**
 * Picks in the person's messages since the bot last answered that have no
 * note yet, in the order they were made.
 */
export function owedHandoffs(messages: readonly Message[]): OwedHandoff[] {
  let start = messages.length;
  while (start > 0 && messages[start - 1]!.role !== "assistant") start--;
  const recent = messages.slice(start);
  const done = new Set<string>();
  for (const message of recent) {
    for (const part of message.parts as LoosePart[]) {
      if (part.type !== HANDOFF_RESULT_PART) continue;
      const result = part.data as Partial<HandoffResult> | undefined;
      if (result?.for && result.botId) done.add(`${result.for} ${result.botId}`);
    }
  }
  const owed: OwedHandoff[] = [];
  // A send retried after its answer was lost is stored twice under one client id: ask for the first only.
  const sent = new Set<string>();
  for (const message of recent) {
    if (message.role !== "user") continue;
    const parts = message.parts as LoosePart[];
    const clientId = clientIdOf(parts);
    if (clientId && sent.has(clientId)) continue;
    if (clientId) sent.add(clientId);
    const text = parts.filter((p) => p.type === "text" && typeof p.text === "string").map((p) => p.text).join("\n").trim();
    const files = message.parts.filter((p) => p.type === "file");
    for (const botId of handoffsOf(parts)) if (!done.has(`${message.id} ${botId}`)) owed.push({ messageId: message.id, botId, text, files });
  }
  return owed;
}

/** Notes left `asking` by a server that stopped before it finished a hand-off. */
export function unsettledHandoffs(messages: readonly Message[]): { note: Message; result: HandoffResult }[] {
  const out: { note: Message; result: HandoffResult }[] = [];
  for (const message of messages) {
    if (message.role !== "system") continue;
    for (const part of message.parts as LoosePart[]) {
      const result = part.type === HANDOFF_RESULT_PART ? (part.data as HandoffResult | undefined) : undefined;
      if (result?.state === "asking") out.push({ note: message, result });
    }
  }
  return out;
}

/** The Botyard note that answers one pick. */
export function handoffNote(conversationId: string, id: string, createdAt: number, text: string, result: HandoffResult): Message {
  return {
    id, conversationId, author: { type: "system" }, role: "system",
    parts: [{ type: "text", text }, { type: HANDOFF_RESULT_PART, data: result }], meta: {}, createdAt,
  };
}

/** What the picked bot is sent: the person's words, said to be theirs. */
export function handoffRequest(text: string, files = 0): string {
  const attached = files ? ` They attached ${files === 1 ? "a file, which is" : `${files} files, which are`} included.` : "";
  return `The person I am chatting with picked you to answer this (Botyard passed it on).${attached}\n\n${text}`;
}
