import { useChat } from "@ai-sdk/react";
import { DefaultChatTransport, generateId } from "ai";
import { useQueryClient, type InfiniteData } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ApprovalInput, Message } from "@botyard/core";
import { api, authedFetch, errorMessage, type List } from "../../lib/api.ts";
import { apiUrl } from "../../lib/connection.ts";
import { useWorkingBots } from "../../lib/events.ts";
import { qk } from "../../lib/queryKeys.ts";
import type { ComposerSend } from "./Composer.tsx";
import { useMessageHistory } from "./hooks.ts";
import { acceptedAsEmptyStream, clientIdOf, pendingMessages, pruneOutbox, sendWhileBusy, sentById, splitSteered, waitingIn, type Outgoing } from "./steer.ts";
import type { ToolView } from "./tools.ts";
import { mergeMessages, type ChatMessage } from "./types.ts";

/**
 * The transport for POST /api/chat. It sends only the newest message; the
 * server loads the history itself (ChatRequest in packages/core/src/api.ts).
 */
export function createChatTransport(onWaiting: (waiting: Message) => void = () => {}) {
  return new DefaultChatTransport<ChatMessage>({
    // Same credentials as every other request (cookie or bearer); a 401 ends the session.
    // A 202 means a bot was already answering and the message waits for it: there is no answer to stream.
    fetch: async (input, init) => acceptedAsEmptyStream(await authedFetch(input, init), onWaiting),
    prepareSendMessagesRequest: ({ id, messages, body }) => {
      const last = messages[messages.length - 1];
      return {
        api: apiUrl("/api/chat"),
        body: {
          id,
          message: last ? { id: last.id, role: "user", parts: last.parts } : undefined,
          ...body,
        },
      };
    },
  });
}

/**
 * Stored history merged with the live `useChat` stream for one conversation.
 * When a stream ends, history is refetched and the live copies are dropped
 * once the server has them (matched by message id).
 *
 * While a bot is answering, `send` does not start a request of its own: the
 * message goes to the running turn (steer.ts) and is listed in `pending`
 * until a bot has read it.
 */
export function useConversationChat(conversationId: string) {
  const queryClient = useQueryClient();
  const historyQuery = useMessageHistory(conversationId);
  const working = useWorkingBots(conversationId);
  const messagesKey = qk.conversations.messages(conversationId);
  const [outbox, setOutbox] = useState<Outgoing[]>([]);
  const outboxRef = useRef(outbox);
  outboxRef.current = outbox;
  const transport = useMemo(
    () =>
      createChatTransport((waiting) => {
        // This tab thought the chat was idle; the message it sent through useChat now waits for the bot.
        const clientId = clientIdOf(waiting.parts);
        if (!clientId) return;
        const text = waiting.parts.map((p) => (p.type === "text" && typeof p.text === "string" ? p.text : "")).join("\n").trim();
        setOutbox((all) => [...all, { clientId, text, mentions: [], whenBusy: "steer", createdAt: waiting.createdAt, state: "accepted", waiting }]);
      }),
    [],
  );

  const chat = useChat<ChatMessage>({
    id: conversationId,
    transport,
    onFinish: async () => {
      await queryClient.invalidateQueries({ queryKey: messagesKey });
      const data = queryClient.getQueryData<InfiniteData<List<Message>>>(messagesKey);
      const stored = new Set(data?.pages.flatMap((p) => p.items.map((m) => m.id)) ?? []);
      const waiting = new Set(outboxRef.current.map((entry) => entry.clientId));
      // Once the answer is stored, everything before it is too: hand the thread back to history.
      chat.setMessages((live) => (live.some((m) => m.role === "assistant" && stored.has(m.id)) ? [] : live.filter((m) => !stored.has(m.id) && !waiting.has(m.id))));
      void queryClient.invalidateQueries({ queryKey: qk.conversations.list });
    },
  });

  /** A bot is answering: in this tab's stream, or on the server (follow-ups, continuations, another tab's turn). */
  const answering = chat.status === "submitted" || chat.status === "streaming" || working.size > 0;
  const waiting = useMemo(() => waitingIn(historyQuery.data?.pages[0]), [historyQuery.data]);
  // A message the server took as waiting is shown as pending, not as an optimistic chat message.
  const live = useMemo(() => (outbox.length ? chat.messages.filter((m) => !outbox.some((entry) => entry.clientId === m.id)) : chat.messages), [chat.messages, outbox]);
  const messages = useMemo(() => splitSteered(mergeMessages(historyQuery.history, live), sentById(waiting, outbox)), [historyQuery.history, live, waiting, outbox]);
  const pending = useMemo(() => pendingMessages(waiting, outbox, chat.messages, historyQuery.history), [waiting, outbox, chat.messages, historyQuery.history]);
  useEffect(() => setOutbox((all) => pruneOutbox(all, historyQuery.history)), [historyQuery.history]);

  const deliver = useCallback(
    async (entry: Outgoing) => {
      try {
        const accepted = await sendWhileBusy(conversationId, entry);
        setOutbox((all) => all.map((e) => (e.clientId === entry.clientId ? { ...e, state: "accepted", waiting: accepted } : e)));
        void queryClient.invalidateQueries({ queryKey: messagesKey });
      } catch (error) {
        setOutbox((all) => all.map((e) => (e.clientId === entry.clientId ? { ...e, state: "failed", error: errorMessage(error) } : e)));
      }
    },
    [conversationId, messagesKey, queryClient],
  );

  const send = useCallback(
    ({ text, mentions, useComputer, whenBusy }: ComposerSend) => {
      if (answering) {
        const entry: Outgoing = { clientId: `c_${generateId()}`, text, mentions, useComputer, whenBusy: whenBusy ?? "steer", createdAt: Date.now(), state: "sending" };
        setOutbox((all) => [...all, entry]);
        void deliver(entry);
        return;
      }
      const body: Record<string, unknown> = {};
      if (mentions.length) body.mentions = mentions;
      if (useComputer !== undefined) body.useComputer = useComputer;
      void chat.sendMessage({ text, metadata: { author: { type: "user" }, createdAt: Date.now() } }, { body });
    },
    [chat, answering, deliver],
  );

  /** Sends a message that failed to reach the server again, or drops it. */
  const retrySend = useCallback(
    (clientId: string) => {
      const entry = outboxRef.current.find((e) => e.clientId === clientId);
      if (!entry) return;
      setOutbox((all) => all.map(({ error: _error, ...e }) => (e.clientId === clientId ? { ...e, state: "sending" } : { ...e, ...(_error ? { error: _error } : {}) })));
      void deliver(entry);
    },
    [deliver],
  );
  const discardSend = useCallback((clientId: string) => setOutbox((all) => all.filter((e) => e.clientId !== clientId)), []);

  /**
   * Answers a pending approval through the approvals route, then reflects the
   * answer locally (live message or cached history) until the server's
   * follow-up arrives through live events.
   */
  const respondToApproval = useCallback(
    async (view: ToolView, approved: boolean) => {
      const decision = approvalDecision(view, approved);
      const approvalId = decision.approvalId;
      await api.conversations.answerApproval(conversationId, decision);
      if (approvalId && chat.messages.some((m) => m.parts.some((p) => (p as { toolCallId?: string }).toolCallId === view.toolCallId))) {
        void chat.addToolApprovalResponse({ id: approvalId, approved });
      } else {
        queryClient.setQueryData<InfiniteData<List<Message>>>(messagesKey, (old) =>
          old ? { ...old, pages: old.pages.map((pg) => ({ ...pg, items: pg.items.map((m) => markAnswered(m, view.toolCallId, approved)) })) } : old,
        );
      }
      void queryClient.invalidateQueries({ queryKey: messagesKey });
    },
    [chat, conversationId, messagesKey, queryClient],
  );

  return { chat, historyQuery, messages, pending, working, answering, send, retrySend, discardSend, respondToApproval };
}

/** The body for the approvals route; `approvalId` binds the answer to the request on screen when the server gave one. */
export function approvalDecision(view: Pick<ToolView, "toolCallId" | "approval">, approved: boolean): ApprovalInput {
  const approvalId = view.approval?.id;
  return approvalId ? { toolCallId: view.toolCallId, approvalId, approved } : { toolCallId: view.toolCallId, approved };
}

function markAnswered(m: Message, toolCallId: string, approved: boolean): Message {
  let changed = false;
  const parts = m.parts.map((p) => {
    if (p.toolCallId !== toolCallId || p.state !== "approval-requested") return p;
    changed = true;
    return { ...p, state: "approval-responded", approval: { ...(p.approval as object), approved } };
  });
  return changed ? { ...m, parts } : m;
}
