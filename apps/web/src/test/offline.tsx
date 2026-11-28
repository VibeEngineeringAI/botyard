/**
 * Test helpers for actions started while offline: a real offline → online cycle of TanStack's onlineManager, and a
 * memory router with a second page to navigate away to.
 */
import type { PublicUser } from "@botyard/core";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider } from "@tanstack/react-router";
import { act, render, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { expect } from "vitest";
import { ViewerProvider } from "../lib/viewer.tsx";
import { ToastProvider } from "../ui/index.ts";
import { testAdmin } from "./viewers.ts";

/**
 * Renders `ui` at "/" with "/elsewhere" as another page. With `persistent`, `ui` stays mounted on every route (as
 * the list column does on phones) and a route change only hides it.
 */
export function renderWithPages(ui: ReactNode, { viewer = testAdmin, persistent = false }: { viewer?: PublicUser; persistent?: boolean } = {}) {
  const root = createRootRoute({
    component: () =>
      persistent ? (
        <>
          {ui}
          <Outlet />
        </>
      ) : (
        <Outlet />
      ),
  });
  const routeTree = root.addChildren([
    createRoute({ getParentRoute: () => root, path: "/", component: () => (persistent ? null : <>{ui}</>) }),
    createRoute({ getParentRoute: () => root, path: "/elsewhere", component: () => <p>Somewhere else</p> }),
  ]);
  const router = createRouter({ routeTree, history: createMemoryHistory({ initialEntries: ["/"] }) });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const result = render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <ViewerProvider user={viewer}>
          <RouterProvider router={router as never} />
        </ViewerProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
  return { ...result, client, router };
}

export const goOffline = () => act(() => onlineManager.setOnline(false));

/** Back online, then wait until TanStack has resumed (and settled) every paused mutation. */
export async function goOnline(client: QueryClient) {
  await act(async () => onlineManager.setOnline(true));
  await waitFor(() => expect(client.getMutationCache().getAll().filter((m) => m.state.status === "pending")).toEqual([]));
  // Let anything a resumed mutation started reach the fetch.
  await act(async () => new Promise((r) => setTimeout(r, 20)));
}

/** Navigate to "/elsewhere". */
export const leave = (router: { navigate: (o: { to: string }) => Promise<void> }) => act(async () => void (await router.navigate({ to: "/elsewhere" })));
