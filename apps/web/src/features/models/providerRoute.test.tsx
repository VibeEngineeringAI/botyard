import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { router as appRouter } from "../../app/router.tsx";
import { mockApi, resetFetch } from "../../test/mockApi.ts";
import { testAdmin, testMember } from "../../test/viewers.ts";
import { ToastProvider } from "../../ui/index.ts";

afterEach(resetFetch);

// Readiness only: resolving the first route waits on lazy route chunks, which can
// take over the default 1s under suite load.
const ROUTE_READY = { timeout: 4_000 };

function openBookmark(path: string) {
  const history = createMemoryHistory({ initialEntries: [path] });
  const router = createRouter({ routeTree: appRouter.routeTree, history });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ToastProvider><RouterProvider router={router} /></ToastProvider>
    </QueryClientProvider>,
  );
  return router;
}

it("redirects the settings bookmark to Providers inside Models", async () => {
  mockApi({
    "GET /api/auth/me": () => testAdmin,
    "GET /api/providers": () => ({ items: [] }),
    "GET /api/models/profiles": () => ({ items: [] }),
    "GET /api/models/policies": () => ({ items: [] }),
  });
  const router = openBookmark("/settings#providers");
  expect(await screen.findByRole("heading", { level: 1, name: "Providers" }, ROUTE_READY)).toBeTruthy();
  expect(router.state.location.href).toBe("/models/providers");
  const nav = within(screen.getByRole("navigation", { name: "Models sections" }));
  expect(nav.getByRole("link", { name: "Providers" }).getAttribute("aria-current")).toBe("page");
});

it("redirects a member away from Providers before fetching provider data", async () => {
  const server = mockApi({ "GET /api/auth/me": () => testMember });
  const router = openBookmark("/models/providers");
  await waitFor(() => expect(router.state.location.pathname).toBe("/chats"), ROUTE_READY);
  expect(server.calls.some((call) => call.path === "/api/providers")).toBe(false);
});
