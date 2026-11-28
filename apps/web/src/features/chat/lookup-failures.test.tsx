/**
 * A failed secondary lookup (the bot list, an inbox section, the people in a
 * group) is not an answer: nothing is called empty, deleted or former until
 * the lookup succeeds, there is a retry, and the chat stays usable.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from "@tanstack/react-router";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import type { Bot, Conversation, Message, PublicUser } from "@botyard/core";
import { fixtureBots, fixtureComputers, fixtureConversations, fixtureMessages } from "../../dev/fixtures.ts";
import { resetWorkingBots } from "../../lib/events.ts";
import { ViewerProvider } from "../../lib/viewer.tsx";
import { apiError, mockApi, resetFetch, type Handler } from "../../test/mockApi.ts";
import { renderWithProviders } from "../../test/render.tsx";
import { testAdmin, testMember } from "../../test/viewers.ts";
import { ToastProvider } from "../../ui/index.ts";
import { ChatsLayout } from "./ChatsLayout.tsx";
import { personLabel, type PeopleNames } from "./people.ts";
import { ThreadPage } from "./ThreadPage.tsx";

afterEach(() => {
  resetFetch();
  resetWorkingBots();
});

const down = () => apiError(503, "unavailable", "The server is busy. Try again in a moment.");
const empty = () => ({ items: [] });

describe("the chat list", () => {
  const direct = (id: string, botId: string): Conversation => {
    const { ownerId: _owner, ...base } = fixtureConversations[0]!;
    return { ...base, id, kind: "direct", botIds: [botId], title: botId, lastMessageAt: 50, ownerId: testAdmin.id };
  };

  it("does not call a workspace empty when every inbox section failed, and retries them", async () => {
    let healthy = false;
    const server = mockApi({
      "GET /api/bots": empty,
      "GET /api/computers": empty,
      "GET /api/conversations": (_b, url) => (!healthy ? down() : url.searchParams.get("kind") || url.searchParams.has("shared") ? empty() : { items: [direct("c_old", "b_gone")] }),
    });
    renderWithProviders(<ChatsLayout />, undefined, { path: "/chats" });
    const nav = await screen.findByRole("navigation", { name: "Conversations" });
    const alert = await within(nav).findByRole("alert");
    expect(alert.textContent).toContain("Couldn't load your chats, chats between bots or shared chats.");
    // Not the first-run screen, and not "no chats".
    expect(screen.queryByText("No chats yet")).toBeNull();
    expect(screen.queryByText(/No chats yet\. Start one/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Create your first bot" })).toBeNull();

    healthy = true;
    const before = server.calls.length;
    await userEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    await within(nav).findByRole("link", { name: /b_gone/ });
    expect(server.calls.slice(before).filter((c) => c.path === "/api/conversations")).toHaveLength(3);
    expect(within(nav).queryByRole("alert")).toBeNull();
  });

  it("keeps the sections that loaded usable and names only the one that failed", async () => {
    const items: Bot[] = [{ ...fixtureBots[0]!, id: "b_live", name: "Live", createdBy: testAdmin.id, connectedBots: [] }];
    mockApi({
      "GET /api/bots": () => ({ items }),
      "GET /api/computers": empty,
      "GET /api/conversations": (_b, url) => (url.searchParams.has("shared") ? down() : url.searchParams.get("kind") ? empty() : { items: [direct("c_live", "b_live")] }),
    });
    renderWithProviders(<ChatsLayout />, undefined, { path: "/chats" });
    const nav = await screen.findByRole("navigation", { name: "Conversations" });
    expect((await within(nav).findByRole("link", { name: /^Live/ })).getAttribute("href")).toBe("/chats/c_live");
    expect((await within(nav).findByRole("alert")).textContent).toContain("Couldn't load shared chats.");
  });

  it("keeps the loaded bots on screen when refreshing them fails", async () => {
    let fail = false;
    const items: Bot[] = [{ ...fixtureBots[0]!, id: "b_live", name: "Live", createdBy: testAdmin.id, connectedBots: [] }];
    mockApi({
      "GET /api/bots": () => (fail ? down() : { items }),
      "GET /api/computers": empty,
      "GET /api/conversations": (_b, url) => (url.searchParams.get("kind") || url.searchParams.has("shared") ? empty() : { items: [direct("c_live", "b_live")] }),
    });
    const { client } = renderWithProviders(<ChatsLayout />, undefined, { path: "/chats" });
    const nav = await screen.findByRole("navigation", { name: "Conversations" });
    await within(nav).findByRole("link", { name: /^Live/ });
    fail = true;
    await client.refetchQueries({ queryKey: ["bots"] });
    expect((await within(nav).findByRole("alert")).textContent).toContain("Couldn't load bots.");
    expect(within(nav).getByRole("link", { name: /^Live/ })).toBeTruthy();
  });

  it("names an untitled direct chat \"Chat\" when the bot list fails, not a blank row", async () => {
    mockApi({
      "GET /api/bots": down,
      "GET /api/computers": empty,
      // A direct chat nobody named is stored with an empty title.
      "GET /api/conversations": (_b, url) => (url.searchParams.get("kind") || url.searchParams.has("shared") ? empty() : { items: [{ ...direct("c_live", "b_live"), title: "" }] }),
    });
    renderWithProviders(<ChatsLayout />, undefined, { path: "/chats" });
    const nav = await screen.findByRole("navigation", { name: "Conversations" });
    await within(nav).findByRole("alert");
    const link = await within(nav).findByRole("link", { name: /^Chat/ });
    expect(link.getAttribute("href")).toBe("/chats/c_live");
    expect(link.querySelector("strong")?.textContent).toBe("Chat");
  });

  it("lists chats when the bot list never loads, without calling their bots deleted", async () => {
    let healthy = false;
    const items: Bot[] = [{ ...fixtureBots[0]!, id: "b_live", name: "Live", createdBy: testAdmin.id, connectedBots: [] }];
    mockApi({
      "GET /api/bots": () => (healthy ? { items } : down()),
      "GET /api/computers": empty,
      // An empty chat is dropped only once the bot list says its bot is gone.
      "GET /api/conversations": (_b, url) => (url.searchParams.get("kind") || url.searchParams.has("shared") ? empty() : { items: [{ ...direct("c_live", "b_live"), title: "Live", lastMessageAt: undefined, lastMessagePreview: undefined }] }),
    });
    renderWithProviders(<ChatsLayout />, undefined, { path: "/chats" });
    const nav = await screen.findByRole("navigation", { name: "Conversations" });
    const alert = await within(nav).findByRole("alert");
    expect(alert.textContent).toContain("Couldn't load bots.");
    expect(within(nav).getByRole("link", { name: /^Live/ }).getAttribute("href")).toBe("/chats/c_live");
    expect(nav.textContent).not.toContain("Deleted bot");

    healthy = true;
    await userEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(within(nav).queryByRole("alert")).toBeNull());
    expect(within(nav).getByRole("link", { name: /^Live/ })).toBeTruthy();
  });

  it("names every failed lookup in one notice with one retry", async () => {
    mockApi({ "GET /api/bots": down, "GET /api/computers": empty, "GET /api/conversations": (_b, url) => (url.searchParams.has("shared") ? down() : empty()) });
    renderWithProviders(<ChatsLayout />, undefined, { path: "/chats" });
    const nav = await screen.findByRole("navigation", { name: "Conversations" });
    await waitFor(() => expect(within(nav).getByRole("alert").textContent).toContain("Couldn't load bots or shared chats."));
    expect(within(nav).getAllByRole("alert")).toHaveLength(1);
    expect(screen.queryByText(/No chats yet/)).toBeNull();
  });

  it("retries a failed later page where it goes", async () => {
    let healthy = false;
    mockApi({
      "GET /api/bots": empty,
      "GET /api/computers": empty,
      "GET /api/conversations": (_b, url) =>
        url.searchParams.get("kind") || url.searchParams.has("shared") ? empty()
        : !url.searchParams.get("cursor") ? { items: [direct("c_one", "b_one")], cursor: "next" }
        : healthy ? { items: [direct("c_two", "b_two")] } : down(),
    });
    renderWithProviders(<ChatsLayout />, undefined, { path: "/chats" });
    const nav = await screen.findByRole("navigation", { name: "Conversations" });
    await userEvent.click(await within(nav).findByRole("button", { name: "Show more chats" }));
    const retry = await within(nav).findByRole("button", { name: "Retry loading more chats" });
    expect(within(nav).queryByRole("alert")).toBeNull();
    healthy = true;
    await userEvent.click(retry);
    await within(nav).findByRole("link", { name: /b_two/ });
  });

  it("says there are no chats once every list answered empty", async () => {
    mockApi({ "GET /api/bots": empty, "GET /api/conversations": empty, "GET /api/computers": empty });
    renderWithProviders(<ChatsLayout />, undefined, { viewer: testMember, path: "/chats" });
    await screen.findByText("No chats yet");
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("a chat whose lookups fail", () => {
  const conv = (id: string): Conversation => fixtureConversations.find((c) => c.id === id)!;
  const messages = (id: string): Message[] => fixtureMessages[id] ?? [];

  function serve(over: Record<string, Handler> = {}) {
    return mockApi({
      "GET /api/bots": () => ({ items: fixtureBots }),
      "GET /api/computers": () => ({ items: fixtureComputers() }),
      "GET /api/routines": empty,
      "GET /api/users": () => ({ items: [testAdmin, testMember] }),
      "GET /api/conversations/c_atlas": () => conv("c_atlas"),
      "GET /api/conversations/g_launch": () => ({ ...conv("g_launch"), ownerId: testAdmin.id, memberIds: [testMember.id, "u_sam"] }),
      "GET /api/conversations/c_atlas/messages": () => ({ items: messages("c_atlas") }),
      // g1 was written by Sam, whom only the people route names.
      "GET /api/conversations/g_launch/messages": () => ({ items: messages("g_launch").map((m) => (m.id === "g1" ? { ...m, userId: "u_sam" } : m)) }),
      "GET /api/conversations/:id/checkpoints": empty,
      "GET /api/conversations/:id/turn": () => ({ working: [] }),
      "GET /api/conversations/g_launch/people": () => ({ items: [{ id: testAdmin.id, name: testAdmin.name }, { id: testMember.id, name: testMember.name }, { id: "u_sam", name: "Sam Reyes" }] }),
      "GET /api/bots/:id/capabilities": () => ({ skills: [], mcpServers: [] }),
      ...over,
    });
  }

  function renderThread(conversationId: string, viewer: PublicUser = testAdmin) {
    const rootRoute = createRootRoute();
    const thread = createRoute({ getParentRoute: () => rootRoute, path: "/chats/$conversationId", component: ThreadPage });
    const router = createRouter({ routeTree: rootRoute.addChildren([thread]), history: createMemoryHistory({ initialEntries: [`/chats/${conversationId}`] }) });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return Object.assign(render(
      <QueryClientProvider client={client}>
        <ToastProvider>
          <ViewerProvider user={viewer}>
            <RouterProvider router={router as never} />
          </ViewerProvider>
        </ToastProvider>
      </QueryClientProvider>,
    ), { client });
  }

  const composer = () => screen.findByRole("textbox", { name: /Message/ });

  it("keeps a direct chat open, not deleted, when the bot list fails, and retries it", async () => {
    let healthy = false;
    serve({ "GET /api/bots": () => (healthy ? { items: fixtureBots } : down()) });
    renderThread("c_atlas");
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Couldn't load bot details.");
    expect(document.body.textContent).not.toMatch(/was deleted/);
    expect(await composer()).toBeTruthy();

    healthy = true;
    await userEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(within(screen.getByRole("banner")).getByText("Atlas")).toBeTruthy();
  });

  it("names an untitled direct chat in its header and composer when the bot list fails", async () => {
    // A direct chat nobody named is stored with an empty title.
    serve({ "GET /api/bots": down, "GET /api/conversations/c_atlas": () => ({ ...conv("c_atlas"), title: "" }) });
    renderThread("c_atlas");
    await screen.findByRole("alert");
    expect(within(screen.getByRole("banner")).getByRole("heading", { level: 1 }).textContent).toBe("Chat");
    expect((await composer()).getAttribute("aria-label") ?? (await composer()).getAttribute("placeholder")).toMatch(/^Message Chat/);
  });

  it("says a direct chat's bot was deleted once the bot list confirms it", async () => {
    serve({ "GET /api/bots": () => ({ items: fixtureBots.filter((b) => b.id !== "b_atlas") }) });
    renderThread("c_atlas");
    await screen.findByText("This bot was deleted. You can read this chat, but no one can message it.");
    expect(screen.queryByRole("textbox", { name: /Message/ })).toBeNull();
  });

  it("keeps a confirmed deletion when a later refresh of the bot list fails", async () => {
    let fail = false;
    serve({ "GET /api/bots": () => (fail ? down() : { items: fixtureBots.filter((b) => b.id !== "b_atlas") }) });
    const { client } = renderThread("c_atlas");
    await screen.findByText("This bot was deleted. You can read this chat, but no one can message it.");
    fail = true;
    await client.refetchQueries({ queryKey: ["bots"] });
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Couldn't load bot details.");
    expect(alert.textContent).not.toContain("keep chatting");
    expect(screen.getByText("This bot was deleted. You can read this chat, but no one can message it.")).toBeTruthy();
    expect(screen.queryByRole("textbox", { name: /Message/ })).toBeNull();
  });

  it("keeps a group open when the bot list fails", async () => {
    serve({ "GET /api/bots": down });
    renderThread("g_launch");
    expect((await screen.findByRole("alert")).textContent).toContain("Couldn't load bot details.");
    expect(await composer()).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/deleted|read-only/);
  });

  it("closes a group once the bot list confirms one of its bots was deleted", async () => {
    serve({ "GET /api/bots": () => ({ items: fixtureBots.filter((b) => b.id !== "b_juno") }) });
    renderThread("g_launch");
    await screen.findByText("A bot in this chat was deleted, so the chat is read-only now.");
  });

  it("does not call someone a former member when the people lookup fails, and retries it", async () => {
    let healthy = false;
    serve({ "GET /api/conversations/g_launch/people": () => (healthy ? { items: [{ id: "u_sam", name: "Sam Reyes" }] } : down()) });
    renderThread("g_launch");
    await screen.findAllByRole("article", { name: "Someone said" });
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("Couldn't load people's names.");
    expect(document.body.textContent).not.toContain("A former member");
    // The group's last message offers choices, so the composer starts collapsed; it is there, not a read-only bar.
    expect(await screen.findByText(/Message Launch room/)).toBeTruthy();

    healthy = true;
    await userEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    await screen.findAllByRole("article", { name: "Sam Reyes said" });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("names someone from the admin directory when the people route fails on a cold load, and still offers a retry", async () => {
    // The directory answers only after the people route has failed, as on a cold start.
    let directoryReady!: () => void;
    const directoryGate = new Promise<void>((resolve) => { directoryReady = resolve; });
    serve({
      "GET /api/conversations/g_launch/people": down,
      "GET /api/users": async () => {
        await directoryGate;
        return { items: [testAdmin, testMember, { ...testMember, id: "u_sam", name: "Sam Reyes", email: "sam@example.com" }] };
      },
    });
    renderThread("g_launch");
    await screen.findAllByRole("article", { name: "Someone said" });
    directoryReady();
    await screen.findAllByRole("article", { name: "Sam Reyes said" });
    expect(screen.queryAllByRole("article", { name: /^(Someone|A former member|…) said$/ })).toHaveLength(0);
    // The route still failed, so membership is unconfirmed and the retry stays.
    expect(within(screen.getByRole("alert")).getByRole("button", { name: "Try again" })).toBeTruthy();
  });

  it("calls someone a former member once the people route no longer lists them, even if a refresh then fails", async () => {
    let fail = false;
    serve({ "GET /api/conversations/g_launch/people": () => (fail ? down() : { items: [{ id: testAdmin.id, name: testAdmin.name }] }) });
    const { client } = renderThread("g_launch");
    await screen.findAllByRole("article", { name: "A former member said" });
    fail = true;
    await client.refetchQueries({ queryKey: ["conversations"] });
    await screen.findByRole("alert");
    expect(screen.getAllByRole("article", { name: "A former member said" }).length).toBeGreaterThan(0);
  });
});

describe("personLabel", () => {
  const names = (state: "loading" | "loaded" | "failed", entries: [string, string][] = []): PeopleNames =>
    Object.assign(new Map(entries), { loaded: state === "loaded", failed: state === "failed", retry: () => {} });
  const directory = new Map([["u_sam", { ...testMember, id: "u_sam", name: "Sam Reyes" }]]);

  it("prefers the people route, then the directory, whatever the route's state", () => {
    expect(personLabel("u_sam", names("loaded", [["u_sam", "Sam R."]]), directory)).toBe("Sam R.");
    for (const state of ["loading", "loaded", "failed"] as const) expect(personLabel("u_sam", names(state), directory)).toBe("Sam Reyes");
  });

  it("waits only while the route loads, and calls no one former unless the route answered", () => {
    expect(personLabel("u_kit", names("loading"), directory)).toBe("…");
    expect(personLabel("u_kit", names("failed"), directory)).toBe("Someone");
    expect(personLabel("u_kit", names("failed"))).toBe("Someone");
    expect(personLabel("u_kit", names("loaded"), directory)).toBe("A former member");
  });
});
