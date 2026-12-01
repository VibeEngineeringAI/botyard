/**
 * Offline demo voice transport (`protocol: "mock"`).
 *
 * Works without a microphone or external API keys: greets the user on connect,
 * drives gentle simulated audio levels while speaking, supports simulated
 * speech via `sendText()`, mute, barge-in `interrupt()`, and clean disconnect.
 */
import type { VoiceSessionConnection } from "@botyard/core";
import type { LiveVoiceCallbacks, LiveVoiceTransport } from "./types.ts";

export type MockVoiceConnection = Extract<VoiceSessionConnection, { protocol: "mock" }>;

export interface MockVoiceOptions {
  /** Base delay between simulated speaking steps in ms (default 120ms; set low in tests). */
  stepDelayMs?: number;
}

export function createMockVoiceTransport(
  connection: MockVoiceConnection,
  callbacks: LiveVoiceCallbacks,
  options: MockVoiceOptions = {},
): LiveVoiceTransport {
  const stepDelay = options.stepDelayMs ?? 120;
  let closed = false;
  let closeNotified = false;
  let muted = false;
  let turnSeq = 0;
  /** The person's last turn while the reply to it has not been spoken in full. */
  let unanswered: string | undefined;
  const timers = new Set<ReturnType<typeof setTimeout>>();

  const schedule = (fn: () => void, ms: number) => {
    const id = setTimeout(() => {
      timers.delete(id);
      if (!closed) fn();
    }, ms);
    timers.add(id);
  };

  const clearTimers = () => {
    for (const id of timers) clearTimeout(id);
    timers.clear();
  };

  const speakText = (text: string) => {
    if (closed) return;
    const answers = unanswered;
    const turnId = `mock_a_${++turnSeq}`;
    const trimmed = text.trim();
    const midpoint = Math.max(1, Math.floor(trimmed.length / 2));

    callbacks.onStateChange("speaking");
    callbacks.onAudioLevel(0.55);
    callbacks.onAssistantTranscript({ turnId, text: trimmed.slice(0, midpoint), final: false });

    schedule(() => {
      callbacks.onAudioLevel(0.75);
      if (unanswered === answers) unanswered = undefined;
      callbacks.onAssistantTranscript({ turnId, text: trimmed, final: true });
      schedule(() => {
        callbacks.onAudioLevel(0);
        callbacks.onStateChange("listening");
      }, stepDelay);
    }, stepDelay);
  };

  return {
    connect() {
      if (closed) return Promise.resolve();
      callbacks.onStateChange("connecting");
      return new Promise<void>((resolve) => {
        schedule(() => {
          const greeting = connection.greeting.trim() || `Hi, I'm ${connection.botName}. Ready to talk whenever you are.`;
          speakText(greeting);
          resolve();
        }, Math.min(stepDelay, 40));
      });
    },

    setMuted(nextMuted) {
      muted = nextMuted;
      if (muted) callbacks.onAudioLevel(0);
    },

    interrupt() {
      clearTimers();
      if (!closed) {
        callbacks.onAudioLevel(0);
        callbacks.onStateChange("listening");
      }
    },

    sendToolResult(_callId, output) {
      if (closed) return;
      const summary = output.trim() ? `Here is what I found: ${output.trim()}` : "Done running that tool.";
      speakText(summary);
    },

    sendText(text) {
      if (closed) return;
      const trimmed = text.trim();
      if (!trimmed) return;
      clearTimers();
      const userTurnId = `mock_u_${++turnSeq}`;
      unanswered = userTurnId;
      callbacks.onUserTranscript({ turnId: userTurnId, text: trimmed, final: true });
      callbacks.onStateChange("thinking");
      callbacks.onAudioLevel(0);

      schedule(() => {
        const reply = `Heard you say "${trimmed}". In demo voice mode, ${connection.botName} echoes your spoken turns into the conversation.`;
        speakText(reply);
      }, stepDelay);
    },

    finish() {
      // The reply being simulated is dropped; what the person said was reported as they said it.
      clearTimers();
      return Promise.resolve(closed ? undefined : unanswered);
    },

    disconnect() {
      if (closed) return;
      closed = true;
      clearTimers();
      callbacks.onAudioLevel(0);
      if (!closeNotified) {
        closeNotified = true;
        callbacks.onClose();
      }
    },
  };
}
