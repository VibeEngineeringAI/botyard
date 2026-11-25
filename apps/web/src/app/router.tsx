/**
 * All routes, code-based. To add a page: create the component under
 * src/features/<section>/, add a `createRoute` below, and add it to
 * `routeTree`. Links are type-checked against this tree.
 */
import { createRootRoute, createRoute, createRouter, createHashHistory, createBrowserHistory, redirect } from "@tanstack/react-router";
import { Shell } from "./Shell.tsx";
import { ChatsLayout, ChatsIndex } from "../features/chat/ChatsLayout.tsx";
import { ThreadPage } from "../features/chat/ThreadPage.tsx";
import { BotsPage, BotsIndex } from "../features/bots/BotsPage.tsx";
import { BotPage, NewBotPage } from "../features/bots/BotEditor.tsx";
import { ComputersPage } from "../features/computers/ComputersPage.tsx";
import { RoutinesPage, RoutinesIndex } from "../features/routines/RoutinesPage.tsx";
import { NewRoutinePage, RoutineDetailPage } from "../features/routines/RoutineEditor.tsx";
import { WebhooksPage, WebhooksIndex } from "../features/webhooks/WebhooksPage.tsx";
import { NewWebhookPage, WebhookDetailPage } from "../features/webhooks/WebhookEditor.tsx";
import { MarketplacePage } from "../features/marketplace/MarketplacePage.tsx";
import { MarketplaceBrowseRoute, MarketplaceItemRoute, parseBrowseSearch, parseItemSearch } from "../features/marketplace/routes.tsx";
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
const botsIndexRoute = createRoute({ getParentRoute: () => botsRoute, path: "/", component: BotsIndex });
const botNewRoute = createRoute({ getParentRoute: () => botsRoute, path: "new", component: NewBotPage });
const botRoute = createRoute({ getParentRoute: () => botsRoute, path: "$botId", component: BotPage });
const computersRoute = createRoute({ getParentRoute: () => rootRoute, path: "/computers", component: ComputersPage });
const routinesRoute = createRoute({ getParentRoute: () => rootRoute, path: "/routines", component: RoutinesPage });
const routinesIndexRoute = createRoute({ getParentRoute: () => routinesRoute, path: "/", component: RoutinesIndex });
const routineNewRoute = createRoute({ getParentRoute: () => routinesRoute, path: "new", component: NewRoutinePage });
const routineRoute = createRoute({ getParentRoute: () => routinesRoute, path: "$routineId", component: RoutineDetailPage });
const webhooksRoute = createRoute({ getParentRoute: () => rootRoute, path: "/webhooks", component: WebhooksPage });
const webhooksIndexRoute = createRoute({ getParentRoute: () => webhooksRoute, path: "/", component: WebhooksIndex });
const webhookNewRoute = createRoute({ getParentRoute: () => webhooksRoute, path: "new", component: NewWebhookPage });
const webhookRoute = createRoute({ getParentRoute: () => webhooksRoute, path: "$endpointId", component: WebhookDetailPage });
const marketplaceRoute = createRoute({ getParentRoute: () => rootRoute, path: "/marketplace", component: MarketplacePage });
const marketplaceIndexRoute = createRoute({ getParentRoute: () => marketplaceRoute, path: "/", component: MarketplaceBrowseRoute, validateSearch: parseBrowseSearch });
const marketplaceItemRoute = createRoute({ getParentRoute: () => marketplaceRoute, path: "$itemId", component: MarketplaceItemRoute, validateSearch: parseItemSearch });
const settingsRoute = createRoute({ getParentRoute: () => rootRoute, path: "/settings", component: SettingsPage });
const moreRoute = createRoute({ getParentRoute: () => rootRoute, path: "/more", component: MorePage });

const children = [
  indexRoute,
  chatsRoute.addChildren([chatsIndexRoute, threadRoute]),
  botsRoute.addChildren([botsIndexRoute, botNewRoute, botRoute]),
  computersRoute,
  routinesRoute.addChildren([routinesIndexRoute, routineNewRoute, routineRoute]),
  webhooksRoute.addChildren([webhooksIndexRoute, webhookNewRoute, webhookRoute]),
  marketplaceRoute.addChildren([marketplaceIndexRoute, marketplaceItemRoute]),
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
