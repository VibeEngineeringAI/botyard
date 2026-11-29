/** Items a bot registered from a chat: where they came from, and removing them from the Marketplace. */
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider } from "@tanstack/react-router";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";
import { ViewerProvider } from "../../lib/viewer.tsx";
import { testAdmin } from "../../test/viewers.ts";
import { ToastProvider } from "../../ui/index.ts";
import { MarketplaceItemRoute } from "./ItemRoute.tsx";
import { CHAT_SOURCE, parseBrowseSearch, parseItemSearch, type ItemDetail } from "./logic.ts";
import { bots, detail, fakeServer, install, on } from "./testkit.ts";

const ID = "bot-mcp-01kexample";

const ferrofin = (over: Partial<ItemDetail> = {}): ItemDetail =>
  detail({
    id: ID,
    name: "Ferrofin",
    type: "mcp",
    source: CHAT_SOURCE,
    publisher: "Atlas",
    mcp: { transport: "http", url: "https://mcp.ferrofin.example/v1", headers: { Authorization: "Bearer ${FERROFIN_KEY}" } } as ItemDetail["mcp"],
    custom: { createdBy: testAdmin.id, botId: "bot_atlas", createdAt: Date.UTC(2026, 10, 27), removable: true },
    ...over,
  });

function renderItem(id = ID) {
  const root = createRootRoute({ component: () => <Outlet /> });
  const marketplace = createRoute({ getParentRoute: () => root, path: "/marketplace", component: () => <Outlet /> });
  const index = createRoute({ getParentRoute: () => marketplace, path: "/", validateSearch: parseBrowseSearch, component: () => <main>Marketplace catalog</main> });
  const item = createRoute({ getParentRoute: () => marketplace, path: "$itemId", validateSearch: parseItemSearch, component: MarketplaceItemRoute });
  const botPage = createRoute({ getParentRoute: () => root, path: "/chats/bots/$botId", component: () => <main>Bot details</main> });
  const router = createRouter({
    routeTree: root.addChildren([marketplace.addChildren([index, item]), botPage]),
    history: createMemoryHistory({ initialEntries: [`/marketplace/${id}`] }),
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <ViewerProvider user={testAdmin}>
          <RouterProvider router={router as never} />
        </ViewerProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
  return { router };
}

const botsRoute = on("GET", "/api/bots", () => ({ body: { items: bots } }));

beforeEach(() => {
  onlineManager.setOnline(true);
});

describe("an item added from a chat", () => {
  it("says which bot added it and is not presented as a third-party registry item", async () => {
    fakeServer(botsRoute, on("GET", `/api/marketplace/items/${ID}`, () => ({ body: ferrofin() })));
    renderItem();
    await screen.findByRole("heading", { name: "Ferrofin" });
    const origin = await screen.findByRole("region", { name: "Where it came from" });
    await waitFor(() => expect(within(origin).getByRole("link", { name: "Atlas" }).getAttribute("href")).toBe("/chats/bots/bot_atlas"));
    expect(origin.textContent).toMatch(/Added from a chat with Atlas, by you, on/);
    expect(screen.getByText("Added from a chat")).toBeTruthy();
    expect(screen.queryByText(/third-party registry/)).toBeNull();
  });

  it("falls back to a plain phrase when the bot is not one this person can see", async () => {
    fakeServer(
      on("GET", "/api/bots", () => ({ body: { items: [] } })),
      on("GET", `/api/marketplace/items/${ID}`, () => ({ body: ferrofin({ custom: { botId: "bot_gone", createdAt: 1, removable: false } }) })),
    );
    renderItem();
    const origin = await screen.findByRole("region", { name: "Where it came from" });
    expect(origin.textContent).toMatch(/Added from a chat with a bot you can't see on/);
    expect(within(origin).queryByRole("link")).toBeNull();
    // Not removable by this person: no button.
    expect(within(origin).queryByRole("button")).toBeNull();
  });

  it("asks to uninstall first instead of offering Remove while it is installed", async () => {
    fakeServer(
      botsRoute,
      on("GET", `/api/marketplace/items/${ID}`, () => ({ body: ferrofin({ install: install({ itemId: ID, type: "mcp", botIds: ["bot_atlas"], installedBy: testAdmin.id }) }) })),
      on("GET", `/api/installs/${ID}/grants`, () => ({ status: 404, body: { error: { code: "not_found", message: "Not found." } } })),
    );
    renderItem();
    const origin = await screen.findByRole("region", { name: "Where it came from" });
    expect(within(origin).getByText("To remove it from the Marketplace, uninstall it first.")).toBeTruthy();
    expect(within(origin).queryByRole("button", { name: "Remove from Marketplace" })).toBeNull();
  });

  it("removes it after confirming and goes back to the catalog", async () => {
    const server = fakeServer(
      botsRoute,
      on("GET", `/api/marketplace/items/${ID}`, () => ({ body: ferrofin() })),
      on("DELETE", `/api/marketplace/items/${ID}`, () => ({ body: { ok: true } })),
    );
    const { router } = renderItem();
    await userEvent.click(await screen.findByRole("button", { name: "Remove from Marketplace" }));
    const dialog = await screen.findByRole("dialog", { name: "Remove Ferrofin from Marketplace?" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
    await screen.findByText("Marketplace catalog");
    expect(router.state.location.search).toEqual({ tab: "mcp" });
    expect(server.calls.filter((c) => c.method === "DELETE").map((c) => c.url.pathname)).toEqual([`/api/marketplace/items/${ID}`]);
    expect(await screen.findByText("Ferrofin removed from Marketplace.")).toBeTruthy();
  });

  it("shows the server's reason when it refuses", async () => {
    fakeServer(
      botsRoute,
      on("GET", `/api/marketplace/items/${ID}`, () => ({ body: ferrofin() })),
      on("DELETE", `/api/marketplace/items/${ID}`, () => ({ status: 409, body: { error: { code: "installed", message: "Uninstall Ferrofin first." } } })),
    );
    renderItem();
    await userEvent.click(await screen.findByRole("button", { name: "Remove from Marketplace" }));
    const dialog = await screen.findByRole("dialog", { name: "Remove Ferrofin from Marketplace?" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
    expect((await within(dialog).findByRole("alert")).textContent).toBe("Uninstall Ferrofin first.");
    expect(screen.queryByText("Marketplace catalog")).toBeNull();
  });
});
