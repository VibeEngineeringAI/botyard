/**
 * The voice transports' code is fetched when a call needs it, not with the chat: each protocol is its
 * own chunk. Opening the voice panel or pointing at the call button fetches the one the bot's voice
 * status names, so the call itself rarely waits. A failed fetch is forgotten so the next call tries again.
 */
import type { VoiceProtocol, VoiceTransportKind } from "@botyard/core";

export interface TransportFactories {
  "openai-webrtc": typeof import("./openaiWebRtcTransport.ts").createOpenAiWebRtcTransport;
  "gemini-live-ws": typeof import("./geminiLiveWsTransport.ts").createGeminiLiveWsTransport;
  "xai-realtime-ws": typeof import("./xaiRealtimeWsTransport.ts").createXaiRealtimeWsTransport;
  mock: typeof import("./mockVoiceTransport.ts").createMockVoiceTransport;
}

const importers: { [P in VoiceProtocol]: () => Promise<TransportFactories[P]> } = {
  "openai-webrtc": () => import("./openaiWebRtcTransport.ts").then((m) => m.createOpenAiWebRtcTransport),
  "gemini-live-ws": () => import("./geminiLiveWsTransport.ts").then((m) => m.createGeminiLiveWsTransport),
  "xai-realtime-ws": () => import("./xaiRealtimeWsTransport.ts").then((m) => m.createXaiRealtimeWsTransport),
  mock: () => import("./mockVoiceTransport.ts").then((m) => m.createMockVoiceTransport),
};

const loading = new Map<VoiceProtocol, Promise<unknown>>();

export function loadTransport<P extends VoiceProtocol>(protocol: P): Promise<TransportFactories[P]> {
  let pending = loading.get(protocol) as Promise<TransportFactories[P]> | undefined;
  if (!pending) {
    pending = importers[protocol]().catch((error: unknown) => {
      loading.delete(protocol);
      throw new Error("The voice call couldn't start because part of the app didn't load. Check your connection and try again.", { cause: error });
    });
    loading.set(protocol, pending);
  }
  return pending;
}

/** The protocols a status's transport kind may turn out to be once the session says which. */
export function protocolsFor(kind: VoiceTransportKind | undefined): VoiceProtocol[] {
  if (kind === "webrtc") return ["openai-webrtc"];
  if (kind === "websocket") return ["gemini-live-ws", "xai-realtime-ws"];
  if (kind === "mock") return ["mock"];
  return [];
}

let lastKind: VoiceTransportKind | undefined;

/** Remembers the transport the open chat's voice status names, for `preloadVoiceTransport()` without one. */
export function noteVoiceTransport(kind: VoiceTransportKind | undefined): void {
  if (kind) lastKind = kind;
}

/** Fetches the transports `kind` (or the last noted kind) may need. Failures are left for the call to report. */
export function preloadVoiceTransport(kind: VoiceTransportKind | undefined = lastKind): void {
  for (const protocol of protocolsFor(kind)) void loadTransport(protocol).catch(() => {});
}
