import { act, cleanup, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { VoiceSessionResponse, VoiceStatus } from "@botyard/core";
import { mockApi, resetFetch } from "../../test/mockApi.ts";
import { renderWithProviders } from "../../test/render.tsx";
import type { LiveVoiceTransport } from "./types.ts";
import { useVoiceCall, type UseVoiceCallResult } from "./useVoiceCall.ts";

// The transport's code arrives when the test says so (or fails to).
const loader = vi.hoisted(() => ({
  pending: [] as { resolve: (factory: unknown) => void; reject: (error: unknown) => void }[],
  created: 0,
}));
vi.mock("./loadTransport.ts", () => ({
  noteVoiceTransport: () => {},
  preloadVoiceTransport: () => {},
  loadTransport: () => new Promise((resolve, reject) => loader.pending.push({ resolve, reject })),
}));

afterEach(() => {
  cleanup();
  resetFetch();
  loader.pending.length = 0;
  loader.created = 0;
});

const status: VoiceStatus = { available: true, transport: "mock", voice: "demo", voices: ["demo"] };
const session: VoiceSessionResponse = {
  sessionId: "vs_1",
  conversationId: "c_1",
  botId: "b_1",
  botName: "Atlas",
  voice: "demo",
  expiresAt: Date.now() + 60_000,
  tools: [],
  connection: { protocol: "mock", greeting: "Hi", botName: "Atlas" },
};

const transport: LiveVoiceTransport = {
  connect: async () => {},
  setMuted: () => {},
  interrupt: () => {},
  sendToolResult: () => {},
  finish: async () => undefined,
  disconnect: () => {},
};
const factory = () => {
  loader.created += 1;
  return transport;
};

function setup() {
  const server = mockApi({
    "GET /api/conversations/:id/voice/status": () => status,
    "POST /api/conversations/:id/voice/sessions": () => session,
    "DELETE /api/conversations/:id/voice/sessions/:sid": () => ({ ok: true }),
  });
  const result: { current?: UseVoiceCallResult } = {};
  function Probe() {
    result.current = useVoiceCall({ conversationId: "c_1", botId: "b_1" });
    return null;
  }
  renderWithProviders(<Probe />);
  return { server, result };
}

const deletes = (server: ReturnType<typeof mockApi>) => server.calls.filter((c) => c.method === "DELETE").length;

describe("useVoiceCall with transports loaded on demand", () => {
  it("ends the session and never builds the transport when the call is hung up while its code loads", async () => {
    const { server, result } = setup();
    await waitFor(() => expect(result.current?.status?.available).toBe(true));
    let started!: Promise<void>;
    act(() => {
      started = result.current!.startCall();
    });
    await waitFor(() => expect(loader.pending).toHaveLength(1));
    expect(server.calls.some((c) => c.method === "POST")).toBe(true);

    await act(() => result.current!.endCall());
    await waitFor(() => expect(deletes(server)).toBe(1));
    await act(async () => {
      loader.pending[0]!.resolve(factory);
      await started;
    });
    expect(loader.created).toBe(0);
    expect(result.current!.callState).toBe("idle");
    expect(deletes(server)).toBe(1);
  });

  it("reports a transport that could not load as a sentence and ends the session", async () => {
    const { server, result } = setup();
    await waitFor(() => expect(result.current?.status?.available).toBe(true));
    let started!: Promise<void>;
    act(() => {
      started = result.current!.startCall();
    });
    await waitFor(() => expect(loader.pending).toHaveLength(1));
    await act(async () => {
      loader.pending[0]!.reject(new Error("The voice call couldn't start because part of the app didn't load. Check your connection and try again."));
      await started;
    });
    expect(result.current!.callState).toBe("error");
    expect(result.current!.error).toMatch(/couldn't start because part of the app didn't load/);
    await waitFor(() => expect(deletes(server)).toBe(1));
  });

  it("builds and connects the transport once its code arrives", async () => {
    const { server, result } = setup();
    await waitFor(() => expect(result.current?.status?.available).toBe(true));
    let started!: Promise<void>;
    act(() => {
      started = result.current!.startCall();
    });
    await waitFor(() => expect(loader.pending).toHaveLength(1));
    await act(async () => {
      loader.pending[0]!.resolve(factory);
      await started;
    });
    expect(loader.created).toBe(1);
    expect(result.current!.session?.sessionId).toBe("vs_1");
    await act(() => result.current!.endCall());
    await waitFor(() => expect(deletes(server)).toBe(1));
  });
});
