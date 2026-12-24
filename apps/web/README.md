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

**Where the API is.** `VITE_API_URL` at build time (default: same origin). Each device can override it under
Settings → This device or on the sign-in screen (`src/lib/connection.ts`, kept in localStorage). On `http(s)` the
router uses browser history; anywhere else (Electron `app://`, Capacitor) it switches to hash history.

**Signing in.** Served from the server's own origin (or the Vite proxy) the client uses the server's HttpOnly session
cookie: every request goes out with `credentials: "include"` and no token is stored. Anywhere else (desktop, mobile,
another API address) the token from sign-in is kept in localStorage (`botyard.sessionToken`) and sent as
`Authorization: Bearer`, never in a URL. Changing the server address forgets it. A 401 from any authenticated
request (including the chat and event streams) ends the session and lands on `/sign-in?redirect=<where you were>`.
Screens: `/sign-in`, `/setup` (first admin, with the code from the server log), `/auth?code=` (single sign-on
return in the native apps). The old per-device "API token" field is gone: the server's `BOTYARD_API_TOKEN` is for
scripts. Behind the Vite proxy the server must trust the dev origin (`BOTYARD_TRUSTED_ORIGINS=http://localhost:5181`)
or it refuses sign-in. "Sign out everywhere" (Settings → Account) calls `POST /api/auth/logout-all`; the event stream's
`signed-out` event sends every open tab to sign-in without reconnecting.

**Single sign-on in the apps** (`src/lib/sso.ts`). Starting it makes a random verifier, keeps it in this tab's
sessionStorage (with the page to return to), and opens
`/api/auth/oidc/start?redirect=botyard://auth&challenge=<base64url SHA-256 of it>` in the system browser. The
`botyard://auth?code=…` link (desktop: `apps/desktop/src/urls.ts`; mobile: `appUrlOpen` in `AuthGate.tsx`) lands on
`/auth`, which trades the code only together with that verifier, used once. A code that arrives when this device
started no flow is ignored ("This sign-in link was not started from this device."), and when someone is already signed
in the page asks "You are signed in as <email>. Sign out and continue?" before trading it. A failed sign-on comes back
as `?authError=<code>` (or `botyard://auth?authError=…`) and is shown as a sentence on the sign-in screen.

**Server address** (`checkApiBaseUrl` in `src/lib/connection.ts`): only an absolute `http:`/`https:` URL with no user
name or password; `//host`, relative paths and other schemes are refused (and ignored if found in storage). The web
build also refuses origins its content security policy would block.

**Content from other people.** Images in messages, tool results and readmes load by themselves only when they are
carried in the content (`data:`/`blob:`) or come from the app's own origin (`src/lib/remoteMedia.ts`,
`<SafeImage>`); anything else is a link that names its host. The build adds a CSP meta tag (`csp.ts`; see
`docs/security/client-headers.md` for what it allows and the headers a deployment must add).

**Bot activity.** A chat leaves out how a bot got to its answer (commands, file reads, MCP and other tool calls,
reasoning) unless the device turns off Settings → This device → "Hide bot activity in chats" (`src/lib/botActivity.ts`,
localStorage). `isActivity` in `features/chat/tools.ts` decides what counts: never a call that needed approval, a
question with choices, a page, image or file the bot shows, or a link to something it made. While a hidden call runs
the answer says "Working…"; an answer that was only work says so. An answer that speaks, works and speaks again is
shown as separate messages, one per stretch of speaking (`stretchesOf` in `MessageView.tsx`): the first has the time,
model and menu, the rest only the bot's name. It is still one stored message, so pinning and Copy text cover all of it.

**Roles.** `useViewer()` (`src/lib/viewer.tsx`) gives `{ user, isAdmin, mayManage(createdBy) }`. Nav entries with `adminOnly: true`
(`src/app/nav.ts`) are hidden from members in the rail, tab bar and More; wrap admin pages in `<RequireAdmin>`,
which sends members to Chats. Members get reduced data from the server (no models, providers, tokens or routing);
show those only when present (`features/chat/modelInfo.ts`), never a placeholder.

**Ownership** (the server answers 403 `not_owner` or 404; the UI does not offer what it would refuse).
`mayManage(createdBy)` is the server's rule: the creator or an admin; nothing with no creator is a member's.
- Bots: a bot and your chat with it are one thing. The Chats list has one row per bot (the server keeps one direct
  chat per person and bot), "+" makes a new bot (name, colour, shape) and opens its chat, and the bot's name at the top
  of its chat opens its details. Group chats and chats between bots are listed below the bots; ownerless direct
  chats from before accounts are listed apart, never as yours. The old `/bots` addresses redirect. The list shows
  your bots and workspace bots (no creator); someone else's bot appears only once you have a chat with it. Bots of
  different creators talk only while both creators tick each other's bot (`connectedBots`, "Other people's bots" in
  the details), and either can untick it at any time. `mayMessage` in core is the rule, shared with the server.
  "Needs you" above the list (`features/chat/NeedsYou.tsx`) gathers what waits for the viewer: pending approvals,
  their own routines that are on and whose last run failed, and other people's bots asking to connect with theirs.
  An admin's holds their own and what has no owner, not everyone's. A failure can be dismissed on that device until
  the routine fails again.
- @mentions: in a group they pick who answers. In a direct chat the @ list offers the bots this bot may message;
  each one picked is sent as `mentions`, and before the bot answers the server passes the message to it and stores
  its reply as a Botyard note, shown as a card linking to the bots' own chat (`apps/server/src/modules/chat/handoff.ts`).
  A message with picks sent while the bot is answering waits for that answer. A typed @Name that was not picked is
  left to the bot to judge (it may be a quote). The editor is read-only (a disabled fieldset and a line saying who can change
  it) unless `mayManage(bot.createdBy)`; Delete likewise. Force stop on a computer needs the same.
- Computers: members get lease holders as `in-use` and see "In use". The Computers page and the chat side panel say a
  bot's computer is shared by everyone who uses the bot.
- Routines and webhooks: members get their own; admins get everyone's and see them split into "Yours" and "Other
  people's" with the creator named (`features/routines/ownership.tsx`). On someone else's item an admin gets metadata
  only: missing run results, request bodies and prompts are said so, and run conversation links are not offered. The
  unsigned ("None") webhook signature is offered to admins only, with a warning.
- Marketplace: changing an install (bots, secrets, version) or uninstalling needs `mayManage(install.installedBy)`.
  Items that run on the server host (`mcp.runsOn: "host"`, or a bundle with one) say "Admin install only" to members.
- Group chats: names come from `GET /api/conversations/:id/people`; the group's owner adds people by email
  (`addMemberEmails`, which adds to the list as the server has it rather than replacing it), and each address the
  server could not find is listed.

## Layout

```
src/
  main.tsx              providers: QueryClient, toasts, router; applies the theme
  styles.css            theme tokens (CSS variables) + Tailwind theme mapping
  app/
    router.tsx          every route (code-based). Add pages here.
    Shell.tsx           88px rail on desktop, bottom tab bar under 900px; mounts the live event stream, sizes
                        itself to the visual viewport and pads safe-area insets
    nav.ts              the section list for rail, tab bar and More, and which item is active for a path
    PlaceholderPage.tsx stand-in for sections not built yet
  lib/
    api.ts              typed client for every route in packages/core/src/api.ts, plus ApiError
    queryKeys.ts        every TanStack Query key
    events.ts           shared /api/events stream -> query invalidation; useWorkingBots()
    connection.ts       API base URL, credential mode (cookie or bearer) and the per-device session token
    session.ts          session end (401) events, safe post-sign-in redirects
    viewer.tsx          useViewer(), <ViewerProvider>, <RequireAdmin>
    theme.ts            light / dark / system, remembered
    native.ts           Capacitor / installed-app behaviour, feature-detected (no Capacitor import): Android
                        Back, keyboard-aware --app-height, restart the event stream on resume / back online
    format.ts, media.ts, storage.ts, cn.ts, queryClient.ts
  ui/                   primitives (import from "ui/index.ts")
  features/
    account/            /account: the signed-in person's page (picture, role and what it allows, name, password, sign out); PersonAvatar
    auth/               AuthGate (root: public screens bare, the rest behind sign-in), sign-in, setup, SSO return
    chat/               chat list, thread, composer, tool blocks, approvals, side panels; choices.tsx (a bot's question with answers to pick)
    bots/               a bot's short page (/chats/bots/:botId: rename, desktop, routines, webhooks, notifications), its
                        full settings (/chats/bots/:botId/advanced), the full new-bot form (/chats/new), NewBotDialog
    computers/ routines/ webhooks/ marketplace/ settings/ more/
  dev/                  DEV-ONLY fixtures (never in production builds)
  test/                 setup, renderWithProviders() (signed in as testAdmin; pass { viewer: testMember }), renderApp()
                        (real auth gate), mockApi()
```

## Adding a page

1. Write the component in `src/features/<section>/`. The placeholders (`ComputersPage.tsx`, …) are
   already routed; replace their bodies. Keep `<DeviceSettings />` on the Settings page: it is the only place to
   switch theme and set the server address/token.
2. New routes go in `src/app/router.tsx` (`createRoute({ getParentRoute: () => rootRoute, path: "/routines/$routineId", component })`,
   then add it to `children`). `<Link to="/routines/$routineId" params={{ routineId }}>` is type-checked against the tree.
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

**Importing from core.** Take runtime helpers and constants (`mayManage`, `isArchived`, prices, `TASK_KINDS`, …) from
`@botyard/core/rules`, which has no zod in it. A runtime import from `@botyard/core` builds every schema and puts zod
in the page that imports it; type imports (`import type`) from `@botyard/core` cost nothing.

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
`register_mcp_server` / `install_marketplace_item` are "integration" calls (`features/chat/integrations.tsx`): the
approval shows the server's full address and which header its key goes in, and the result links to the item's
Marketplace page, opening its install form when a key is still needed (keys are never given in chat).
`find_marketplace_items` / `list_integrations` are "lookup" blocks listing what was found with links. Items a bot
registered from a chat (`source: "workspace:chat"`) say so on their page and, for their creator or an admin, offer
Remove from Marketplace once uninstalled (`features/marketplace/ChatOrigin.tsx`).
A finished `computer_share_file` call is a `SharedFile`: a `<video>`/`<audio>` player and a download link that load
`/api/conversations/:id/files/:fileId` themselves, so a large file streams and seeks. That needs the session cookie:
where the session is a bearer token (the apps, another API address) it shows the name and says to open a browser.

## Sending while a bot answers

The composer is never locked by a bot that is answering (`features/chat/steer.ts`, PROTOCOL.md §15). While
`useConversationChat().answering` is true (this tab's stream, or `bot.working` events for turns on the server),
`send` posts the message with `detached: true` instead of going through `useChat`; the server answers `202` and the
bot reads the message at its next step. The composer says so above the box, and its "After this answer" switch
holds one message until the bot has finished its current answer (`whenBusy: "queue"`). Stop stays next to Send.
Messages no bot has read yet (`pending`: this tab's outbox plus `waiting` from the messages route) are listed under
the newest message with a line saying when they will be read. When the streaming answer takes one, `splitSteered`
shows the answer in stretches with the message between them, which is also how the server stores it. A `202` to a
request `useChat` made itself (another tab's turn was running) ends that request without an answer or an error.

## A lost stream, and Stop

The chat stream is a view of a turn that runs on the server (PROTOCOL.md §2, "The stream is a view of the turn").
`features/chat/streamWatch.ts` wraps the transport's fetch and records what became of each connection. A stream that
breaks after the server took the message, stays silent for 45 seconds (the server sends a keep-alive comment every
15), or still looks open while `GET /api/conversations/:id/turn` says no turn is running, is dropped without an error:
the partial answer stays, the bot shows as working (`working` from `bot.working` events, re-read from `.../turn`
after any gap, and `assumed` until the server can be asked), and the stored answer replaces the partial one when
`message.created` arrives or the app comes back to the foreground (`onAppWake`). An error still shows when the server
answered with one, or when a message never reached it. Stop is `useConversationChat().stop`: it calls
`POST /api/conversations/:id/stop` and is offered whenever a bot is answering in the conversation, whichever device
started the turn. Closing the connection (`chat.stop()`) stops nothing on the server.

## Usage (admins)

`/usage` (`features/usage/`, rail and More, `adminOnly`) shows what the workspace's model calls added up to: spend,
tokens and requests over a range (24 hours by hour, 7/30/90 days by day, 12 months by month; all UTC), split by person,
bot, model, task or provider, with the same figures in a sortable table. A row opens a drawer with its breakdowns, its
month so far, and the single calls that are still stored (each opens the routing decision). Range, split, filters and
the open row are the address's search (`/usage?range=7d&by=bot&botId=…&open=…`).
- One request drives the charts and the table: `api.usage.report({ from, to, bucket, by: [dimension], …filters })`;
  `logic.ts` folds the rows (`fold`), picks the periods (`spanOf`) and words every cost (`spend`): "≈" for an amount
  estimated from a price per token, "No price" for a model whose cost is unknown. Never print `costUsd` without it.
- Prices: a profile's own, else the provider's published one (`listPrice(kind, model)` from `@botyard/core`). The
  profile editor shows the published price as the placeholder of its three price fields and sends `price: null` when
  an existing profile's fields are emptied; the profiles list says "Published", "Your price" or "Unknown". Once an
  input or output price is typed, the cached field's placeholder is "Same as input", because that is what an own
  price without a cached rate charges. The usage drawer prices a call that has no cost with `callPrice`, the rule the
  server counts with: a profile's price only while the profile still names the call's model.
- Charts are plain flex columns (`UsageChart.tsx`), no charting library. Series colours are the seven `--series-n`
  variables in `usage.css`, a fixed order checked for colour-blind separation on both surfaces; an eighth series folds
  into "Other". `assignSlots` keeps a series' colour while it stays on screen.
- `qk.usage.*`; the `routing.decision` live event refreshes it.

## Dev fixtures

`pnpm dev`, then open `/dev/fixtures?to=/chats/c_atlas&theme=dark` (also `to=/chats/g_launch`, `working=<botId>` for a bot that is answering, `waiting=1` for a message it has not read yet,
`working=b_juno` to fake a typing row, `as=member` for member-shaped data, `auth=signed-out` / `auth=setup` for the
sign-in and first-run screens, `sso=1` to offer single sign-on). The fixtures carry the ownership shapes: Atlas was
created by the admin and Juno by the member, routines belong to three people, computers reach members with `in-use`
holders, and the Launch room has a message from Sam with a remote image. The tab then runs against a fake API (`src/dev/fixtures.ts`) until closed.
`to=/usage%3Fby%3Dbot%26range%3D7d%26open%3Db_atlas` opens the Usage page on a made-up year of calls
`to=/chats/c_pike` shows files a bot shared (the fake API passes that route to the dev server's proxy).
(`src/dev/usageFixtures.ts`: one model with reported costs, two estimated from published prices, one with no price);
`to=/models/profiles` lists profiles at a published price, at the admin's own and with none.
The fixtures route and data are imported only under `import.meta.env.DEV`, so they are not in `dist/`.
