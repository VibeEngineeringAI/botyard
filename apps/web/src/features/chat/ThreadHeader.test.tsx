import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from "@tanstack/react-router";
import { render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { Bot, Computer, Conversation } from "@botyard/core";
import { fixtureBots, fixtureComputers, fixtureConversations } from "../../dev/fixtures.ts";
import { resetWorkingBots } from "../../lib/events.ts";
import { ViewerProvider } from "../../lib/viewer.tsx";
import { mockApi, resetFetch } from "../../test/mockApi.ts";
import { testAdmin } from "../../test/viewers.ts";
import { ToastProvider } from "../../ui/index.ts";
import { ThreadPage } from "./ThreadPage.tsx";

afterEach(() => {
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
  return render(
    <QueryClientProvider client={client}>
      <ViewerProvider user={testAdmin}>
        <ToastProvider>
          <RouterProvider router={router} />
        </ToastProvider>
      </ViewerProvider>
    </QueryClientProvider>,
  );
}

describe("ThreadHeader responsive layout", () => {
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
