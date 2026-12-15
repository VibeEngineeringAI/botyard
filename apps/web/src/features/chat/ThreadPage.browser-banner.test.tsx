import type { ScreenSession } from "@botyard/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from "@tanstack/react-router";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fixtureBots, fixtureComputers, fixtureConversations } from "../../dev/fixtures.ts";
import { resetWorkingBots } from "../../lib/events.ts";
import { ViewerProvider } from "../../lib/viewer.tsx";
import { mockApi, resetFetch } from "../../test/mockApi.ts";
import { testAdmin } from "../../test/viewers.ts";
import { ToastProvider } from "../../ui/index.ts";
import { ThreadPage } from "./ThreadPage.tsx";

const CONVERSATION = "c_atlas";
const BOT = "b_atlas";

beforeEach(() => {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("min-width"), media: query, addEventListener() {}, removeEventListener() {} }));
});

afterEach(() => {
  resetFetch();
  resetWorkingBots();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("ThreadPage browser control banner", () => {
  it("offers a Release button that hands back browser control without opening the screen panel", async () => {
    const controls: unknown[] = [];
    let session: ScreenSession = {
      computerId: "cmp_b_atlas",
      conversationId: CONVERSATION,
      profile: "conversation",
      mode: "human-control",
      epoch: 1,
      width: 1280,
      height: 800,
      updatedAt: 1,
      controller: { userId: testAdmin.id, name: testAdmin.name, since: 1, private: true },
    };
    const runningComputer = { ...fixtureComputers()[0]!, botId: BOT, state: "busy" as const };
    mockApi({
      "GET /api/bots": () => ({ items: fixtureBots }),
      "GET /api/computers": () => ({ items: [runningComputer] }),
      [`GET /api/conversations/${CONVERSATION}`]: () => fixtureConversations.find((c) => c.id === CONVERSATION),
      [`GET /api/conversations/${CONVERSATION}/messages`]: () => ({ items: [] }),
      [`GET /api/conversations/${CONVERSATION}/checkpoints`]: () => ({ items: [] }),
      [`GET /api/conversations/${CONVERSATION}/turn`]: () => ({ active: false }),
      [`GET /api/conversations/${CONVERSATION}/voice/status`]: () => ({ available: false }),
      [`GET /api/conversations/${CONVERSATION}/browser`]: () => session,
      [`POST /api/conversations/${CONVERSATION}/browser/control`]: (body) => {
        controls.push(body);
        if ((body as { action?: string })?.action === "return") {
          session = { ...session, mode: "idle", epoch: 2, controller: undefined };
        }
        return session;
      },
      "GET /api/bots/:id/capabilities": () => ({ skills: [], mcpServers: [] }),
    });

    const rootRoute = createRootRoute();
    const thread = createRoute({ getParentRoute: () => rootRoute, path: "/chats/$conversationId", component: ThreadPage });
    const router = createRouter({ routeTree: rootRoute.addChildren([thread]), history: createMemoryHistory({ initialEntries: [`/chats/${CONVERSATION}`] }) });
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ToastProvider>
          <ViewerProvider user={testAdmin}>
            <RouterProvider router={router as never} />
          </ViewerProvider>
        </ToastProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText(/Controlling Atlas’s browser/)).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Release" }));
    await waitFor(() => expect(screen.queryByText(/Controlling Atlas’s browser/)).toBeNull());
    expect(controls).toContainEqual({ action: "return", continue: false, botId: BOT });
  });
});
