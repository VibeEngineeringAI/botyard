/**
 * One adapter per live speech-to-speech vendor. Each turns a resolved voice
 * candidate into what the browser needs to talk to that vendor directly: an
 * SDP answer (OpenAI WebRTC), or a short-lived credential and the first message
 * to send on the socket (Gemini Live, xAI). The workspace's long-lived API key
 * never leaves the server.
 */
import { STATUS_CODES } from "node:http";
import type { VoiceProtocol, VoiceSessionConnection } from "@botyard/core";
import { HttpError } from "../../context.ts";

/** A tool the live model may call, in vendor-neutral form. `parameters` is JSON Schema. */
export interface VoiceToolDeclaration {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface LiveVoiceRequest {
  /** Model slug as the vendor names it. */
  model: string;
  voice: string;
  /** Full prompt (standing instructions + voice style + recent conversation). Sent server-to-server only. */
  instructions: string;
  /** Prompt without private standing or voice-style instructions, for client-side setup when the caller is not a bot manager. */
  publicInstructions?: string;
  tools: VoiceToolDeclaration[];
  botName: string;
  /** Decrypted provider key. Absent only for `mock`. */
  apiKey?: string;
  /** The provider's base URL, when it has its own. */
  baseUrl?: string;
  /** Extra headers configured on the provider. */
  headers?: Record<string, string>;
  /**
   * Whether the browser may see `instructions` (the bot's standing instructions are only for its
   * managers). Where the vendor can lock them server-side, they are left out of what the browser gets.
   */
  exposeInstructions: boolean;
  /** Whether the caller is an admin who may see which model is configured. */
  exposeModel?: boolean;
  /** Browser SDP offer (WebRTC transports). */
  sdpOffer?: string;
  now: number;
  fetch?: typeof fetch;
  signal?: AbortSignal;
}

export interface LiveVoiceAdapter {
  protocol: VoiceProtocol;
  connect(request: LiveVoiceRequest): Promise<VoiceSessionConnection>;
}

const UPSTREAM_TIMEOUT_MS = 15_000;
const MAX_UPSTREAM_BYTES = 256 * 1024;

/**
 * The error a person sees when the vendor refuses. Status text only: vendor
 * bodies can echo the request, key fragments included. None of these sentences
 * names a vendor or model, so members may read them as they are.
 */
function upstreamError(status: number): HttpError {
  if (status === 401 || status === 403) {
    return new HttpError(502, "voice_auth", "The voice provider rejected the API key. Check the provider's key in Settings.");
  }
  if (status === 429) return new HttpError(503, "voice_rate_limited", "The voice provider is busy or over its quota. Try again in a moment.");
  const label = STATUS_CODES[status] ? `HTTP ${status} ${STATUS_CODES[status]}` : `HTTP ${status}`;
  return status < 500
    ? new HttpError(502, "voice_rejected", `The voice provider refused to start the call (${label}).`)
    : new HttpError(502, "voice_unavailable", `The voice provider could not start the call (${label}).`);
}

/** Calls a vendor endpoint; every failure becomes a plain sentence that cannot carry the key. */
async function call(request: LiveVoiceRequest, url: URL, init: RequestInit): Promise<string> {
  const doFetch = request.fetch ?? fetch;
  const timeout = AbortSignal.timeout(UPSTREAM_TIMEOUT_MS);
  const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout;
  let response: Response;
  try {
    response = await doFetch(url, { ...init, signal, redirect: "manual" });
  } catch {
    throw new HttpError(502, "voice_unavailable", timeout.aborted ? "The voice provider did not answer in time." : "Could not reach the voice provider.");
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw upstreamError(response.status);
  }
  let text: string;
  try {
    text = await response.text();
  } catch {
    throw new HttpError(502, "voice_unavailable", "The voice provider's answer could not be read.");
  }
  if (text.length > MAX_UPSTREAM_BYTES) throw new HttpError(502, "voice_unavailable", "The voice provider's answer was too large.");
  return text;
}

function parseJson(text: string): Record<string, unknown> {
  try {
    const value = JSON.parse(text) as unknown;
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // fall through
  }
  throw new HttpError(502, "voice_unavailable", "The voice provider returned an answer that could not be understood.");
}

function requireKey(request: LiveVoiceRequest): string {
  if (!request.apiKey) throw new HttpError(503, "voice_unavailable", "The voice provider has no API key. Add one in Settings.");
  return request.apiKey;
}

/** `base` with `path` appended to its path (no double slashes). */
function endpoint(base: string, path: string): URL {
  const url = new URL(base);
  url.pathname = url.pathname.replace(/\/+$/, "") + path;
  return url;
}

/** A key the vendor handed back must not be the workspace key itself (a misconfigured proxy could echo it). */
function checkNotKey(value: string, key: string): string {
  if (!value || value === key || value.includes(key)) {
    throw new HttpError(502, "voice_unavailable", "The voice provider returned an answer that could not be understood.");
  }
  return value;
}

export const openaiAdapter: LiveVoiceAdapter = {
  protocol: "openai-webrtc",
  async connect(request) {
    if (!request.sdpOffer) throw new HttpError(400, "invalid_request", "Starting a voice call here needs the browser's WebRTC offer (sdpOffer).");
    const key = requireKey(request);
    const session = {
      type: "realtime",
      model: request.model,
      instructions: request.instructions,
      audio: {
        input: {
          transcription: { model: "gpt-transcribe" },
          turn_detection: { type: "server_vad", create_response: true, interrupt_response: true },
        },
        output: { voice: request.voice },
      },
      tools: request.tools.map((tool) => ({ type: "function", name: tool.name, description: tool.description, parameters: tool.parameters })),
    };
    const form = new FormData();
    form.set("sdp", request.sdpOffer);
    form.set("session", JSON.stringify(session));
    const headers = new Headers(request.headers);
    headers.set("Authorization", `Bearer ${key}`);
    const sdpAnswer = await call(request, endpoint(request.baseUrl ?? "https://api.openai.com/v1", "/realtime/calls"), { method: "POST", headers, body: form });
    if (!sdpAnswer.trimStart().startsWith("v=")) throw new HttpError(502, "voice_unavailable", "The voice provider returned an answer that could not be understood.");
    return { protocol: "openai-webrtc", sdpAnswer, dataChannelLabel: "oai-events" };
  },
};

export const googleAdapter: LiveVoiceAdapter = {
  protocol: "gemini-live-ws",
  async connect(request) {
    const key = requireKey(request);
    const base = request.baseUrl ?? "https://generativelanguage.googleapis.com";
    const model = request.model.replace(/^models\//, "");
    const generationConfig = {
      responseModalities: ["AUDIO"],
      speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: request.voice } } },
    };
    const tools = request.tools.length
      ? [{ functionDeclarations: request.tools.map((tool) => ({ name: tool.name, description: tool.description, parametersJsonSchema: tool.parameters })) }]
      : [];
    const lockedSetup = {
      model: `models/${model}`,
      generationConfig,
      systemInstruction: { parts: [{ text: request.instructions }] },
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      ...(tools.length ? { tools } : {}),
    };
    const headers = new Headers(request.headers);
    headers.set("x-goog-api-key", key);
    headers.set("content-type", "application/json");
    const body = {
      uses: 1,
      expireTime: new Date(request.now + 30 * 60_000).toISOString(),
      newSessionExpireTime: new Date(request.now + 2 * 60_000).toISOString(),
      // REST schema for v1alpha/auth_tokens locks the whole BidiGenerateContentSetup server-side
      // when `bidiGenerateContentSetup` is supplied with no `fieldMask`.
      bidiGenerateContentSetup: lockedSetup,
    };
    const token = parseJson(await call(request, endpoint(base, "/v1alpha/auth_tokens"), { method: "POST", headers, body: JSON.stringify(body) }));
    const name = typeof token.name === "string" ? checkNotKey(token.name, key) : "";
    if (!name) throw new HttpError(502, "voice_unavailable", "The voice provider returned an answer that could not be understood.");
    const ws = new URL(base);
    ws.protocol = ws.protocol === "http:" ? "ws:" : "wss:";
    ws.pathname = "/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained";
    ws.search = "";
    ws.searchParams.set("access_token", name);
    // Because `bidiGenerateContentSetup` is locked in the token, non-admin/non-manager clients
    // send an empty `setup: {}` so neither the model slug nor private instructions leak to the browser.
    const clientSetup = request.exposeModel && request.exposeInstructions
      ? lockedSetup
      : {};
    return {
      protocol: "gemini-live-ws",
      wsUrl: ws.toString(),
      setupMessage: { setup: clientSetup },
      inputSampleRate: 16_000,
      outputSampleRate: 24_000,
    };
  },
};

export const xaiAdapter: LiveVoiceAdapter = {
  protocol: "xai-realtime-ws",
  async connect(request) {
    const key = requireKey(request);
    const base = request.baseUrl ?? "https://api.x.ai/v1";
    const headers = new Headers(request.headers);
    headers.set("Authorization", `Bearer ${key}`);
    headers.set("content-type", "application/json");
    const answer = parseJson(await call(request, endpoint(base, "/realtime/client_secrets"), {
      method: "POST", headers, body: JSON.stringify({ expires_after: { seconds: 600 } }),
    }));
    // xAI answers `{ value, expires_at }`; some versions nest it as `client_secret.value`.
    const nested = answer.client_secret && typeof answer.client_secret === "object" ? (answer.client_secret as Record<string, unknown>).value : undefined;
    const raw = typeof answer.value === "string" ? answer.value : typeof nested === "string" ? nested : "";
    const clientSecret = checkNotKey(raw, key);
    const ws = endpoint(base, "/realtime");
    ws.protocol = ws.protocol === "http:" ? "ws:" : "wss:";
    ws.search = "";
    if (request.exposeModel) ws.searchParams.set("model", request.model);
    const clientInstructions = request.exposeInstructions ? request.instructions : (request.publicInstructions ?? `You are ${request.botName}.`);
    return {
      protocol: "xai-realtime-ws",
      wsUrl: ws.toString(),
      clientSecret,
      sessionUpdate: {
        type: "session.update",
        session: {
          voice: request.voice,
          instructions: clientInstructions,
          turn_detection: { type: "server_vad" },
          audio: {
            input: {
              transcription: { model: "grok-transcribe" },
            },
          },
          tools: request.tools.map((tool) => ({ type: "function", name: tool.name, description: tool.description, parameters: tool.parameters })),
        },
      },
      inputSampleRate: 24_000,
      outputSampleRate: 24_000,
    };
  },
};

export const mockAdapter: LiveVoiceAdapter = {
  protocol: "mock",
  async connect(request) {
    return { protocol: "mock", greeting: `Hi! I'm ${request.botName}. Voice demo mode is connected.`, botName: request.botName };
  },
};

export const ADAPTERS: Record<VoiceProtocol, LiveVoiceAdapter> = {
  "openai-webrtc": openaiAdapter,
  "gemini-live-ws": googleAdapter,
  "xai-realtime-ws": xaiAdapter,
  mock: mockAdapter,
};
