import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider, type AnyRoute } from "@tanstack/react-router";
import { render } from "@testing-library/react";
import type { ComponentType, FunctionComponent } from "react";
import { AppRoot } from "../features/auth/AuthGate.tsx";
import { AuthCallbackPage } from "../features/auth/AuthCallbackPage.tsx";
import { SetupPage } from "../features/auth/SetupPage.tsx";
import { parseSignInSearch, SignInPage } from "../features/auth/SignInPage.tsx";
import { useViewer } from "../lib/viewer.tsx";
import { ToastProvider } from "../ui/index.ts";

function TestShell() {
  const { user } = useViewer();
  return (
    <div data-testid="shell">
      <p>Signed in as {user.name}</p>
      <Outlet />
    </div>
  );
}

/**
 * The real auth gate and auth screens with a stand-in shell, for testing
 * sign-in flows. `pages` adds app routes (path → component) behind the gate.
 */
export function renderApp(path: string, pages: Record<string, FunctionComponent> = {}, Shell: ComponentType = TestShell) {
  const rootRoute = createRootRoute({ component: () => <AppRoot shell={<Shell />} /> });
  const routes: AnyRoute[] = [
    createRoute({ getParentRoute: () => rootRoute, path: "/sign-in", component: SignInPage, validateSearch: parseSignInSearch }),
    createRoute({ getParentRoute: () => rootRoute, path: "/setup", component: SetupPage }),
    createRoute({ getParentRoute: () => rootRoute, path: "/auth", component: AuthCallbackPage }),
    createRoute({ getParentRoute: () => rootRoute, path: "/chats", component: () => <p>Chats page</p> }),
    ...Object.entries(pages).map(([p, component]) => createRoute({ getParentRoute: () => rootRoute, path: p, component })),
  ];
  const router = createRouter({ routeTree: rootRoute.addChildren(routes), history: createMemoryHistory({ initialEntries: [path] }) });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const result = render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <RouterProvider router={router as never} />
      </ToastProvider>
    </QueryClientProvider>,
  );
  return { ...result, router, client };
}
