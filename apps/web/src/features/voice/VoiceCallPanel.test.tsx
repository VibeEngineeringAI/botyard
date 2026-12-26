import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Bot, Message, VoiceSessionResponse, VoiceStatus } from "@botyard/core";
import { mockApi, resetFetch } from "../../test/mockApi.ts";
import { renderWithProviders, testAdmin, testMember } from "../../test/render.tsx";
import { KNOWN_TOOLS } from "../bots/botForm.ts";
import { MessageView } from "../chat/MessageView.tsx";
import { resolveAuthor, toChatMessage } from "../chat/types.ts";
import { useVoiceCall } from "./useVoiceCall.ts";
import { VoiceCallPanel } from "./VoiceCallPanel.tsx";

afterEach(() => {
  cleanup();
  resetFetch();
});

const atlas: Bot = {
  id: "b_atlas",
  name: "Atlas",
  role: "Research",
  instructions: "",
  color: "#3867C8",
  glyph: "circle",
  computer: { enabled: false, autoStart: false, memoryMiB: 512, diskMiB: 2048, distro: "alpine", network: true },
  canMessage: "all",
  requireApprovalFor: [],
  createdAt: 0,
  updatedAt: 0,
};

const juno: Bot = {
  ...atlas,
  id: "b_juno",
  name: "Juno",
  role: "Ops",
  color: "#16856B",
  glyph: "triangle",
};

function Harness({
  conversationId = "c_atlas",
  bots = [atlas],
  isAdmin = false,
  onClose = () => {},
}: {
  conversationId?: string;
  bots?: Bot[];
  isAdmin?: boolean;
  onClose?: () => void;
}) {
  const [selectedBotId, setSelectedBotId] = useState(bots[0]!.id);
  const voice = useVoiceCall({ conversationId, botId: selectedBotId, enabled: true });
  return (
    <VoiceCallPanel
      bots={bots}
      selectedBotId={selectedBotId}
      onSelectBotId={setSelectedBotId}
      voice={voice}
      isAdmin={isAdmin}
      onClose={onClose}
    />
  );
}

describe("VoiceCallPanel & useVoiceCall", () => {
  it("starts a demo voice call, persists user and assistant transcripts, supports mute/interrupt/hangup", async () => {
    const status: VoiceStatus = {
      available: true,
      transport: "mock",
      voice: "demo",
      voices: ["demo", "alloy"],
    };
    const session: VoiceSessionResponse = {
      sessionId: "vs_demo_1",
      conversationId: "c_atlas",
      botId: "b_atlas",
      botName: "Atlas",
      voice: "demo",
      expiresAt: Date.now() + 60_000,
      tools: [],
      connection: { protocol: "mock", greeting: "Hello from Atlas voice!", botName: "Atlas" },
    };

    const server = mockApi({
      "GET /api/conversations/:id/voice/status": () => status,
      "POST /api/conversations/:id/voice/sessions": () => session,
      "POST /api/conversations/:id/voice/sessions/:sid/transcript": (body) => {
        const b = body as { role: "user" | "assistant"; text: string; turnId: string };
        const msg: Message = {
          id: `m_${b.turnId}`,
          conversationId: "c_atlas",
          author: b.role === "user" ? { type: "user" } : { type: "bot", botId: "b_atlas" },
          role: b.role,
          parts: [{ type: "text", text: b.text }],
          meta: { voice: true },
          createdAt: Date.now(),
        };
        return { message: msg, duplicate: false };
      },
      "DELETE /api/conversations/:id/voice/sessions/:sid": () => ({ ok: true }),
      "GET /api/conversations/:id/messages": () => ({ items: [] }),
    });

    const onClose = vi.fn();
    renderWithProviders(<Harness onClose={onClose} />);

    // Wait for status to load and pick a voice preset
    const voiceSelect = await screen.findByRole("combobox", { name: "Voice preset" });
    await userEvent.selectOptions(voiceSelect, "alloy");

    await userEvent.click(screen.getByRole("button", { name: "Start call" }));

    // Greeting caption appears and transitions to Listening
    expect(await screen.findByText("Hello from Atlas voice!")).toBeTruthy();
    await waitFor(() => expect(screen.getByText("Listening")).toBeTruthy());
    const panel = screen.getByRole("region", { name: "Live voice call" });
    expect(panel.querySelector('[data-mood="listening"]')).toBeTruthy();

    // Greeting transcript persisted
    await waitFor(() =>
      expect(
        server.writes().some(
          (w) =>
            w.path === "/api/conversations/c_atlas/voice/sessions/vs_demo_1/transcript" &&
            (w.body as { role?: string; text?: string }).role === "assistant" &&
            (w.body as { text?: string }).text === "Hello from Atlas voice!",
        ),
      ).toBe(true),
    );

    // Mute and unmute
    const muteBtn = screen.getByRole("button", { name: "Mute microphone" });
    await userEvent.click(muteBtn);
    expect(panel.querySelector('[data-mood="listening"]')).toBeNull();
    expect(screen.getByRole("button", { name: "Unmute microphone" }).getAttribute("aria-pressed")).toBe("true");
    await userEvent.click(screen.getByRole("button", { name: "Unmute microphone" }));

    // Simulate speaking in demo mode -> persists user + assistant transcripts
    await userEvent.type(screen.getByRole("textbox", { name: "Simulate speaking" }), "Summarize my tasks");
    await userEvent.click(screen.getByRole("button", { name: "Speak" }));

    await waitFor(() =>
      expect(
        server.writes().some(
          (w) =>
            w.path === "/api/conversations/c_atlas/voice/sessions/vs_demo_1/transcript" &&
            (w.body as { role?: string; text?: string }).role === "user" &&
            (w.body as { text?: string }).text === "Summarize my tasks",
        ),
      ).toBe(true),
    );

    await waitFor(() => expect(screen.getByText(/Heard you say "Summarize my tasks"/)).toBeTruthy());
    // The reply is spoken to its end (its whole transcript is saved) before the person hangs up.
    await waitFor(() =>
      expect(server.writes().some((w) => /^Heard you say .+ conversation\.$/.test((w.body as { text?: string } | undefined)?.text ?? ""))).toBe(true),
    );

    // Hang up ends the session and closes the panel
    await userEvent.click(screen.getByRole("button", { name: "End call" }));
    await waitFor(() =>
      expect(
        server.writes().some(
          (w) => w.method === "DELETE" && w.path === "/api/conversations/c_atlas/voice/sessions/vs_demo_1",
        ),
      ).toBe(true),
    );
    expect(onClose).toHaveBeenCalledTimes(1);
    // The bot had answered by voice: nothing is handed to the text chat.
    expect(server.writes().some((w) => w.path.endsWith("/answer"))).toBe(false);
  });

  describe("hanging up before the bot answered", () => {
    const status: VoiceStatus = { available: true, transport: "mock", voice: "demo", voices: ["demo"] };
    const session: VoiceSessionResponse = {
      sessionId: "vs_demo_2",
      conversationId: "c_atlas",
      botId: "b_atlas",
      botName: "Atlas",
      voice: "demo",
      expiresAt: Date.now() + 60_000,
      tools: [],
      connection: { protocol: "mock", greeting: "Hello from Atlas voice!", botName: "Atlas" },
    };
    const sessionPath = "/api/conversations/c_atlas/voice/sessions/vs_demo_2";
    const serve = () =>
      mockApi({
        "GET /api/conversations/:id/voice/status": () => status,
        "POST /api/conversations/:id/voice/sessions": () => session,
        "POST /api/conversations/:id/voice/sessions/:sid/transcript": (body) => {
          const b = body as { role: "user" | "assistant"; text: string; turnId: string };
          return {
            duplicate: false,
            message: {
              id: `m_${b.turnId}`, conversationId: "c_atlas", role: b.role, author: b.role === "user" ? { type: "user" } : { type: "bot", botId: "b_atlas" },
              parts: [{ type: "text", text: b.text }], meta: { voice: true }, createdAt: Date.now(),
            } satisfies Message,
          };
        },
        "POST /api/conversations/:id/voice/sessions/:sid/answer": () => ({ started: true }),
        "DELETE /api/conversations/:id/voice/sessions/:sid": () => ({ ok: true }),
        "GET /api/conversations/:id/messages": () => ({ items: [] }),
      });
    /** Starts the demo call and says something, without waiting for the bot's reply. */
    const speak = async (text: string) => {
      await userEvent.click(await screen.findByRole("button", { name: "Start call" }));
      await waitFor(() => expect(screen.getByText("Listening")).toBeTruthy());
      await userEvent.type(screen.getByRole("textbox", { name: "Simulate speaking" }), text);
      await userEvent.click(screen.getByRole("button", { name: "Speak" }));
    };
    const voiceWrites = (server: ReturnType<typeof serve>) =>
      server.writes().filter((w) => w.path.startsWith(sessionPath)).map((w) => {
        const body = w.body as { role?: string; text?: string; turnId?: string } | undefined;
        return `${w.method} ${w.path.slice(sessionPath.length) || "/"}${body?.role ? ` ${body.role}` : ""}`;
      });

    it("saves what the person said, has the bot answer it in the chat, then ends the call", async () => {
      const server = serve();
      const onClose = vi.fn();
      renderWithProviders(<Harness onClose={onClose} />);
      await speak("Book the flight to Lisbon");
      await userEvent.click(screen.getByRole("button", { name: "End call" }));

      // The call is off the screen at once.
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(screen.queryByText("Thinking…")).toBeNull();
      await waitFor(() => expect(voiceWrites(server).at(-1)).toBe("DELETE /"));
      // Greeting, the person's turn, the hand-over, the end: the demo's spoken reply never came.
      expect(voiceWrites(server)).toEqual(["POST /transcript assistant", "POST /transcript user", "POST /answer", "DELETE /"]);
      const said = server.writes().find((w) => (w.body as { role?: string } | undefined)?.role === "user")!.body as { turnId: string; text: string };
      expect(said.text).toBe("Book the flight to Lisbon");
      expect(server.writes().find((w) => w.path.endsWith("/answer"))!.body).toEqual({ turnId: said.turnId });
    });

    it("does the same when the person leaves the conversation instead of pressing End call", async () => {
      const server = serve();
      const view = renderWithProviders(<Harness />);
      await speak("Remind me at nine");
      view.unmount();
      await waitFor(() => expect(voiceWrites(server).at(-1)).toBe("DELETE /"));
      expect(voiceWrites(server)).toEqual(["POST /transcript assistant", "POST /transcript user", "POST /answer", "DELETE /"]);
    });
  });

  it("shows a plain-sentence notice when voice is unavailable, hides Start call, and offers Configure providers for admins", async () => {
    mockApi({
      "GET /api/conversations/:id/voice/status": (): VoiceStatus => ({
        available: false,
        reason: "Voice calls are not enabled in this workspace yet.",
        voices: [],
      }),
    });

    renderWithProviders(<Harness isAdmin />);
    expect(await screen.findByText("Voice calls are not enabled in this workspace yet.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Start call" })).toBeNull();
    expect(screen.getByRole("link", { name: "Configure providers" })).toBeTruthy();
  });

  it("shows an inline retry alert when voice status fails to load", async () => {
    let attempts = 0;
    mockApi({
      "GET /api/conversations/:id/voice/status": () => {
        attempts += 1;
        if (attempts === 1) {
          return new Response(JSON.stringify({ error: { message: "Temporary voice check failure." } }), {
            status: 500,
            headers: { "Content-Type": "application/json" },
          });
        }
        return { available: true, transport: "mock", voice: "demo", voices: ["demo"] } satisfies VoiceStatus;
      },
    });

    renderWithProviders(<Harness />);
    expect(await screen.findByText("Temporary voice check failure.")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("button", { name: "Start call" })).toBeTruthy();
  });

  it("never leaks provider or model names to non-admin members", async () => {
    mockApi({
      "GET /api/conversations/:id/voice/status": (): VoiceStatus => ({
        available: true,
        transport: "mock",
        voice: "alloy",
        voices: ["alloy", "coral"],
        // Even if metadata were ever returned, the voice panel must never display it to members.
        providerId: "prv_openai_secret",
        providerKind: "openai",
        model: "gpt-realtime-secret",
      }),
      "POST /api/conversations/:id/voice/sessions": (): VoiceSessionResponse => ({
        sessionId: "vs_member_1",
        conversationId: "c_atlas",
        botId: "b_atlas",
        botName: "Atlas",
        voice: "alloy",
        expiresAt: Date.now() + 60_000,
        tools: [],
        connection: { protocol: "mock", greeting: "Hi there!", botName: "Atlas" },
        meta: { providerId: "prv_openai_secret", providerKind: "openai", model: "gpt-realtime-secret" },
      }),
      "POST /api/conversations/:id/voice/sessions/:sid/transcript": () => ({
        message: {
          id: "m_1",
          conversationId: "c_atlas",
          author: { type: "bot", botId: "b_atlas" },
          role: "assistant",
          parts: [{ type: "text", text: "Hi there!" }],
          meta: { voice: true },
          createdAt: Date.now(),
        },
        duplicate: false,
      }),
      "DELETE /api/conversations/:id/voice/sessions/:sid": () => ({ ok: true }),
      "GET /api/conversations/:id/messages": () => ({ items: [] }),
    });

    const { container } = renderWithProviders(<Harness />, undefined, { viewer: testMember });
    await userEvent.click(await screen.findByRole("button", { name: "Start call" }));
    expect(await screen.findByText("Hi there!")).toBeTruthy();
    const text = container.textContent ?? "";
    expect(text).not.toContain("gpt-realtime");
    expect(text).not.toContain("prv_openai");
    expect(text.toLowerCase()).not.toContain("openai");
    await userEvent.click(screen.getByRole("button", { name: "End call" }));
  });

  it("offers 1-tap bot picker chips in group chats with multiple active bots", async () => {
    const server = mockApi({
      "GET /api/conversations/:id/voice/status": (): VoiceStatus => ({
        available: true,
        transport: "mock",
        voice: "demo",
        voices: ["demo"],
      }),
      "POST /api/conversations/:id/voice/sessions": (body): VoiceSessionResponse => {
        const b = body as { botId?: string };
        return {
          sessionId: "vs_group",
          conversationId: "g_1",
          botId: b.botId ?? "b_juno",
          botName: "Juno",
          voice: "demo",
          expiresAt: Date.now() + 60_000,
          tools: [],
          connection: { protocol: "mock", greeting: "Juno on the line.", botName: "Juno" },
        };
      },
      "POST /api/conversations/:id/voice/sessions/:sid/transcript": () => ({
        message: {
          id: "m_g",
          conversationId: "g_1",
          author: { type: "bot", botId: "b_juno" },
          role: "assistant",
          parts: [{ type: "text", text: "Juno on the line." }],
          meta: { voice: true },
          createdAt: Date.now(),
        },
        duplicate: false,
      }),
      "DELETE /api/conversations/:id/voice/sessions/:sid": () => ({ ok: true }),
      "GET /api/conversations/:id/messages": () => ({ items: [] }),
    });

    renderWithProviders(<Harness conversationId="g_1" bots={[atlas, juno]} isAdmin />, undefined, { viewer: testAdmin });
    const botGroup = await screen.findByRole("radiogroup", { name: "Bot for voice call" });
    await userEvent.click(within(botGroup).getByRole("radio", { name: "Juno" }));
    await userEvent.click(screen.getByRole("button", { name: "Start call" }));

    expect(await screen.findByText("Juno on the line.")).toBeTruthy();
    expect(
      server.writes().some(
        (w) =>
          w.path === "/api/conversations/g_1/voice/sessions" &&
          (w.body as { botId?: string }).botId === "b_juno",
      ),
    ).toBe(true);
    await userEvent.click(screen.getByRole("button", { name: "End call" }));
  });

  it("renders a subtle Voice indicator and group provenance on messages with meta.voice === true", async () => {
    const bots = new Map<string, Bot>([[atlas.id, atlas]]);
    const stored: Message = {
      id: "m_voice",
      conversationId: "c_atlas",
      author: { type: "bot", botId: atlas.id },
      role: "assistant",
      parts: [{ type: "text", text: "Spoken response." }],
      meta: { voice: true, voiceReportedBy: "u_alice" },
      createdAt: Date.UTC(2026, 10, 25, 10, 42),
    };
    const chatMsg = toChatMessage(stored);
    expect(chatMsg.metadata?.voice).toBe(true);
    expect(chatMsg.metadata?.voiceReportedBy).toBe("u_alice");

    renderWithProviders(
      <MessageView
        message={chatMsg}
        author={resolveAuthor(chatMsg, bots, atlas.id)}
        bots={bots}
        voiceReportedByName="Alice"
      />,
    );
    const article = await screen.findByRole("article", { name: "Atlas said" });
    const marker = within(article).getByText("Voice · via Alice");
    expect(marker).toBeTruthy();
    expect(marker.getAttribute("title")).toBe("From Alice's live voice call");
  });

  it("renders clickable markdown links in a voice-posted message and shows Posting to chat… while active", async () => {
    const bots = new Map<string, Bot>([[atlas.id, atlas]]);
    const stored: Message = {
      id: "m_voice_link",
      conversationId: "c_atlas",
      author: { type: "bot", botId: atlas.id },
      role: "assistant",
      parts: [{ type: "text", text: "Try [Allrecipes Search](https://www.allrecipes.com/search)." }],
      meta: { voice: true, voiceReportedBy: "u_alice" },
      createdAt: Date.UTC(2026, 10, 25, 10, 42),
    };
    const chatMsg = toChatMessage(stored);
    renderWithProviders(
      <>
        <MessageView
          message={chatMsg}
          author={resolveAuthor(chatMsg, bots, atlas.id)}
          bots={bots}
        />
        <VoiceCallPanel
          bots={[atlas]}
          selectedBotId={atlas.id}
          onSelectBotId={() => {}}
          onClose={() => {}}
          voice={{
            status: { available: true, transport: "webrtc", voice: "alloy", voices: ["alloy"] },
            statusLoading: false,
            statusError: null,
            retryStatus: () => {},
            callState: "thinking",
            active: true,
            muted: false,
            getAudioLevel: () => 0,
            subscribeAudioLevel: () => () => {},
            activeTool: "post_to_chat",
            liveCaption: null,
            transcriptWarning: null,
            error: null,
            protocol: "openai-webrtc",
            session: {
              sessionId: "vs_1",
              conversationId: "c_atlas",
              botId: atlas.id,
              botName: atlas.name,
              voice: "alloy",
              expiresAt: Date.now() + 60_000,
              tools: ["post_to_chat"],
              connection: { protocol: "openai-webrtc", sdpAnswer: "v=0", dataChannelLabel: "oai-events" },
            },
            selectedVoice: "alloy",
            setSelectedVoice: () => {},
            startCall: async () => {},
            endCall: async () => {},
            toggleMute: () => {},
            interrupt: () => {},
            simulateSpeech: () => {},
            clearError: () => {},
          }}
        />
      </>,
    );
    const link = await screen.findByRole("button", { name: "Allrecipes Search" });
    expect(link.getAttribute("data-streamdown")).toBe("link");
    expect(screen.getByText("Voice").getAttribute("title")).toBe("From a live voice call");
    expect(screen.getByText("Posting to chat…")).toBeTruthy();
  });

  it("opens Streamdown's link safety confirmation dialog showing the full URL instead of navigating immediately", async () => {
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
    try {
      const bots = new Map<string, Bot>([[atlas.id, atlas]]);
      const destination = "https://www.allrecipes.com/search?q=pasta";
      const stored: Message = {
        id: "m_voice_safety",
        conversationId: "c_atlas",
        author: { type: "bot", botId: atlas.id },
        role: "assistant",
        parts: [{ type: "text", text: `Open [Pasta Recipes](${destination}) for details.` }],
        meta: { voice: true },
        createdAt: Date.UTC(2026, 10, 25, 10, 42),
      };
      const chatMsg = toChatMessage(stored);
      renderWithProviders(
        <MessageView
          message={chatMsg}
          author={resolveAuthor(chatMsg, bots, atlas.id)}
          bots={bots}
        />,
      );

      const link = await screen.findByRole("button", { name: "Pasta Recipes" });
      await userEvent.click(link);

      expect(openSpy).not.toHaveBeenCalled();
      const modal = document.querySelector('[data-streamdown="link-safety-modal"]');
      expect(modal).toBeTruthy();
      expect(within(modal as HTMLElement).getByText("Open external link?")).toBeTruthy();
      expect(within(modal as HTMLElement).getByText(destination)).toBeTruthy();
    } finally {
      openSpy.mockRestore();
    }
  });

  it("does not render executable javascript: links in voice-posted messages", async () => {
    const bots = new Map<string, Bot>([[atlas.id, atlas]]);
    const stored: Message = {
      id: "m_voice_xss",
      conversationId: "c_atlas",
      author: { type: "bot", botId: atlas.id },
      role: "assistant",
      parts: [{ type: "text", text: "Check [Click me](javascript:alert(1)) now." }],
      meta: { voice: true },
      createdAt: Date.UTC(2026, 10, 25, 10, 42),
    };
    const chatMsg = toChatMessage(stored);
    const { container } = renderWithProviders(
      <MessageView
        message={chatMsg}
        author={resolveAuthor(chatMsg, bots, atlas.id)}
        bots={bots}
      />,
    );

    await screen.findByText(/Check/);
    expect(container.querySelector('a[href^="javascript:" i]')).toBeNull();
    expect(container.querySelector('button[data-streamdown="link"]')).toBeNull();
  });

  it("lists post_to_chat in KNOWN_TOOLS so approvals can disable it in voice", () => {
    expect(KNOWN_TOOLS).toContainEqual({
      name: "post_to_chat",
      description: "Post links, code, or lists into chat during a voice call",
    });
  });
});

it("animates the speaking mouth from the current level without remounting and unsubscribes on close", async () => {
  const listeners = new Set<(level: number) => void>();
  const subscribeAudioLevel = (listener: (level: number) => void) => {
    listeners.add(listener);
    listener(0);
    return () => { listeners.delete(listener); };
  };
  function SpeakingPanel() {
    const controls = useVoiceCall({ conversationId: "c_atlas", botId: atlas.id, enabled: false });
    return (
      <VoiceCallPanel
        bots={[atlas]}
        selectedBotId={atlas.id}
        onSelectBotId={() => {}}
        onClose={() => {}}
        voice={{ ...controls, active: true, callState: "speaking", subscribeAudioLevel }}
      />
    );
  }

  const view = renderWithProviders(<SpeakingPanel />);
  const panel = await screen.findByRole("region", { name: "Live voice call" });
  const face = panel.querySelector<SVGElement>('[data-mood="speaking"]')!;
  const opening = () => Number(face.parentElement!.style.getPropertyValue("--buddy-speech"));
  const quiet = opening();
  expect(quiet).toBeGreaterThan(0);
  for (const listener of listeners) listener(0.75);
  expect(opening()).toBeGreaterThan(quiet);
  expect(panel.querySelector('[data-mood="speaking"]')).toBe(face);
  view.unmount();
  expect(listeners.size).toBe(0);
});
