import type { PublicUser } from "@botyard/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from "@tanstack/react-router";
import { render } from "@testing-library/react";
import type { ReactNode } from "react";
import { ViewerProvider } from "../lib/viewer.tsx";
import { ToastProvider } from "../ui/index.ts";
import { testAdmin } from "./viewers.ts";

export { testAdmin, testMember } from "./viewers.ts";

export interface RenderOptions {
  /** The signed-in person (default `testAdmin`). Pass `testMember` to render as a member. */
  viewer?: PublicUser;
  /** Where the memory router starts (default "/"). */
  path?: string;
}

/**
 * Renders `ui` inside a memory router, a fresh QueryClient, toasts and a
 * signed-in viewer, so components that use <Link>, queries, toasts or
 * useViewer() work. Router rendering is async: use `findBy*` for the first assertion.
 */
export function renderWithProviders(
  ui: ReactNode,
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
  options: RenderOptions = {},
) {
  const rootRoute = createRootRoute({ component: () => <>{ui}</> });
  const router = createRouter({ routeTree: rootRoute, history: createMemoryHistory({ initialEntries: [options.path ?? "/"] }) });
  const result = render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <ViewerProvider user={options.viewer ?? testAdmin}>
          <RouterProvider router={router as never} />
        </ViewerProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
  return { ...result, client, router };
}
