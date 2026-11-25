# @botyard/web

The Botyard client: a static single-page app (Vite + React 19 + TanStack Router/Query + Tailwind v4 + AI SDK UI).
The desktop (Electron) and mobile (Capacitor) apps wrap the same build.

```sh
pnpm --filter @botyard/web dev          # http://localhost:5181, proxies /api and /hooks to :8787
BOTYARD_API_TARGET=http://localhost:8791 pnpm --filter @botyard/web dev   # proxy to another server
pnpm --filter @botyard/web test         # vitest + testing-library (happy-dom)
pnpm --filter @botyard/web typecheck
pnpm --filter @botyard/web build        # static dist/, absolute asset paths (web hosting)
pnpm --filter @botyard/web build:native # relative asset paths for file:// / capacitor:// shells
```

**Where the API is.** `VITE_API_URL` at build time (default: same origin). Each device can override it, and store an
API token, under Settings → This device (`src/lib/connection.ts`, kept in localStorage). On `http(s)` the router
uses browser history; anywhere else (Electron `file://`, Capacitor) it switches to hash history.

## Layout

```
src/
  main.tsx              providers: QueryClient, toasts, router; applies the theme
  styles.css            theme tokens (CSS variables) + Tailwind theme mapping
  app/
    router.tsx          every route (code-based). Add pages here.
    Shell.tsx           64px rail on desktop, bottom tab bar under 900px; mounts the live event stream, sizes
                        itself to the visual viewport and pads safe-area insets
    nav.ts              the section list for rail, tab bar and More, and which item is active for a path
    PlaceholderPage.tsx stand-in for sections not built yet
  lib/
    api.ts              typed client for every route in packages/core/src/api.ts, plus ApiError
    queryKeys.ts        every TanStack Query key
    events.ts           shared /api/events stream -> query invalidation; useWorkingBots()
    connection.ts       API base URL + token (per device)
    theme.ts            light / dark / system, remembered
    native.ts           Capacitor / installed-app behaviour, feature-detected (no Capacitor import): Android
                        Back, keyboard-aware --app-height, restart the event stream on resume / back online
    format.ts, media.ts, storage.ts, cn.ts, queryClient.ts
  ui/                   primitives (import from "ui/index.ts")
  features/
    chat/               chat list, thread, composer, tool blocks, approvals, side panels
    bots/ computers/ routines/ webhooks/ marketplace/ settings/ more/
  dev/                  DEV-ONLY fixtures (never in production builds)
  test/                 test setup + renderWithProviders()
```

## Adding a page

1. Write the component in `src/features/<section>/`. The placeholders (`BotsPage.tsx`, `ComputersPage.tsx`, …) are
   already routed; replace their bodies. Keep `<DeviceSettings />` on the Settings page: it is the only place to
   switch theme and set the server address/token.
2. New routes go in `src/app/router.tsx` (`createRoute({ getParentRoute: () => rootRoute, path: "/bots/$botId", component })`,
   then add it to `children`). `<Link to="/bots/$botId" params={{ botId }}>` is type-checked against the tree.
3. A page is `<main className="flex min-w-0 flex-1 flex-col bg-ground">` with a `<PageHeader>` first. For a list +
   detail page copy `features/chat/ChatsLayout.tsx`: a 280px column topped by `<ColumnHeader>`, with `shell:`
   classes and an `<Outlet />`. A new top-level section also needs its entry in `app/nav.ts`.
   `<Dialog onSubmit>` makes the body a form so Enter submits; give the primary button `type="submit"`.
4. Data: `useQuery({ queryKey: qk.bots.list, queryFn: api.bots.list })` and render through `<QueryState>`, which
   gives the loading skeleton, the error state with retry, and an optional empty state. After a mutation, invalidate
   the matching `qk.*` key; live events already invalidate most keys for you (see below).
5. Errors are `ApiError` (`status`, `code`, `message`). `errorMessage(err)` gives a sentence for any thrown value;
   show it with `useToast().error(...)` or `<ErrorState>`. Every endpoint may 404 while the server is being built:
   that becomes "This isn't available on the server yet." and must never crash a page.

## Primitives (`src/ui`)

`Button` (primary / secondary / ghost / danger, `loading`, `icon`), `IconButton` (needs `label`), `Input`,
`Textarea`, `Select`, `Field` (label + hint/error wiring), `Switch`, `Checkbox`, `Pill`, `StatusPill` (computer
states), `StatusDot`, `Card`, `SectionLabel`, `Table`, `Mono`, `CodeBlock`, `DefinitionList`, `Skeleton`,
`ListSkeleton`, `EmptyState`, `ErrorState`, `QueryState`, `PageHeader` (exactly 56px on desktop; large phone title
on root pages), `ColumnHeader` (list columns), `sideNavItem()` (section-nav rows), `Tabs`, `Dialog` and `Drawer` (native
`<dialog>`), `Menu`, `Tooltip`, `ToastProvider`/`useToast`, `BotAvatar` (color + glyph tile), `GroupAvatar`,
`UserAvatar`, and `Icon.*` (inline stroke SVGs).

Styling rules: colors only through the tokens — `bg-ground|surface|sunken`, `text-ink|subtle`, `border-line`,
`text-accent`, `text-busy` (orange: busy/working only), `text-ready`, `text-danger`, `text-idle`. Note `text-subtle`
is the muted text color; `muted`/`foreground`/`border` exist only as aliases for Streamdown. Fonts: `font-display`
(Space Grotesk: page titles, bot names in headers), `font-mono` (ids, model slugs, timers, logs). Radius
`rounded-panel` (10px) / `rounded-control` (8px). Breakpoints `shell:` (≥900px, rail layout) and `wide:` (≥1240px,
right panel inline). `touch-target` makes a control 44px on touch screens. Fonts are self-hosted (@fontsource).

## Query keys and live events

All keys are in `src/lib/queryKeys.ts` (`qk.bots.list`, `qk.bots.detail(id)`, `qk.bots.capabilities(id)`,
`qk.conversations.list|detail(id)|messages(id)`, `qk.computers.list|detail(id)|events|policy`,
`qk.routines.list|detail(id)|runs(id)`, `qk.webhooks.list|detail(id)|deliveries(id)`,
`qk.marketplace.items(filters)|item(id)|installs`, `qk.providers.all|models(id)`, `qk.settings`, `qk.health`).

`useWorkspaceEvents()` (mounted once in the Shell) reads `GET /api/events` with fetch so it can send the bearer
token, reconnects with backoff, refetches everything after a reconnect, and maps each `WorkspaceEvent` to keys in
`applyEventToCache()`. To react to an event yourself: `subscribeEvents(e => …)`.

## Chat

Follows `apps/server/src/modules/chat/PROTOCOL.md`. `useConversationChat(id)` merges stored history
(`?latest=1`, paged older with "Load earlier messages") with the live `useChat` stream; the transport posts only the
newest message plus `mentions` / `useComputer`. After a stream ends the history is refetched and the live copies are
dropped (the server stores user messages under its own ids, so those are matched by text and time). Approvals post to
`/api/conversations/:id/approvals`; the continuation, group follow-ups and "X is working…" rows arrive as live events.
Tool parts are classified in `features/chat/tools.ts` (`computer_exec`, `computer_read_file`/`write_file`,
`message_bot`, `load_skill`/`read_skill_file`, `mcp_<server>__<tool>`, anything else generic).

## Dev fixtures

`pnpm dev`, then open `/dev/fixtures?to=/chats/c_atlas&theme=dark` (also `to=/chats/g_launch`,
`working=b_juno` to fake a typing row). The tab then runs against a fake API (`src/dev/fixtures.ts`) until closed.
The fixtures route and data are imported only under `import.meta.env.DEV`, so they are not in `dist/`.
