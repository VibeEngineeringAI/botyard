import { describe, expect, it } from "vitest";
import { createGeminiLiveWsTransport } from "./geminiLiveWsTransport.ts";
import { loadTransport, protocolsFor } from "./loadTransport.ts";
import { createMockVoiceTransport } from "./mockVoiceTransport.ts";
import { createOpenAiWebRtcTransport } from "./openaiWebRtcTransport.ts";
import { createXaiRealtimeWsTransport } from "./xaiRealtimeWsTransport.ts";

describe("loadTransport", () => {
  it("resolves each protocol to its transport factory", async () => {
    expect(await loadTransport("openai-webrtc")).toBe(createOpenAiWebRtcTransport);
    expect(await loadTransport("gemini-live-ws")).toBe(createGeminiLiveWsTransport);
    expect(await loadTransport("xai-realtime-ws")).toBe(createXaiRealtimeWsTransport);
    expect(await loadTransport("mock")).toBe(createMockVoiceTransport);
  });

  it("fetches a protocol's code once", () => {
    expect(loadTransport("mock")).toBe(loadTransport("mock"));
  });

  it("knows which protocols a status's transport kind may need", () => {
    expect(protocolsFor("webrtc")).toEqual(["openai-webrtc"]);
    expect(protocolsFor("websocket")).toEqual(["gemini-live-ws", "xai-realtime-ws"]);
    expect(protocolsFor("mock")).toEqual(["mock"]);
    expect(protocolsFor(undefined)).toEqual([]);
  });
});
