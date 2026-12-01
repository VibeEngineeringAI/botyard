/**
 * Google Gemini Live WebSocket transport (`protocol: "gemini-live-ws"`).
 *
 * Connects using the server-minted ephemeral auth URL, sends the initial setup
 * payload, streams 16kHz PCM16 mic chunks, plays 24kHz PCM16 responses with
 * instant barge-in flush, emits input/output transcriptions, and bridges tool calls.
 */
import type { VoiceSessionConnection } from "@botyard/core";
import { MicPcmCapture, PcmPlaybackQueue, readWsText, silentPcm16Base64 } from "./audio.ts";
import { createTurnTracker } from "./turnTracker.ts";
import type { LiveVoiceCallbacks, LiveVoiceTransport } from "./types.ts";

export type GeminiLiveConnection = Extract<VoiceSessionConnection, { protocol: "gemini-live-ws" }>;

/** Microphone level that counts as the person speaking, and how recent it must be at a hang-up to wait for its words. */
const SPEECH_LEVEL = 0.08;
const RECENT_SPEECH_MS = 2_000;

export function createGeminiLiveWsTransport(connection: GeminiLiveConnection, callbacks: LiveVoiceCallbacks): LiveVoiceTransport {
  const inputRate = connection.inputSampleRate ?? 16_000;
  const outputRate = connection.outputSampleRate ?? 24_000;

  let ws: WebSocket | null = null;
  let mic: MicPcmCapture | null = null;
  let playback: PcmPlaybackQueue | null = null;
  let muted = false;
  let closed = false;
  let closeNotified = false;
  let setupComplete = false;
  let dropAudioAfterInterrupt = false;
  let pendingToolCalls = 0;
  /** The person hung up (`finish`): only what they said is still reported. */
  let finishing = false;
  let lastSpeechAt = 0;
  const turns = createTurnTracker();

  let turnSeq = 0;
  let userTurnId: string | null = null;
  let userBuffer = "";
  let assistantTurnId: string | null = null;
  let assistantBuffer = "";
  const callNames = new Map<string, string>();

  const nextId = (prefix: string) => `${prefix}_${++turnSeq}`;

  const sendJson = (payload: Record<string, unknown>) => {
    if (!ws || ws.readyState !== WebSocket.OPEN || closed) return;
    ws.send(JSON.stringify(payload));
  };

  const finalizeUserTranscript = () => {
    const text = userBuffer.trim();
    if (text && userTurnId) {
      turns.userHeard(userTurnId, userTurnId, true);
      callbacks.onUserTranscript({ turnId: userTurnId, text, final: true });
    } else {
      turns.userDropped(userTurnId ?? undefined);
    }
    userTurnId = null;
    userBuffer = "";
  };

  const finalizeAssistantTranscript = () => {
    const text = assistantBuffer.trim();
    if (text && assistantTurnId) {
      turns.replyDone(assistantTurnId);
      callbacks.onAssistantTranscript({ turnId: assistantTurnId, text, final: true });
    }
    assistantTurnId = null;
    assistantBuffer = "";
  };

  const beginAssistantTurn = () => {
    assistantTurnId = nextId("ga");
    turns.replyBegan(assistantTurnId);
    return assistantTurnId;
  };

  /** The person's words, which arrive in pieces as they are transcribed. */
  const hearUser = (serverContent: Record<string, unknown>) => {
    const inputTranscription = serverContent.inputTranscription as { text?: unknown; finished?: unknown } | undefined;
    if (!inputTranscription || typeof inputTranscription.text !== "string" || inputTranscription.text.length === 0) return;
    if (!userTurnId) userTurnId = nextId("gu");
    userBuffer += inputTranscription.text;
    const isFinal = inputTranscription.finished === true;
    turns.userHeard(userTurnId, userTurnId, isFinal);
    callbacks.onUserTranscript({
      turnId: userTurnId,
      text: isFinal ? userBuffer.trim() : userBuffer,
      final: isFinal,
    });
    if (isFinal) {
      userTurnId = null;
      userBuffer = "";
    }
  };

  const cleanup = (notifyClose: boolean) => {
    closed = true;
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
    callNames.clear();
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
        if (level >= SPEECH_LEVEL) lastSpeechAt = Date.now();
        if (!playback?.isPlaying) callbacks.onAudioLevel(level);
      },
      onPcmBase64: (data) => {
        if (!setupComplete || closed) return;
        sendJson({
          realtimeInput: {
            audio: {
              mimeType: `audio/pcm;rate=${inputRate}`,
              data,
            },
          },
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

  const handlePayload = (msg: Record<string, unknown>) => {
    if (closed) return;

    if ("setupComplete" in msg) {
      setupComplete = true;
      return;
    }

    const serverContent = msg.serverContent as Record<string, unknown> | undefined;
    if (finishing) {
      if (serverContent) hearUser(serverContent);
      // The model answering means it heard the person out: their words are complete.
      if (msg.toolCall || serverContent?.modelTurn || serverContent?.outputTranscription || serverContent?.turnComplete === true) finalizeUserTranscript();
      return;
    }
    if (serverContent) {
      if (serverContent.interrupted === true) {
        dropAudioAfterInterrupt = false;
        playback?.flush();
        finalizeAssistantTranscript();
        callbacks.onStateChange("listening");
      }

      hearUser(serverContent);

      const outputTranscription = serverContent.outputTranscription as { text?: unknown; finished?: unknown } | undefined;
      if (!dropAudioAfterInterrupt && outputTranscription && typeof outputTranscription.text === "string" && outputTranscription.text.length > 0) {
        if (userBuffer.trim()) finalizeUserTranscript();
        const turnId = assistantTurnId ?? beginAssistantTurn();
        assistantBuffer += outputTranscription.text;
        const isFinal = outputTranscription.finished === true;
        if (isFinal) turns.replyDone(turnId);
        callbacks.onAssistantTranscript({
          turnId,
          text: isFinal ? assistantBuffer.trim() : assistantBuffer,
          final: isFinal,
        });
        if (isFinal) {
          assistantTurnId = null;
          assistantBuffer = "";
        }
      }

      const modelTurn = serverContent.modelTurn as { parts?: Array<Record<string, unknown>> } | undefined;
      if (!dropAudioAfterInterrupt && modelTurn && Array.isArray(modelTurn.parts)) {
        if (userBuffer.trim()) finalizeUserTranscript();
        for (const part of modelTurn.parts) {
          const inlineData = part.inlineData as { mimeType?: unknown; data?: unknown } | undefined;
          if (inlineData && typeof inlineData.data === "string" && inlineData.data.length > 0) {
            callbacks.onStateChange("speaking");
            playback?.enqueueBase64(inlineData.data, outputRate);
          } else if (typeof part.text === "string" && part.text.length > 0 && !outputTranscription) {
            const turnId = assistantTurnId ?? beginAssistantTurn();
            assistantBuffer += part.text;
            callbacks.onAssistantTranscript({ turnId, text: assistantBuffer, final: false });
          }
        }
      }

      if (serverContent.turnComplete === true) {
        dropAudioAfterInterrupt = false;
        finalizeUserTranscript();
        finalizeAssistantTranscript();
        if (pendingToolCalls === 0 && !playback?.isPlaying) {
          callbacks.onStateChange("listening");
        }
      }
    }

    const toolCall = msg.toolCall as { functionCalls?: Array<{ id?: unknown; name?: unknown; args?: unknown }> } | undefined;
    if (toolCall && Array.isArray(toolCall.functionCalls)) {
      if (userBuffer.trim()) finalizeUserTranscript();
      for (const fc of toolCall.functionCalls) {
        const name = typeof fc.name === "string" ? fc.name : "";
        if (!name) continue;
        const callId = typeof fc.id === "string" && fc.id ? fc.id : nextId("gcall");
        callNames.set(callId, name);
        pendingToolCalls += 1;
        callbacks.onStateChange("thinking");
        const args = (fc.args && typeof fc.args === "object" ? (fc.args as Record<string, unknown>) : {}) as Record<string, unknown>;
        callbacks.onToolCall({ callId, name, arguments: args });
      }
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
          if (!closed && pendingToolCalls === 0 && setupComplete) {
            callbacks.onStateChange("listening");
          }
        },
      });
      // Unlock AudioContext inside the user gesture before async WS messages arrive.
      playback.unlock();

      return new Promise<void>((resolve, reject) => {
        let settled = false;
        try {
          ws = new WebSocket(connection.wsUrl);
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
          sendJson(connection.setupMessage);
        };

        ws.onmessage = (event) => {
          void readWsText(event.data).then((text) => {
            if (!text || closed) return;
            let parsed: Record<string, unknown>;
            try {
              parsed = JSON.parse(text) as Record<string, unknown>;
            } catch {
              return;
            }
            const wasSetup = setupComplete;
            handlePayload(parsed);
            if (!wasSetup && setupComplete && !settled) {
              settled = true;
              startMic().then(resolve, reject);
            }
          });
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
            const msg = "The live voice connection closed before setup finished.";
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
      // Gemini Live has no explicit response.cancel wire event; mute remaining
      // chunks for this turn until serverContent.turnComplete or interrupted.
      dropAudioAfterInterrupt = true;
      playback?.flush();
      finalizeAssistantTranscript();
      if (!closed && setupComplete) callbacks.onStateChange("listening");
    },

    sendToolResult(callId, output) {
      pendingToolCalls = Math.max(0, pendingToolCalls - 1);
      const name = callNames.get(callId) ?? "";
      callNames.delete(callId);
      sendJson({
        toolResponse: {
          functionResponses: [
            {
              id: callId,
              name,
              response: { result: output },
            },
          ],
        },
      });
    },

    sendText(text) {
      const trimmed = text.trim();
      if (!trimmed || !setupComplete) return;
      sendJson({
        clientContent: {
          turns: [{ role: "user", parts: [{ text: trimmed }] }],
          turnComplete: true,
        },
      });
    },

    async finish(timeoutMs) {
      if (closed || finishing) return undefined;
      finishing = true;
      // No event says the person began to speak: their words arrive as they are transcribed, and
      // those said just before hanging up may not have begun to. Wait for them as for a turn in progress.
      if (!userTurnId && Date.now() - lastSpeechAt < RECENT_SPEECH_MS) turns.userSpoke();
      if (mic) {
        mic.stop();
        mic = null;
      }
      playback?.flush();
      // The stopped microphone sends nothing, and the vendor ends a turn only when it hears quiet.
      sendJson({ realtimeInput: { audio: { mimeType: `audio/pcm;rate=${inputRate}`, data: silentPcm16Base64(inputRate, 1_000) } } });
      await turns.heard(timeoutMs);
      // Words that arrived but were never marked complete are the turn as far as it was heard.
      if (!closed) finalizeUserTranscript();
      return turns.unanswered();
    },

    disconnect() {
      cleanup(true);
    },
  };
}
