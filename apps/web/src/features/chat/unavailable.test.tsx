/** An older page that failed, and a stored answer whose content the server could not read. */
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from "@tanstack/react-router";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Message } from "@botyard/core";
import { fixtureBots, fixtureComputers, fixtureConversations } from "../../dev/fixtures.ts";
import { createQueryClient } from "../../lib/queryClient.ts";
import { ViewerProvider } from "../../lib/viewer.tsx";
import { apiError, mockApi, resetFetch } from "../../test/mockApi.ts";
import { renderWithProviders } from "../../test/render.tsx";
import { testAdmin } from "../../test/viewers.ts";
import { ToastProvider } from "../../ui/index.ts";
import { MessageView } from "./MessageView.tsx";
import { ThreadPage } from "./ThreadPage.tsx";
import { resolveAuthor, type ChatMessage, type ChatPart } from "./types.ts";

afterEach(() => {
  resetFetch();
  vi.restoreAllMocks();
});

const ID = "c_digest";
const T = Date.UTC(2026, 10, 25, 10, 0);
const message = (n: number, parts: Record<string, unknown>[] = [{ type: "text", text: `Message number ${n}` }]): Message => ({
  id: `m${String(n).padStart(3, "0")}`, conversationId: ID, author: n % 2 ? { type: "bot", botId: "b_digest" } : { type: "user" },
  role: n % 2 ? "assistant" : "user", parts, meta: {}, createdAt: T + n * 1000,
});
const head = [message(10), message(11)];
const older = (answer: Record<string, unknown>[]) => [message(1), message(2), message(3, answer), message(4)];
const unavailable = (reason: string) => [{ type: "data-botyard-unavailable", data: { reason } }];

/** `older` answers the cursor "c2" in turn, one response per request. */
function serve(olderResponses: (() => unknown)[]) {
  const asked: (string | null)[] = [];
  const api = mockApi({
    "GET /api/bots": () => ({ items: fixtureBots }),
    [`GET /api/conversations/${ID}`]: () => fixtureConversations.find((c) => c.id === ID)!,
    [`GET /api/conversations/${ID}/messages`]: (_body, url) => {
      const cursor = url.searchParams.get("cursor");
      asked.push(cursor);
      if (!cursor) return { items: head, cursor: "c2" };
      const next = olderResponses.shift();
      if (!next) throw new Error("Unexpected request for the older page.");
      return next();
    },
    [`GET /api/conversations/${ID}/checkpoints`]: () => ({ items: [] }),
    [`GET /api/conversations/${ID}/turn`]: () => ({ running: false }),
    "GET /api/computers": () => ({ items: fixtureComputers() }),
    "GET /api/routines": () => ({ items: [] }),
    "GET /api/users": () => ({ items: [testAdmin] }),
  });
  return { asked, api };
}

function renderThread() {
  const rootRoute = createRootRoute();
  const thread = createRoute({ getParentRoute: () => rootRoute, path: "/chats/$conversationId", component: ThreadPage });
  const router = createRouter({ routeTree: rootRoute.addChildren([thread]), history: createMemoryHistory({ initialEntries: [`/chats/${ID}`] }) });
  // The app's own query options (staleTime and all), so requests are counted as the app makes them.
  // Only automatic retries are off: each scripted response below answers one request.
  const client = createQueryClient();
  client.setDefaultOptions({ ...client.getDefaultOptions(), queries: { ...client.getDefaultOptions().queries, retry: false } });
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <ViewerProvider user={testAdmin}>
          <RouterProvider router={router as never} />
        </ViewerProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

describe("older messages", () => {
  it("retries the exact page that failed, not the newest one, and keeps what was shown", async () => {
    const { asked } = serve([
      () => apiError(500, "internal", "Something went wrong on the server."),
      () => ({ items: older(unavailable("missing")) }),
    ]);
    renderThread();
    await screen.findByText("Message number 11", undefined, { timeout: 5000 });
    fireEvent.click(screen.getByRole("button", { name: "Load earlier messages" }));
    const error = await screen.findByText("Couldn't load earlier messages", undefined, { timeout: 5000 });
    expect(screen.getByText("Message number 10")).toBeTruthy();

    fireEvent.click(within(error.closest("[role=alert]") as HTMLElement).getByRole("button", { name: "Try again" }));
    await screen.findByText("Message number 1", undefined, { timeout: 5000 });
    expect(asked).toEqual([null, "c2", "c2"]);
    expect(screen.queryByText("Couldn't load earlier messages")).toBeNull();
    // The answer that could not be read is shown as such, between its neighbours, with nothing to retry.
    expect(screen.getByText("This message's content is no longer stored, so it can't be shown.")).toBeTruthy();
    expect(screen.getByText("Message number 2")).toBeTruthy();
    expect(screen.getByText("Message number 4")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("offers to try again on an answer that failed to load, asking for the page it is on", async () => {
    const { asked, api } = serve([
      () => ({ items: older(unavailable("failed")) }),
      () => ({ items: older([{ type: "text", text: "The recovered answer" }]) }),
    ]);
    renderThread();
    await screen.findByText("Message number 11", undefined, { timeout: 5000 });
    fireEvent.click(screen.getByRole("button", { name: "Load earlier messages" }));
    await screen.findByText("This message's content couldn't be loaded just now.", undefined, { timeout: 5000 });
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByText("The recovered answer", undefined, { timeout: 5000 });
    expect(asked).toEqual([null, "c2", "c2"]);
    expect(screen.queryByText("This message's content couldn't be loaded just now.")).toBeNull();
    expect(screen.getByText("Message number 1")).toBeTruthy();
    expect(screen.getByText("Message number 10")).toBeTruthy();
    expect(api.writes()).toEqual([]);
  });
});

/** A response the test releases when it chooses. */
function later() {
  let release!: (value: unknown) => void;
  const response = new Promise((resolve) => (release = resolve));
  return { respond: () => response, release };
}

const focusedRow = () => (document.activeElement as HTMLElement | null)?.closest<HTMLElement>("[data-message-id]")?.dataset.messageId;

async function loadOlder(user: ReturnType<typeof userEvent.setup>) {
  await screen.findByText("Message number 11", undefined, { timeout: 5000 });
  await user.click(screen.getByRole("button", { name: "Load earlier messages" }));
}

describe("focus after trying again", () => {
  it("moves from the page's Try again to the newest message that loaded, without scrolling", async () => {
    const user = userEvent.setup();
    const page = later();
    serve([() => apiError(500, "internal", "Something went wrong on the server."), page.respond]);
    renderThread();
    await loadOlder(user);
    const alert = (await screen.findByText("Couldn't load earlier messages", undefined, { timeout: 5000 })).closest("[role=alert]") as HTMLElement;
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    await user.click(within(alert).getByRole("button", { name: "Try again" }));
    expect(document.activeElement?.textContent).toContain("Try again");

    await act(async () => page.release({ items: older([{ type: "text", text: "Answer three" }]) }));
    await screen.findByText("Message number 1", undefined, { timeout: 5000 });
    await waitFor(() => expect(focusedRow()).toBe("m004"));
    expect(document.activeElement).not.toBe(document.body);
    expect(focus).toHaveBeenLastCalledWith({ preventScroll: true });
  });

  it("stays on the page's Try again when it fails again", async () => {
    const user = userEvent.setup();
    serve([() => apiError(500, "internal", "Down."), () => apiError(500, "internal", "Still down.")]);
    renderThread();
    await loadOlder(user);
    const alert = (await screen.findByText("Couldn't load earlier messages", undefined, { timeout: 5000 })).closest("[role=alert]") as HTMLElement;
    const button = within(alert).getByRole("button", { name: "Try again" });
    await user.click(button);
    await screen.findByText("Still down.", undefined, { timeout: 5000 });
    expect(document.activeElement?.textContent).toContain("Try again");
    expect((document.activeElement as HTMLElement).closest("[role=alert]")).toBeTruthy();
  });

  it("keeps focus on a message's Try again while it loads, then moves it to that message", async () => {
    const user = userEvent.setup();
    const page = later();
    serve([() => ({ items: older(unavailable("failed")) }), page.respond]);
    renderThread();
    await loadOlder(user);
    await screen.findByText("This message's content couldn't be loaded just now.", undefined, { timeout: 5000 });
    const button = screen.getByRole("button", { name: "Try again" });
    await user.click(button);
    // Busy, but not natively disabled: a disabled button would drop focus to the page.
    expect(document.activeElement).toBe(button);
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(button.hasAttribute("disabled")).toBe(false);
    await user.click(button);

    await act(async () => page.release({ items: older([{ type: "text", text: "The recovered answer" }]) }));
    await screen.findByText("The recovered answer", undefined, { timeout: 5000 });
    await waitFor(() => expect(focusedRow()).toBe("m003"));
    expect(document.activeElement?.tagName).toBe("ARTICLE");
  });

  it("keeps focus on a message's Try again when it fails again", async () => {
    const user = userEvent.setup();
    serve([() => ({ items: older(unavailable("failed")) }), () => apiError(500, "internal", "Down.")]);
    renderThread();
    await loadOlder(user);
    await screen.findByText("This message's content couldn't be loaded just now.", undefined, { timeout: 5000 });
    const button = screen.getByRole("button", { name: "Try again" });
    await user.click(button);
    await screen.findByText("Still couldn't load it. Try again in a moment.", undefined, { timeout: 5000 });
    expect(document.activeElement).toBe(button);
    expect(button.getAttribute("aria-disabled")).toBeNull();
  });

  it("leaves focus where the person moved it while the message was loading", async () => {
    const user = userEvent.setup();
    const page = later();
    serve([() => ({ items: older(unavailable("failed")) }), page.respond]);
    renderThread();
    await loadOlder(user);
    await screen.findByText("This message's content couldn't be loaded just now.", undefined, { timeout: 5000 });
    const button = screen.getByRole("button", { name: "Try again" });
    await user.click(button);
    await user.tab();
    const elsewhere = document.activeElement;
    expect(elsewhere).not.toBe(button);
    expect(elsewhere).not.toBe(document.body);

    await act(async () => page.release({ items: older([{ type: "text", text: "The recovered answer" }]) }));
    await screen.findByText("The recovered answer", undefined, { timeout: 5000 });
    expect(document.activeElement).toBe(elsewhere);
  });
});

describe("a failed older page", () => {
  it("moves keyboard focus from Load earlier messages to the error's Try again", async () => {
    const user = userEvent.setup();
    serve([() => apiError(500, "internal", "Something went wrong on the server.")]);
    renderThread();
    await loadOlder(user);
    const alert = (await screen.findByText("Couldn't load earlier messages", undefined, { timeout: 5000 })).closest("[role=alert]") as HTMLElement;
    await waitFor(() => expect(document.activeElement).toBe(within(alert).getByRole("button", { name: "Try again" })));
  });
});

describe("a person's or Botyard's message whose content could not be read", () => {
  const lost = (reason: string) => unavailable(reason) as unknown as ChatPart[];
  const show = (message: ChatMessage, personName?: string) =>
    renderWithProviders(<MessageView message={message} author={resolveAuthor(message, new Map(), undefined)} bots={new Map()} personName={personName} />);

  it("says so for your own message", async () => {
    show({ id: "m1", role: "user", parts: lost("missing"), metadata: {} });
    expect(await screen.findByText("This message's content is no longer stored, so it can't be shown.")).toBeTruthy();
  });

  it("says so for another person's message in a group", async () => {
    show({ id: "m1", role: "user", parts: lost("damaged"), metadata: { userId: "u_sam" } }, "Sam Reyes");
    const article = await screen.findByRole("article", { name: "Sam Reyes said" });
    expect(within(article).getByText("This message's stored content is damaged, so it can't be shown.")).toBeTruthy();
  });

  it("says so for a Botyard note", async () => {
    show({ id: "n1", role: "system", parts: lost("failed"), metadata: { author: { type: "system" } } });
    expect(await screen.findByText("This message's content couldn't be loaded just now.")).toBeTruthy();
  });

  it("offers to try again on your own message, asking for the page it is on", async () => {
    const { asked } = serve([
      () => ({ items: [message(1), message(2, unavailable("failed")), message(3), message(4)] }),
      () => ({ items: [message(1), message(2, [{ type: "text", text: "Your recovered question" }]), message(3), message(4)] }),
    ]);
    renderThread();
    await screen.findByText("Message number 11", undefined, { timeout: 5000 });
    fireEvent.click(screen.getByRole("button", { name: "Load earlier messages" }));
    await screen.findByText("This message's content couldn't be loaded just now.", undefined, { timeout: 5000 });
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByText("Your recovered question", undefined, { timeout: 5000 });
    expect(asked).toEqual([null, "c2", "c2"]);
  });
});
