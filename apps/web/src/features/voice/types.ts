/**
 * Normalized client-side transport contracts for live audio-to-audio voice calls.
 *
 * Each provider protocol (`openai-webrtc`, `gemini-live-ws`, `xai-realtime-ws`,
 * and offline `mock`) implements `LiveVoiceTransport` behind these shared callbacks.
 */

export type VoiceCallState = "idle" | "connecting" | "listening" | "thinking" | "speaking" | "error";

export interface VoiceTranscriptEvent {
  /** Stable per-turn idempotency key for transcript persistence. */
  turnId: string;
  text: string;
  final: boolean;
  itemId?: string;
}

export interface VoiceToolCallEvent {
  callId: string;
  name: string;
  arguments: string | Record<string, unknown>;
}

export interface LiveVoiceCallbacks {
  onStateChange: (state: VoiceCallState) => void;
  onUserTranscript: (event: VoiceTranscriptEvent) => void;
  onAssistantTranscript: (event: VoiceTranscriptEvent) => void;
  onToolCall: (event: VoiceToolCallEvent) => void;
  onAudioLevel: (level: number) => void;
  onError: (message: string) => void;
  onClose: () => void;
}

export interface LiveVoiceTransport {
  connect(): Promise<void>;
  setMuted(muted: boolean): void;
  interrupt(): void;
  sendToolResult(callId: string, output: string): void;
  sendText?(text: string): void;
  disconnect(): void;
}
