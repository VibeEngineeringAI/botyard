/**
 * All routes, code-based. To add a page: create the component under
 * src/features/<section>/, add a `createRoute` below, and add it to
 * `routeTree`. Links are type-checked against this tree.
 */
import { createRootRoute, createRoute, createRouter, createHashHistory, createBrowserHistory, redirect } from "@tanstack/react-router";
import { Shell } from "./Shell.tsx";
import { ChatsLayout, ChatsIndex } from "../features/chat/ChatsLayout.tsx";
import { ThreadPage } from "../features/chat/ThreadPage.tsx";
import { BotsPage } from "../features/bots/BotsPage.tsx";
import { ComputersPage } from "../features/computers/ComputersPage.tsx";
import { RoutinesPage } from "../features/routines/RoutinesPage.tsx";
import { WebhooksPage } from "../features/webhooks/WebhooksPage.tsx";
import { MarketplacePage } from "../features/marketplace/MarketplacePage.tsx";
import { SettingsPage } from "../features/settings/SettingsPage.tsx";
import { MorePage } from "../features/more/MorePage.tsx";
import { NotFound } from "./NotFound.tsx";

const rootRoute = createRootRoute({ component: Shell, notFoundComponent: NotFound });

const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  beforeLoad: () => {
    throw redirect({ to: "/chats" });
  },
});

export const chatsRoute = createRoute({ getParentRoute: () => rootRoute, path: "/chats", component: ChatsLayout });
const chatsIndexRoute = createRoute({ getParentRoute: () => chatsRoute, path: "/", component: ChatsIndex });
export const threadRoute = createRoute({ getParentRoute: () => chatsRoute, path: "$conversationId", component: ThreadPage });

const botsRoute = createRoute({ getParentRoute: () => rootRoute, path: "/bots", component: BotsPage });
const computersRoute = createRoute({ getParentRoute: () => rootRoute, path: "/computers", component: ComputersPage });
const routinesRoute = createRoute({ getParentRoute: () => rootRoute, path: "/routines", component: RoutinesPage });
const webhooksRoute = createRoute({ getParentRoute: () => rootRoute, path: "/webhooks", component: WebhooksPage });
const marketplaceRoute = createRoute({ getParentRoute: () => rootRoute, path: "/marketplace", component: MarketplacePage });
const settingsRoute = createRoute({ getParentRoute: () => rootRoute, path: "/settings", component: SettingsPage });
const moreRoute = createRoute({ getParentRoute: () => rootRoute, path: "/more", component: MorePage });

const children = [
  indexRoute,
  chatsRoute.addChildren([chatsIndexRoute, threadRoute]),
  botsRoute,
  computersRoute,
  routinesRoute,
  webhooksRoute,
  marketplaceRoute,
  settingsRoute,
  moreRoute,
];

const routeTree = rootRoute.addChildren(children);

// Dev-only screen fixtures (see src/dev/). `import.meta.env.DEV` is false in
// production builds, so this branch and its import are dropped from dist/.
// The dev route is left out of the typed tree on purpose: nothing links to it.
if (import.meta.env.DEV) {
  const { fixturesRoute } = await import("../dev/fixturesRoute.tsx");
  rootRoute.addChildren([...children, fixturesRoute(rootRoute)] as unknown as typeof children);
}

/**
 * Browser history on http(s); hash history when loaded from file:// or a
 * native shell scheme, where the server can't rewrite deep links.
 */
const useHash = typeof location !== "undefined" && !/^https?:$/.test(location.protocol);

export const router = createRouter({
  routeTree,
  history: useHash ? createHashHistory() : createBrowserHistory(),
  defaultPreload: "intent",
});

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
