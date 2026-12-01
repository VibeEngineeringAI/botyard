import { useChat } from "@ai-sdk/react";
import { DefaultChatTransport, generateId } from "ai";
import { useQueryClient, type InfiniteData } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ApprovalInput, Message } from "@botyard/core";
import { api, authedFetch, errorMessage, type List } from "../../lib/api.ts";
import { apiUrl } from "../../lib/connection.ts";
import { eventStreamOpen, syncWorkingBots, useWorkingBots } from "../../lib/events.ts";
import { onAppWake } from "../../lib/native.ts";
import { refreshHistory } from "../../lib/history.ts";
import { qk } from "../../lib/queryKeys.ts";
import { useToast } from "../../ui/index.ts";
import type { ComposerSend } from "./Composer.tsx";
import { useMessageHistory, useTurnState } from "./hooks.ts";
import { acceptedAsEmptyStream, clientIdOf, pendingMessages, pruneOutbox, sendWhileBusy, sentById, splitSteered, waitingIn, type Outgoing } from "./steer.ts";
import { idleWatch, STREAM_SILENCE_MS, watchFetch, type StreamWatch } from "./streamWatch.ts";
import { isAlreadyAnswered, type ToolView } from "./tools.ts";
import { mergeMessages, type ChatMessage } from "./types.ts";
import { refreshInbox } from "./inbox.ts";

/**
 * The transport for POST /api/chat. It sends only the newest message; the
 * server loads the history itself (ChatRequest in packages/core/src/api.ts).
 * `onRequest` receives a description of each request's connection.
 */
export function createChatTransport(onWaiting: (waiting: Message) => void = () => {}, onRequest: (watch: StreamWatch) => void = () => {}) {
  return new DefaultChatTransport<ChatMessage>({
    // Same credentials as every other request (cookie or bearer); a 401 ends the session.
    // A 202 means a bot was already answering and the message waits for it: there is no answer to stream.
    fetch: watchFetch(async (input, init) => acceptedAsEmptyStream(await authedFetch(input, init), onWaiting), onRequest),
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

/** Ids the server knows the stored messages by, and the ids their senders gave them (`data-botyard-client-id`). */
function storedIds(history: ChatMessage[]): { ids: Set<string>; clientIds: Set<string> } {
  const ids = new Set<string>();
  const clientIds = new Set<string>();
  for (const m of history) {
    ids.add(m.id);
    for (const p of m.parts) {
      if (p.type === "data-botyard-client-id" && "data" in p && typeof p.data === "string") clientIds.add(p.data);
    }
  }
  return { ids, clientIds };
}

/** How long the server may say "no bot is answering" while a stream here still looks open, before the stream is taken for dead. */
const DEAD_STREAM_GRACE_MS = 3_000;

/**
 * Stored history merged with the live `useChat` stream for one conversation.
 * When a stream ends, history is refetched and the live copies are dropped
 * once the server has them (matched by message id).
 *
 * While a bot is answering, `send` does not start a request of its own: the
 * message goes to the running turn (steer.ts) and is listed in `pending`
 * until a bot has read it.
 *
 * The stream is only a view of the turn. The turn runs on the server until it
 * finishes or someone stops it (`stop`), so a stream that breaks, goes silent
 * or was suspended with the tab is dropped quietly: the bot shows as working
 * from the server's own account (`working`) and the stored answer arrives
 * through live events or the refetch when the app comes back.
 */
export function useConversationChat(conversationId: string) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const historyQuery = useMessageHistory(conversationId);
  const working = useWorkingBots(conversationId);
  const messagesKey = useMemo(() => qk.conversations.messages(conversationId), [conversationId]);
  const [outbox, setOutbox] = useState<Outgoing[]>([]);
  const outboxRef = useRef(outbox);
  outboxRef.current = outbox;
  const watch = useRef<StreamWatch>(idleWatch());
  const transport = useMemo(
    () =>
      createChatTransport(
        (waiting) => {
          // This tab thought the chat was idle; the message it sent through useChat now waits for the bot.
          const clientId = clientIdOf(waiting.parts);
          if (!clientId) return;
          const text = waiting.parts.map((p) => (p.type === "text" && typeof p.text === "string" ? p.text : "")).join("\n").trim();
          setOutbox((all) => [...all, { clientId, text, mentions: [], whenBusy: "steer", createdAt: waiting.createdAt, state: "accepted", waiting }]);
        },
        (w) => {
          watch.current = w;
          setLostAt(0);
        },
      ),
    [],
  );
  /** True while the server is being asked what became of a turn whose stream broke. */
  const [checking, setChecking] = useState(false);
  /**
   * When this client lost a stream whose turn was running, until the server has said since
   * whether a bot is still answering (0 otherwise). The phone may be offline: until the server
   * answers, a bot is taken to be working.
   */
  const [lostAt, setLostAt] = useState(0);

  /** Asks the server for the messages and for whether a bot is still answering. */
  const resync = useCallback(
    () =>
      Promise.all([
        refreshHistory(queryClient, conversationId),
        queryClient.invalidateQueries({ queryKey: qk.conversations.turn(conversationId) }),
      ]).then(() => undefined),
    [queryClient, conversationId],
  );

  const chat = useChat<ChatMessage>({
    id: conversationId,
    transport,
    throttle: 50,
    onFinish: async ({ isError }) => {
      // The connection failed, which says nothing about the turn. If the server never started
      // answering, find out whether it has the message before calling the send failed.
      const lost = isError && watch.current.state === "broken";
      const unsure = lost && !watch.current.opened;
      if (lost && !unsure) setLostAt(Date.now());
      if (unsure) setChecking(true);
      try {
        await (lost ? resync() : refreshHistory(queryClient, conversationId));
      } finally {
        if (unsure) setChecking(false);
      }
      const data = queryClient.getQueryData<InfiniteData<List<Message>>>(messagesKey);
      const stored = new Set(data?.pages.flatMap((p) => p.items.map((m) => m.id)) ?? []);
      const waiting = new Set(outboxRef.current.map((entry) => entry.clientId));
      // Once the answer is stored, everything before it is too: hand the thread back to history.
      chat.setMessages((live) => (live.some((m) => m.role === "assistant" && stored.has(m.id)) ? [] : live.filter((m) => !stored.has(m.id) && !waiting.has(m.id))));
      // Live events refresh the chat list; without them, refresh its newest pages here.
      if (!eventStreamOpen()) {
        for (const section of ["personal", "bot-dm", "shared"] as const) void refreshInbox(queryClient, section, new Map());
      }
    },
  });

  const chatRef = useRef(chat);
  chatRef.current = chat;
  const busy = chat.status === "submitted" || chat.status === "streaming";
  const assumed = lostAt > 0 && !busy;
  const turn = useTurnState(conversationId, (working.size > 0 || assumed) && !busy);
  useEffect(() => {
    if (!turn.data) return;
    syncWorkingBots(conversationId, turn.data, turn.data.askedAt);
    // The server has answered since the stream was lost: its account stands from here on.
    setLostAt((at) => (at && turn.data.askedAt >= at ? 0 : at));
  }, [conversationId, turn.data]);

  /** A bot is answering: in this tab's stream, or on the server (follow-ups, continuations, another tab's turn, a turn whose stream was lost). */
  const answering = busy || working.size > 0 || assumed;
  const answeringRef = useRef(answering);
  answeringRef.current = answering;
  const waiting = useMemo(() => waitingIn(historyQuery.data?.pages[0]), [historyQuery.data]);
  // A message the server took as waiting is shown as pending, not as an optimistic chat message.
  const live = useMemo(() => (outbox.length ? chat.messages.filter((m) => !outbox.some((entry) => entry.clientId === m.id)) : chat.messages), [chat.messages, outbox]);
  const messages = useMemo(() => splitSteered(mergeMessages(historyQuery.history, live), sentById(waiting, outbox)), [historyQuery.history, live, waiting, outbox]);
  const pending = useMemo(() => pendingMessages(waiting, outbox, chat.messages, historyQuery.history), [waiting, outbox, chat.messages, historyQuery.history]);
  useEffect(() => setOutbox((all) => pruneOutbox(all, historyQuery.history)), [historyQuery.history]);

  const stored = useMemo(() => storedIds(historyQuery.history), [historyQuery.history]);
  const lastSent = useMemo(() => chat.messages.findLast((m) => m.role === "user")?.id, [chat.messages]);
  /** The server has the message this client sent last (stored, or waiting for a bot), so it was not lost whatever became of the connection. */
  const accepted = lastSent !== undefined && (stored.clientIds.has(lastSent) || waiting.some((m) => clientIdOf(m.parts) === lastSent));
  /** The connection broke after the server took the message: the turn runs on, and that is not an error. */
  const lostStream = watch.current.state === "broken" && (watch.current.opened || accepted);

  useEffect(() => {
    if (chat.status !== "error" || !lostStream) return;
    chatRef.current.clearError();
    // A stream that broke after it opened was dealt with when it ended (onFinish). This one broke
    // before any response, and the stored message has just shown that the server took it.
    if (!watch.current.opened) {
      setLostAt(Date.now());
      void resync();
    }
  }, [chat.status, lostStream, resync]);

  /**
   * Stops reading a stream that will deliver nothing more. The turn is untouched: closing a
   * connection stops nothing. `turnRuns`: nothing says the turn has ended, so a bot is taken to be working.
   */
  const giveUp = useCallback(
    (turnRuns: boolean) => {
      watch.current.state = "broken";
      if (turnRuns) setLostAt(Date.now());
      void chatRef.current.stop();
      void resync();
    },
    [resync],
  );

  // A stream that has gone silent (no answer, no keep-alive) is dead even if the browser still calls it open.
  useEffect(() => {
    if (!busy) return;
    const check = () => {
      const w = watch.current;
      if (w.state === "open" && Date.now() - w.lastActivity > STREAM_SILENCE_MS) giveUp(true);
    };
    const timer = setInterval(check, 5_000);
    // Back from the background: timers did not run meanwhile, and the server may be done.
    const offWake = onAppWake(() => {
      check();
      void resync();
    });
    return () => {
      clearInterval(timer);
      offWake();
    };
  }, [busy, giveUp, resync]);

  // The server says no bot is answering, yet a stream here still looks open: it was suspended with the tab.
  const turnIdleAt = turn.data && !turn.data.active ? turn.dataUpdatedAt : 0;
  useEffect(() => {
    const w = watch.current;
    if (!busy || !turnIdleAt || turnIdleAt < w.startedAt) return;
    // Before the response starts, only a message the server has stored proves the request arrived.
    if (!(w.state === "open" || (w.state === "waiting" && accepted))) return;
    const timer = setTimeout(() => {
      if (watch.current === w && (w.state === "open" || w.state === "waiting")) giveUp(false);
    }, DEAD_STREAM_GRACE_MS);
    return () => clearTimeout(timer);
  }, [busy, turnIdleAt, accepted, giveUp]);

  // A turn that finished without this client reading it to the end: once its answer is stored, drop the live copies.
  useEffect(() => {
    if (busy || chat.status === "error" || chat.messages.length === 0) return;
    const answered = chat.messages.some((m) => m.role === "assistant" && stored.ids.has(m.id));
    const allStored = chat.messages.every((m) => stored.ids.has(m.id) || (m.role === "user" && stored.clientIds.has(m.id)));
    if (answered || allStored) chatRef.current.setMessages([]);
  }, [busy, chat.status, chat.messages, stored]);

  const deliver = useCallback(
    async (entry: Outgoing) => {
      try {
        const accepted = await sendWhileBusy(conversationId, entry);
        setOutbox((all) => all.map((e) => (e.clientId === entry.clientId ? { ...e, state: "accepted", waiting: accepted } : e)));
        void refreshHistory(queryClient, conversationId);
      } catch (error) {
        setOutbox((all) => all.map((e) => (e.clientId === entry.clientId ? { ...e, state: "failed", error: errorMessage(error) } : e)));
      }
    },
    [conversationId, messagesKey, queryClient],
  );

  /**
   * The last message sent through `useChat`, with the choices it was sent with, for Retry.
   * It goes again under the same id: the server takes it once, and answers it again only
   * when its answer failed.
   */
  const lastSend = useRef<{ message: ChatMessage; body: Record<string, unknown> } | undefined>(undefined);

  const send = useCallback(
    ({ text, mentions, useComputer, whenBusy, files }: ComposerSend) => {
      if (answeringRef.current) {
        const entry: Outgoing = { clientId: `c_${generateId()}`, text, ...(files?.length ? { files } : {}), mentions, useComputer, whenBusy: whenBusy ?? "steer", createdAt: Date.now(), state: "sending" };
        setOutbox((all) => [...all, entry]);
        void deliver(entry);
        return;
      }
      const body: Record<string, unknown> = {};
      if (mentions.length) body.mentions = mentions;
      if (useComputer !== undefined) body.useComputer = useComputer;
      // Attachments first, then the text (when present): the order `sendMessage({ text, files })` uses.
      const parts: ChatMessage["parts"] = [...(files ?? []), ...(text ? [{ type: "text" as const, text }] : [])];
      const message: ChatMessage = { id: generateId(), role: "user", parts, metadata: { author: { type: "user" }, createdAt: Date.now() } };
      lastSend.current = { message, body };
      void chatRef.current.sendMessage(message, { body });
    },
    [deliver],
  );

  /**
   * The error banner's Retry: the last message again, with the same id, computer choice and
   * mentions. `regenerate()` would send neither, and has nothing to send once the failed
   * answer has been handed back to history.
   */
  const retry = useCallback(() => {
    const last = lastSend.current;
    const live = chatRef.current;
    if (!last) {
      void live.regenerate();
      return;
    }
    // Drop the copy still on screen (and the failed answer after it), then send it again. The function
    // form reads `useChat`'s current list: a refetch may have emptied it since this render.
    live.setMessages((messages) => {
      const at = messages.findIndex((m) => m.id === last.message.id);
      return at < 0 ? messages : messages.slice(0, at);
    });
    void live.sendMessage(last.message, { body: last.body });
  }, []);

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
   * The Stop button: asks the server to stop the turn, whichever device started it and
   * whether or not this one still has its stream. The server then ends the stream itself.
   */
  const stop = useCallback(async () => {
    try {
      const { stopped } = await api.conversations.stop(conversationId);
      // Nothing is running there, so whatever this tab still reads is a dead stream.
      if (!stopped) giveUp(false);
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      void resync();
    }
  }, [conversationId, giveUp, resync, toast]);

  /**
   * Answers a pending approval through the approvals route, then reflects the
   * answer locally (live message or cached history) until the server's
   * follow-up arrives through live events.
   */
  const respondToApproval = useCallback(
    async (view: ToolView, approved: boolean) => {
      const decision = approvalDecision(view, approved);
      const approvalId = decision.approvalId;
      try {
        await api.conversations.answerApproval(conversationId, decision);
      } catch (error) {
        // Another tab or person answered first (or the approval expired). Fetch the recorded decision so the card shows it.
        if (isAlreadyAnswered(error) || (error instanceof Error && "code" in error && (error as { code?: string }).code === "approval_expired")) {
          await refreshHistory(queryClient, conversationId);
          void queryClient.invalidateQueries({ queryKey: qk.approvals.list });
          void queryClient.invalidateQueries({ queryKey: qk.conversations.detail(conversationId) });
        }
        throw error;
      }
      const latest = chatRef.current;
      if (approvalId && latest.messages.some((m) => m.parts.some((p) => (p as { toolCallId?: string }).toolCallId === view.toolCallId))) {
        void latest.addToolApprovalResponse({ id: approvalId, approved });
      } else {
        queryClient.setQueryData<InfiniteData<List<Message>>>(messagesKey, (old) =>
          old ? { ...old, pages: old.pages.map((pg) => ({ ...pg, items: pg.items.map((m) => markAnswered(m, view.toolCallId, approved)) })) } : old,
        );
      }
      void refreshHistory(queryClient, conversationId);
      void queryClient.invalidateQueries({ queryKey: qk.approvals.list });
      void queryClient.invalidateQueries({ queryKey: qk.conversations.detail(conversationId) });
    },
    [conversationId, messagesKey, queryClient],
  );

  return {
    chat,
    historyQuery,
    messages,
    pending,
    /** Bots answering in this conversation according to the server, with or without a stream here. */
    working,
    answering,
    /** True while a bot is only taken to be answering: a stream was lost and the server has not answered yet. */
    assumed,
    /** True while this client reads the answer as it is written. */
    busy,
    liveFinished: chat.status === "ready" && watch.current.state === "ended",
    /** What to show as the chat's error: nothing while a broken stream is being looked into. */
    error: checking || lostStream ? undefined : chat.error,
    send,
    retry,
    stop,
    retrySend,
    discardSend,
    respondToApproval,
  };
}

/** The body for the approvals route; `approvalId` and `approvalHash` bind the answer to the exact request on screen. */
export function approvalDecision(view: Pick<ToolView, "toolCallId" | "approval" | "approvalHash">, approved: boolean): ApprovalInput {
  const approvalId = view.approval?.id;
  return {
    toolCallId: view.toolCallId,
    ...(approvalId ? { approvalId } : {}),
    ...(view.approvalHash ? { approvalHash: view.approvalHash } : {}),
    approved,
  };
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
