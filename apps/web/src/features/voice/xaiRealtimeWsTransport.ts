/**
 * xAI Grok Voice Realtime WebSocket transport (`protocol: "xai-realtime-ws"`).
 *
 * Authenticates via WebSocket subprotocol (`xai-client-secret.<secret>`), sends
 * `session.update`, streams 24kHz PCM16 mic chunks, plays incoming PCM16 audio
 * deltas with instant barge-in flush, emits transcripts, and bridges tool calls.
 */
import type { VoiceSessionConnection } from "@botyard/core";
import { MicPcmCapture, PcmPlaybackQueue, readWsText, silentPcm16Base64 } from "./audio.ts";
import { createTurnTracker } from "./turnTracker.ts";
import type { LiveVoiceCallbacks, LiveVoiceTransport } from "./types.ts";

export type XaiRealtimeConnection = Extract<VoiceSessionConnection, { protocol: "xai-realtime-ws" }>;

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function createXaiRealtimeWsTransport(connection: XaiRealtimeConnection, callbacks: LiveVoiceCallbacks): LiveVoiceTransport {
  const inputRate = connection.inputSampleRate ?? 24_000;
  const outputRate = connection.outputSampleRate ?? 24_000;

  let ws: WebSocket | null = null;
  let mic: MicPcmCapture | null = null;
  let playback: PcmPlaybackQueue | null = null;
  let muted = false;
  let closed = false;
  let closeNotified = false;
  let sessionReady = false;
  let readyTimer: ReturnType<typeof setTimeout> | null = null;
  let onSessionReady: (() => void) | null = null;
  let pendingToolCalls = 0;
  let activeResponseId: string | null = null;
  let responseActive = false;
  let pendingResponseCreate = false;
  let dropAudioAfterInterrupt = false;
  const cancelledResponses = new Set<string>();
  let turnSeq = 0;
  /** The person hung up (`finish`): only what they said is still reported. */
  let finishing = false;
  const turns = createTurnTracker();

  const userBuffers = new Map<string, string>();
  const assistantBuffers = new Map<string, string>();

  const nextId = (prefix: string) => `${prefix}_${++turnSeq}`;

  const sendJson = (payload: Record<string, unknown>) => {
    if (!ws || ws.readyState !== WebSocket.OPEN || closed) return;
    ws.send(JSON.stringify(payload));
  };

  const requestResponseCreate = () => {
    if (responseActive) {
      pendingResponseCreate = true;
      return;
    }
    pendingResponseCreate = false;
    responseActive = true;
    sendJson({ type: "response.create" });
  };

  const cleanup = (notifyClose: boolean) => {
    closed = true;
    if (readyTimer) {
      clearTimeout(readyTimer);
      readyTimer = null;
    }
    onSessionReady = null;
    if (mic) {
      mic.stop();
      mic = null;
    }
    if (playback) {
      playback.close();
      playback = null;
    }
    if (ws) {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      try {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close();
        }
      } catch {
        // Ignore
      }
      ws = null;
    }
    userBuffers.clear();
    assistantBuffers.clear();
    if (notifyClose && !closeNotified) {
      closeNotified = true;
      callbacks.onClose();
    }
  };

  const startMic = async () => {
    if (closed || mic) return;
    mic = new MicPcmCapture({
      targetSampleRate: inputRate,
      onAudioLevel: (level) => {
        if (!playback?.isPlaying) callbacks.onAudioLevel(level);
      },
      onPcmBase64: (audio) => {
        if (closed) return;
        sendJson({
          type: "input_audio_buffer.append",
          audio,
        });
      },
    });
    mic.setMuted(muted);
    try {
      await mic.start();
      if (!closed) callbacks.onStateChange("listening");
    } catch (err) {
      const msg = err instanceof Error && err.message ? err.message : "Could not access the microphone.";
      callbacks.onStateChange("error");
      callbacks.onError(msg);
      cleanup(true);
      throw err;
    }
  };

  const handleServerEvent = (raw: string) => {
    if (closed) return;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }
    const type = asString(event.type);
    if (!type) return;

    if (finishing) {
      // The quiet after the microphone stopped ends the person's turn, and the vendor starts a reply nobody will hear.
      if (type === "response.created") sendJson({ type: "response.cancel" });
      if (type !== "input_audio_buffer.speech_started" && !type.startsWith("conversation.item.input_audio_transcription.")) return;
    }

    switch (type) {
      case "session.updated": {
        if (!sessionReady) {
          sessionReady = true;
          if (readyTimer) {
            clearTimeout(readyTimer);
            readyTimer = null;
          }
          onSessionReady?.();
          onSessionReady = null;
        }
        break;
      }
      case "input_audio_buffer.speech_started": {
        turns.userSpoke(asString(event.item_id));
        if (finishing) break;
        playback?.flush();
        callbacks.onStateChange("listening");
        break;
      }
      case "input_audio_buffer.speech_stopped": {
        callbacks.onStateChange("thinking");
        break;
      }
      case "conversation.item.input_audio_transcription.delta": {
        const delta = typeof event.delta === "string" ? event.delta : "";
        if (!delta) break;
        const itemId = asString(event.item_id);
        const key = itemId ?? "xai_user";
        const text = (userBuffers.get(key) ?? "") + delta;
        userBuffers.set(key, text);
        const turnId = itemId ? `xu_${itemId}` : nextId("xu");
        turns.userHeard(itemId, turnId, false);
        callbacks.onUserTranscript({ turnId, text, final: false, itemId });
        break;
      }
      case "conversation.item.input_audio_transcription.updated": {
        const transcript = typeof event.transcript === "string" ? event.transcript : typeof event.delta === "string" ? event.delta : "";
        if (!transcript) break;
        const itemId = asString(event.item_id);
        const key = itemId ?? "xai_user";
        userBuffers.set(key, transcript);
        const turnId = itemId ? `xu_${itemId}` : nextId("xu");
        turns.userHeard(itemId, turnId, false);
        callbacks.onUserTranscript({ turnId, text: transcript, final: false, itemId });
        break;
      }
      case "conversation.item.input_audio_transcription.completed": {
        const itemId = asString(event.item_id);
        const key = itemId ?? "xai_user";
        const buffered = userBuffers.get(key) ?? "";
        userBuffers.delete(key);
        const transcript = (typeof event.transcript === "string" ? event.transcript : buffered).trim();
        if (transcript) {
          const turnId = itemId ? `xu_${itemId}` : nextId("xu");
          turns.userHeard(itemId, turnId, true);
          callbacks.onUserTranscript({ turnId, text: transcript, final: true, itemId });
        } else {
          turns.userDropped(itemId);
        }
        break;
      }
      case "conversation.item.input_audio_transcription.failed": {
        userBuffers.delete(asString(event.item_id) ?? "xai_user");
        turns.userDropped(asString(event.item_id));
        break;
      }
      case "response.created": {
        const resp = event.response as { id?: unknown } | undefined;
        const id = asString(resp?.id) ?? asString(event.response_id);
        turns.replyBegan(id);
        if (id) activeResponseId = id;
        responseActive = true;
        dropAudioAfterInterrupt = false;
        break;
      }
      case "response.output_audio.delta":
      case "response.audio.delta": {
        const delta = asString(event.delta);
        if (!delta) break;
        const responseId = asString(event.response_id);
        if (responseId) {
          if (cancelledResponses.has(responseId)) break;
          if (activeResponseId && responseId !== activeResponseId) {
            dropAudioAfterInterrupt = false;
          }
          activeResponseId = responseId;
        }
        if (dropAudioAfterInterrupt) break;
        callbacks.onStateChange("speaking");
        playback?.enqueueBase64(delta, outputRate);
        break;
      }
      case "response.output_audio_transcript.delta":
      case "response.audio_transcript.delta": {
        const delta = typeof event.delta === "string" ? event.delta : "";
        if (!delta) break;
        const responseId = asString(event.response_id);
        const itemId = asString(event.item_id);
        const key = itemId ?? responseId ?? "xai_assistant";
        const text = (assistantBuffers.get(key) ?? "") + delta;
        assistantBuffers.set(key, text);
        callbacks.onAssistantTranscript({ turnId: `xa_${key}`, text, final: false, itemId });
        break;
      }
      case "response.output_audio_transcript.updated":
      case "response.audio_transcript.updated": {
        const transcript = typeof event.transcript === "string" ? event.transcript : typeof event.delta === "string" ? event.delta : "";
        if (!transcript) break;
        const responseId = asString(event.response_id);
        const itemId = asString(event.item_id);
        const key = itemId ?? responseId ?? "xai_assistant";
        assistantBuffers.set(key, transcript);
        callbacks.onAssistantTranscript({ turnId: `xa_${key}`, text: transcript, final: false, itemId });
        break;
      }
      case "response.output_audio_transcript.done":
      case "response.audio_transcript.done": {
        const responseId = asString(event.response_id);
        const itemId = asString(event.item_id);
        const key = itemId ?? responseId ?? "xai_assistant";
        const buffered = assistantBuffers.get(key) ?? "";
        assistantBuffers.delete(key);
        const transcript = (typeof event.transcript === "string" ? event.transcript : buffered).trim();
        if (transcript) {
          turns.replyDone(responseId);
          callbacks.onAssistantTranscript({ turnId: `xa_${key}`, text: transcript, final: true, itemId });
        }
        break;
      }
      case "response.done": {
        const resp = event.response as { id?: unknown } | undefined;
        const doneId = asString(resp?.id) ?? asString(event.response_id);
        if (doneId) cancelledResponses.delete(doneId);
        if (!doneId || doneId === activeResponseId) {
          activeResponseId = null;
          dropAudioAfterInterrupt = false;
        }
        responseActive = false;
        if (pendingResponseCreate && pendingToolCalls === 0) {
          requestResponseCreate();
          break;
        }
        if (pendingToolCalls === 0 && !playback?.isPlaying) {
          callbacks.onStateChange("listening");
        }
        break;
      }
      case "response.function_call_arguments.done": {
        const callId = asString(event.call_id) ?? nextId("xcall");
        const name = asString(event.name);
        if (!name) break;
        const args = typeof event.arguments === "string" ? event.arguments : "{}";
        pendingToolCalls += 1;
        callbacks.onStateChange("thinking");
        callbacks.onToolCall({ callId, name, arguments: args });
        break;
      }
      case "error": {
        const errObj = event.error as { code?: unknown; message?: unknown } | undefined;
        const code = asString(errObj?.code);
        const rawMessage = asString(errObj?.message) ?? asString(event.message);
        if (code === "response_cancel_not_active") break;
        if (
          code === "conversation_already_has_active_response" ||
          (rawMessage && /already has an active response/i.test(rawMessage))
        ) {
          responseActive = true;
          pendingResponseCreate = true;
          break;
        }
        callbacks.onError(rawMessage ?? "The live voice session reported an error.");
        break;
      }
      default:
        break;
    }
  };

  return {
    connect() {
      if (closed) return Promise.resolve();
      callbacks.onStateChange("connecting");

      playback = new PcmPlaybackQueue({
        sampleRate: outputRate,
        onAudioLevel: callbacks.onAudioLevel,
        onPlaybackEnd: () => {
          if (!closed && pendingToolCalls === 0) {
            callbacks.onStateChange("listening");
          }
        },
      });
      // Unlock AudioContext inside the user gesture before async WS messages arrive.
      playback.unlock();

      return new Promise<void>((resolve, reject) => {
        let settled = false;
        try {
          ws = new WebSocket(connection.wsUrl, [`xai-client-secret.${connection.clientSecret}`]);
        } catch (err) {
          const msg = err instanceof Error && err.message ? err.message : "Could not connect to the live voice server.";
          cleanup(false);
          callbacks.onStateChange("error");
          callbacks.onError(msg);
          reject(err);
          return;
        }

        ws.onopen = () => {
          if (closed) return;
          const finishReady = () => {
            if (closed) return;
            if (!settled) {
              settled = true;
              startMic().then(resolve, reject);
            }
          };
          onSessionReady = finishReady;
          sendJson(connection.sessionUpdate);
          // Proceed even if a compatible proxy omits `session.updated`.
          readyTimer = setTimeout(() => {
            readyTimer = null;
            if (!sessionReady && !closed) {
              sessionReady = true;
              onSessionReady?.();
              onSessionReady = null;
            }
          }, 1500);
        };

        ws.onmessage = (event) => {
          if (typeof event.data === "string") {
            handleServerEvent(event.data);
          } else {
            void readWsText(event.data).then((text) => {
              if (text && !closed) handleServerEvent(text);
            });
          }
        };

        ws.onerror = () => {
          if (closed) return;
          const msg = "The live voice connection failed.";
          callbacks.onStateChange("error");
          callbacks.onError(msg);
          if (!settled) {
            settled = true;
            reject(new Error(msg));
          }
        };

        ws.onclose = () => {
          if (!settled) {
            settled = true;
            const msg = "The live voice connection closed unexpectedly.";
            if (!closed) {
              callbacks.onStateChange("error");
              callbacks.onError(msg);
            }
            reject(new Error(msg));
          }
          if (!closed) cleanup(true);
        };
      });
    },

    setMuted(nextMuted) {
      muted = nextMuted;
      mic?.setMuted(muted);
      if (muted) callbacks.onAudioLevel(0);
    },

    interrupt() {
      if (activeResponseId) cancelledResponses.add(activeResponseId);
      responseActive = false;
      pendingResponseCreate = false;
      dropAudioAfterInterrupt = true;
      assistantBuffers.clear();
      playback?.flush();
      sendJson({ type: "response.cancel" });
      if (!closed) callbacks.onStateChange("listening");
    },

    sendToolResult(callId, output) {
      pendingToolCalls = Math.max(0, pendingToolCalls - 1);
      sendJson({
        type: "conversation.item.create",
        item: {
          type: "function_call_output",
          call_id: callId,
          output,
        },
      });
      if (pendingToolCalls === 0) {
        requestResponseCreate();
      }
    },

    sendText(text) {
      const trimmed = text.trim();
      if (!trimmed) return;
      sendJson({
        type: "conversation.item.create",
        item: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: trimmed }],
        },
      });
      requestResponseCreate();
    },

    async finish(timeoutMs) {
      if (closed || finishing) return undefined;
      finishing = true;
      if (mic) {
        mic.stop();
        mic = null;
      }
      playback?.flush();
      // The stopped microphone sends nothing, and the vendor ends a turn only when it hears quiet.
      sendJson({ type: "input_audio_buffer.append", audio: silentPcm16Base64(inputRate, 1_000) });
      sendJson({ type: "response.cancel" });
      await turns.heard(timeoutMs);
      return turns.unanswered();
    },

    disconnect() {
      cleanup(true);
    },
  };
}
