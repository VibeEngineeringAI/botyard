/**
 * OpenAI Realtime API WebRTC transport (`protocol: "openai-webrtc"`).
 *
 * Acquires the browser microphone, negotiates an SDP offer/answer through the
 * Botyard server (so API keys never touch the browser), plays remote audio via
 * an `<audio>` element, and exchanges Realtime events over the `oai-events`
 * WebRTC DataChannel.
 */
import type { VoiceSessionResponse } from "@botyard/core";
import { createVolumeMeter, requestMicrophoneStream, type VolumeMeterHandle } from "./audio.ts";
import { createTurnTracker } from "./turnTracker.ts";
import type { LiveVoiceCallbacks, LiveVoiceTransport } from "./types.ts";

export interface OpenAiWebRtcOptions {
  /** Exchanges the browser SDP offer with the Botyard server and returns the live session. */
  createSession: (sdpOffer: string) => Promise<VoiceSessionResponse>;
  callbacks: LiveVoiceCallbacks;
  /** Max time to wait for ICE gathering before sending the SDP offer (default 1500ms). */
  iceGatheringTimeoutMs?: number;
}

const DEFAULT_ICE_TIMEOUT_MS = 1_500;

function waitForIceGathering(pc: RTCPeerConnection, timeoutMs: number): Promise<void> {
  if (pc.iceGatheringState === "complete") return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      pc.removeEventListener?.("icegatheringstatechange", onStateChange);
      resolve();
    };
    const onStateChange = () => {
      if (pc.iceGatheringState === "complete") finish();
    };
    const timer = setTimeout(finish, timeoutMs);
    pc.addEventListener?.("icegatheringstatechange", onStateChange);
  });
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function createOpenAiWebRtcTransport(options: OpenAiWebRtcOptions): LiveVoiceTransport {
  const { createSession, callbacks, iceGatheringTimeoutMs = DEFAULT_ICE_TIMEOUT_MS } = options;

  let pc: RTCPeerConnection | null = null;
  let dc: RTCDataChannel | null = null;
  let localStream: MediaStream | null = null;
  let remoteAudio: HTMLAudioElement | null = null;
  let meter: VolumeMeterHandle | null = null;
  let remoteMeter: VolumeMeterHandle | null = null;
  let muted = false;
  let audioPlaying = false;
  let responseActive = false;
  let pendingResponseCreate = false;
  let closed = false;
  let closeNotified = false;
  let pendingToolCalls = 0;
  let turnSeq = 0;
  /** The person hung up (`finish`): only what they said is still reported. */
  let finishing = false;
  const turns = createTurnTracker();

  const userBuffers = new Map<string, string>();
  const assistantBuffers = new Map<string, string>();

  const nextTurnId = (prefix: string) => `${prefix}_${++turnSeq}`;

  const sendEvent = (payload: Record<string, unknown>) => {
    if (!dc || dc.readyState !== "open" || closed) return;
    dc.send(JSON.stringify(payload));
  };

  /**
   * Queues `response.create` if a response is still in flight so fast tool
   * completions or concurrent VAD turns never trigger OpenAI's
   * `conversation_already_has_active_response` error.
   */
  const requestResponseCreate = () => {
    if (responseActive) {
      pendingResponseCreate = true;
      return;
    }
    pendingResponseCreate = false;
    responseActive = true;
    sendEvent({ type: "response.create" });
  };

  const cleanup = (notifyClose: boolean) => {
    closed = true;
    audioPlaying = false;
    responseActive = false;
    pendingResponseCreate = false;
    if (meter) {
      meter.stop();
      meter = null;
    }
    if (remoteMeter) {
      remoteMeter.stop();
      remoteMeter = null;
    }
    if (localStream) {
      for (const track of localStream.getTracks()) track.stop();
      localStream = null;
    }
    if (remoteAudio) {
      try {
        remoteAudio.pause();
        remoteAudio.srcObject = null;
      } catch {
        // Ignore cleanup errors on detached elements.
      }
      remoteAudio = null;
    }
    if (dc) {
      dc.onopen = null;
      dc.onmessage = null;
      dc.onclose = null;
      dc.onerror = null;
      try {
        dc.close();
      } catch {
        // Ignore
      }
      dc = null;
    }
    if (pc) {
      pc.ontrack = null;
      pc.onconnectionstatechange = null;
      try {
        pc.close();
      } catch {
        // Ignore
      }
      pc = null;
    }
    userBuffers.clear();
    assistantBuffers.clear();
    if (notifyClose && !closeNotified) {
      closeNotified = true;
      callbacks.onClose();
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
      if (type === "response.created") sendEvent({ type: "response.cancel" });
      if (type !== "input_audio_buffer.speech_started" && !type.startsWith("conversation.item.input_audio_transcription.")) return;
    }

    switch (type) {
      case "input_audio_buffer.speech_started": {
        turns.userSpoke(asString(event.item_id));
        if (finishing) break;
        audioPlaying = false;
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
        const key = itemId ?? "user_current";
        const text = (userBuffers.get(key) ?? "") + delta;
        userBuffers.set(key, text);
        const turnId = itemId ? `u_${itemId}` : nextTurnId("u");
        turns.userHeard(itemId, turnId, false);
        callbacks.onUserTranscript({ turnId, text, final: false, itemId });
        break;
      }
      case "conversation.item.input_audio_transcription.completed": {
        const itemId = asString(event.item_id);
        const key = itemId ?? "user_current";
        const buffered = userBuffers.get(key) ?? "";
        userBuffers.delete(key);
        const transcript = (typeof event.transcript === "string" ? event.transcript : buffered).trim();
        if (transcript) {
          const turnId = itemId ? `u_${itemId}` : nextTurnId("u");
          turns.userHeard(itemId, turnId, true);
          callbacks.onUserTranscript({ turnId, text: transcript, final: true, itemId });
        } else {
          turns.userDropped(itemId);
        }
        break;
      }
      case "conversation.item.input_audio_transcription.failed": {
        userBuffers.delete(asString(event.item_id) ?? "user_current");
        turns.userDropped(asString(event.item_id));
        break;
      }
      case "response.output_audio_transcript.delta":
      case "response.audio_transcript.delta": {
        const delta = typeof event.delta === "string" ? event.delta : "";
        if (!delta) break;
        const responseId = asString(event.response_id);
        const itemId = asString(event.item_id);
        const key = itemId ?? responseId ?? "assistant_current";
        const text = (assistantBuffers.get(key) ?? "") + delta;
        assistantBuffers.set(key, text);
        callbacks.onAssistantTranscript({ turnId: `a_${key}`, text, final: false, itemId });
        break;
      }
      case "response.output_audio_transcript.done":
      case "response.audio_transcript.done": {
        const responseId = asString(event.response_id);
        const itemId = asString(event.item_id);
        const key = itemId ?? responseId ?? "assistant_current";
        const buffered = assistantBuffers.get(key) ?? "";
        assistantBuffers.delete(key);
        const transcript = (typeof event.transcript === "string" ? event.transcript : buffered).trim();
        if (transcript) {
          turns.replyDone(responseId);
          callbacks.onAssistantTranscript({ turnId: `a_${key}`, text: transcript, final: true, itemId });
        }
        break;
      }
      case "response.created": {
        responseActive = true;
        turns.replyBegan(asString((event.response as { id?: unknown } | undefined)?.id) ?? asString(event.response_id));
        break;
      }
      case "output_audio_buffer.started": {
        audioPlaying = true;
        callbacks.onStateChange("speaking");
        break;
      }
      case "response.output_audio.delta":
      case "response.audio.delta": {
        callbacks.onStateChange("speaking");
        break;
      }
      case "output_audio_buffer.stopped":
      case "output_audio_buffer.cleared": {
        audioPlaying = false;
        if (pendingToolCalls === 0 && !pendingResponseCreate) {
          callbacks.onStateChange("listening");
        }
        break;
      }
      case "response.done": {
        responseActive = false;
        if (pendingResponseCreate && pendingToolCalls === 0) {
          requestResponseCreate();
          break;
        }
        // On WebRTC, response.done fires when generation finishes, before
        // playback completes; wait for output_audio_buffer.stopped when audio is playing.
        if (pendingToolCalls === 0 && !audioPlaying) {
          callbacks.onStateChange("listening");
        }
        break;
      }
      case "response.function_call_arguments.done": {
        const callId = asString(event.call_id) ?? nextTurnId("call");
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
        // Canceling when no response is active is benign during barge-in.
        if (code === "response_cancel_not_active") break;
        // Overlapping response.create race (e.g. tool finished before response.done):
        // defer until response.done instead of showing a raw error banner mid-call.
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
    async connect() {
      if (closed) return;
      callbacks.onStateChange("connecting");

      if (typeof globalThis.RTCPeerConnection !== "function") {
        const msg = "Live WebRTC voice calls are not supported in this browser.";
        callbacks.onStateChange("error");
        callbacks.onError(msg);
        throw new Error(msg);
      }

      try {
        localStream = await requestMicrophoneStream();
        if (closed) {
          cleanup(false);
          return;
        }
        for (const track of localStream.getAudioTracks()) {
          track.enabled = !muted;
        }

        pc = new RTCPeerConnection();
        for (const track of localStream.getTracks()) {
          pc.addTrack(track, localStream);
        }

        pc.ontrack = (event) => {
          if (closed) return;
          if (!remoteAudio && typeof document !== "undefined") {
            remoteAudio = document.createElement("audio");
            remoteAudio.autoplay = true;
            remoteAudio.setAttribute("playsinline", "true");
            (remoteAudio as HTMLAudioElement & { playsInline?: boolean }).playsInline = true;
          }
          const stream = event.streams?.[0] ?? (typeof MediaStream === "function" ? new MediaStream([event.track]) : null);
          if (remoteAudio) {
            if (stream) remoteAudio.srcObject = stream;
            void remoteAudio.play?.().catch(() => {});
          }
          if (stream) {
            remoteMeter?.stop();
            remoteMeter = createVolumeMeter(stream, (level) => {
              if (audioPlaying && !closed) callbacks.onAudioLevel(level);
            });
          }
        };

        pc.onconnectionstatechange = () => {
          if (!pc || closed) return;
          if (pc.connectionState === "failed") {
            callbacks.onStateChange("error");
            callbacks.onError("The live voice connection was lost.");
            cleanup(true);
          } else if (pc.connectionState === "closed") {
            cleanup(true);
          }
        };

        dc = pc.createDataChannel("oai-events");
        dc.onopen = () => {
          if (!closed) callbacks.onStateChange("listening");
        };
        dc.onmessage = (event) => {
          if (typeof event.data === "string") handleServerEvent(event.data);
        };
        dc.onerror = () => {
          if (!closed) {
            callbacks.onStateChange("error");
            callbacks.onError("The live voice channel encountered an error.");
          }
        };
        dc.onclose = () => {
          if (!closed) cleanup(true);
        };

        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        await waitForIceGathering(pc, iceGatheringTimeoutMs);

        if (closed) {
          cleanup(false);
          return;
        }

        const sdpOffer = pc.localDescription?.sdp ?? offer.sdp ?? "";
        const session = await createSession(sdpOffer);
        if (closed) {
          cleanup(false);
          return;
        }
        if (session.connection.protocol !== "openai-webrtc") {
          throw new Error("The server returned an unexpected voice protocol.");
        }

        await pc.setRemoteDescription({ type: "answer", sdp: session.connection.sdpAnswer });
        if (closed) {
          cleanup(false);
          return;
        }

        meter = createVolumeMeter(localStream, (level) => {
          if (!audioPlaying && !closed) callbacks.onAudioLevel(level);
        });
        meter.setMuted(muted);

        if (dc.readyState === "open") {
          callbacks.onStateChange("listening");
        }
      } catch (err) {
        const message = err instanceof Error && err.message ? err.message : "Couldn't start the voice call.";
        cleanup(false);
        callbacks.onStateChange("error");
        callbacks.onError(message);
        throw err;
      }
    },

    setMuted(nextMuted) {
      muted = nextMuted;
      if (localStream) {
        for (const track of localStream.getAudioTracks()) {
          track.enabled = !muted;
        }
      }
      meter?.setMuted(muted);
      if (muted) callbacks.onAudioLevel(0);
    },

    interrupt() {
      audioPlaying = false;
      responseActive = false;
      pendingResponseCreate = false;
      assistantBuffers.clear();
      sendEvent({ type: "response.cancel" });
      sendEvent({ type: "output_audio_buffer.clear" });
      if (!closed) callbacks.onStateChange("listening");
    },

    sendToolResult(callId, output) {
      pendingToolCalls = Math.max(0, pendingToolCalls - 1);
      sendEvent({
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
      sendEvent({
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
      // A disabled track sends silence, which is what ends the person's turn at the vendor.
      if (localStream) {
        for (const track of localStream.getAudioTracks()) track.enabled = false;
      }
      meter?.setMuted(true);
      if (remoteAudio) remoteAudio.muted = true;
      sendEvent({ type: "response.cancel" });
      sendEvent({ type: "output_audio_buffer.clear" });
      await turns.heard(timeoutMs);
      return turns.unanswered();
    },

    disconnect() {
      cleanup(true);
    },
  };
}
