import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider } from "@tanstack/react-router";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { fireEvent } from "@testing-library/react";
import type { Bot, Computer, ConversationListItem, PublicNotificationChannel, PublicUser, PublicWebhookEndpoint, Routine } from "@botyard/core";
import { applyEventToCache } from "../../lib/events.ts";
import { DirectPanel } from "../chat/SidePanel.tsx";
import { ViewerProvider } from "../../lib/viewer.tsx";
import { qk } from "../../lib/queryKeys.ts";
import { apiError, mockApi, resetFetch, type Handler } from "../../test/mockApi.ts";
import { goOffline, goOnline, leave, renderWithPages } from "../../test/offline.tsx";
import { renderWithProviders, testAdmin, testMember } from "../../test/render.tsx";
import { ToastProvider } from "../../ui/index.ts";
import { BotDetails, BotDetailsPage } from "./BotDetails.tsx";

const atlas: Bot = {
  id: "bot_atlas",
  name: "Atlas",
  role: "Research",
  instructions: "",
  color: "#6D4AD9",
  glyph: "circle",
  routing: { primary: { provider: "prv_or", model: "anthropic/claude-sonnet-5.5" }, fallbacks: [] },
  computer: { enabled: true, autoStart: false, memoryMiB: 256, diskMiB: 2048, distro: "alpine", network: true },
  canMessage: "all",
  requireApprovalFor: [],
  createdBy: testAdmin.id,
  createdAt: 1,
  updatedAt: 2,
};

const stoppedComputer: Computer = {
  id: "cmp_atlas",
  botId: "bot_atlas",
  name: "atlas-01",
  state: "stopped",
  provider: "mock",
  memoryMiB: 256,
  distro: "alpine",
  leases: [],
  createdAt: 1,
  updatedAt: 2,
};

const runningComputer: Computer = {
  ...stoppedComputer,
  state: "ready",
  startedAt: 1000,
};

const atlasChat: ConversationListItem = {
  id: "c_atlas",
  kind: "direct",
  title: "Atlas",
  botIds: ["bot_atlas"],
  maxBotTurns: 3,
  ownerId: testAdmin.id,
  memberIds: [],
  unread: 0,
  createdAt: 1,
  updatedAt: 2,
};

const routine = (overrides: Partial<Routine> & Pick<Routine, "id" | "name" | "botId">): Routine => ({
  prompt: "Do the work.",
  trigger: { type: "manual" },
  enabled: true,
  createdAt: 1,
  updatedAt: 2,
  ...overrides,
});

const webhook = (overrides: Partial<PublicWebhookEndpoint> & Pick<PublicWebhookEndpoint, "id" | "name" | "target">): PublicWebhookEndpoint => ({
  url: `https://botyard.test/hooks/${overrides.id}`,
  hasSecret: true,
  signature: { scheme: "hmac-sha256", toleranceSeconds: 300 },
  idempotency: { source: "header", ttlSeconds: 86_400 },
  enabled: true,
  maxAttempts: 5,
  createdAt: 1,
  updatedAt: 2,
  ...overrides,
});

function baseRoutes(overrides: Record<string, Handler> = {}): Record<string, Handler> {
  return {
    "GET /api/bots/bot_atlas": () => atlas,
    "GET /api/computers": () => ({ items: [stoppedComputer] }),
    "GET /api/conversations": () => ({ items: [atlasChat] }),
    "GET /api/routines": () => ({ items: [] }),
    "GET /api/webhooks": () => ({ items: [] }),
    "GET /api/memory/bots/bot_atlas": () => ({ items: [], usage: { entries: 0 } }),
    "GET /api/notifications/channels": () => ({ items: [] }),
    "GET /api/bots/bot_atlas/capabilities": () => ({
      skills: [{ itemId: "s1", name: "Web research", description: "" }],
      mcpServers: [{ itemId: "m1", name: "GitHub", transport: "http" }],
    }),
    ...overrides,
  };
}

/** Renders the real `/chats/bots/$botId` route tree so `useParams` and `<Navigate>` run for real. */
function renderAtRoute(path: string, viewer: PublicUser = testAdmin) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const root = createRootRoute({ component: () => <Outlet /> });
  const chats = createRoute({ getParentRoute: () => root, path: "/chats", component: () => <Outlet /> });
  const thread = createRoute({
    getParentRoute: () => chats,
    path: "$conversationId",
    component: () => <div>Thread view</div>,
  });
  const details = createRoute({
    getParentRoute: () => chats,
    path: "bots/$botId",
    component: BotDetailsPage,
  });
  const advanced = createRoute({
    getParentRoute: () => chats,
    path: "bots/$botId/advanced",
    component: () => <div>Advanced settings page</div>,
  });
  const router = createRouter({
    routeTree: root.addChildren([chats.addChildren([thread, details, advanced])]),
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  const view = render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <ViewerProvider user={viewer}>
          <RouterProvider router={router as never} />
        </ViewerProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
  return { ...view, client, router };
}

afterEach(() => {
  resetFetch();
  onlineManager.setOnline(true);
  Reflect.deleteProperty(document, "visibilityState");
});

/** Puts the tab in the background or brings it back, as the browser reports it. */
function setTabHidden(hidden: boolean) {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (hidden ? "hidden" : "visible") });
  fireEvent(document, new Event("visibilitychange"));
}

const streamRoutes: Record<string, Handler> = {
  "GET /api/computers": () => ({ items: [runningComputer] }),
  "GET /api/conversations/c_atlas/browser": () => null,
  "GET /api/conversations/c_atlas/browser/stream": () =>
    new Response(new ReadableStream({ start() {} }), { headers: { "Content-Type": "application/vnd.botyard.frames" } }),
};
const streamsOpened = (server: { calls: { path: string }[] }) => server.calls.filter((c) => c.path.endsWith("/browser/stream")).length;

describe("BotDetails", () => {
  it("renames in place from the bot name by sending PATCH /api/bots/:id with only { name } and shows the new name", async () => {
    const server = mockApi(
      baseRoutes({
        "PATCH /api/bots/bot_atlas": (body) => ({ ...atlas, ...(body as Partial<Bot>), updatedAt: 3 }),
      }),
    );
    renderWithProviders(<BotDetails botId="bot_atlas" />);

    const heading = await screen.findByRole("heading", { level: 2, name: "Atlas" });
    const trigger = within(heading).getByRole("button", { name: "Rename Atlas" });
    await userEvent.click(trigger);

    const input = screen.getByRole("textbox", { name: "Bot name" });
    expect(document.activeElement).toBe(input);
    // The page's title stays its one top heading, and the card keeps the bot's name as a heading while it is a field.
    expect(screen.getAllByRole("heading", { level: 1 }).map((h) => h.textContent)).toEqual(["Bot details"]);
    expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toContain("Atlas");

    await userEvent.clear(input);
    await userEvent.type(input, "  Atlas Prime  {Enter}");

    await waitFor(() =>
      expect(server.writes()).toEqual([
        { method: "PATCH", path: "/api/bots/bot_atlas", body: { name: "Atlas Prime" } },
      ]),
    );
    expect(await screen.findByRole("heading", { level: 2, name: "Atlas Prime" })).toBeTruthy();
    // Focus returns to where renaming started, not to the top of the page.
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Rename Atlas Prime" })));
  });

  it("shows the server error and keeps what was typed when a rename is refused", async () => {
    mockApi(
      baseRoutes({
        "PATCH /api/bots/bot_atlas": () => apiError(409, "conflict", "A bot named Juno already exists."),
      }),
    );
    renderWithProviders(<BotDetails botId="bot_atlas" />);

    await screen.findByRole("heading", { level: 2, name: "Atlas" });
    await userEvent.click(screen.getByRole("button", { name: "Rename Atlas" }));

    const input = screen.getByRole("textbox", { name: "Bot name" }) as HTMLInputElement;
    await userEvent.clear(input);
    await userEvent.type(input, "Juno{Enter}");

    expect(await screen.findByText("A bot named Juno already exists.")).toBeTruthy();
    expect(input.value).toBe("Juno");
    expect(input.getAttribute("aria-invalid")).toBe("true");
  });

  it("cancels rename on Escape and does not save when empty or unchanged", async () => {
    const server = mockApi(baseRoutes());
    renderWithProviders(<BotDetails botId="bot_atlas" />);

    await screen.findByRole("heading", { level: 2, name: "Atlas" });
    await userEvent.click(screen.getByRole("button", { name: "Rename Atlas" }));

    const input = screen.getByRole("textbox", { name: "Bot name" });
    await userEvent.clear(input);
    await userEvent.type(input, "   {Enter}");
    expect(server.writes()).toEqual([]);

    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("textbox", { name: "Bot name" })).toBeNull();
    expect(server.writes()).toEqual([]);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Rename Atlas" })));

    // Escape cancels from anywhere in the form, not only from the field.
    await userEvent.click(screen.getByRole("button", { name: "Rename Atlas" }));
    await userEvent.type(screen.getByRole("textbox", { name: "Bot name" }), " Prime");
    await userEvent.tab();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Save" }));
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("textbox", { name: "Bot name" })).toBeNull();
    expect(server.writes()).toEqual([]);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Rename Atlas" })));

    // Cancel does the same, and saving the name it already has sends nothing.
    await userEvent.click(screen.getByRole("button", { name: "Rename Atlas" }));
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Rename Atlas" })));
    await userEvent.click(screen.getByRole("button", { name: "Rename Atlas" }));
    await userEvent.keyboard("{Enter}");
    expect(screen.queryByRole("textbox", { name: "Bot name" })).toBeNull();
    expect(server.writes()).toEqual([]);
  });

  it("a rename started offline is never sent once the page is left, and Escape still cancels one that is waiting", async () => {
    const server = mockApi(baseRoutes({ "PATCH /api/bots/bot_atlas": (body) => ({ ...atlas, ...(body as Partial<Bot>) }) }));
    const { client, router } = renderWithPages(<BotDetails botId="bot_atlas" />);
    await screen.findByRole("heading", { level: 2, name: "Atlas" });

    await goOffline();
    await userEvent.click(screen.getByRole("button", { name: "Rename Atlas" }));
    await userEvent.type(screen.getByRole("textbox", { name: "Bot name" }), " Prime{Enter}");
    expect(await screen.findByText(/You're offline\. The new name will be saved when you're back online\./)).toBeTruthy();
    // The field is disabled while it waits, so focus moves to the way out, and Escape takes the rename back.
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Cancel" })));
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("textbox", { name: "Bot name" })).toBeNull();

    // Again, and this time the person goes elsewhere instead.
    await userEvent.click(screen.getByRole("button", { name: "Rename Atlas" }));
    await userEvent.type(screen.getByRole("textbox", { name: "Bot name" }), " Prime{Enter}");
    await screen.findByText(/You're offline\. The new name will be saved/);
    await leave(router);
    await goOnline(client);
    expect(server.writes()).toEqual([]);
  });

  it("an Open chat started offline is never sent once the page is left", async () => {
    const server = mockApi(baseRoutes({ "POST /api/conversations": () => atlasChat }));
    const { client, router } = renderWithPages(<BotDetails botId="bot_atlas" />);
    await screen.findByRole("heading", { level: 2, name: "Atlas" });

    await goOffline();
    await userEvent.click(screen.getByRole("button", { name: "Open chat" }));
    expect(await screen.findByText("You're offline. Your chat with Atlas will open when you're back online.")).toBeTruthy();
    await leave(router);
    await goOnline(client);
    expect(server.writes()).toEqual([]);
    expect(router.state.location.pathname).toBe("/elsewhere");
  });

  it("renders the name as plain text and explains ownership for a member who may not manage the bot", async () => {
    mockApi(baseRoutes());
    renderWithProviders(<BotDetails botId="bot_atlas" />, undefined, { viewer: testMember });

    const heading = await screen.findByRole("heading", { level: 2, name: "Atlas" });
    expect(within(heading).queryByRole("button")).toBeNull();
    expect(screen.queryByRole("button", { name: /Rename/ })).toBeNull();
    expect(screen.getByText("Only its creator or an admin can change it.")).toBeTruthy();
    // Member-specific empty wording for routines and webhooks.
    expect(await screen.findByText("You have no routines for Atlas.")).toBeTruthy();
    expect(await screen.findByText("You have no webhooks for Atlas.")).toBeTruthy();
  });

  it.each([true, false])("shows a newly bot-created webhook after its change event (postToChat=%s)", async postToChat => {
    const items: PublicWebhookEndpoint[] = [];
    mockApi(baseRoutes({ "GET /api/webhooks": () => ({ items: [...items] }) }));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    renderWithProviders(<BotDetails botId="bot_atlas" />, client, { viewer: testMember });
    expect(await screen.findByText("You have no webhooks for Atlas.")).toBeTruthy();
    items.push(webhook({
      id: "hook_bot_created", name: "Bot-created deploys", createdBy: testMember.id,
      target: { type: "bot", botId: atlas.id, promptTemplate: "{{payload}}" },
      postToChat, createdAt: Date.UTC(2026, 10, 30, 12),
    }));
    applyEventToCache(client, { type: "webhook.changed", endpointId: "hook_bot_created" });
    const link = await screen.findByRole("link", { name: /Bot-created deploys/ });
    expect(link.getAttribute("href")).toBe("/webhooks/hook_bot_created");
    expect(within(link).getByText("Enabled")).toBeTruthy();
    expect(within(link).getByText(postToChat ? "Results post to chat" : "Results do not post to chat")).toBeTruthy();
    expect(within(link).getByText(/^Created /)).toBeTruthy();
    expect(link.textContent).not.toContain("{{payload}}");
  });

  it("renders legacy bot-targeted webhooks in the shared panel list without a migration", async () => {
    mockApi(baseRoutes({ "GET /api/webhooks": () => ({ items: [webhook({
      id: "hook_bot_legacy", name: "Existing hook",
      target: { type: "bot", botId: atlas.id, promptTemplate: "private prompt" },
    })] }) }));
    renderWithProviders(<DirectPanel bot={{ ...atlas, computer: { ...atlas.computer, enabled: false } }} computerLoading={false} conversationId="c_atlas" />);
    const link = await screen.findByRole("link", { name: /Existing hook/ });
    expect(within(link).getByText("Results post to chat")).toBeTruthy();
    expect(link.textContent).not.toContain("private prompt");
    // Side panel deep links preserve bot context.
    const routinesSection = screen.getByRole("heading", { name: "Routines" }).closest("section")!;
    expect(within(routinesSection).getByRole("link", { name: "New" }).getAttribute("href")).toBe("/routines/new?botId=bot_atlas");
    const webhooksSection = screen.getByRole("heading", { name: "Webhooks" }).closest("section")!;
    expect(within(webhooksSection).getByRole("link", { name: "New" }).getAttribute("href")).toBe("/webhooks/new?botId=bot_atlas");
  });

  it("lists only this bot's routines and webhooks, including webhooks targeting its routines", async () => {
    const nextRunAt = Date.UTC(2026, 11, 2, 8, 0);
    mockApi(
      baseRoutes({
        "GET /api/routines": () => ({
          items: [
            routine({
              id: "r_morning",
              name: "Morning brief",
              botId: "bot_atlas",
              trigger: { type: "schedule", cron: "0 8 * * 1-5", timezone: "UTC" },
              nextRunAt,
            }),
            routine({
              id: "r_paused",
              name: "Competitor watch",
              botId: "bot_atlas",
              trigger: { type: "webhook", endpointId: "wh_rss" },
              enabled: false,
            }),
            routine({
              id: "r_other",
              name: "Juno deploy check",
              botId: "bot_juno",
            }),
          ],
        }),
        "GET /api/webhooks": () => ({
          items: [
            webhook({
              id: "wh_direct",
              name: "GitHub PRs",
              target: { type: "bot", botId: "bot_atlas", promptTemplate: "Review {{payload}}" },
              enabled: false,
            }),
            webhook({
              id: "wh_rss",
              name: "Competitor RSS",
              target: { type: "routine", routineId: "r_paused" },
            }),
            webhook({
              id: "wh_juno_bot",
              name: "PagerDuty alerts",
              target: { type: "bot", botId: "bot_juno", promptTemplate: "Triage {{payload}}" },
            }),
            webhook({
              id: "wh_juno_routine",
              name: "Juno deploy hook",
              target: { type: "routine", routineId: "r_other" },
            }),
          ],
        }),
      }),
    );

    renderWithProviders(<BotDetails botId="bot_atlas" />);

    const routinesRegion = (await screen.findByRole("heading", { name: "Routines" })).closest("section")!;
    expect(await within(routinesRegion).findByRole("link", { name: /Morning brief/ })).toBeTruthy();
    expect(within(routinesRegion).getByText(/0 8 \* \* 1-5/)).toBeTruthy();
    expect(within(routinesRegion).getByText(/Next/)).toBeTruthy();
    const pausedRoutineLink = within(routinesRegion).getByRole("link", { name: /Competitor watch/ });
    expect(pausedRoutineLink.getAttribute("href")).toBe("/routines/r_paused");
    expect(within(routinesRegion).getByText("Paused")).toBeTruthy();
    expect(within(routinesRegion).getByRole("switch", { name: "Competitor watch enabled" }).getAttribute("aria-checked")).toBe("false");
    expect(within(routinesRegion).queryByText("Juno deploy check")).toBeNull();
    expect(within(routinesRegion).getByRole("link", { name: "New routine" }).getAttribute("href")).toBe("/routines/new?botId=bot_atlas");

    const webhooksRegion = screen.getByRole("heading", { name: "Webhooks" }).closest("section")!;
    const directHook = await within(webhooksRegion).findByRole("link", { name: /GitHub PRs/ });
    expect(directHook.getAttribute("href")).toBe("/webhooks/wh_direct");
    expect(within(directHook).getByText("paused")).toBeTruthy();
    expect(within(directHook).getByText("Messages Atlas directly")).toBeTruthy();

    const routineHook = within(webhooksRegion).getByRole("link", { name: /Competitor RSS/ });
    expect(routineHook.getAttribute("href")).toBe("/webhooks/wh_rss");
    expect(within(routineHook).getByText("Runs routine: Competitor watch")).toBeTruthy();

    expect(within(webhooksRegion).queryByText("PagerDuty alerts")).toBeNull();
    expect(within(webhooksRegion).queryByText("Juno deploy hook")).toBeNull();
    expect(within(webhooksRegion).getByRole("link", { name: "New webhook" }).getAttribute("href")).toBe("/webhooks/new?botId=bot_atlas");
  });

  it("pauses a routine from its row via PATCH /api/routines/:id and keeps the switch outside the link", async () => {
    let morning = routine({
      id: "r_morning",
      name: "Morning brief",
      botId: "bot_atlas",
      trigger: { type: "schedule", cron: "0 8 * * 1-5", timezone: "UTC" },
      enabled: true,
    });
    const server = mockApi(
      baseRoutes({
        "GET /api/routines": () => ({ items: [morning] }),
        "PATCH /api/routines/r_morning": (body) => {
          morning = { ...morning, ...(body as Partial<Routine>), updatedAt: 3 };
          return morning;
        },
      }),
    );
    renderWithProviders(<BotDetails botId="bot_atlas" />);

    const routinesRegion = (await screen.findByRole("heading", { name: "Routines" })).closest("section")!;
    const toggle = await within(routinesRegion).findByRole("switch", { name: "Morning brief enabled" });
    expect(toggle.closest("a")).toBeNull();
    expect(toggle.getAttribute("aria-checked")).toBe("true");

    await userEvent.click(toggle);
    await waitFor(() =>
      expect(server.writes()).toEqual([
        { method: "PATCH", path: "/api/routines/r_morning", body: { enabled: false } },
      ]),
    );
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("false"));
  });

  it("makes no request to /browser/stream when the computer is stopped and starts only on click", async () => {
    const server = mockApi(
      baseRoutes({
        "POST /api/bots/bot_atlas/computer/start": () => runningComputer,
        "GET /api/conversations/c_atlas/browser": () => null,
        "GET /api/conversations/c_atlas/browser/stream": () =>
          new Response(new ReadableStream({ start() {} }), { headers: { "Content-Type": "application/vnd.botyard.frames" } }),
      }),
    );
    renderWithProviders(<BotDetails botId="bot_atlas" />);

    const desktopRegion = (await screen.findByRole("heading", { name: "Desktop" })).closest("section")!;
    expect(await within(desktopRegion).findByText("Stopped")).toBeTruthy();
    expect(within(desktopRegion).getByRole("button", { name: "Start" })).toBeTruthy();
    expect(server.calls.some((c) => c.path.includes("/browser/stream"))).toBe(false);
    expect(server.writes()).toEqual([]);

    await userEvent.click(within(desktopRegion).getByRole("button", { name: "Start" }));
    await waitFor(() =>
      expect(server.writes()).toContainEqual({ method: "POST", path: "/api/bots/bot_atlas/computer/start", body: {} }),
    );
  });

  it("waits for a booting computer instead of opening a stream that would be refused, then connects when it is ready", async () => {
    let state: Computer["state"] = "booting";
    const server = mockApi(baseRoutes({ ...streamRoutes, "GET /api/computers": () => ({ items: [{ ...runningComputer, state }] }) }));
    const { client } = renderWithProviders(<BotDetails botId="bot_atlas" />);

    const desktopRegion = (await screen.findByRole("heading", { name: "Desktop" })).closest("section")!;
    expect(await within(desktopRegion).findByText(/Atlas's computer is starting\./)).toBeTruthy();
    expect(within(desktopRegion).queryByRole("button", { name: "Start" })).toBeNull();
    expect(streamsOpened(server)).toBe(0);

    state = "ready";
    await client.invalidateQueries({ queryKey: ["computers"] });
    await waitFor(() => expect(streamsOpened(server)).toBe(1));
  });

  it("opens the stream only while the tab is visible", async () => {
    setTabHidden(true);
    const server = mockApi(baseRoutes(streamRoutes));
    renderWithProviders(<BotDetails botId="bot_atlas" />);

    await screen.findByRole("heading", { name: "Desktop" });
    // The chat is found and the computer is running, but nobody is looking.
    await waitFor(() => expect(server.calls.some((c) => c.path === "/api/conversations/c_atlas/browser")).toBe(true));
    expect(streamsOpened(server)).toBe(0);

    setTabHidden(false);
    await waitFor(() => expect(streamsOpened(server)).toBe(1));
    // Sent to the background again: the view goes away, and coming back opens a new stream.
    setTabHidden(true);
    setTabHidden(false);
    await waitFor(() => expect(streamsOpened(server)).toBe(2));
  });

  it("reads the chat from the inbox already loaded without asking for it again, and follows it to a different chat", async () => {
    let chats: ConversationListItem[] = [atlasChat];
    const server = mockApi(
      baseRoutes({
        "GET /api/computers": () => ({ items: [runningComputer] }),
        "GET /api/conversations": () => ({ items: chats }),
        "GET /api/conversations/:id/browser": () => null,
        "GET /api/conversations/:id/browser/stream": () =>
          new Response(new ReadableStream({ start() {} }), { headers: { "Content-Type": "application/vnd.botyard.frames" } }),
      }),
    );
    // The chat list loaded the inbox long ago; it is stale by now.
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 15_000 } } });
    client.setQueryData(qk.conversations.inbox("personal"), { pages: [{ items: [atlasChat], cursor: "" }], pageParams: [undefined] }, { updatedAt: 1 });
    renderWithProviders(<BotDetails botId="bot_atlas" />, client);

    await waitFor(() => expect(server.calls.some((c) => c.path === "/api/conversations/c_atlas/browser/stream")).toBe(true));
    expect(server.calls.filter((c) => c.path === "/api/conversations")).toEqual([]);

    // Whatever keeps the inbox fresh brings a different chat for this bot: the screen follows it.
    chats = [{ ...atlasChat, id: "c_atlas_2" }];
    await client.invalidateQueries({ queryKey: qk.conversations.inbox("personal") });
    await waitFor(() => expect(server.calls.some((c) => c.path === "/api/conversations/c_atlas_2/browser/stream")).toBe(true));
  });

  it("follows the inbox when the chat it was showing is no longer there", async () => {
    let chats: ConversationListItem[] = [atlasChat];
    const server = mockApi(baseRoutes({ ...streamRoutes, "GET /api/conversations": () => ({ items: chats }) }));
    const { client } = renderWithProviders(<BotDetails botId="bot_atlas" />);
    await waitFor(() => expect(streamsOpened(server)).toBe(1));

    // The inbox is refreshed by whatever keeps it (the chat list, a live event) and no longer has this chat.
    chats = [];
    await client.invalidateQueries({ queryKey: ["conversations"] });
    const desktopRegion = screen.getByRole("heading", { name: "Desktop" }).closest("section")!;
    expect(await within(desktopRegion).findByText("You can watch Atlas's desktop from your chat with it.")).toBeTruthy();
    expect(within(desktopRegion).queryByText("Live")).toBeNull();
  });

  it("keeps the stream in a background tab while this person is controlling the browser", async () => {
    const server = mockApi(
      baseRoutes({
        ...streamRoutes,
        "GET /api/conversations/c_atlas/browser": () => ({
          conversationId: "c_atlas",
          mode: "human-control",
          epoch: 2,
          controller: { userId: testAdmin.id, name: testAdmin.name, since: 1 },
          updatedAt: 2,
        }),
        "POST /api/conversations/c_atlas/browser/control": () => ({ conversationId: "c_atlas", mode: "human-control", epoch: 2, controller: { userId: testAdmin.id, name: testAdmin.name, since: 1 }, updatedAt: 2 }),
      }),
    );
    renderWithProviders(<BotDetails botId="bot_atlas" />);
    expect(await screen.findByText("Private control")).toBeTruthy();
    const before = streamsOpened(server);
    expect(before).toBeGreaterThan(0);
    setTabHidden(true);
    expect(screen.getByText("Private control")).toBeTruthy();
    setTabHidden(false);
    // Never unmounted, so never reconnected.
    await new Promise((r) => setTimeout(r, 50));
    expect(streamsOpened(server)).toBe(before);
  });

  it("offers Open chat instead of creating a chat when the computer is running with no direct chat", async () => {
    const server = mockApi(
      baseRoutes({
        "GET /api/computers": () => ({ items: [runningComputer] }),
        "GET /api/conversations": () => ({ items: [] }),
      }),
    );
    renderWithProviders(<BotDetails botId="bot_atlas" />);

    const desktopRegion = (await screen.findByRole("heading", { name: "Desktop" })).closest("section")!;
    expect(await within(desktopRegion).findByText("You can watch Atlas's desktop from your chat with it.")).toBeTruthy();
    expect(within(desktopRegion).getByRole("button", { name: "Open chat" })).toBeTruthy();
    expect(server.calls.some((c) => c.path.includes("/browser/stream"))).toBe(false);
    expect(server.writes()).toEqual([]);
  });

  it("turns a bot's computer on from simple settings and reveals desktop controls", async () => {
    const disabledAtlas: Bot = { ...atlas, computer: { ...atlas.computer, enabled: false } };
    const server = mockApi(
      baseRoutes({
        "GET /api/bots/bot_atlas": () => disabledAtlas,
        "PATCH /api/bots/bot_atlas": (body) => ({
          ...disabledAtlas,
          ...(body as Partial<Bot>),
          updatedAt: 3,
        }),
      }),
    );
    renderWithProviders(<BotDetails botId="bot_atlas" />);

    const desktopRegion = (await screen.findByRole("heading", { name: "Desktop" })).closest("section")!;
    const toggle = within(desktopRegion).getByRole("switch", { name: "Give this bot a computer" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(within(desktopRegion).getByRole("link", { name: "advanced settings" }).getAttribute("href")).toBe(
      "/chats/bots/bot_atlas/advanced",
    );
    expect(within(desktopRegion).queryByRole("button", { name: "Start" })).toBeNull();

    await userEvent.click(toggle);
    await waitFor(() =>
      expect(server.writes()).toEqual([
        { method: "PATCH", path: "/api/bots/bot_atlas", body: { computer: { ...atlas.computer, enabled: true } } },
      ]),
    );
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"));
    expect(within(desktopRegion).getByRole("separator")).toBeTruthy();
    expect(await within(desktopRegion).findByText("Stopped")).toBeTruthy();
    expect(within(desktopRegion).getByRole("button", { name: "Start" })).toBeTruthy();
  });

  it("turns a bot's computer off from simple settings and hides desktop controls", async () => {
    const server = mockApi(
      baseRoutes({
        "PATCH /api/bots/bot_atlas": (body) => ({
          ...atlas,
          ...(body as Partial<Bot>),
          updatedAt: 3,
        }),
      }),
    );
    renderWithProviders(<BotDetails botId="bot_atlas" />);

    const desktopRegion = (await screen.findByRole("heading", { name: "Desktop" })).closest("section")!;
    const toggle = within(desktopRegion).getByRole("switch", { name: "Give this bot a computer" });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(within(desktopRegion).getByRole("separator")).toBeTruthy();
    expect(await within(desktopRegion).findByRole("button", { name: "Start" })).toBeTruthy();

    await userEvent.click(toggle);
    await waitFor(() =>
      expect(server.writes()).toEqual([
        { method: "PATCH", path: "/api/bots/bot_atlas", body: { computer: { ...atlas.computer, enabled: false } } },
      ]),
    );
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("false"));
    expect(within(desktopRegion).queryByRole("button", { name: "Start" })).toBeNull();
    expect(within(desktopRegion).queryByRole("separator")).toBeNull();
    expect(within(desktopRegion).getByRole("link", { name: "advanced settings" }).getAttribute("href")).toBe(
      "/chats/bots/bot_atlas/advanced",
    );
  });

  it("shows an error toast and keeps the previous switch state when toggling the computer fails", async () => {
    mockApi(
      baseRoutes({
        "PATCH /api/bots/bot_atlas": () => apiError(500, "internal", "Couldn't update computer right now."),
      }),
    );
    renderWithProviders(<BotDetails botId="bot_atlas" />);

    const desktopRegion = (await screen.findByRole("heading", { name: "Desktop" })).closest("section")!;
    const toggle = within(desktopRegion).getByRole("switch", { name: "Give this bot a computer" });
    expect(toggle.getAttribute("aria-checked")).toBe("true");

    await userEvent.click(toggle);
    expect(await screen.findByText("Couldn't update computer right now.")).toBeTruthy();
    expect(toggle.getAttribute("aria-checked")).toBe("true");
  });

  it("discards a computer toggle started offline when cancelled or when leaving the page", async () => {
    const disabledAtlas: Bot = { ...atlas, computer: { ...atlas.computer, enabled: false } };
    const server = mockApi(
      baseRoutes({
        "GET /api/bots/bot_atlas": () => disabledAtlas,
        "PATCH /api/bots/bot_atlas": (body) => ({ ...disabledAtlas, ...(body as Partial<Bot>), updatedAt: 3 }),
      }),
    );
    const { client, router } = renderWithPages(<BotDetails botId="bot_atlas" />);
    const desktopRegion = (await screen.findByRole("heading", { name: "Desktop" })).closest("section")!;
    const toggle = within(desktopRegion).getByRole("switch", { name: "Give this bot a computer" }) as HTMLButtonElement;

    await goOffline();
    await userEvent.click(toggle);
    expect(
      await within(desktopRegion).findByText("You're offline. Atlas's computer will be turned on when you're back online."),
    ).toBeTruthy();
    expect(toggle.disabled).toBe(true);

    // Cancel discards the waiting toggle.
    await userEvent.click(within(desktopRegion).getByRole("button", { name: "Cancel" }));
    expect(within(desktopRegion).queryByText(/will be turned on when you're back online/)).toBeNull();
    expect(toggle.disabled).toBe(false);
    expect(toggle.getAttribute("aria-checked")).toBe("false");

    // Toggle again offline, then navigate away: still never sent once back online.
    await userEvent.click(toggle);
    await within(desktopRegion).findByText("You're offline. Atlas's computer will be turned on when you're back online.");
    await leave(router);
    await goOnline(client);
    expect(server.writes()).toEqual([]);
  });

  it("hides the computer switch from a non-manager member whether the computer is on or off", async () => {
    mockApi(
      baseRoutes({
        "GET /api/bots/bot_atlas": () => ({ ...atlas, computer: { ...atlas.computer, enabled: false } }),
      }),
    );
    const disabledView = renderWithProviders(<BotDetails botId="bot_atlas" />, undefined, { viewer: testMember });
    const disabledRegion = (await screen.findByRole("heading", { name: "Desktop" })).closest("section")!;
    expect(within(disabledRegion).getByText("Atlas has no computer.")).toBeTruthy();
    expect(within(disabledRegion).queryByRole("switch", { name: "Give this bot a computer" })).toBeNull();
    disabledView.unmount();

    mockApi(baseRoutes());
    renderWithProviders(<BotDetails botId="bot_atlas" />, undefined, { viewer: testMember });
    const enabledRegion = (await screen.findByRole("heading", { name: "Desktop" })).closest("section")!;
    expect(await within(enabledRegion).findByRole("button", { name: "Start" })).toBeTruthy();
    expect(within(enabledRegion).queryByRole("switch", { name: "Give this bot a computer" })).toBeNull();
    expect(within(enabledRegion).queryByRole("separator")).toBeNull();
  });

  it("redirects an archived bot to /chats/bots/<id>/advanced", async () => {
    mockApi(
      baseRoutes({
        "GET /api/bots/bot_atlas": () => ({
          ...atlas,
          archived: { at: 100, by: testAdmin.id, byName: testAdmin.name, purgeAt: 9e12 },
        }),
      }),
    );
    const { router } = renderAtRoute("/chats/bots/bot_atlas");

    expect(await screen.findByText("Advanced settings page")).toBeTruthy();
    expect(router.state.location.pathname).toBe("/chats/bots/bot_atlas/advanced");
  });

  it("sends an old #connections link on to advanced settings, where that section lives", async () => {
    mockApi(baseRoutes());
    const { router } = renderAtRoute("/chats/bots/bot_atlas#connections");
    expect(await screen.findByText("Advanced settings page")).toBeTruthy();
    expect(router.state.location.pathname).toBe("/chats/bots/bot_atlas/advanced");
    expect(router.state.location.hash).toBe("connections");
  });

  it("disables the notifications switch with the unsupported reason in happy-dom and links to Account", async () => {
    const slack: PublicNotificationChannel = {
      id: "ch_slack",
      userId: testAdmin.id,
      name: "Ops Slack",
      kind: "webhook",
      webhookFormat: "slack",
      urlHost: "hooks.slack.com",
      graceDelaySeconds: 15,
      enabled: true,
      hasUrl: true,
      hasSecret: false,
      hasSubscription: false,
      createdAt: 1,
      updatedAt: 2,
    };
    mockApi(
      baseRoutes({
        "GET /api/notifications/channels": () => ({ items: [slack] }),
      }),
    );
    renderWithProviders(<BotDetails botId="bot_atlas" />);

    const notificationsRegion = (await screen.findByRole("heading", { name: "Notifications" })).closest("section")!;
    const toggle = within(notificationsRegion).getByRole("switch", { name: "Push notifications in this browser" }) as HTMLButtonElement;
    expect(toggle.disabled).toBe(true);
    expect(within(notificationsRegion).getByText(/require a secure \(HTTPS\) connection|does not support Web Push/)).toBeTruthy();
    expect(within(notificationsRegion).getByText(/any of your bots needs approval or needs you to take over/)).toBeTruthy();
    expect((await within(notificationsRegion).findByRole("link", { name: "Other channels (1 on)" })).getAttribute("href")).toBe("/account");
  });

  it("opens the direct chat from the primary action and wires the More links", async () => {
    const server = mockApi(
      baseRoutes({
        "POST /api/conversations": () => atlasChat,
      }),
    );
    const { router } = renderAtRoute("/chats/bots/bot_atlas");

    expect(await screen.findByRole("heading", { name: "Atlas" })).toBeTruthy();
    const moreRegion = screen.getByRole("heading", { name: "More" }).closest("section")!;
    expect(within(moreRegion).getByRole("link", { name: "Memory" }).getAttribute("href")).toBe("/memory?scope=bot&botId=bot_atlas");
    expect(await within(moreRegion).findByText("2 installed")).toBeTruthy();
    expect(within(moreRegion).getByRole("link", { name: /Skills and tools/ }).getAttribute("href")).toBe("/marketplace");
    expect(within(moreRegion).getByRole("link", { name: /Advanced settings/ }).getAttribute("href")).toBe("/chats/bots/bot_atlas/advanced");

    await userEvent.click(screen.getByRole("button", { name: "Open chat" }));
    await waitFor(() =>
      expect(server.writes()).toContainEqual({
        method: "POST",
        path: "/api/conversations",
        body: { kind: "direct", botIds: ["bot_atlas"] },
      }),
    );
    expect(await screen.findByText("Thread view")).toBeTruthy();
    expect(router.state.location.pathname).toBe("/chats/c_atlas");
  });

  it("shows the not-found state when the bot does not exist", async () => {
    mockApi(
      baseRoutes({
        "GET /api/bots/bot_missing": () => apiError(404, "not_found", "That bot doesn't exist."),
      }),
    );
    renderWithProviders(<BotDetails botId="bot_missing" />);
    expect(await screen.findByText("This bot doesn't exist")).toBeTruthy();
  });
});
