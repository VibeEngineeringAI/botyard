/**
 * A new bot's first message (kickoff): when it can't start, or starts and fails, the empty chat
 * says so with a Retry, sends admins to the page that fixes it, and sends members to an admin,
 * instead of promising a message that never comes.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from "@tanstack/react-router";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import type { Bot, Message, PublicUser } from "@botyard/core";
import { fixtureBots, fixtureConversations } from "../../dev/fixtures.ts";
import { resetWorkingBots } from "../../lib/events.ts";
import { qk } from "../../lib/queryKeys.ts";
import { ViewerProvider } from "../../lib/viewer.tsx";
import { apiError, mockApi, resetFetch, type Handler } from "../../test/mockApi.ts";
import { testAdmin, testMember } from "../../test/viewers.ts";
import { ToastProvider } from "../../ui/index.ts";
import { ThreadPage } from "./ThreadPage.tsx";

afterEach(() => {
  resetFetch();
  resetWorkingBots();
});

const CONVERSATION = "c_digest";
const BOT = "b_digest";

const notice: Message = {
  id: "msg_notice", conversationId: CONVERSATION, author: { type: "system" }, role: "system",
  parts: [{ type: "text", text: "Hacker News Bot was just created. It starts by asking what it is for." }], meta: {}, createdAt: 1,
};
const failedReply = (id: string, error: string, category?: string): Message => ({
  id, conversationId: CONVERSATION, author: { type: "bot", botId: BOT }, role: "assistant",
  parts: [{ type: "data-botyard-status", data: { incomplete: true, reason: "error", error, ...(category ? { category } : {}) } }], meta: { incomplete: true }, createdAt: 2,
});
const reply = (id: string, text: string): Message => ({
  id, conversationId: CONVERSATION, author: { type: "bot", botId: BOT }, role: "assistant", parts: [{ type: "text", text }], meta: {}, createdAt: 3,
});

/** A stand-in server: the new bot is the viewer's own, and each kickoff is answered by the next of `kickoffs`. */
function server(viewer: PublicUser, kickoffs: Handler[], messages: Message[] = []) {
  const bot: Bot = { ...fixtureBots.find((b) => b.id === BOT)!, createdBy: viewer.id };
  const state = { messages: [...messages], kickoffs: 0 };
  mockApi({
    "GET /api/bots": () => ({ items: [bot] }),
    "GET /api/computers": () => ({ items: [] }),
    "GET /api/users": () => ({ items: [testAdmin, testMember] }),
    [`GET /api/conversations/${CONVERSATION}`]: () => ({ ...fixtureConversations.find((c) => c.id === CONVERSATION)!, ownerId: viewer.id }),
    [`GET /api/conversations/${CONVERSATION}/messages`]: () => ({ items: state.messages }),
    [`GET /api/conversations/${CONVERSATION}/checkpoints`]: () => ({ items: [] }),
    [`GET /api/conversations/${CONVERSATION}/turn`]: () => ({ active: false }),
    [`GET /api/conversations/${CONVERSATION}/people`]: () => ({ items: [] }),
    "GET /api/bots/:id/capabilities": () => ({ skills: [], mcpServers: [] }),
    [`POST /api/conversations/${CONVERSATION}/kickoff`]: (body, url, init) => kickoffs[state.kickoffs++]!(body, url, init),
  });
  return state;
}

function renderThread(viewer: PublicUser) {
  const rootRoute = createRootRoute();
  const thread = createRoute({ getParentRoute: () => rootRoute, path: "/chats/$conversationId", component: ThreadPage });
  const router = createRouter({ routeTree: rootRoute.addChildren([thread]), history: createMemoryHistory({ initialEntries: [`/chats/${CONVERSATION}`] }) });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <ViewerProvider user={viewer}>
          <RouterProvider router={router as never} />
        </ViewerProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
  /** What a stored message's event does: the chat reads its messages again. */
  const refresh = () => act(() => client.invalidateQueries({ queryKey: qk.conversations.messages(CONVERSATION) }));
  return { refresh };
}

const failure = () => screen.findByRole("alert", {}, { timeout: 3000 });

describe("a new bot whose first message can't start", () => {
  it("tells an admin it has no model and links to the model providers", async () => {
    const state = server(testAdmin, [() => apiError(503, "not_configured", "The bot's model is not set up correctly. Ask an admin to check it.")]);
    renderThread(testAdmin);
    const alert = await failure();
    expect(alert.textContent).toContain("Hacker News Bot couldn't send its first message. It has no model it can use.");
    expect(alert.textContent).toContain("Add a model provider, or pick a model in its settings. You can also write to it below.");
    expect(screen.getByRole("link", { name: "Open model providers" }).getAttribute("href")).toBe("/models/providers");
    expect(screen.queryByText(/It will ask what you need in a moment/)).toBeNull();
    expect(screen.getByText("Hacker News Bot is new. Tell it what you need below.")).toBeTruthy();
    expect(state.kickoffs).toBe(1);
  });

  it("sends a member to an admin, with no link to admin pages", async () => {
    server(testMember, [() => apiError(503, "not_configured", "The bot's model is not set up correctly. Ask an admin to check it.")]);
    renderThread(testMember);
    const alert = await failure();
    expect(alert.textContent).toContain("It has no model it can use.");
    expect(alert.textContent).toContain("Ask an admin to set up a model provider. You can also write to it below.");
    expect(screen.queryByRole("link", { name: "Open model providers" })).toBeNull();
  });

  it("says the server can't be reached, and Retry asks again until the bot starts", async () => {
    const state = server(testAdmin, [
      () => Promise.reject(new TypeError("Failed to fetch")),
      () => {
        state.messages.push(notice, reply("msg_hi", "Hi! What should I keep an eye on?"));
        return { started: true };
      },
    ]);
    const { refresh } = renderThread(testAdmin);
    const alert = await failure();
    expect(alert.textContent).toContain("Could not reach the Botyard server.");
    expect(screen.queryByRole("link", { name: "Open model providers" })).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(state.kickoffs).toBe(2));
    await refresh();
    expect(await screen.findByText("Hi! What should I keep an eye on?")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows a spent budget as the server says it, with the bot's settings for an admin", async () => {
    server(testAdmin, [() => apiError(429, "budget_exceeded", "Hacker News Bot has reached its daily budget of $1.00. It can answer again tomorrow (UTC), or raise the budget in its routing.")]);
    renderThread(testAdmin);
    expect((await failure()).textContent).toContain("Hacker News Bot has reached its daily budget of $1.00.");
    expect(screen.getByRole("link", { name: "Open Hacker News Bot's settings" }).getAttribute("href")).toBe(`/chats/bots/${BOT}/advanced`);
  });
});

describe("a new bot whose first message started and then failed", () => {
  it("stops saying it is starting, shows the error, and Retry starts it again", async () => {
    const state = server(testAdmin, [
      () => {
        state.messages.push(notice, failedReply("msg_failed", "The model stopped with an error: Cannot connect to API: connect ECONNREFUSED 127.0.0.1:9", "unavailable"));
        return { started: true };
      },
      () => {
        state.messages.push(reply("msg_hi", "Hi! What should I keep an eye on?"));
        return { started: true };
      },
    ]);
    const { refresh } = renderThread(testAdmin);
    await waitFor(() => expect(state.kickoffs).toBe(1));
    expect(screen.getByText(/Hacker News Bot is working/)).toBeTruthy();
    await refresh();
    const alert = await failure();
    expect(screen.getByText(/Didn't finish: The model stopped with an error: Cannot connect to API/)).toBeTruthy();
    expect(alert.textContent).toContain("Hacker News Bot couldn't send its first message.");
    expect(alert.textContent).toContain("Check that its model provider is reachable, then try again.");
    expect(screen.getByRole("link", { name: "Open model providers" })).toBeTruthy();
    expect(screen.queryByText(/is working|Thinking/)).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(state.kickoffs).toBe(2));
    await refresh();
    expect(await screen.findByText("Hi! What should I keep an eye on?")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows a member's failed reply as found on reopening, without asking again by itself", async () => {
    const state = server(testMember, [], [notice, failedReply("msg_failed", "The bot's model is not set up correctly. Ask an admin to check it.")]);
    renderThread(testMember);
    const alert = await failure();
    expect(alert.textContent).toContain("Hacker News Bot couldn't send its first message.");
    // Its own sentence, shown in the reply above, already sends them to an admin.
    expect(alert.textContent).not.toContain("ask an admin");
    expect(alert.textContent).toContain("You can also write to it below.");
    expect(screen.queryByRole("link", { name: "Open model providers" })).toBeNull();
    expect(state.kickoffs).toBe(0);
  });

  it("asks a member to fetch an admin when the reply failed for another reason", async () => {
    server(testMember, [], [notice, failedReply("msg_failed", "The bot could not answer right now. Try again in a moment.")]);
    renderThread(testMember);
    expect((await failure()).textContent).toContain("If it keeps failing, ask an admin to check the bot's model.");
  });

  it("tells an admin to fix the provider when a reply fails with no_credit", async () => {
    server(testAdmin, [], [notice, failedReply("msg_failed", "This provider is out of credit.", "no_credit")]);
    renderThread(testAdmin);
    const alert = await failure();
    expect(alert.textContent).toContain("Check its model provider's credit and spending limit, then try again.");
    expect(screen.getByRole("link", { name: "Open model providers" }).getAttribute("href")).toBe("/models/providers");
  });
});
