/**
 * Manages the full lifecycle of a live audio-to-audio voice call for a chat:
 * - Checks availability via `GET /api/conversations/:id/voice/status`
 * - Connects the appropriate transport (`openai-webrtc`, `gemini-live-ws`,
 *   `xai-realtime-ws`, or offline `mock`)
 * - Persists finalized user & assistant transcripts into the conversation and
 *   refreshes chat history so spoken turns appear live in the thread
 * - Bridges live tool calls through `POST .../tools` and sends results back
 * - Tears down media streams and ends the server session on hang-up or unmount
 * - On hang-up, saves what the person said last and, when the bot had not answered
 *   it yet, has the bot answer in the text chat (`POST .../answer`)
 */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import type { VoiceProtocol, VoiceSessionResponse, VoiceStatus } from "@botyard/core";
import { api, ApiError, errorMessage } from "../../lib/api.ts";
import { refreshHistory } from "../../lib/history.ts";
import { qk } from "../../lib/queryKeys.ts";
import { loadTransport, noteVoiceTransport } from "./loadTransport.ts";
import type { LiveVoiceCallbacks, LiveVoiceTransport, VoiceCallState } from "./types.ts";

/** How long a hang-up waits for the person's last words to be transcribed before it drops the call. */
const HANG_UP_WAIT_MS = 4_000;

export interface LiveCaption {
  role: "user" | "assistant";
  text: string;
  final: boolean;
}

export interface UseVoiceCallOptions {
  conversationId: string;
  botId?: string;
  /** Disable status polling on read-only or archived conversations. */
  enabled?: boolean;
}

export interface UseVoiceCallResult {
  status: VoiceStatus | undefined;
  statusLoading: boolean;
  statusError: unknown;
  retryStatus: () => void;
  callState: VoiceCallState;
  active: boolean;
  muted: boolean;
  /** Reads the latest normalized 0..1 audio level without triggering React re-renders. */
  getAudioLevel: () => number;
  /** Subscribes a visualizer directly to 60ms audio level updates (avoids re-rendering the thread). */
  subscribeAudioLevel: (listener: (level: number) => void) => () => void;
  activeTool: string | null;
  liveCaption: LiveCaption | null;
  transcriptWarning: string | null;
  error: string | null;
  protocol: VoiceProtocol | null;
  session: VoiceSessionResponse | null;
  selectedVoice: string;
  setSelectedVoice: (voice: string) => void;
  startCall: (opts?: { botId?: string; voice?: string }) => Promise<void>;
  endCall: () => Promise<void>;
  toggleMute: () => void;
  interrupt: () => void;
  simulateSpeech: (text: string) => void;
  clearError: () => void;
}

export function useVoiceCall({ conversationId, botId, enabled = true }: UseVoiceCallOptions): UseVoiceCallResult {
  const queryClient = useQueryClient();

  const statusQuery = useQuery({
    queryKey: qk.voiceStatus(conversationId, botId),
    queryFn: () => api.voice.status(conversationId, botId),
    enabled,
    retry: false,
  });
  const statusTransport = statusQuery.data?.available ? statusQuery.data.transport : undefined;
  useEffect(() => noteVoiceTransport(statusTransport), [statusTransport]);

  const [callState, setCallState] = useState<VoiceCallState>("idle");
  const [muted, setMuted] = useState(false);
  const [activeTool, setActiveTool] = useState<string | null>(null);
  const [liveCaption, setLiveCaption] = useState<LiveCaption | null>(null);
  const [transcriptWarning, setTranscriptWarning] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [session, setSession] = useState<VoiceSessionResponse | null>(null);
  const [selectedVoice, setSelectedVoice] = useState("");

  const transportRef = useRef<LiveVoiceTransport | null>(null);
  const sessionRef = useRef<VoiceSessionResponse | null>(null);
  const mutedRef = useRef(false);
  const audioLevelRef = useRef(0);
  const audioListenersRef = useRef(new Set<(level: number) => void>());
  const activeToolsRef = useRef(new Map<string, string>());
  const captionTurnIdRef = useRef<string | null>(null);
  const endedSessionsRef = useRef(new Set<string>());
  const recordedTurnsRef = useRef(new Set<string>());
  const pendingTranscriptsRef = useRef(new Set<Promise<void>>());
  /** Hangs up the call in progress (set by `startCall`). */
  const hangUpRef = useRef<(() => Promise<void>) | null>(null);
  const runIdRef = useRef(0);
  const mountedRef = useRef(true);
  const conversationIdRef = useRef(conversationId);
  conversationIdRef.current = conversationId;

  const setLevel = useCallback((next: number) => {
    const clamped = Math.max(0, Math.min(1, next));
    if (audioLevelRef.current === clamped) return;
    audioLevelRef.current = clamped;
    for (const listener of audioListenersRef.current) listener(clamped);
  }, []);

  const getAudioLevel = useCallback(() => audioLevelRef.current, []);

  const subscribeAudioLevel = useCallback((listener: (level: number) => void) => {
    audioListenersRef.current.add(listener);
    listener(audioLevelRef.current);
    return () => {
      audioListenersRef.current.delete(listener);
    };
  }, []);

  const syncActiveTool = useCallback(() => {
    const next = activeToolsRef.current.values().next().value ?? null;
    setActiveTool(next);
  }, []);

  const drainPendingTranscripts = useCallback(async () => {
    const pending = [...pendingTranscriptsRef.current];
    if (!pending.length) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, 3_000);
    });
    await Promise.race([Promise.allSettled(pending).then(() => undefined), timeout]);
    if (timer) clearTimeout(timer);
  }, []);

  const endServerSession = useCallback(
    async (convId: string, sessionId: string) => {
      if (endedSessionsRef.current.has(sessionId)) return;
      endedSessionsRef.current.add(sessionId);
      await drainPendingTranscripts();
      await api.voice.endSession(convId, sessionId).catch(() => undefined);
    },
    [drainPendingTranscripts],
  );

  /** Takes the call off the screen. */
  const showNoCall = useCallback(() => {
    activeToolsRef.current.clear();
    captionTurnIdRef.current = null;
    setLevel(0);
    if (!mountedRef.current) return;
    mutedRef.current = false;
    setCallState("idle");
    setMuted(false);
    setActiveTool(null);
    setLiveCaption(null);
    setTranscriptWarning(null);
    setSession(null);
  }, [setLevel]);

  /** Drops the call at once. What the person was still saying is lost: a hang-up goes through `hangUpRef`. */
  const teardown = useCallback(
    (resetState: boolean) => {
      runIdRef.current += 1;
      const activeTransport = transportRef.current;
      const activeSession = sessionRef.current;
      transportRef.current = null;
      sessionRef.current = null;
      hangUpRef.current = null;

      if (activeTransport) {
        try {
          activeTransport.disconnect();
        } catch {
          // Best-effort cleanup.
        }
      }
      if (resetState) {
        showNoCall();
      } else {
        activeToolsRef.current.clear();
        captionTurnIdRef.current = null;
        setLevel(0);
      }
      if (activeSession) {
        return endServerSession(activeSession.conversationId, activeSession.sessionId);
      }
      return Promise.resolve();
    },
    [endServerSession, setLevel, showNoCall],
  );

  // Leaving the conversation hangs up, like the End call button.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      void (hangUpRef.current ?? (() => teardown(false)))();
    };
  }, [conversationId, teardown]);

  // Reset selected voice when switching bots or conversations.
  useEffect(() => {
    setSelectedVoice("");
  }, [conversationId, botId]);

  const startCall = useCallback(
    async (opts?: { botId?: string; voice?: string }) => {
      teardown(false);
      const runId = ++runIdRef.current;
      const targetBotId = opts?.botId ?? botId;
      const voiceOverride = (opts?.voice ?? selectedVoice).trim() || undefined;

      setError(null);
      setTranscriptWarning(null);
      activeToolsRef.current.clear();
      captionTurnIdRef.current = null;
      setActiveTool(null);
      setLiveCaption(null);
      setLevel(0);
      mutedRef.current = false;
      setMuted(false);
      setSession(null);
      setCallState("connecting");

      const isCurrent = () => mountedRef.current && runIdRef.current === runId;
      /** This call's session. `sessionRef` may already hold the next call's. */
      let callSession: VoiceSessionResponse | null = null;
      /** The person hung up: what they said last is still saved, nothing else of the call counts. */
      let hangingUp = false;

      const failExpiredSession = (message: string) => {
        if (!isCurrent()) return;
        const activeTransport = transportRef.current;
        const activeSession = sessionRef.current;
        transportRef.current = null;
        sessionRef.current = null;
        activeToolsRef.current.clear();
        setActiveTool(null);
        setLevel(0);
        setSession(null);
        setCallState("error");
        setError(message);
        try {
          activeTransport?.disconnect();
        } catch {
          // Best-effort cleanup.
        }
        if (activeSession) {
          endedSessionsRef.current.add(activeSession.sessionId);
        }
      };

      const persistTranscript = (role: "user" | "assistant", turnId: string, text: string, itemId?: string) => {
        const currentSession = callSession;
        if (!currentSession) return Promise.resolve();
        const trimmed = text.trim();
        if (!trimmed) return Promise.resolve();
        const dedupeKey = `${currentSession.sessionId}:${role}:${turnId}`;
        if (recordedTurnsRef.current.has(dedupeKey)) return Promise.resolve();
        recordedTurnsRef.current.add(dedupeKey);
        const task = (async () => {
          const payload = { turnId, role, text: trimmed, ...(itemId ? { itemId } : {}) };
          for (let attempt = 0; attempt < 2; attempt++) {
            try {
              await api.voice.recordTranscript(currentSession.conversationId, currentSession.sessionId, payload);
              await refreshHistory(queryClient, currentSession.conversationId);
              if (isCurrent()) {
                setTranscriptWarning(null);
              }
              return;
            } catch (err) {
              if (err instanceof ApiError && (err.status === 404 || err.status === 409)) {
                failExpiredSession(err.message);
                return;
              }
              if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 250));
            }
          }
          // Allow retry if persistence still failed and transport retries.
          recordedTurnsRef.current.delete(dedupeKey);
          if (isCurrent()) {
            setTranscriptWarning("Some spoken text couldn't be saved to chat history.");
          }
        })();
        pendingTranscriptsRef.current.add(task);
        void task.finally(() => {
          pendingTranscriptsRef.current.delete(task);
        });
        return task;
      };

      const callbacks: LiveVoiceCallbacks = {
        onStateChange: (next) => {
          if (!isCurrent()) return;
          setCallState(next);
          // Clear any transient warning once the live call recovers cleanly.
          if (next === "speaking" || next === "listening") {
            setError(null);
          }
        },
        onUserTranscript: (event) => {
          if (hangingUp) {
            if (event.final) void persistTranscript("user", event.turnId, event.text, event.itemId);
            return;
          }
          if (!isCurrent()) return;
          if (event.text.trim()) {
            captionTurnIdRef.current = event.turnId;
            setLiveCaption({ role: "user", text: event.text, final: event.final });
          }
          if (event.final) {
            void persistTranscript("user", event.turnId, event.text, event.itemId);
          }
        },
        onAssistantTranscript: (event) => {
          if (!isCurrent()) return;
          if (event.text.trim()) {
            captionTurnIdRef.current = event.turnId;
            setLiveCaption({ role: "assistant", text: event.text, final: event.final });
          }
          if (event.final) {
            void persistTranscript("assistant", event.turnId, event.text, event.itemId);
          }
        },
        onToolCall: (event) => {
          if (!isCurrent()) return;
          const currentSession = sessionRef.current;
          if (!currentSession) return;
          activeToolsRef.current.set(event.callId, event.name);
          syncActiveTool();
          setCallState("thinking");
          void api.voice
            .runTool(currentSession.conversationId, currentSession.sessionId, {
              callId: event.callId,
              name: event.name,
              arguments: event.arguments,
            })
            .then((result) => {
              if (!isCurrent()) return;
              activeToolsRef.current.delete(event.callId);
              syncActiveTool();
              if (result.ok && event.name === "post_to_chat") {
                void refreshHistory(queryClient, currentSession.conversationId);
              }
              transportRef.current?.sendToolResult(event.callId, result.output);
            })
            .catch((err) => {
              if (!isCurrent()) return;
              activeToolsRef.current.delete(event.callId);
              syncActiveTool();
              if (err instanceof ApiError && (err.status === 404 || err.status === 409)) {
                failExpiredSession(err.message);
                return;
              }
              transportRef.current?.sendToolResult(event.callId, errorMessage(err));
            });
        },
        onAudioLevel: (level) => {
          if (!isCurrent()) return;
          setLevel(level);
        },
        onError: (message) => {
          if (!isCurrent()) return;
          setError(message);
        },
        onClose: () => {
          // A hang-up ends the session itself, after the last words are saved.
          if (hangingUp) return;
          const activeSession = callSession;
          if (activeSession) {
            if (sessionRef.current === activeSession) sessionRef.current = null;
            void endServerSession(activeSession.conversationId, activeSession.sessionId);
          }
          if (!isCurrent()) return;
          transportRef.current = null;
          activeToolsRef.current.clear();
          setLevel(0);
          setActiveTool(null);
          setSession(null);
          setCallState((prev) => (prev === "error" ? "error" : "idle"));
        },
      };

      /**
       * The call is over for the person at once. Behind the scenes the transport stays up just long
       * enough to hear what they said last; if the bot had not answered that, it answers in the chat.
       */
      const hangUp = async () => {
        const transport = transportRef.current;
        const session = callSession;
        if (runIdRef.current !== runId || hangingUp || !transport || !session) {
          await teardown(true);
          return;
        }
        hangingUp = true;
        // From here this call belongs to this function alone: a call started meanwhile is not touched.
        runIdRef.current += 1;
        transportRef.current = null;
        sessionRef.current = null;
        hangUpRef.current = null;
        showNoCall();

        let unanswered: string | undefined;
        try {
          unanswered = await transport.finish(HANG_UP_WAIT_MS);
        } catch {
          // The call ends either way.
        }
        try {
          transport.disconnect();
        } catch {
          // Best-effort cleanup.
        }
        await drainPendingTranscripts();
        // Only a turn that reached the chat can be answered there.
        if (unanswered && recordedTurnsRef.current.has(`${session.sessionId}:user:${unanswered}`) && !endedSessionsRef.current.has(session.sessionId)) {
          await api.voice.answer(session.conversationId, session.sessionId, { turnId: unanswered }).catch(() => undefined);
        }
        await endServerSession(session.conversationId, session.sessionId);
      };
      hangUpRef.current = hangUp;

      try {
        // Reuse cached status only when it matches the target bot and is already available;
        // otherwise refetch so newly added keys or recovered providers work immediately.
        const currentStatus =
          targetBotId === botId && statusQuery.data?.available
            ? statusQuery.data
            : await api.voice.status(conversationIdRef.current, targetBotId);

        if (!isCurrent()) return;

        if (!currentStatus.available) {
          setCallState("error");
          setError(currentStatus.reason ?? "Voice calls aren't available right now.");
          return;
        }

        const effectiveVoice = voiceOverride ?? (currentStatus.voice || undefined);

        if (currentStatus.transport === "webrtc") {
          const createOpenAiWebRtcTransport = await loadTransport("openai-webrtc");
          if (!isCurrent()) return;
          const transport = createOpenAiWebRtcTransport({
            createSession: async (sdpOffer) => {
              const created = await api.voice.createSession(conversationIdRef.current, {
                ...(targetBotId ? { botId: targetBotId } : {}),
                ...(effectiveVoice ? { voice: effectiveVoice } : {}),
                sdpOffer,
              });
              if (isCurrent()) {
                callSession = created;
                sessionRef.current = created;
                setSession(created);
              } else {
                void endServerSession(created.conversationId, created.sessionId);
              }
              return created;
            },
            callbacks,
          });
          transportRef.current = transport;
          if (mutedRef.current) transport.setMuted(true);
          await transport.connect();
          return;
        }

        const created = await api.voice.createSession(conversationIdRef.current, {
          ...(targetBotId ? { botId: targetBotId } : {}),
          ...(effectiveVoice ? { voice: effectiveVoice } : {}),
        });
        if (!isCurrent()) {
          void endServerSession(created.conversationId, created.sessionId);
          return;
        }
        callSession = created;
        sessionRef.current = created;
        setSession(created);

        // While the transport's code loads, a hang-up or a newer call ends this session (see teardown).
        const connection = created.connection;
        let transport: LiveVoiceTransport;
        switch (connection.protocol) {
          case "gemini-live-ws": {
            const create = await loadTransport("gemini-live-ws");
            if (!isCurrent()) return;
            transport = create(connection, callbacks);
            break;
          }
          case "xai-realtime-ws": {
            const create = await loadTransport("xai-realtime-ws");
            if (!isCurrent()) return;
            transport = create(connection, callbacks);
            break;
          }
          case "mock": {
            const create = await loadTransport("mock");
            if (!isCurrent()) return;
            transport = create(connection, callbacks);
            break;
          }
          case "openai-webrtc":
            throw new Error("Voice connection requires WebRTC negotiation.");
        }
        transportRef.current = transport;
        if (mutedRef.current) transport.setMuted(true);
        await transport.connect();
      } catch (err) {
        if (!isCurrent()) return;
        const activeSession = callSession;
        if (activeSession) {
          sessionRef.current = null;
          void endServerSession(activeSession.conversationId, activeSession.sessionId);
        }
        transportRef.current = null;
        activeToolsRef.current.clear();
        setSession(null);
        setLevel(0);
        setActiveTool(null);
        setCallState("error");
        setError(errorMessage(err));
      }
    },
    [botId, drainPendingTranscripts, endServerSession, queryClient, selectedVoice, setLevel, showNoCall, statusQuery.data, syncActiveTool, teardown],
  );

  const endCall = useCallback(async () => {
    setError(null);
    setTranscriptWarning(null);
    await (hangUpRef.current ?? (() => teardown(true)))();
  }, [teardown]);

  const toggleMute = useCallback(() => {
    const next = !mutedRef.current;
    mutedRef.current = next;
    setMuted(next);
    transportRef.current?.setMuted(next);
  }, []);

  const interrupt = useCallback(() => {
    transportRef.current?.interrupt();
  }, []);

  const simulateSpeech = useCallback((text: string) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    transportRef.current?.sendText?.(trimmed);
  }, []);

  const clearError = useCallback(() => {
    setError(null);
    setCallState((prev) => (prev === "error" ? "idle" : prev));
  }, []);

  const retryStatus = useCallback(() => {
    void statusQuery.refetch();
  }, [statusQuery]);

  return {
    status: statusQuery.data,
    statusLoading: statusQuery.isPending,
    statusError: statusQuery.error,
    retryStatus,
    callState,
    active: callState !== "idle" && callState !== "error",
    muted,
    getAudioLevel,
    subscribeAudioLevel,
    activeTool,
    liveCaption,
    transcriptWarning,
    error,
    protocol: session?.connection.protocol ?? null,
    session,
    selectedVoice,
    setSelectedVoice,
    startCall,
    endCall,
    toggleMute,
    interrupt,
    simulateSpeech,
    clearError,
  };
}
