/**
 * All routes, code-based. To add a page: create the component under
 * src/features/<section>/, add a `createRoute` below, and add it to
 * `routeTree`. Links are type-checked against this tree.
 */
import type { ComponentType, ReactNode } from "react";
import { createRootRoute, createRoute, createRouter, createHashHistory, createBrowserHistory, redirect } from "@tanstack/react-router";
import { Shell } from "./Shell.tsx";
import { AdminLayout } from "../features/admin/AdminLayout.tsx";
import { KnowledgeLayout } from "../features/knowledge/KnowledgeLayout.tsx";
import { parseBrowseSearch, parseItemSearch } from "../features/marketplace/logic.ts";
import { parseMemorySearch } from "../features/memory/logic.ts";
import { parseUsageSearch } from "../features/usage/logic.ts";
import { AppRoot } from "../features/auth/AuthGate.tsx";
import { SignInPage, parseSignInSearch } from "../features/auth/SignInPage.tsx";
import { ListSkeleton } from "../ui/index.ts";
import { NotFound } from "./NotFound.tsx";
import { followDesktopLinks } from "./desktopLinks.ts";
import { lazyPage, type LazyPage } from "./routeLoading.ts";
import { RouteError } from "./RouteError.tsx";

function withLayout<P extends object>(
  Layout: ComponentType<{ children: ReactNode }>,
  Page: LazyPage<P>,
): LazyPage<P> {
  const Wrapped = ((props: P) => (
    <Layout>
      <Page {...props} />
    </Layout>
  )) as LazyPage<P>;
  Wrapped.preload = Page.preload;
  return Wrapped;
}

function AdminSettingsLayout({ children }: { children: ReactNode }) {
  return <AdminLayout fallbackTo="/account">{children}</AdminLayout>;
}

const ROUTINE_TRIGGERS = new Set(["schedule", "webhook", "manual"]);

const parseNewRoutineSearch = (
  search: Record<string, unknown>,
): { botId?: string; trigger?: "schedule" | "webhook" | "manual" } => ({
  ...(typeof search.botId === "string" && search.botId.trim() ? { botId: search.botId } : {}),
  ...(typeof search.trigger === "string" && ROUTINE_TRIGGERS.has(search.trigger)
    ? { trigger: search.trigger as "schedule" | "webhook" | "manual" }
    : {}),
});

const parseNewWebhookSearch = (search: Record<string, unknown>): { botId?: string } =>
  typeof search.botId === "string" && search.botId.trim() ? { botId: search.botId } : {};

// Pages load their code on first visit; see routeLoading.ts for what happens when that fails.

const ChatsLayout = lazyPage(() => import("../features/chat/ChatsLayout.tsx"), "ChatsLayout");
const ChatsIndex = lazyPage(() => import("../features/chat/ChatsLayout.tsx"), "ChatsIndex");
const ThreadPage = lazyPage(() => import("../features/chat/ThreadPage.tsx"), "ThreadPage");
const BotDetailsPage = lazyPage(() => import("../features/bots/BotDetails.tsx"), "BotDetailsPage");
const BotPage = lazyPage(() => import("../features/bots/BotEditor.tsx"), "BotPage");
const NewBotPage = lazyPage(() => import("../features/bots/BotEditor.tsx"), "NewBotPage");
const ArchivedIndex = lazyPage(() => import("../features/bots/ArchivedBots.tsx"), "ArchivedIndex");
const ComputersPage = lazyPage(() => import("../features/computers/ComputersPage.tsx"), "ComputersPage");
const ApprovalsPage = lazyPage(() => import("../features/approvals/ApprovalsPage.tsx"), "ApprovalsPage");
const LibraryPage = withLayout(KnowledgeLayout, lazyPage(() => import("../features/library/LibraryPage.tsx"), "LibraryPage"));
const MemoryPage = withLayout(KnowledgeLayout, lazyPage(() => import("../features/memory/MemoryPage.tsx"), "MemoryPage"));
const RoutinesPage = lazyPage(() => import("../features/routines/RoutinesPage.tsx"), "RoutinesPage");
const RoutinesIndex = lazyPage(() => import("../features/routines/RoutinesPage.tsx"), "RoutinesIndex");
const NewRoutinePage = lazyPage(() => import("../features/routines/RoutineEditor.tsx"), "NewRoutinePage");
const RoutineDetailPage = lazyPage(() => import("../features/routines/RoutineEditor.tsx"), "RoutineDetailPage");
const WebhooksPage = lazyPage(() => import("../features/webhooks/WebhooksPage.tsx"), "WebhooksPage");
const WebhooksIndex = lazyPage(() => import("../features/webhooks/WebhooksPage.tsx"), "WebhooksIndex");
const NewWebhookPage = lazyPage(() => import("../features/webhooks/WebhookEditor.tsx"), "NewWebhookPage");
const WebhookDetailPage = lazyPage(() => import("../features/webhooks/WebhookEditor.tsx"), "WebhookDetailPage");
const MarketplacePage = lazyPage(() => import("../features/marketplace/MarketplacePage.tsx"), "MarketplacePage");
const MarketplaceBrowseRoute = lazyPage(() => import("../features/marketplace/BrowseRoute.tsx"), "MarketplaceBrowseRoute");
const MarketplaceItemRoute = lazyPage(() => import("../features/marketplace/ItemRoute.tsx"), "MarketplaceItemRoute");
const SettingsPage = withLayout(AdminSettingsLayout, lazyPage(() => import("../features/settings/SettingsPage.tsx"), "SettingsPage"));
const AccountPage = lazyPage(() => import("../features/account/AccountPage.tsx"), "AccountPage");
const MorePage = lazyPage(() => import("../features/more/MorePage.tsx"), "MorePage");
const ProvidersPage = lazyPage(() => import("../features/settings/ProvidersSection.tsx"), "ProvidersSection");
const ModelsRoute = withLayout(AdminLayout, lazyPage(() => import("../features/models/routes.tsx"), "ModelsRoute"));
const PoliciesIndex = lazyPage(() => import("../features/models/routes.tsx"), "PoliciesIndex");
const PolicyRoute = lazyPage(() => import("../features/models/routes.tsx"), "PolicyRoute");
const ProfilesPage = lazyPage(() => import("../features/models/routes.tsx"), "ProfilesPage");
const RoutingRoute = withLayout(AdminLayout, lazyPage(() => import("../features/models/routes.tsx"), "RoutingRoute"));
const UsageRoute = withLayout(AdminLayout, lazyPage(() => import("../features/usage/routes.tsx"), "UsageRoute"));
const AuthCallbackPage = lazyPage(() => import("../features/auth/AuthCallbackPage.tsx"), "AuthCallbackPage");
const SetupPage = lazyPage(() => import("../features/auth/SetupPage.tsx"), "SetupPage");

/**
 * Every route hangs off the root. The root renders /sign-in, /setup and /auth
 * bare and everything else inside the Shell once someone is signed in (see
 * features/auth/AuthGate.tsx). Admin-only pages wrap their component in
 * `<RequireAdmin>` (lib/viewer.tsx) and flag their nav entry `adminOnly`.
 */
const rootRoute = createRootRoute({ component: () => <AppRoot shell={<Shell />} />, notFoundComponent: NotFound });

const signInRoute = createRoute({ getParentRoute: () => rootRoute, path: "/sign-in", component: SignInPage, validateSearch: parseSignInSearch });
const setupRoute = createRoute({ getParentRoute: () => rootRoute, path: "/setup", component: SetupPage });
const authCallbackRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/auth",
  component: AuthCallbackPage,
  validateSearch: (search: Record<string, unknown>): { code?: string; authError?: string } => ({
    ...(typeof search.code === "string" ? { code: search.code } : {}),
    ...(typeof search.authError === "string" ? { authError: search.authError } : {}),
  }),
});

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
// A bot and your chat with it are one thing, so a bot's details and the full new-bot form live under /chats too.
const chatNewRoute = createRoute({ getParentRoute: () => chatsRoute, path: "new", component: NewBotPage });
// The short page about a bot (rename, desktop, routines, webhooks, notifications); everything else is one step further.
export const botDetailsRoute = createRoute({ getParentRoute: () => chatsRoute, path: "bots/$botId", component: BotDetailsPage });
export const botAdvancedRoute = createRoute({ getParentRoute: () => chatsRoute, path: "bots/$botId/advanced", component: BotPage });
// Archived bots: the list replaces the chat list's column; an archived bot has only the full page, at …/advanced.
const chatsArchivedRoute = createRoute({ getParentRoute: () => chatsRoute, path: "archived", component: ArchivedIndex });

// The old Bots section's addresses, for links and bookmarks made before it joined Chats.
const botsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/bots",
  beforeLoad: () => {
    throw redirect({ to: "/chats" });
  },
});
const oldBotNewRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/bots/new",
  beforeLoad: () => {
    throw redirect({ to: "/chats/new" });
  },
});
const oldArchivedRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/bots/archived",
  beforeLoad: () => {
    throw redirect({ to: "/chats/archived" });
  },
});
const oldArchivedBotRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/bots/archived/$botId",
  beforeLoad: ({ params }) => {
    throw redirect({ to: "/chats/bots/$botId/advanced", params: { botId: params.botId } });
  },
});
const oldBotRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/bots/$botId",
  beforeLoad: ({ params }) => {
    throw redirect({ to: "/chats/bots/$botId", params: { botId: params.botId } });
  },
});
const computersRoute = createRoute({ getParentRoute: () => rootRoute, path: "/computers", component: ComputersPage });
const approvalsRoute = createRoute({ getParentRoute: () => rootRoute, path: "/approvals", component: ApprovalsPage });
const libraryRoute = createRoute({ getParentRoute: () => rootRoute, path: "/library", component: LibraryPage });
const memoryRoute = createRoute({ getParentRoute: () => rootRoute, path: "/memory", component: MemoryPage, validateSearch: parseMemorySearch });
const routinesRoute = createRoute({ getParentRoute: () => rootRoute, path: "/routines", component: RoutinesPage });
const routinesIndexRoute = createRoute({ getParentRoute: () => routinesRoute, path: "/", component: RoutinesIndex });
const routineNewRoute = createRoute({
  getParentRoute: () => routinesRoute,
  path: "new",
  component: NewRoutinePage,
  validateSearch: parseNewRoutineSearch,
});
const routineRoute = createRoute({ getParentRoute: () => routinesRoute, path: "$routineId", component: RoutineDetailPage });
const webhooksRoute = createRoute({ getParentRoute: () => rootRoute, path: "/webhooks", component: WebhooksPage });
const webhooksIndexRoute = createRoute({ getParentRoute: () => webhooksRoute, path: "/", component: WebhooksIndex });
const webhookNewRoute = createRoute({
  getParentRoute: () => webhooksRoute,
  path: "new",
  component: NewWebhookPage,
  validateSearch: parseNewWebhookSearch,
});
const webhookRoute = createRoute({ getParentRoute: () => webhooksRoute, path: "$endpointId", component: WebhookDetailPage });
const marketplaceRoute = createRoute({ getParentRoute: () => rootRoute, path: "/marketplace", component: MarketplacePage });
const marketplaceIndexRoute = createRoute({ getParentRoute: () => marketplaceRoute, path: "/", component: MarketplaceBrowseRoute, validateSearch: parseBrowseSearch });
const marketplaceItemRoute = createRoute({ getParentRoute: () => marketplaceRoute, path: "$itemId", component: MarketplaceItemRoute, validateSearch: parseItemSearch });
const settingsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings",
  component: SettingsPage,
  beforeLoad: ({ location }) => {
    if (location.hash === "providers") throw redirect({ to: "/models/providers", replace: true });
  },
});
const accountRoute = createRoute({ getParentRoute: () => rootRoute, path: "/account", component: AccountPage });
const moreRoute = createRoute({ getParentRoute: () => rootRoute, path: "/more", component: MorePage });
const modelsRoute = createRoute({ getParentRoute: () => rootRoute, path: "/models", component: ModelsRoute });
const modelsIndexRoute = createRoute({ getParentRoute: () => modelsRoute, path: "/", component: ProfilesPage });
const providersRoute = createRoute({
  getParentRoute: () => modelsRoute,
  path: "providers",
  component: ProvidersPage,
  validateSearch: (search: Record<string, unknown>): { state?: string; code?: string } => ({
    ...(search.state !== undefined && String(search.state) ? { state: String(search.state) } : {}),
    ...(search.code !== undefined && String(search.code) ? { code: String(search.code) } : {}),
  }),
});
const profilesRoute = createRoute({ getParentRoute: () => modelsRoute, path: "profiles", component: ProfilesPage });
const policiesRoute = createRoute({ getParentRoute: () => modelsRoute, path: "policies", component: PoliciesIndex });
const policyRoute = createRoute({ getParentRoute: () => modelsRoute, path: "policies/$policyId", component: PolicyRoute });
const routingRoute = createRoute({ getParentRoute: () => rootRoute, path: "/routing", component: RoutingRoute });
const usageRoute = createRoute({ getParentRoute: () => rootRoute, path: "/usage", component: UsageRoute, validateSearch: parseUsageSearch });

const children = [
  indexRoute,
  signInRoute,
  setupRoute,
  authCallbackRoute,
  chatsRoute.addChildren([chatsIndexRoute, chatNewRoute, chatsArchivedRoute, botDetailsRoute, botAdvancedRoute, threadRoute]),
  botsRoute,
  oldBotNewRoute,
  oldArchivedRoute,
  oldArchivedBotRoute,
  oldBotRoute,
  computersRoute,
  approvalsRoute,
  libraryRoute,
  memoryRoute,
  routinesRoute.addChildren([routinesIndexRoute, routineNewRoute, routineRoute]),
  webhooksRoute.addChildren([webhooksIndexRoute, webhookNewRoute, webhookRoute]),
  marketplaceRoute.addChildren([marketplaceIndexRoute, marketplaceItemRoute]),
  settingsRoute,
  accountRoute,
  moreRoute,
  modelsRoute.addChildren([modelsIndexRoute, providersRoute, profilesRoute, policiesRoute, policyRoute]),
  routingRoute,
  usageRoute,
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
  defaultPendingMs: 1000,
  defaultPendingComponent: () => <ListSkeleton rows={3} label="Loading page" />,
  defaultErrorComponent: RouteError,
});

followDesktopLinks((href) => router.navigate({ href }));

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
