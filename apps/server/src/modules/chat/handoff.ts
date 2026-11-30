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
 * for the approval a bot may need before it calls message_bot by itself.
 *
 * It is not consent to more than the message itself allowed: the pick records the
 * message's computer choice, and a picked bot answers without its computer when the
 * person turned it off, whichever turn passes the message on.
 */
import { differentCreators, type Bot, type Message } from "@botyard/core";
import { HttpError } from "../../context.ts";
import { messageableBots, notAllowedToMessage } from "./tools.ts";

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

/**
 * The bots `requested` names that `bot` may message, in order, or a plain
 * refusal naming the first one it cannot reach.
 */
export function checkHandoffs(bot: Bot, allBots: Bot[], requested: readonly string[]): string[] {
  const ids = [...new Set(requested)];
  if (!ids.length) return [];
  const byId = new Map(allBots.map((b) => [b.id, b]));
  const reachable = new Set(messageableBots(bot, allBots).map((b) => b.id));
  for (const id of ids) {
    const target = byId.get(id);
    if (!target) throw new HttpError(400, "invalid_request", "A bot you mentioned no longer exists. Remove the mention and send again.");
    if (!reachable.has(id)) {
      throw new HttpError(
        400,
        "invalid_request",
        target.id === bot.id
          ? `${bot.name} is the bot in this chat already.`
          : target.archived
            ? `${notAllowedToMessage(bot, target)} Remove the mention, or restore ${target.name} first.`
            : differentCreators(bot, target)
            ? notAllowedToMessage(bot, target)
            : `${notAllowedToMessage(bot, target)} Change who it may message in its details.`,
      );
    }
  }
  return ids;
}

export function handoffPart(botIds: readonly string[], useComputer: boolean): { type: typeof HANDOFF_PART; data: { botIds: string[]; useComputer: boolean } }[] {
  return botIds.length ? [{ type: HANDOFF_PART, data: { botIds: [...botIds], useComputer } }] : [];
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
  /** The message's computer choice; absent on picks stored before it was recorded. */
  useComputer?: boolean;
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
  for (const message of recent) {
    if (message.role !== "user") continue;
    const parts = message.parts as LoosePart[];
    const text = parts.filter((p) => p.type === "text" && typeof p.text === "string").map((p) => p.text).join("\n").trim();
    const choice = (parts.find((p) => p.type === HANDOFF_PART)?.data as { useComputer?: unknown } | undefined)?.useComputer;
    const useComputer = typeof choice === "boolean" ? { useComputer: choice } : {};
    for (const botId of handoffsOf(parts)) if (!done.has(`${message.id} ${botId}`)) owed.push({ messageId: message.id, botId, text, ...useComputer });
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
export function handoffRequest(text: string): string {
  return `The person I am chatting with picked you to answer this (Botyard passed it on):\n\n${text}`;
}
