import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VoiceSessionResponse } from "@botyard/core";
import {
  base64Pcm16ToFloat32,
  computeRmsLevel,
  float32ToPcm16Base64,
  PcmPlaybackQueue,
  resampleFloat32,
} from "./audio.ts";
import { createGeminiLiveWsTransport } from "./geminiLiveWsTransport.ts";
import { createMockVoiceTransport } from "./mockVoiceTransport.ts";
import { createOpenAiWebRtcTransport } from "./openaiWebRtcTransport.ts";
import type { LiveVoiceCallbacks } from "./types.ts";
import { createXaiRealtimeWsTransport } from "./xaiRealtimeWsTransport.ts";

function makeCallbacks() {
  return {
    onStateChange: vi.fn(),
    onUserTranscript: vi.fn(),
    onAssistantTranscript: vi.fn(),
    onToolCall: vi.fn(),
    onAudioLevel: vi.fn(),
    onError: vi.fn(),
    onClose: vi.fn(),
  } satisfies LiveVoiceCallbacks;
}

class FakeAudioBufferSource {
  buffer: AudioBuffer | null = null;
  onended: (() => void) | null = null;
  startedAt: number | null = null;
  stopped = false;
  connect = vi.fn();
  disconnect = vi.fn();
  start = vi.fn((when = 0) => {
    this.startedAt = when;
  });
  stop = vi.fn(() => {
    this.stopped = true;
  });
}

class FakeAudioContext {
  static instances: FakeAudioContext[] = [];
  sampleRate: number;
  state = "running";
  currentTime = 0;
  destination = {};
  sources: FakeAudioBufferSource[] = [];
  processorCallback: ((ev: { inputBuffer: { getChannelData: (ch: number) => Float32Array } }) => void) | null = null;
  closed = false;

  constructor(opts?: { sampleRate?: number }) {
    this.sampleRate = opts?.sampleRate ?? 24_000;
    FakeAudioContext.instances.push(this);
  }
  resume = vi.fn(async () => {});
  close = vi.fn(async () => {
    this.closed = true;
  });
  createBuffer(_channels: number, length: number, sampleRate: number) {
    const data = new Float32Array(length);
    return {
      duration: length / sampleRate,
      getChannelData: () => data,
    } as unknown as AudioBuffer;
  }
  createBufferSource() {
    const src = new FakeAudioBufferSource();
    this.sources.push(src);
    return src as unknown as AudioBufferSourceNode;
  }
  createMediaStreamSource() {
    return { connect: vi.fn(), disconnect: vi.fn() } as unknown as MediaStreamAudioSourceNode;
  }
  createAnalyser() {
    return {
      fftSize: 256,
      disconnect: vi.fn(),
      getFloatTimeDomainData: (arr: Float32Array) => arr.fill(0.1),
    } as unknown as AnalyserNode;
  }
  createGain() {
    return { gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() } as unknown as GainNode;
  }
  createScriptProcessor() {
    const self = this;
    return {
      connect: vi.fn(),
      disconnect: vi.fn(),
      set onaudioprocess(fn: ((ev: { inputBuffer: { getChannelData: (ch: number) => Float32Array } }) => void) | null) {
        self.processorCallback = fn;
      },
      get onaudioprocess() {
        return self.processorCallback;
      },
    } as unknown as ScriptProcessorNode;
  }
}

class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readonly url: string;
  readonly protocols?: string | string[];
  readyState = FakeWebSocket.CONNECTING;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onclose: (() => void) | null = null;

  constructor(url: string, protocols?: string | string[]) {
    this.url = url;
    this.protocols = protocols;
    FakeWebSocket.instances.push(this);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.();
  }
  simulateOpen() {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }
  simulateMessage(payload: unknown) {
    this.onmessage?.({ data: typeof payload === "string" ? payload : JSON.stringify(payload) });
  }
}

class FakeDataChannel {
  label: string;
  readyState: RTCDataChannelState = "connecting";
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onclose: (() => void) | null = null;

  constructor(label: string) {
    this.label = label;
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.readyState = "closed";
    this.onclose?.();
  }
  simulateOpen() {
    this.readyState = "open";
    this.onopen?.();
  }
  simulateMessage(payload: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }
}

class FakeRTCPeerConnection {
  static instances: FakeRTCPeerConnection[] = [];
  iceGatheringState: RTCIceGatheringState = "complete";
  connectionState: RTCPeerConnectionState = "new";
  localDescription: RTCSessionDescriptionInit | null = null;
  remoteDescription: RTCSessionDescriptionInit | null = null;
  tracks: MediaStreamTrack[] = [];
  channel: FakeDataChannel | null = null;
  ontrack: ((ev: { streams: MediaStream[]; track: MediaStreamTrack }) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  closed = false;

  constructor() {
    FakeRTCPeerConnection.instances.push(this);
  }
  addTrack(track: MediaStreamTrack) {
    this.tracks.push(track);
  }
  createDataChannel(label: string) {
    this.channel = new FakeDataChannel(label);
    return this.channel as unknown as RTCDataChannel;
  }
  async createOffer(): Promise<RTCSessionDescriptionInit> {
    return { type: "offer", sdp: "v=0\r\no=browser-offer\r\n" };
  }
  async setLocalDescription(desc: RTCSessionDescriptionInit) {
    this.localDescription = desc;
  }
  async setRemoteDescription(desc: RTCSessionDescriptionInit) {
    this.remoteDescription = desc;
  }
  addEventListener = vi.fn();
  removeEventListener = vi.fn();
  close() {
    this.closed = true;
    this.connectionState = "closed";
  }
}

function makeFakeStream() {
  const track = {
    enabled: true,
    stop: vi.fn(),
  } as unknown as MediaStreamTrack;
  const stream = {
    getTracks: () => [track],
    getAudioTracks: () => [track],
  } as unknown as MediaStream;
  return { stream, track };
}

const origAudioContext = (globalThis as Record<string, unknown>).AudioContext;
const origWebSocket = globalThis.WebSocket;
const origRtc = (globalThis as Record<string, unknown>).RTCPeerConnection;
const origMediaDevices = navigator.mediaDevices;

beforeEach(() => {
  FakeAudioContext.instances = [];
  FakeWebSocket.instances = [];
  FakeRTCPeerConnection.instances = [];
  (globalThis as Record<string, unknown>).AudioContext = FakeAudioContext;
  (globalThis as Record<string, unknown>).WebSocket = FakeWebSocket;
  (globalThis as Record<string, unknown>).RTCPeerConnection = FakeRTCPeerConnection;
});

afterEach(() => {
  (globalThis as Record<string, unknown>).AudioContext = origAudioContext;
  (globalThis as Record<string, unknown>).WebSocket = origWebSocket;
  (globalThis as Record<string, unknown>).RTCPeerConnection = origRtc;
  Object.defineProperty(navigator, "mediaDevices", { value: origMediaDevices, configurable: true });
  vi.restoreAllMocks();
});

describe("audio helpers", () => {
  it("round-trips Float32 -> base64 PCM16LE -> Float32 and resamples", () => {
    const samples = new Float32Array([0, 0.5, -0.5, 1, -1]);
    const b64 = float32ToPcm16Base64(samples);
    const decoded = base64Pcm16ToFloat32(b64);
    expect(decoded.length).toBe(samples.length);
    for (let i = 0; i < samples.length; i++) {
      expect(decoded[i]).toBeCloseTo(samples[i]!, 3);
    }
    const down = resampleFloat32(new Float32Array(480).fill(0.25), 48_000, 16_000);
    expect(down.length).toBe(160);
    expect(down[10]).toBeCloseTo(0.25, 4);
    expect(computeRmsLevel(new Float32Array([0, 0, 0]))).toBe(0);
    expect(computeRmsLevel(new Float32Array([0.2, -0.2, 0.2, -0.2]))).toBeGreaterThan(0.5);
  });

  it("queues playback buffers and immediately stops all active sources on flush()", () => {
    const onEnd = vi.fn();
    const queue = new PcmPlaybackQueue({ sampleRate: 24_000, onPlaybackEnd: onEnd });
    const b64 = float32ToPcm16Base64(new Float32Array(240).fill(0.2));
    queue.enqueueBase64(b64);
    queue.enqueueBase64(b64);
    expect(queue.isPlaying).toBe(true);
    const ctx = FakeAudioContext.instances[0]!;
    expect(ctx.sources).toHaveLength(2);
    expect(ctx.sources[1]!.startedAt).toBeGreaterThan(0);

    queue.flush();
    expect(queue.isPlaying).toBe(false);
    expect(ctx.sources[0]!.stopped).toBe(true);
    expect(ctx.sources[1]!.stopped).toBe(true);
    queue.close();
  });
});

describe("openaiWebRtcTransport", () => {
  it("negotiates SDP, handles transcripts, barge-in, tool calls, mute, and cleanup", async () => {
    const { stream, track } = makeFakeStream();
    Object.defineProperty(navigator, "mediaDevices", {
      value: { getUserMedia: vi.fn(async () => stream) },
      configurable: true,
    });
    const callbacks = makeCallbacks();
    const createSession = vi.fn(async (sdpOffer: string): Promise<VoiceSessionResponse> => ({
      sessionId: "vs_1",
      conversationId: "c_1",
      botId: "b_1",
      botName: "Atlas",
      voice: "alloy",
      expiresAt: Date.now() + 60_000,
      tools: ["computer_exec"],
      connection: { protocol: "openai-webrtc", sdpAnswer: `answer-for:${sdpOffer}`, dataChannelLabel: "oai-events" },
    }));

    const transport = createOpenAiWebRtcTransport({ createSession, callbacks, iceGatheringTimeoutMs: 10 });
    await transport.connect();

    const pc = FakeRTCPeerConnection.instances[0]!;
    expect(pc.tracks).toEqual([track]);
    expect(pc.channel?.label).toBe("oai-events");
    expect(createSession).toHaveBeenCalledWith("v=0\r\no=browser-offer\r\n");
    expect(pc.remoteDescription).toEqual({ type: "answer", sdp: "answer-for:v=0\r\no=browser-offer\r\n" });

    pc.channel!.simulateOpen();
    expect(callbacks.onStateChange).toHaveBeenCalledWith("listening");

    // User speech + transcription
    pc.channel!.simulateMessage({ type: "input_audio_buffer.speech_started" });
    pc.channel!.simulateMessage({ type: "conversation.item.input_audio_transcription.delta", item_id: "i1", delta: "Hello " });
    pc.channel!.simulateMessage({ type: "conversation.item.input_audio_transcription.completed", item_id: "i1", transcript: "Hello Atlas" });
    expect(callbacks.onUserTranscript).toHaveBeenCalledWith({ turnId: "u_i1", text: "Hello ", final: false, itemId: "i1" });
    expect(callbacks.onUserTranscript).toHaveBeenCalledWith({ turnId: "u_i1", text: "Hello Atlas", final: true, itemId: "i1" });

    // Assistant audio stays speaking across response.done until output_audio_buffer.stopped
    pc.channel!.simulateMessage({ type: "output_audio_buffer.started" });
    expect(callbacks.onStateChange).toHaveBeenLastCalledWith("speaking");
    pc.channel!.simulateMessage({ type: "response.done" });
    expect(callbacks.onStateChange).toHaveBeenLastCalledWith("speaking");
    pc.channel!.simulateMessage({ type: "response.output_audio_transcript.delta", item_id: "a1", delta: "Hi " });
    pc.channel!.simulateMessage({ type: "response.output_audio_transcript.done", item_id: "a1", transcript: "Hi there!" });
    expect(callbacks.onAssistantTranscript).toHaveBeenCalledWith({ turnId: "a_a1", text: "Hi there!", final: true, itemId: "a1" });
    pc.channel!.simulateMessage({ type: "output_audio_buffer.stopped" });
    expect(callbacks.onStateChange).toHaveBeenLastCalledWith("listening");

    pc.channel!.simulateMessage({ type: "output_audio_buffer.started" });
    transport.interrupt();
    expect(pc.channel!.sent.map((s) => JSON.parse(s))).toEqual([
      { type: "response.cancel" },
      { type: "output_audio_buffer.clear" },
    ]);

    // Parallel tool calls wait until the last tool result before triggering response.create
    pc.channel!.sent = [];
    pc.channel!.simulateMessage({
      type: "response.function_call_arguments.done",
      call_id: "call_1",
      name: "computer_exec",
      arguments: '{"command":"ls"}',
    });
    pc.channel!.simulateMessage({
      type: "response.function_call_arguments.done",
      call_id: "call_2",
      name: "memory_list",
      arguments: '{"scope":"user"}',
    });
    expect(callbacks.onToolCall).toHaveBeenCalledWith({
      callId: "call_1",
      name: "computer_exec",
      arguments: '{"command":"ls"}',
    });
    transport.sendToolResult("call_1", "README.md");
    expect(pc.channel!.sent.map((s) => JSON.parse(s))).toEqual([
      { type: "conversation.item.create", item: { type: "function_call_output", call_id: "call_1", output: "README.md" } },
    ]);
    transport.sendToolResult("call_2", "[]");
    expect(pc.channel!.sent.map((s) => JSON.parse(s))).toEqual([
      { type: "conversation.item.create", item: { type: "function_call_output", call_id: "call_1", output: "README.md" } },
      { type: "conversation.item.create", item: { type: "function_call_output", call_id: "call_2", output: "[]" } },
      { type: "response.create" },
    ]);

    // Tool result arriving while response.created is still active queues response.create until response.done
    pc.channel!.sent = [];
    pc.channel!.simulateMessage({ type: "response.created", response: { id: "resp_1" } });
    pc.channel!.simulateMessage({
      type: "response.function_call_arguments.done",
      call_id: "call_fast",
      name: "memory_list",
      arguments: "{}",
    });
    transport.sendToolResult("call_fast", "ok");
    expect(pc.channel!.sent.map((s) => JSON.parse(s))).toEqual([
      { type: "conversation.item.create", item: { type: "function_call_output", call_id: "call_fast", output: "ok" } },
    ]);
    pc.channel!.simulateMessage({ type: "response.done" });
    expect(pc.channel!.sent.map((s) => JSON.parse(s))).toEqual([
      { type: "conversation.item.create", item: { type: "function_call_output", call_id: "call_fast", output: "ok" } },
      { type: "response.create" },
    ]);
    pc.channel!.simulateMessage({ type: "response.done" });

    // Benign cancel & active-response race errors ignored; real error surfaced
    pc.channel!.simulateMessage({ type: "error", error: { code: "response_cancel_not_active", message: "No active response" } });
    pc.channel!.simulateMessage({
      type: "error",
      error: {
        code: "conversation_already_has_active_response",
        message: "Conversation already has an active response in progress: resp_123.",
      },
    });
    expect(callbacks.onError).not.toHaveBeenCalled();
    pc.channel!.simulateMessage({ type: "error", error: { code: "rate_limit", message: "Rate limit reached." } });
    expect(callbacks.onError).toHaveBeenCalledWith("Rate limit reached.");

    // Mute & disconnect cleanup
    transport.setMuted(true);
    expect(track.enabled).toBe(false);
    transport.disconnect();
    expect(track.stop).toHaveBeenCalledTimes(1);
    expect(pc.closed).toBe(true);
    expect(callbacks.onClose).toHaveBeenCalledTimes(1);
  });
});

describe("geminiLiveWsTransport", () => {
  it("sends setupMessage, streams 16kHz PCM, plays audio, flushes on interrupted, and bridges toolCall", async () => {
    const { stream, track } = makeFakeStream();
    Object.defineProperty(navigator, "mediaDevices", {
      value: { getUserMedia: vi.fn(async () => stream) },
      configurable: true,
    });
    const callbacks = makeCallbacks();
    const transport = createGeminiLiveWsTransport(
      {
        protocol: "gemini-live-ws",
        wsUrl: "wss://generativelanguage.googleapis.com/ws/live?key=tok",
        setupMessage: { setup: { model: "models/gemini-3.8-live" } },
        inputSampleRate: 16_000,
        outputSampleRate: 24_000,
      },
      callbacks,
    );

    const connectPromise = transport.connect();
    const ws = FakeWebSocket.instances[0]!;
    expect(ws.url).toBe("wss://generativelanguage.googleapis.com/ws/live?key=tok");
    ws.simulateOpen();
    expect(JSON.parse(ws.sent[0]!)).toEqual({ setup: { model: "models/gemini-3.8-live" } });

    ws.simulateMessage({ setupComplete: {} });
    await connectPromise;
    expect(callbacks.onStateChange).toHaveBeenCalledWith("listening");

    // Simulate a mic PCM chunk -> sent as realtimeInput audio/pcm;rate=16000
    await vi.waitFor(() => {
      const micCtx = FakeAudioContext.instances.find((c) => c.processorCallback !== null);
      expect(micCtx).toBeTruthy();
    });
    const micCtx = FakeAudioContext.instances.find((c) => c.processorCallback !== null)!;
    micCtx.processorCallback!({ inputBuffer: { getChannelData: () => new Float32Array(160).fill(0.1) } });
    const audioMsg = JSON.parse(ws.sent[1]!);
    expect(audioMsg.realtimeInput.audio.mimeType).toBe("audio/pcm;rate=16000");
    expect(audioMsg.realtimeInput.audio.data.length).toBeGreaterThan(0);

    // Incoming audio + transcripts + interrupted flush
    const audioChunk = float32ToPcm16Base64(new Float32Array(240).fill(0.25));
    ws.simulateMessage({
      serverContent: {
        inputTranscription: { text: "Check status", finished: true },
        outputTranscription: { text: "All green.", finished: true },
        modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: audioChunk } }] },
      },
    });
    await vi.waitFor(() => expect(callbacks.onUserTranscript).toHaveBeenCalledWith(expect.objectContaining({ text: "Check status", final: true })));
    expect(callbacks.onAssistantTranscript).toHaveBeenCalledWith(expect.objectContaining({ text: "All green.", final: true }));
    expect(callbacks.onStateChange).toHaveBeenCalledWith("speaking");

    ws.simulateMessage({ serverContent: { interrupted: true } });
    await vi.waitFor(() => expect(callbacks.onStateChange).toHaveBeenLastCalledWith("listening"));

    // Local interrupt() drops late audio chunks until turnComplete arrives
    transport.interrupt();
    const playbackCtx = FakeAudioContext.instances[0]!;
    const sourcesBefore = playbackCtx.sources.length;
    ws.simulateMessage({
      serverContent: {
        modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: audioChunk } }] },
      },
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(playbackCtx.sources.length).toBe(sourcesBefore);
    ws.simulateMessage({ serverContent: { turnComplete: true } });
    await new Promise((r) => setTimeout(r, 10));
    ws.simulateMessage({
      serverContent: {
        modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: audioChunk } }] },
      },
    });
    await vi.waitFor(() => expect(playbackCtx.sources.length).toBe(sourcesBefore + 1));

    // Tool call + toolResponse
    ws.simulateMessage({
      toolCall: { functionCalls: [{ id: "g_1", name: "lookup_docs", args: { q: "voice" } }] },
    });
    await vi.waitFor(() =>
      expect(callbacks.onToolCall).toHaveBeenCalledWith({ callId: "g_1", name: "lookup_docs", arguments: { q: "voice" } }),
    );
    transport.sendToolResult("g_1", "Found 3 docs");
    expect(JSON.parse(ws.sent.at(-1)!)).toEqual({
      toolResponse: { functionResponses: [{ id: "g_1", name: "lookup_docs", response: { result: "Found 3 docs" } }] },
    });

    transport.disconnect();
    expect(track.stop).toHaveBeenCalled();
    expect(callbacks.onClose).toHaveBeenCalledTimes(1);
  });
});

describe("xaiRealtimeWsTransport", () => {
  it("authenticates with xai-client-secret subprotocol, sends sessionUpdate, streams PCM, and handles tool calls", async () => {
    const { stream, track } = makeFakeStream();
    Object.defineProperty(navigator, "mediaDevices", {
      value: { getUserMedia: vi.fn(async () => stream) },
      configurable: true,
    });
    const callbacks = makeCallbacks();
    const transport = createXaiRealtimeWsTransport(
      {
        protocol: "xai-realtime-ws",
        wsUrl: "wss://api.x.ai/v1/realtime",
        clientSecret: "ephemeral-secret-123",
        sessionUpdate: { type: "session.update", session: { voice: "eve" } },
        inputSampleRate: 24_000,
        outputSampleRate: 24_000,
      },
      callbacks,
    );

    const connectPromise = transport.connect();
    const ws = FakeWebSocket.instances[0]!;
    expect(ws.url).toBe("wss://api.x.ai/v1/realtime");
    expect(ws.protocols).toEqual(["xai-client-secret.ephemeral-secret-123"]);

    ws.simulateOpen();
    expect(JSON.parse(ws.sent[0]!)).toEqual({ type: "session.update", session: { voice: "eve" } });
    // Mic capture waits for session.updated acknowledgement.
    expect(FakeAudioContext.instances.find((c) => c.processorCallback !== null)).toBeUndefined();
    ws.simulateMessage({ type: "session.updated" });
    await connectPromise;

    await vi.waitFor(() => {
      const micCtx = FakeAudioContext.instances.find((c) => c.processorCallback !== null);
      expect(micCtx).toBeTruthy();
    });
    const micCtx = FakeAudioContext.instances.find((c) => c.processorCallback !== null)!;
    micCtx.processorCallback!({ inputBuffer: { getChannelData: () => new Float32Array(240).fill(0.15) } });
    expect(JSON.parse(ws.sent[1]!).type).toBe("input_audio_buffer.append");

    // Cumulative .updated live captions
    ws.simulateMessage({ type: "conversation.item.input_audio_transcription.updated", item_id: "u1", transcript: "Hello Grok" });
    expect(callbacks.onUserTranscript).toHaveBeenCalledWith({ turnId: "xu_u1", text: "Hello Grok", final: false, itemId: "u1" });
    ws.simulateMessage({ type: "response.output_audio_transcript.updated", item_id: "a1", transcript: "Hey there" });
    expect(callbacks.onAssistantTranscript).toHaveBeenCalledWith({ turnId: "xa_a1", text: "Hey there", final: false, itemId: "a1" });

    // Incoming audio delta & barge-in
    const audioChunk = float32ToPcm16Base64(new Float32Array(240).fill(0.2));
    ws.simulateMessage({ type: "response.output_audio.delta", delta: audioChunk });
    expect(callbacks.onStateChange).toHaveBeenCalledWith("speaking");

    transport.interrupt();
    expect(JSON.parse(ws.sent.at(-1)!)).toEqual({ type: "response.cancel" });
    expect(callbacks.onStateChange).toHaveBeenLastCalledWith("listening");

    // Tool call round-trip
    ws.simulateMessage({
      type: "response.function_call_arguments.done",
      call_id: "x_1",
      name: "search",
      arguments: '{"q":"hello"}',
    });
    expect(callbacks.onToolCall).toHaveBeenCalledWith({ callId: "x_1", name: "search", arguments: '{"q":"hello"}' });
    transport.sendToolResult("x_1", "result-ok");
    expect(ws.sent.slice(-2).map((s) => JSON.parse(s))).toEqual([
      { type: "conversation.item.create", item: { type: "function_call_output", call_id: "x_1", output: "result-ok" } },
      { type: "response.create" },
    ]);

    transport.disconnect();
    expect(track.stop).toHaveBeenCalled();
    expect(callbacks.onClose).toHaveBeenCalledTimes(1);
  });
});

describe("mockVoiceTransport", () => {
  it("greets, simulates speech turns, interrupts, mutes, and disconnects offline", async () => {
    const callbacks = makeCallbacks();
    const transport = createMockVoiceTransport(
      { protocol: "mock", greeting: "Hello from demo mode!", botName: "Atlas" },
      callbacks,
      { stepDelayMs: 5 },
    );

    await transport.connect();
    await vi.waitFor(() => expect(callbacks.onStateChange).toHaveBeenLastCalledWith("listening"));
    expect(callbacks.onAssistantTranscript).toHaveBeenCalledWith(
      expect.objectContaining({ text: "Hello from demo mode!", final: true }),
    );

    transport.sendText!("What is the weather?");
    expect(callbacks.onUserTranscript).toHaveBeenCalledWith(
      expect.objectContaining({ text: "What is the weather?", final: true }),
    );
    await vi.waitFor(() =>
      expect(callbacks.onAssistantTranscript).toHaveBeenCalledWith(
        expect.objectContaining({ text: expect.stringContaining("What is the weather?"), final: true }),
      ),
    );

    transport.setMuted(true);
    expect(callbacks.onAudioLevel).toHaveBeenLastCalledWith(0);

    transport.interrupt();
    expect(callbacks.onStateChange).toHaveBeenLastCalledWith("listening");

    transport.disconnect();
    expect(callbacks.onClose).toHaveBeenCalledTimes(1);
  });
});
