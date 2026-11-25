import { useChat } from "@ai-sdk/react";
import { DefaultChatTransport } from "ai";
import { useQueryClient, type InfiniteData } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";
import type { ApprovalInput, Message } from "@botyard/core";
import { api, authedFetch, type List } from "../../lib/api.ts";
import { apiUrl } from "../../lib/connection.ts";
import { qk } from "../../lib/queryKeys.ts";
import type { ComposerSend } from "./Composer.tsx";
import { useMessageHistory } from "./hooks.ts";
import type { ToolView } from "./tools.ts";
import { mergeMessages, type ChatMessage } from "./types.ts";

/**
 * The transport for POST /api/chat. It sends only the newest message; the
 * server loads the history itself (ChatRequest in packages/core/src/api.ts).
 */
export function createChatTransport() {
  return new DefaultChatTransport<ChatMessage>({
    // Same credentials as every other request (cookie or bearer); a 401 ends the session.
    fetch: (input, init) => authedFetch(input, init),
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
 */
export function useConversationChat(conversationId: string) {
  const queryClient = useQueryClient();
  const historyQuery = useMessageHistory(conversationId);
  const transport = useMemo(() => createChatTransport(), []);
  const messagesKey = qk.conversations.messages(conversationId);

  const chat = useChat<ChatMessage>({
    id: conversationId,
    transport,
    onFinish: async () => {
      await queryClient.invalidateQueries({ queryKey: messagesKey });
      const data = queryClient.getQueryData<InfiniteData<List<Message>>>(messagesKey);
      const stored = new Set(data?.pages.flatMap((p) => p.items.map((m) => m.id)) ?? []);
      // Once the answer is stored, everything before it is too: hand the thread back to history.
      chat.setMessages((live) => (live.some((m) => m.role === "assistant" && stored.has(m.id)) ? [] : live.filter((m) => !stored.has(m.id))));
      void queryClient.invalidateQueries({ queryKey: qk.conversations.list });
    },
  });

  const messages = useMemo(() => mergeMessages(historyQuery.history, chat.messages), [historyQuery.history, chat.messages]);

  const send = useCallback(
    ({ text, mentions, useComputer }: ComposerSend) => {
      const body: Record<string, unknown> = {};
      if (mentions.length) body.mentions = mentions;
      if (useComputer !== undefined) body.useComputer = useComputer;
      void chat.sendMessage({ text, metadata: { author: { type: "user" }, createdAt: Date.now() } }, { body });
    },
    [chat],
  );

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

  return { chat, historyQuery, messages, send, respondToApproval };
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
