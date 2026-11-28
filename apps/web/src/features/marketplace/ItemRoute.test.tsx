/**
 * Route-level regressions for MarketplaceItemRoute removals:
 * 1. A bot-authored skill whose `install.changed` event 404s the detail before
 *    DELETE responds must still send a user who stayed on the page to the
 *    skills catalog once DELETE succeeds.
 * 2. A non-authored uninstall on a narrow screen whose post-DELETE grants
 *    readback is delayed must not close a fresh install sheet opened after the
 *    delete.
 */
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider } from "@tanstack/react-router";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setFetch } from "../../lib/api.ts";
import { applyEventToCache } from "../../lib/events.ts";
import { ViewerProvider } from "../../lib/viewer.tsx";
import { testAdmin } from "../../test/viewers.ts";
import { ToastProvider } from "../../ui/index.ts";
import { MarketplaceItemRoute } from "./ItemRoute.tsx";
import { BOT_SOURCE, parseBrowseSearch, parseItemSearch, type InstallGrants, type ItemDetail } from "./logic.ts";
import { bots, detail, install } from "./testkit.ts";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function stubViewport({ wide, desktop = wide }: { wide: boolean; desktop?: boolean }) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("1240px") ? wide : query.includes("900px") ? desktop : false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  }));
}

const authoredInstall = install({ itemId: "bot-skill-0abc", type: "skill", botIds: ["bot_atlas"], installedBy: testAdmin.id });
const authoredSkill: ItemDetail = detail({
  id: "bot-skill-0abc",
  name: "Weekly report",
  type: "skill",
  source: BOT_SOURCE,
  install: authoredInstall,
});
const otherSkill: ItemDetail = detail({
  id: "other-skill",
  name: "Other skill",
  type: "skill",
  source: "builtin",
});

const mcpInstall = install({ itemId: "example-mcp", type: "mcp", botIds: ["bot_atlas"], installedBy: testAdmin.id });
const mcpBase: ItemDetail = detail({
  id: "example-mcp",
  name: "Example MCP",
  type: "mcp",
  source: "builtin",
});
const mcpGrants: InstallGrants = {
  install: mcpInstall,
  grants: [{ kind: "direct", botIds: ["bot_atlas"], installedBy: testAdmin.id }],
  reach: ["bot_atlas"],
  uninstall: {
    allowed: true,
    effects: [{ itemId: "example-mcp", type: "mcp", before: ["bot_atlas"], after: null, grantsAfter: [], secretsKept: [], secretsDeleted: [] }],
  },
  names: { "example-mcp": "Example MCP" },
};

interface JsonReply {
  status?: number;
  body: unknown;
}

interface ServerOptions {
  holdDelete?: Deferred<JsonReply>;
  /** Mark bot-authored skill removed on DELETE receipt (true) or only once DELETE answers (false). */
  deleteOnReceipt?: boolean;
  /** Hold GET /api/installs/example-mcp/grants after DELETE has removed the install. */
  holdReadbackGrants?: Deferred<JsonReply>;
}

const jsonResponse = (reply: JsonReply) => Response.json(reply.body, { status: reply.status ?? 200 });

function createServer(options: ServerOptions = {}) {
  const world = {
    authoredExists: true,
    mcpInstalled: true,
  };
  const deletes: string[] = [];
  const detailGets = new Map<string, number>();
  let postDeleteGrantsGets = 0;

  const notFound = (message: string) => Response.json({ error: { code: "not_found", message } }, { status: 404 });

  setFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const path = new URL(String(input), "http://test.local").pathname;

    if (method === "GET") {
      if (path === "/api/bots") return Response.json({ items: bots });

      const itemMatch = /^\/api\/marketplace\/items\/([^/]+)$/.exec(path);
      if (itemMatch) {
        const id = decodeURIComponent(itemMatch[1]!);
        detailGets.set(id, (detailGets.get(id) ?? 0) + 1);
        if (id === authoredSkill.id) {
          return world.authoredExists ? Response.json(authoredSkill) : notFound("Marketplace item not found.");
        }
        if (id === otherSkill.id) return Response.json(otherSkill);
        if (id === mcpBase.id) {
          return Response.json(world.mcpInstalled ? { ...mcpBase, install: mcpInstall } : mcpBase);
        }
        return notFound("Marketplace item not found.");
      }

      if (path === `/api/installs/${authoredSkill.id}/grants`) {
        return notFound("Install not found.");
      }

      if (path === `/api/installs/${mcpBase.id}/grants`) {
        if (world.mcpInstalled) return Response.json(mcpGrants);
        postDeleteGrantsGets++;
        if (options.holdReadbackGrants) return jsonResponse(await options.holdReadbackGrants.promise);
        return notFound("Install not found.");
      }

      if (path === "/api/installs") {
        return Response.json({
          items: [
            ...(world.authoredExists ? [authoredInstall] : []),
            ...(world.mcpInstalled ? [mcpInstall] : []),
          ],
        });
      }

      return Response.json({ items: [] });
    }

    if (method === "DELETE") {
      deletes.push(path);
      if (path === `/api/installs/${authoredSkill.id}`) {
        if (options.deleteOnReceipt !== false) world.authoredExists = false;
        const response = options.holdDelete ? jsonResponse(await options.holdDelete.promise) : Response.json({ ok: true });
        if (response.ok) world.authoredExists = false;
        return response;
      }
      if (path === `/api/installs/${mcpBase.id}`) {
        const response = options.holdDelete ? jsonResponse(await options.holdDelete.promise) : Response.json({ ok: true });
        if (response.ok) world.mcpInstalled = false;
        return response;
      }
    }

    return Response.json({ error: { code: "unexpected", message: `${method} ${path}` } }, { status: 500 });
  }) as typeof fetch);

  return {
    world,
    deletes,
    detailGets: (id: string) => detailGets.get(id) ?? 0,
    get postDeleteGrantsGets() {
      return postDeleteGrantsGets;
    },
  };
}

const clients: QueryClient[] = [];

function renderMarketplaceRoute(initialEntry: string) {
  const rootRoute = createRootRoute({ component: () => <Outlet /> });
  const marketplaceRoute = createRoute({ getParentRoute: () => rootRoute, path: "/marketplace", component: () => <Outlet /> });
  const marketplaceIndexRoute = createRoute({
    getParentRoute: () => marketplaceRoute,
    path: "/",
    validateSearch: parseBrowseSearch,
    component: () => <main>Marketplace catalog</main>,
  });
  const marketplaceItemRoute = createRoute({
    getParentRoute: () => marketplaceRoute,
    path: "$itemId",
    validateSearch: parseItemSearch,
    component: MarketplaceItemRoute,
  });
  const awayRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/chats",
    component: () => <main>Somewhere else</main>,
  });
  const routeTree = rootRoute.addChildren([marketplaceRoute.addChildren([marketplaceIndexRoute, marketplaceItemRoute]), awayRoute]);
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [initialEntry] }),
  });
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  clients.push(client);
  const view = render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <ViewerProvider user={testAdmin}>
          <RouterProvider router={router as never} />
        </ViewerProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
  return { ...view, client, router };
}

async function flushMicrotasks() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 30));
  });
}

async function startAuthoredRemoval() {
  await screen.findByRole("heading", { name: "Weekly report" });
  await userEvent.click(await screen.findByRole("button", { name: "Remove from Marketplace" }));
  const confirmDialog = await screen.findByRole("dialog", { name: "Remove Weekly report from Marketplace?" });
  await userEvent.click(within(confirmDialog).getByRole("button", { name: "Remove" }));
  return confirmDialog;
}

async function startNarrowMcpUninstall() {
  await screen.findByRole("heading", { name: "Example MCP" });
  await userEvent.click(await screen.findByRole("button", { name: "Manage" }));
  const sheet = (await screen.findByRole("dialog", { name: "Installed" })) as HTMLDialogElement;
  expect(sheet.open).toBe(true);
  const uninstallButton = (await within(sheet).findByRole("button", { name: "Uninstall" })) as HTMLButtonElement;
  await waitFor(() => expect(uninstallButton.disabled).toBe(false));
  await userEvent.click(uninstallButton);
  const confirmDialog = await screen.findByRole("dialog", { name: "Uninstall Example MCP?" });
  await waitFor(() => expect(within(confirmDialog).queryByText("Checking what else installs it…")).toBeNull());
  const confirmButton = within(confirmDialog).getByRole("button", { name: "Uninstall" }) as HTMLButtonElement;
  await waitFor(() => expect(confirmButton.disabled).toBe(false));
  await userEvent.click(confirmButton);
}

beforeEach(() => {
  onlineManager.setOnline(true);
});

afterEach(() => {
  for (const client of clients.splice(0)) {
    client.getMutationCache().clear();
    client.clear();
  }
  onlineManager.setOnline(true);
  vi.unstubAllGlobals();
  setFetch((...args) => globalThis.fetch(...args));
});

describe("MarketplaceItemRoute bot-authored skill removal", () => {
  it("redirects to the skills catalog when install.changed 404s the detail before DELETE responds and the user stayed", async () => {
    stubViewport({ wide: true });
    const deleteGate = deferred<JsonReply>();
    const srv = createServer({ holdDelete: deleteGate, deleteOnReceipt: true });
    const { client, router } = renderMarketplaceRoute("/marketplace/bot-skill-0abc");

    await startAuthoredRemoval();
    await waitFor(() => expect(srv.deletes).toEqual(["/api/installs/bot-skill-0abc"]));

    // Live event arrives before the DELETE HTTP response returns; the refetched detail 404s and unmounts InstallPanel.
    act(() => applyEventToCache(client, { type: "install.changed", itemId: "bot-skill-0abc" }));
    await waitFor(() => expect(srv.detailGets("bot-skill-0abc")).toBeGreaterThanOrEqual(2));
    expect(await screen.findByText("Item not found")).toBeTruthy();
    expect(router.state.location.pathname).toBe("/marketplace/bot-skill-0abc");

    await act(async () => {
      deleteGate.resolve({ body: { ok: true } });
    });

    expect(await screen.findByText("Weekly report removed from Marketplace.")).toBeTruthy();
    await waitFor(() => expect(router.state.location.pathname).toBe("/marketplace"));
    expect(router.state.location.search).toEqual({ tab: "skill" });
    expect(await screen.findByText("Marketplace catalog")).toBeTruthy();
    expect(srv.deletes).toEqual(["/api/installs/bot-skill-0abc"]);
  });

  it("redirects to the skills catalog on an ordinary bot-authored skill removal", async () => {
    stubViewport({ wide: true });
    const srv = createServer();
    const { router } = renderMarketplaceRoute("/marketplace/bot-skill-0abc");

    await startAuthoredRemoval();

    expect(await screen.findByText("Weekly report removed from Marketplace.")).toBeTruthy();
    await waitFor(() => expect(router.state.location.pathname).toBe("/marketplace"));
    expect(router.state.location.search).toEqual({ tab: "skill" });
    expect(await screen.findByText("Marketplace catalog")).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(srv.deletes).toEqual(["/api/installs/bot-skill-0abc"]);
  });

  it("does not redirect when the user moved to another marketplace item before DELETE answers", async () => {
    stubViewport({ wide: true });
    const deleteGate = deferred<JsonReply>();
    const srv = createServer({ holdDelete: deleteGate, deleteOnReceipt: true });
    const { client, router } = renderMarketplaceRoute("/marketplace/bot-skill-0abc");

    await startAuthoredRemoval();
    await waitFor(() => expect(srv.deletes).toEqual(["/api/installs/bot-skill-0abc"]));

    await act(async () => {
      await router.navigate({ to: "/marketplace/$itemId", params: { itemId: "other-skill" } });
    });
    expect(await screen.findByRole("heading", { name: "Other skill" })).toBeTruthy();
    expect(router.state.location.pathname).toBe("/marketplace/other-skill");

    act(() => applyEventToCache(client, { type: "install.changed", itemId: "bot-skill-0abc" }));
    await act(async () => {
      deleteGate.resolve({ body: { ok: true } });
    });

    expect(await screen.findByText("Weekly report removed from Marketplace.")).toBeTruthy();
    await waitFor(() => expect(srv.detailGets("other-skill")).toBeGreaterThanOrEqual(2));
    await flushMicrotasks();
    expect(router.state.location.pathname).toBe("/marketplace/other-skill");
    expect(screen.getByRole("heading", { name: "Other skill" })).toBeTruthy();
    expect(screen.queryByText("Marketplace catalog")).toBeNull();
  });

  it("does not redirect a fresh visit after navigating away and back to the same item before DELETE answers", async () => {
    stubViewport({ wide: true });
    const deleteGate = deferred<JsonReply>();
    const srv = createServer({ holdDelete: deleteGate, deleteOnReceipt: false });
    const { router } = renderMarketplaceRoute("/marketplace/bot-skill-0abc");

    await startAuthoredRemoval();
    await waitFor(() => expect(srv.deletes).toEqual(["/api/installs/bot-skill-0abc"]));

    await act(async () => {
      await router.navigate({ to: "/chats" });
    });
    expect(await screen.findByText("Somewhere else")).toBeTruthy();

    await act(async () => {
      await router.navigate({ to: "/marketplace/$itemId", params: { itemId: "bot-skill-0abc" } });
    });
    expect(await screen.findByRole("heading", { name: "Weekly report" })).toBeTruthy();
    expect(router.state.location.pathname).toBe("/marketplace/bot-skill-0abc");

    await act(async () => {
      deleteGate.resolve({ body: { ok: true } });
    });

    expect(await screen.findByText("Weekly report removed from Marketplace.")).toBeTruthy();
    await waitFor(() => expect(srv.detailGets("bot-skill-0abc")).toBeGreaterThanOrEqual(3));
    expect(await screen.findByText("Item not found")).toBeTruthy();
    await flushMicrotasks();
    expect(router.state.location.pathname).toBe("/marketplace/bot-skill-0abc");
    expect(screen.queryByText("Marketplace catalog")).toBeNull();
  });
});

describe("MarketplaceItemRoute narrow-screen non-authored uninstall", () => {
  it("does not let an old held readback GET close a fresh sheet opened after delete", async () => {
    stubViewport({ wide: false, desktop: false });
    const readbackGate = deferred<JsonReply>();
    const srv = createServer({ holdReadbackGrants: readbackGate });
    const { router } = renderMarketplaceRoute("/marketplace/example-mcp");

    await startNarrowMcpUninstall();

    await waitFor(() => expect(srv.deletes).toEqual(["/api/installs/example-mcp"]));
    await waitFor(() => expect(srv.postDeleteGrantsGets).toBeGreaterThanOrEqual(1));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Uninstall Example MCP?" })).toBeNull());
    // Wait for the post-DELETE invalidation refetch so the narrow bar reflects the uninstalled state.
    await waitFor(() => expect(srv.detailGets("example-mcp")).toBeGreaterThanOrEqual(2));
    expect(screen.queryByText(/Example MCP uninstalled/)).toBeNull();

    // Close the previous sheet if it stayed open while awaiting readback, then open a fresh sheet.
    const lingeringSheet = screen.queryByRole("dialog");
    if (lingeringSheet) {
      await userEvent.click(within(lingeringSheet).getByRole("button", { name: "Close" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    }

    await userEvent.click(await screen.findByRole("button", { name: "Install" }));
    const freshSheet = (await screen.findByRole("dialog", { name: "Install on bots" })) as HTMLDialogElement;
    expect(freshSheet.open).toBe(true);
    expect(within(freshSheet).getByRole("button", { name: "Install on all bots" })).toBeTruthy();

    await act(async () => {
      readbackGate.resolve({ status: 404, body: { error: { code: "not_found", message: "Install not found." } } });
    });

    expect(await screen.findByText("Example MCP uninstalled from every bot.")).toBeTruthy();
    await flushMicrotasks();
    const stillOpen = screen.getByRole("dialog", { name: "Install on bots" }) as HTMLDialogElement;
    expect(stillOpen).toBe(freshSheet);
    expect(stillOpen.open).toBe(true);
    expect(within(stillOpen).getByRole("button", { name: "Install on all bots" })).toBeTruthy();
    expect(router.state.location.pathname).toBe("/marketplace/example-mcp");
  });

  it("closes the narrow-screen sheet normally when the user leaves it alone during uninstall", async () => {
    stubViewport({ wide: false, desktop: false });
    const srv = createServer();
    const { router } = renderMarketplaceRoute("/marketplace/example-mcp");

    await startNarrowMcpUninstall();

    expect(await screen.findByText("Example MCP uninstalled from every bot.")).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(await screen.findByRole("button", { name: "Install" })).toBeTruthy();
    expect(router.state.location.pathname).toBe("/marketplace/example-mcp");
    expect(srv.deletes).toEqual(["/api/installs/example-mcp"]);
  });

  it("preserves a fresh narrow-screen visit's sheet after navigating away and back while readback is held", async () => {
    stubViewport({ wide: false, desktop: false });
    const readbackGate = deferred<JsonReply>();
    const srv = createServer({ holdReadbackGrants: readbackGate });
    const { router } = renderMarketplaceRoute("/marketplace/example-mcp");

    await startNarrowMcpUninstall();
    await waitFor(() => expect(srv.deletes).toEqual(["/api/installs/example-mcp"]));
    await waitFor(() => expect(srv.postDeleteGrantsGets).toBeGreaterThanOrEqual(1));

    await act(async () => {
      await router.navigate({ to: "/chats" });
    });
    expect(await screen.findByText("Somewhere else")).toBeTruthy();

    await act(async () => {
      await router.navigate({ to: "/marketplace/$itemId", params: { itemId: "example-mcp" }, search: { install: true } });
    });
    const freshSheet = (await screen.findByRole("dialog", { name: "Install on bots" })) as HTMLDialogElement;
    expect(freshSheet.open).toBe(true);

    await act(async () => {
      readbackGate.resolve({ status: 404, body: { error: { code: "not_found", message: "Install not found." } } });
    });

    expect(await screen.findByText("Example MCP uninstalled from every bot.")).toBeTruthy();
    await flushMicrotasks();
    const stillOpen = screen.getByRole("dialog", { name: "Install on bots" }) as HTMLDialogElement;
    expect(stillOpen).toBe(freshSheet);
    expect(stillOpen.open).toBe(true);
    expect(router.state.location.pathname).toBe("/marketplace/example-mcp");
  });
});
