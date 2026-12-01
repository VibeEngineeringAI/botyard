/**
 * Live audio-to-audio voice session contracts shared across server and clients.
 *
 * Supports multiple live speech-to-speech providers behind a single normalized
 * session lifecycle:
 * - OpenAI Realtime API (`openai-webrtc` via server-side SDP exchange)
 * - Google Gemini Live API (`gemini-live-ws` via ephemeral auth token)
 * - xAI Grok Voice API (`xai-realtime-ws` via ephemeral client secret)
 * - Built-in offline mock (`mock`) for demo workspaces and tests
 */
import { z } from "zod";
import { ProviderKind } from "./domain.ts";
export {
  LIVE_PROVIDER_DEFAULTS,
  LIVE_PROVIDER_KINDS,
  isLiveProviderKind,
  type LiveProviderDefaults,
} from "./rules.ts";

export const VoiceProtocol = z.enum(["openai-webrtc", "gemini-live-ws", "xai-realtime-ws", "mock"]);
export type VoiceProtocol = z.infer<typeof VoiceProtocol>;

export const VoiceTransportKind = z.enum(["webrtc", "websocket", "mock"]);
export type VoiceTransportKind = z.infer<typeof VoiceTransportKind>;

export const VoiceStatus = z.object({
  available: z.boolean(),
  /** Plain-sentence reason when voice is unavailable. Never names providers/models for members. */
  reason: z.string().optional(),
  /** Client transport mechanism needed to start the call (`webrtc` needs an SDP offer first). */
  transport: VoiceTransportKind.optional(),
  /** Effective voice preset for this bot. */
  voice: z.string().optional(),
  /** Available voice presets for the active voice backend. */
  voices: z.array(z.string()).default([]),
  /** Admin-only metadata; always omitted for non-admin members. */
  providerId: z.string().optional(),
  providerKind: ProviderKind.optional(),
  model: z.string().optional(),
});
export type VoiceStatus = z.infer<typeof VoiceStatus>;

export const VoiceSessionCreateInput = z.object({
  /** Required for group chats; optional for direct chats (defaults to the direct chat's bot). */
  botId: z.string().min(1).max(100).optional(),
  /** Optional voice preset override for this call. */
  voice: z.string().min(1).max(60).optional(),
  /** Browser WebRTC SDP offer; required when the voice transport is `webrtc`. */
  sdpOffer: z.string().min(1).max(100_000).optional(),
});
export type VoiceSessionCreateInput = z.input<typeof VoiceSessionCreateInput>;

export const VoiceSessionConnection = z.discriminatedUnion("protocol", [
  z.object({
    protocol: z.literal("openai-webrtc"),
    sdpAnswer: z.string(),
    dataChannelLabel: z.literal("oai-events").default("oai-events"),
  }),
  z.object({
    protocol: z.literal("gemini-live-ws"),
    wsUrl: z.string().url(),
    setupMessage: z.record(z.string(), z.unknown()),
    inputSampleRate: z.number().int().positive().default(16_000),
    outputSampleRate: z.number().int().positive().default(24_000),
  }),
  z.object({
    protocol: z.literal("xai-realtime-ws"),
    wsUrl: z.string().url(),
    clientSecret: z.string().min(1),
    sessionUpdate: z.record(z.string(), z.unknown()),
    inputSampleRate: z.number().int().positive().default(24_000),
    outputSampleRate: z.number().int().positive().default(24_000),
  }),
  z.object({
    protocol: z.literal("mock"),
    greeting: z.string(),
    botName: z.string(),
  }),
]);
export type VoiceSessionConnection = z.infer<typeof VoiceSessionConnection>;

export const VoiceSessionResponse = z.object({
  sessionId: z.string(),
  conversationId: z.string(),
  botId: z.string(),
  botName: z.string(),
  voice: z.string(),
  expiresAt: z.number(),
  connection: VoiceSessionConnection,
  /** Names of tools exposed to the live voice session. */
  tools: z.array(z.string()).default([]),
  /** Admin-only routing metadata; omitted for non-admin members. */
  meta: z
    .object({
      providerId: z.string(),
      providerKind: ProviderKind,
      model: z.string(),
    })
    .optional(),
});
export type VoiceSessionResponse = z.infer<typeof VoiceSessionResponse>;

export const VoiceTranscriptInput = z.object({
  /** Stable per-turn idempotency key so retries never create duplicate messages. */
  turnId: z.string().min(1).max(120),
  role: z.enum(["user", "assistant"]),
  text: z.string().trim().min(1).max(50_000),
  itemId: z.string().max(200).optional(),
});
export type VoiceTranscriptInput = z.input<typeof VoiceTranscriptInput>;

/** The call is ending and the bot never finished answering this spoken turn: it answers in the text chat instead. */
export const VoiceAnswerInput = z.object({
  /** The `turnId` the person's turn was reported under (`VoiceTranscriptInput.turnId`). */
  turnId: z.string().min(1).max(120),
});
export type VoiceAnswerInput = z.input<typeof VoiceAnswerInput>;

export const VoiceToolCallInput = z.object({
  callId: z.string().min(1).max(200),
  name: z.string().min(1).max(120),
  arguments: z.union([z.string().max(100_000), z.record(z.string(), z.unknown())]).default({}),
});
export type VoiceToolCallInput = z.input<typeof VoiceToolCallInput>;

export const VoiceToolCallResult = z.object({
  callId: z.string(),
  ok: z.boolean(),
  /** Serialized tool output or a plain-sentence refusal/error for the model. */
  output: z.string(),
});
export type VoiceToolCallResult = z.infer<typeof VoiceToolCallResult>;

/** Daily voice spend and duration tracked separately from text chat `maxDailyUsd`. */
export const VoiceDailySpend = z.object({
  botId: z.string(),
  day: z.string(),
  usd: z.number().nonnegative(),
  durationMs: z.number().int().nonnegative(),
  sessions: z.number().int().nonnegative(),
  updatedAt: z.number(),
});
export type VoiceDailySpend = z.infer<typeof VoiceDailySpend>;

export const VoiceUsageSummary = z.object({
  day: z.string(),
  totals: z.object({
    usd: z.number().nonnegative(),
    durationMs: z.number().int().nonnegative(),
    sessions: z.number().int().nonnegative(),
  }),
  byBot: z.array(VoiceDailySpend),
});
export type VoiceUsageSummary = z.infer<typeof VoiceUsageSummary>;

/**
 * Rough published per-minute USD estimates used to monitor voice spend separately
 * when providers do not report exact audio token billing on session teardown.
 */
export function estimateVoiceUsdPerMinute(kind: ProviderKind, model: string): number {
  if (kind === "mock") return 0;
  if (kind === "openai") {
    if (/mini/i.test(model)) return 0.03;
    if (/live/i.test(model)) return 0.05;
    return 0.08;
  }
  if (kind === "google") return 0.02;
  if (kind === "xai") return 0.08;
  return 0.08;
}
