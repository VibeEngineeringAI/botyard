/**
 * Messages sent while a bot is answering (apps/server/src/modules/chat/PROTOCOL.md §15).
 *
 * The server answers such a message with `202 { waiting }` instead of a
 * stream. It then shows up in three places, in this order: this tab's outbox
 * (until the server has it), the `waiting` list of the messages route (until a
 * turn takes it), and finally in the thread: as a `steering-message` part of
 * the answer that is streaming, and as an ordinary stored message afterwards.
 */
import type { Bot, Message } from "@botyard/core";
import type { FileUIPart } from "ai";
import { ApiError, authedFetch } from "../../lib/api.ts";
import { apiUrl } from "../../lib/connection.ts";
import { toChatMessage, type ChatMessage, type ChatPart } from "./types.ts";

/** What the person chose for a message sent while a bot is answering. */
export type WhenBusy = "steer" | "queue";

/** A message this tab sent while a bot was answering. */
export interface Outgoing {
  clientId: string;
  text: string;
  /** Attachments, sent after the text as the composer orders them. */
  files?: FileUIPart[];
  mentions: string[];
  useComputer?: boolean | undefined;
  whenBusy: WhenBusy;
  createdAt: number;
  state: "sending" | "accepted" | "failed";
  /** The server's form, once accepted. */
  waiting?: Message;
  error?: string;
}

/** A message that no bot has read yet, as the thread shows it below the newest message. */
export interface PendingMessage {
  key: string;
  message: ChatMessage;
  state: "sending" | "waiting" | "failed";
  whenBusy: WhenBusy;
  /** Bots the server resolved the message to (group chats). */
  addressed: string[];
  /** The running turn will not take it (it chose differently about the computer): it gets a turn of its own afterwards. */
  ownTurn?: boolean;
  error?: string;
  /** Set for this tab's own failed message: the outbox entry to retry or drop. */
  clientId?: string;
}

type SteeringPart = { type: "steering-message"; id: string; parts: ChatPart[] };
const isSteering = (part: ChatPart): part is ChatPart & SteeringPart => (part as { type: string }).type === "steering-message";

const dataOf = (parts: readonly unknown[], type: string): unknown => (parts as { type?: string; data?: unknown }[]).find((p) => p.type === type)?.data;
export const clientIdOf = (parts: readonly unknown[]): string | undefined => {
  const data = dataOf(parts, "data-botyard-client-id");
  return typeof data === "string" ? data : undefined;
};
function waitingInfo(message: Message): { mode: WhenBusy; addressed: string[]; ownTurn: boolean } {
  const data = dataOf(message.parts, "data-botyard-waiting") as { mode?: string; addressed?: unknown; ownTurn?: unknown } | undefined;
  return {
    mode: data?.mode === "queue" ? "queue" : "steer",
    addressed: Array.isArray(data?.addressed) ? data.addressed.filter((id): id is string => typeof id === "string") : [],
    ownTurn: data?.ownTurn === true,
  };
}

/** `waiting` from the newest page of the messages route. */
export function waitingIn(page: unknown): Message[] {
  const waiting = (page as { waiting?: unknown } | undefined)?.waiting;
  return Array.isArray(waiting) ? (waiting as Message[]) : [];
}

/** Ids of waiting messages the streaming answer has already taken. */
function takenIds(live: ChatMessage[]): Set<string> {
  const ids = new Set<string>();
  for (const message of live) for (const part of message.parts) if (isSteering(part)) ids.add(part.id);
  return ids;
}

/**
 * The thread with each answer cut where the person's messages joined it: the
 * bot's parts, the message, the bot's further parts. This is how the server
 * stores a steered turn, so the thread does not change when the stream ends.
 * `sent` gives the messages as they were sent (time, author), by waiting id.
 */
export function splitSteered(messages: ChatMessage[], sent: ReadonlyMap<string, ChatMessage> = new Map()): ChatMessage[] {
  if (!messages.some((m) => m.role === "assistant" && m.parts.some(isSteering))) return messages;
  return messages.flatMap((message) => {
    if (message.role !== "assistant" || !message.parts.some(isSteering)) return [message];
    const out: ChatMessage[] = [];
    let current: ChatPart[] = [];
    let stretches = 0;
    const flush = () => {
      if (current.length) out.push({ ...message, id: stretches === 0 ? message.id : `${message.id}:${stretches}`, parts: current });
      if (current.length) stretches++;
      current = [];
    };
    for (const part of message.parts) {
      if (!isSteering(part)) {
        current.push(part);
        continue;
      }
      flush();
      const known = sent.get(part.id);
      out.push({ id: part.id, role: "user", parts: part.parts, metadata: { author: { type: "user" }, ...(known?.metadata?.createdAt ? { createdAt: known.metadata.createdAt } : {}), ...(known?.metadata?.userId ? { userId: known.metadata.userId } : {}) } });
    }
    flush();
    return out;
  });
}

/** The row of a cut answer that is still streaming: the last stretch of `streamingId`. */
export function streamingRowId(rows: ChatMessage[], streamingId: string | undefined): string | undefined {
  if (!streamingId) return undefined;
  for (let i = rows.length - 1; i >= 0; i--) {
    const id = rows[i]!.id;
    if (id === streamingId || id.startsWith(`${streamingId}:`)) return id;
  }
  return streamingId;
}

/** Waiting messages by waiting id, in the shape the thread uses. */
export function sentById(waiting: Message[], outbox: Outgoing[]): Map<string, ChatMessage> {
  const map = new Map<string, ChatMessage>();
  for (const message of [...waiting, ...outbox.flatMap((o) => (o.waiting ? [o.waiting] : []))]) map.set(message.id, toChatMessage(message));
  return map;
}

/**
 * What to show below the newest message: the server's waiting list, then this
 * tab's messages the list does not have yet. A message leaves when the
 * streaming answer takes it (it is then shown inside the answer) or when it is
 * stored (it is then in `history`).
 */
export function pendingMessages(waiting: Message[], outbox: Outgoing[], live: ChatMessage[], history: ChatMessage[]): PendingMessage[] {
  const taken = takenIds(live);
  const stored = new Set(history.map((m) => clientIdOf(m.parts)).filter((id): id is string => !!id));
  const listed = new Set<string>();
  const out: PendingMessage[] = [];
  const add = (message: Message) => {
    if (taken.has(message.id) || listed.has(message.id)) return;
    const clientId = clientIdOf(message.parts);
    if (clientId && stored.has(clientId)) return;
    listed.add(message.id);
    const info = waitingInfo(message);
    out.push({ key: message.id, message: toChatMessage(message), state: "waiting", whenBusy: info.mode, addressed: info.addressed, ...(info.ownTurn ? { ownTurn: true } : {}) });
  };
  for (const message of waiting) add(message);
  for (const entry of outbox) {
    if (stored.has(entry.clientId)) continue;
    if (entry.waiting) {
      add(entry.waiting);
      continue;
    }
    out.push({
      key: entry.clientId,
      clientId: entry.clientId,
      message: { id: entry.clientId, role: "user", parts: outgoingParts(entry), metadata: { author: { type: "user" }, createdAt: entry.createdAt } },
      state: entry.state === "failed" ? "failed" : "sending",
      whenBusy: entry.whenBusy,
      addressed: [],
      ...(entry.error ? { error: entry.error } : {}),
    });
  }
  return out;
}

/** Outbox entries that still have something to show or do. */
export function pruneOutbox(outbox: Outgoing[], history: ChatMessage[]): Outgoing[] {
  const stored = new Set(history.map((m) => clientIdOf(m.parts)).filter((id): id is string => !!id));
  const kept = outbox.filter((entry) => !stored.has(entry.clientId));
  return kept.length === outbox.length ? outbox : kept;
}

/**
 * Sends a message for a bot that is answering. `detached` makes the server
 * answer 202 even if the turn has just ended (it then starts one itself), so
 * this never has a stream to read.
 */
/** The parts of a message as the composer sends it: the text (when present), then any attachments. */
export function outgoingParts(entry: Pick<Outgoing, "text" | "files">): ChatMessage["parts"] {
  return [...(entry.text ? [{ type: "text" as const, text: entry.text }] : []), ...(entry.files ?? [])];
}

export async function sendWhileBusy(conversationId: string, entry: Pick<Outgoing, "clientId" | "text" | "files" | "mentions" | "useComputer" | "whenBusy">): Promise<Message> {
  let res: Response;
  try {
    res = await authedFetch(apiUrl("/api/chat"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: conversationId,
        message: { id: entry.clientId, role: "user", parts: outgoingParts(entry) },
        ...(entry.mentions.length ? { mentions: entry.mentions } : {}),
        ...(entry.useComputer !== undefined ? { useComputer: entry.useComputer } : {}),
        whenBusy: entry.whenBusy,
        detached: true,
      }),
    });
  } catch {
    throw new ApiError(0, "network", "Couldn't reach the Botyard server.");
  }
  const body = (await res.json().catch(() => undefined)) as { waiting?: Message; error?: { code?: string; message?: string } } | undefined;
  if (res.status === 202 && body?.waiting) return body.waiting;
  throw new ApiError(res.status, body?.error?.code ?? "bad_response", body?.error?.message ?? "The message could not be sent.");
}

/**
 * For the chat transport: a 202 from `POST /api/chat` means a bot was already
 * answering (another tab, a follow-up) and the message now waits for it. Hands
 * the waiting message to `onWaiting` and gives `useChat` a stream with nothing
 * in it, so it ends the request without an answer or an error.
 */
export async function acceptedAsEmptyStream(res: Response, onWaiting: (waiting: Message) => void): Promise<Response> {
  if (res.status !== 202) return res;
  const body = (await res.json().catch(() => undefined)) as { waiting?: Message } | undefined;
  if (body?.waiting) onWaiting(body.waiting);
  return new Response("data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream", "x-vercel-ai-ui-message-stream": "v1" } });
}

/** Whether a message with these mentions joins the turn of a bot that is answering now (group chats). */
export function steersInGroup(mentions: readonly string[], answering: readonly Pick<Bot, "id">[]): boolean {
  return mentions.length === 1 && answering.some((bot) => bot.id === mentions[0]);
}

/** One line under a message that no bot has read yet. */
export function pendingLabel(
  pending: Pick<PendingMessage, "state" | "whenBusy" | "addressed" | "error" | "ownTurn">,
  context: { group: boolean; answering: readonly Pick<Bot, "id" | "name">[]; botName?: string | undefined; nameOf: (botId: string) => string | undefined; approvalOpen: boolean },
): string {
  if (pending.state === "sending") return "Sending…";
  if (pending.state === "failed") return `Not sent. ${pending.error ?? "Try again."}`;
  const one = pending.addressed.length === 1 ? context.nameOf(pending.addressed[0]!) : undefined;
  const reader = context.group ? (one ?? "The bots") : (context.botName ?? "The bot");
  if (context.approvalOpen) return `${reader} ${reader === "The bots" ? "read" : "reads"} this once you have answered the request above.`;
  if (!context.answering.length) return `Not read yet. ${reader} ${reader === "The bots" ? "read" : "reads"} it with your next message.`;
  // Its computer choice differs from the running turn's, so that turn will not take it (PROTOCOL.md §15).
  if (pending.ownTurn) return `${one ?? reader} ${one || reader !== "The bots" ? "answers" : "answer"} this in a turn of its own after the current answer.`;
  if (context.group) {
    if (one && steersInGroup(pending.addressed, context.answering)) return pending.whenBusy === "queue" ? `${one} reads this after its current answer.` : `${one} reads this at its next step.`;
    if (one) return `${one} reads this when its turn comes.`;
    return "The bots read this when they have finished answering.";
  }
  return pending.whenBusy === "queue" ? `${reader} reads this after its current answer.` : `${reader} reads this at its next step.`;
}
