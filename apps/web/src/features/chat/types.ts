import type { UIMessage } from "ai";
import type { Bot, Message, MessageAuthor } from "@botyard/core";

/**
 * Metadata carried on each chat message. Stored messages get it from
 * `author`/`meta`/`createdAt`; streamed messages from the stream's
 * `messageMetadata` (see apps/server/src/modules/chat/PROTOCOL.md).
 */
export interface ChatMeta {
  author?: MessageAuthor;
  /** Shorthand some streams send instead of `author`. */
  botId?: string;
  model?: string;
  fellBack?: boolean;
  createdAt?: number;
  trigger?: string;
  /** The answer stopped early (stored `meta.incomplete`, or the stream's `finish` metadata). */
  incomplete?: boolean;
}

export type ChatMessage = UIMessage<ChatMeta>;
export type ChatPart = ChatMessage["parts"][number];

/** A stored message in the shape `useChat` uses. */
export function toChatMessage(m: Message): ChatMessage {
  return {
    id: m.id,
    role: m.role,
    parts: m.parts as unknown as ChatPart[],
    metadata: {
      author: m.author,
      model: m.meta?.model,
      fellBack: m.meta?.fellBack,
      trigger: m.meta?.trigger,
      incomplete: m.meta?.incomplete,
      createdAt: m.createdAt,
    },
  };
}

export type ResolvedAuthor =
  | { type: "user" }
  | { type: "system" }
  | { type: "bot"; botId: string | undefined; bot: Bot | undefined };

/**
 * Who wrote a message. Assistant messages without a bot id fall back to
 * `fallbackBotId` (the only bot in a direct chat).
 */
export function resolveAuthor(m: ChatMessage, bots: ReadonlyMap<string, Bot>, fallbackBotId?: string): ResolvedAuthor {
  const a = m.metadata?.author;
  if (a?.type === "user" || (!a && m.role === "user")) return { type: "user" };
  if (a?.type === "system" || (!a && m.role === "system")) return { type: "system" };
  const botId = (a?.type === "bot" ? a.botId : undefined) ?? m.metadata?.botId ?? fallbackBotId;
  return { type: "bot", botId, bot: botId ? bots.get(botId) : undefined };
}

/** Plain text of a message's text parts. */
export function messageText(m: ChatMessage): string {
  return m.parts
    .filter((p): p is Extract<ChatPart, { type: "text" }> => p.type === "text")
    .map((p) => p.text)
    .join("\n");
}

/**
 * Merges stored history with live `useChat` messages, dropping live copies the
 * server already has. New records carry the originating client id. For older records, a live user message whose id the server
 * did not keep is matched by text against a stored user message from around
 * the same time (each stored message matches at most one live one).
 */
export function mergeMessages(history: ChatMessage[], live: ChatMessage[]): ChatMessage[] {
  const ids = new Set(history.map((m) => m.id));
  const liveIds = new Set(live.map(m => m.id));
  const unclaimed = history.filter(m => {
    if (m.role !== "user" || (m.metadata?.author && m.metadata.author.type !== "user")) return false;
    const correlation = m.parts.find(p => p.type === "data-botyard-client-id");
    if (correlation && "data" in correlation && typeof correlation.data === "string") {
      ids.add(correlation.data);
      return false;
    }
    return !liveIds.has(m.id);
  });
  const out = [...history];
  for (const m of live) {
    if (ids.has(m.id)) continue;
    if (m.role === "user") {
      const text = messageText(m);
      const sentAt = m.metadata?.createdAt ?? 0;
      const i = unclaimed.findIndex((h) => messageText(h) === text && Math.abs((h.metadata?.createdAt ?? 0) - sentAt) < 120_000);
      if (i >= 0) {
        unclaimed.splice(i, 1);
        continue;
      }
    }
    out.push(m);
  }
  return out;
}
