import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from "@tanstack/react-router";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Bot, Computer, Conversation } from "@botyard/core";
import { fixtureBots, fixtureComputers, fixtureConversations } from "../../dev/fixtures.ts";
import { resetWorkingBots } from "../../lib/events.ts";
import { qk } from "../../lib/queryKeys.ts";
import { ViewerProvider } from "../../lib/viewer.tsx";
import { apiError, mockApi, resetFetch } from "../../test/mockApi.ts";
import { testAdmin } from "../../test/viewers.ts";
import { ToastProvider } from "../../ui/index.ts";
import { ThreadPage } from "./ThreadPage.tsx";

afterEach(() => {
  vi.unstubAllGlobals();
  resetFetch();
  resetWorkingBots();
});

function renderThread(conversationId: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const root = createRootRoute();
  const thread = createRoute({ getParentRoute: () => root, path: "/chats/$conversationId", component: ThreadPage });
  const botDetail = createRoute({ getParentRoute: () => root, path: "/chats/bots/$botId", component: () => null });
  const chats = createRoute({ getParentRoute: () => root, path: "/chats", component: () => null });
  const router = createRouter({
    routeTree: root.addChildren([chats, thread, botDetail]),
    history: createMemoryHistory({ initialEntries: [`/chats/${conversationId}`] }),
  });
  render(
    <QueryClientProvider client={client}>
      <ViewerProvider user={testAdmin}>
        <ToastProvider>
          <RouterProvider router={router} />
        </ToastProvider>
      </ViewerProvider>
    </QueryClientProvider>,
  );
  return client;
}

describe("ThreadHeader responsive layout", () => {
  it("opens a phone workspace from a single header row and returns to a draft without booting the computer", async () => {
    vi.stubGlobal("matchMedia", (media: string) => ({ media, matches: false, addEventListener() {}, removeEventListener() {} }));
    const bot = { ...fixtureBots[0]!, computer: { ...fixtureBots[0]!.computer, enabled: true, autoStart: false } };
    const conversation = { ...fixtureConversations[0]!, id: "c_phone", ownerId: testAdmin.id, awaitingApproval: undefined, botIds: [bot.id] };
    const server = mockApi({
      "GET /api/bots": () => ({ items: [bot] }),
      "GET /api/computers": () => ({ items: [] }),
      "GET /api/conversations/c_phone": () => conversation,
      "GET /api/conversations/c_phone/messages": () => ({ items: [] }),
      "GET /api/conversations/c_phone/checkpoints": () => ({ items: [] }),
      "GET /api/conversations/c_phone/voice/status": () => ({ available: false }),
      "GET /api/bots/b_atlas/capabilities": () => ({ skills: [], mcpServers: [] }),
    });
    renderThread("c_phone");
    const user = userEvent.setup();
    const input = await screen.findByLabelText<HTMLTextAreaElement>("Message Atlas", {}, { timeout: 5000 });
    await user.type(input, "Keep this draft");
    const button = within(screen.getByRole("banner")).getByRole("button", { name: "Show computer details" });
    expect(button.parentElement?.classList.contains("basis-full")).toBe(false);
    await user.click(button);
    const workspace = await screen.findByRole("dialog", { name: /Atlas’s workspace/ });
    expect(within(workspace).getAllByText("Computer is off")).toHaveLength(1);
    const panel = within(workspace).getByRole("tabpanel");
    panel.scrollTop = 150;
    await user.click(within(workspace).getByRole("tab", { name: "Files" }));
    expect(panel.scrollTop).toBe(0);
    expect(within(panel).getByRole("button", { name: "Start computer" })).toBeTruthy();
    await user.click(within(workspace).getByRole("button", { name: "Close" }));
    expect(input.value).toBe("Keep this draft");
    expect(server.writes().filter((w) => w.path.endsWith("/computer/start"))).toHaveLength(0);
  });

  it("wraps status pills onto a secondary row on mobile so title, voice, and menu stay intact", async () => {
    const bot: Bot = {
      ...fixtureBots[0]!,
      id: "b_hn",
      name: "Hacker News Bot",
    };
    const computer: Computer = {
      ...fixtureComputers()[0]!,
      id: "k_hn",
      botId: "b_hn",
      name: "Hacker News Bot-01",
      state: "busy",
    };
    const conv: Conversation = {
      ...fixtureConversations[0]!,
      id: "c_hn",
      title: "Hacker News Bot",
      botIds: ["b_hn"],
    };

    mockApi({
      "GET /api/bots": () => ({ items: [bot] }),
      "GET /api/computers": () => ({ items: [computer] }),
      "GET /api/conversations/c_hn": () => conv,
      "GET /api/conversations/c_hn/messages": () => ({ items: [] }),
      "GET /api/conversations/c_hn/checkpoints": () => ({ items: [] }),
      "GET /api/conversations/c_hn/voice/status": () => ({ available: true }),
      "GET /api/conversations/c_hn/browser": () => ({
        mode: "human-control",
        url: "https://news.ycombinator.com",
        controller: { userId: testAdmin.id, displayName: testAdmin.name },
      }),
      "GET /api/bots/b_hn/capabilities": () => ({ skills: [], mcpServers: [] }),
    });

    renderThread("c_hn");
    const header = await screen.findByRole("banner");
    const heading = await within(header).findByRole("heading", { name: "Hacker News Bot" });
    const controlButton = await within(header).findByRole("button", { name: "Open private browser control" });
    const computerButton = within(header).getByRole("button", { name: "Computer Hacker News Bot-01: busy. Show details" });
    const voiceButton = within(header).getByRole("button", { name: "Start voice call" });
    const optionsButton = within(header).getByRole("button", { name: "Chat options" });

    // Header wraps on mobile and returns to a single row at the shell breakpoint.
    expect(header.className).toContain("flex-wrap");
    expect(header.className).toContain("shell:flex-nowrap");

    // Status pills (Control + Computer) live in a full-width mobile strip ordered after the primary row,
    // and move inline between title and actions on desktop.
    const statusStrip = controlButton.parentElement!;
    expect(statusStrip).toBe(computerButton.parentElement);
    expect(statusStrip.className).toContain("order-3");
    expect(statusStrip.className).toContain("basis-full");
    expect(statusStrip.className).toContain("shell:order-2");
    expect(statusStrip.className).toContain("shell:basis-auto");

    // Voice and options icons live in a non-shrinking action group alongside the title on row 1.
    const actionsGroup = voiceButton.closest(".order-2");
    expect(actionsGroup).not.toBeNull();
    expect(actionsGroup?.className).toContain("shrink-0");
    expect(actionsGroup?.className).toContain("shell:order-3");
    expect(actionsGroup?.contains(optionsButton)).toBe(true);
    expect(actionsGroup?.contains(heading)).toBe(false);
    expect(statusStrip.contains(voiceButton)).toBe(false);
  });

  it("omits the status strip when the bot has no computer and no active status pills", async () => {
    const bot: Bot = {
      ...fixtureBots[0]!,
      id: "b_plain",
      name: "Plain Bot",
      computer: { ...fixtureBots[0]!.computer, enabled: false },
    };
    const conv: Conversation = {
      ...fixtureConversations[0]!,
      id: "c_plain",
      title: "Plain Bot",
      botIds: ["b_plain"],
    };

    mockApi({
      "GET /api/bots": () => ({ items: [bot] }),
      "GET /api/computers": () => ({ items: [] }),
      "GET /api/conversations/c_plain": () => conv,
      "GET /api/conversations/c_plain/messages": () => ({ items: [] }),
      "GET /api/conversations/c_plain/checkpoints": () => ({ items: [] }),
      "GET /api/conversations/c_plain/voice/status": () => ({ available: true }),
      "GET /api/bots/b_plain/capabilities": () => ({ skills: [], mcpServers: [] }),
    });

    renderThread("c_plain");
    const header = await screen.findByRole("banner");
    await within(header).findByRole("heading", { name: "Plain Bot" });
    expect(header.querySelector(".basis-full")).toBeNull();
  });
});

it.each([false, true])("keeps a draft after a failed greeting (creation notice saved: %s)", async (noticeSaved) => {
  const bot: Bot = { ...fixtureBots[0]!, createdBy: testAdmin.id, setup: { state: "pending", purpose: "", revision: 0 } };
  const conversation = { ...fixtureConversations[0]!, id: "c_intro", botIds: [bot.id], ownerId: testAdmin.id };
  let attempts = 0;
  mockApi({
    "GET /api/bots": () => ({ items: [bot] }),
    "GET /api/computers": () => ({ items: [] }),
    "GET /api/conversations/c_intro": () => conversation,
    "GET /api/conversations/c_intro/messages": () => ({ items: attempts && noticeSaved ? [{
      id: "m_notice", conversationId: "c_intro", role: "system", author: { type: "system" },
      parts: [{ type: "text", text: "Atlas was just created." }], meta: {}, createdAt: 1,
    }] : [] }),
    "GET /api/conversations/c_intro/checkpoints": () => ({ items: [] }),
    "GET /api/conversations/c_intro/voice/status": () => ({ available: false }),
    "GET /api/bots/b_atlas/capabilities": () => ({ skills: [], mcpServers: [] }),
    "POST /api/conversations/c_intro/kickoff": () => ++attempts === 1
      ? apiError(503, "unavailable", "Please try again.") : { started: false },
  });
  const client = renderThread("c_intro");
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("Atlas couldn't send its first message. Please try again.");
  const header = within(screen.getByRole("banner"));
  expect(header.getByText("Computer")).toBeTruthy();
  expect(header.queryByText("Stopped")).toBeNull();
  const input = screen.getByLabelText<HTMLTextAreaElement>("Message Atlas");
  await userEvent.type(input, "Compare these ideas");
  if (noticeSaved) {
    await act(async () => { await client.invalidateQueries({ queryKey: qk.conversations.messages("c_intro") }); });
    expect(await screen.findByText("Atlas was just created.")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("Atlas couldn't send its first message.");
  }
  expect(attempts).toBe(1);
  // The server starts a bot again whether or not its creation notice was saved.
  await userEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByText(noticeSaved ? /Send a message to tell Atlas/ : /Tell Atlas what you’d like help with/)).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(input.value).toBe("Compare these ideas");
  expect(attempts).toBe(2);
});
