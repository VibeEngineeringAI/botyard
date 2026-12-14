import { Link, Outlet, useNavigate, useParams, useRouterState } from "@tanstack/react-router";
import { useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { createContext, memo, useCallback, useContext, useMemo, useState } from "react";
import type { Bot, Computer, Conversation, ConversationListItem } from "@botyard/core";
import { mayManage as mayManageRule } from "@botyard/core/rules";
import { api, errorMessage } from "../../lib/api.ts";
import { cn } from "../../lib/cn.ts";
import { LocalTime } from "../../lib/LocalTime.tsx";
import { qk } from "../../lib/queryKeys.ts";
import { useViewer } from "../../lib/viewer.tsx";
import { useWorkingBots } from "../../lib/events.ts";
import { BREAKPOINTS, useMediaQuery } from "../../lib/media.ts";
import { lazyPage } from "../../app/routeLoading.ts";
import {
  BotAvatar,
  ColumnHeader,
  EmptyState,
  GroupAvatar,
  Icon,
  IconButton,
  Input,
  ListSkeleton,
  Menu,
  Pill,
  Spinner,
  SwipeList,
  SwipeRow,
  computerStateView,
  toneText,
  useToast,
} from "../../ui/index.ts";
import { usePendingApprovals } from "../approvals/hooks.ts";
import { inboxOptions, useBots, useComputersByBot, useConversations } from "./hooks.ts";
import { InboxUnreadContext } from "./useMarkRead.ts";
import { LazyPart } from "./LazyPart.tsx";
import { DeleteBotDialog, useBotArchive, useBotLifecycles } from "../bots/archive.tsx";

// Shown only on first run, on demand or at /chats/archived: their code loads when first needed.
const FirstChat = lazyPage(() => import("./FirstChat.tsx"), "FirstChat");
const NewGroupDialog = lazyPage(() => import("./NewGroupDialog.tsx"), "NewGroupDialog");
const NewBotDialog = lazyPage(() => import("../bots/NewBotDialog.tsx"), "NewBotDialog");
const ArchivedColumn = lazyPage(() => import("../bots/ArchivedBots.tsx"), "ArchivedColumn");
const preloadNewBot = () => void NewBotDialog.preload();
const preloadNewGroup = () => void NewGroupDialog.preload();
const preloadArchived = () => void ArchivedColumn.preload();

/** Opens the new-chat dialog from anywhere under /chats. */
const NewChatContext = createContext<() => void>(() => {});
export const useNewChat = () => useContext(NewChatContext);

/**
 * /chats: the 280px chat list column + the selected thread, a bot's page
 * (/chats/bots/:botId, its settings at …/advanced) or the new-chat form (/chats/new). On phones the list
 * and the detail are separate screens.
 *
 * A bot and your chat with it are one thing: the list has a row per bot, and a
 * new chat is a new bot. Group chats and chats between bots are listed below.
 */
export function ChatsLayout() {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const inDetail = /^\/chats\/[^/]+/.test(pathname) && pathname !== "/chats/archived";
  // On a phone the detail replaces the list: its chats between bots and shared chats wait until it shows.
  // Your own chats are still fetched (the shell's unread badge needs them anyway).
  const wide = useMediaQuery(BREAKPOINTS.shell);
  const listHidden = inDetail && !wide;
  const bots = useBots();
  const personal = useConversations();
  const between = useInboxSection("bot-dm", !listHidden);
  const shared = useInboxSection("shared", !listHidden);
  const lists = { personal, between, shared };
  const selected = useParams({ from: "/chats/$conversationId", shouldThrow: false, select: params => params.conversationId });
  const sections = Object.values(lists);
  const unread = selected === undefined ? undefined :
    personal.data?.items.find(row => row.id === selected)?.unread ??
    between.data?.items.find(row => row.id === selected)?.unread ??
    shared.data?.items.find(row => row.id === selected)?.unread;
  // A list not fetched while hidden cannot hold the chat back from being marked read.
  const answered = (list: InboxQuery) => list.isSuccess || (listHidden && list !== personal);
  const selectedUnread = unread ?? (sections.every(answered) ? "unlisted" : undefined);
  const { isAdmin } = useViewer();
  // Only lists that loaded can be empty: a failed one is unknown, and first run must not hide its retry.
  const empty = bots.isSuccess && bots.data.items.length === 0 && sections.every((list) => list.isSuccess && list.data?.items.length === 0 && !list.hasNextPage);
  const firstRun = empty && isAdmin && /^\/chats\/?$/.test(pathname);
  // The archived list takes the column at /chats/archived, and stays beside an archived bot's details.
  const detailBotId = /^\/chats\/bots\/([^/]+)/.exec(pathname)?.[1];
  const onArchived = pathname === "/chats/archived" || (!!detailBotId && !!bots.byId.get(decodeURIComponent(detailBotId))?.archived);
  const [newOpen, setNewOpen] = useState(false);
  // Opens once the dialog's code is here (it always settles; a failed fetch is shown by its LazyPart).
  const openNew = useCallback(() => void NewBotDialog.preload().then(() => setNewOpen(true)), []);
  return (
    <NewChatContext.Provider value={openNew}>
    {firstRun ? <main className="flex min-w-0 flex-1 flex-col bg-ground">
      <ColumnHeader title="Chats" />
      <div className="flex flex-1 items-start shell:items-center">
        <LazyPart what="The setup steps" fallback={<ListSkeleton rows={3} label="Loading" />}><FirstChat onCreate={openNew} /></LazyPart>
      </div>
    </main> : <div className="flex min-w-0 flex-1">
      <div className={cn("w-full shrink-0 border-line shell:flex shell:w-[280px] shell:border-r", inDetail ? "hidden" : "flex")}>
        {onArchived ? (
          <LazyPart what="The archived bots" fallback={<ListSkeleton rows={3} label="Loading archived bots" />}><ArchivedColumn /></LazyPart>
        ) : (
          <ChatList pathname={pathname} lists={lists} />
        )}
      </div>
      <div className={cn("min-w-0 flex-1", inDetail ? "flex" : "hidden shell:flex")}>
        <InboxUnreadContext.Provider value={selectedUnread}>
          <Outlet />
        </InboxUnreadContext.Provider>
      </div>
    </div>}
    {/* Remounted on each open so it suggests a colour and shape no other bot has yet. */}
    {newOpen && (
      <LazyPart what="The new chat form" fallback={null}>
        <NewBotDialog open onClose={() => setNewOpen(false)} bots={bots.data?.items ?? []} />
      </LazyPart>
    )}
    </NewChatContext.Provider>
  );
}

/** Shown in the main area on desktop when no chat is selected. */
export function ChatsIndex() {
  const newChat = useNewChat();
  return (
    <main className="flex flex-1 items-center justify-center bg-ground">
      <EmptyState
        icon={<Icon.Chats />}
        title="Pick a chat"
        action={
          <button type="button" className="cursor-pointer border-0 bg-transparent p-0 text-[13px] font-medium text-accent hover:underline" onClick={newChat}>
            Start a new chat
          </button>
        }
      >
        Each bot is one chat. Choose one on the left, or start a new chat to make a new bot.
      </EmptyState>
    </main>
  );
}

type RowConversation = Conversation & Partial<Pick<ConversationListItem, "unread">>;

/** One row of the list: a bot and your chat with it (absent until you first open it). */
export interface BotChat {
  bot?: Bot;
  conversation?: RowConversation;
  /** Other people's bots asking to talk with this one, when it is yours to answer. */
  requests?: number;
}

/**
 * Your bots and the workspace's (no creator), each with your own direct chat
 * with it, most recent activity first; bots you have not chatted with follow,
 * newest first. Other people's bots are theirs: they are listed only if you
 * already chat with one, and otherwise reach yours by connecting (both
 * creators agree, in the bots' details). A chat of yours whose bot was deleted
 * keeps its row so its history stays reachable.
 *
 * Only a chat you own is "your chat" with a bot: the server keeps one per
 * person and bot, and that is where your next message goes. Ownerless direct
 * chats from before accounts existed are readable by everyone and are listed
 * apart (`sharedDirectChats`), never as yours.
 */
export function botChats(
  bots: readonly Bot[],
  conversations: readonly Conversation[],
  viewerId: string,
  manages: (bot: Bot) => boolean = (bot) => bot.createdBy === viewerId,
): BotChat[] {
  // The list is newest first, so the first one wins if older data has two.
  const direct = new Map<string, Conversation>();
  for (const c of conversations) if (c.kind === "direct" && c.ownerId === viewerId && !direct.has(c.botIds[0]!)) direct.set(c.botIds[0]!, c);
  const known = new Set(bots.map((b) => b.id));
  // Archived bots leave the list (they are under "Archived"); their chats are reached from there.
  const listed = bots.filter((bot) => !bot.archived && (bot.createdBy === viewerId || bot.createdBy === undefined || direct.has(bot.id)));
  const incoming = incomingRequests(bots);
  const rows: BotChat[] = listed.map((bot) => ({ bot, conversation: direct.get(bot.id), requests: (manages(bot) && incoming.get(bot.id)) || undefined }));
  for (const [botId, conversation] of direct) if (!known.has(botId)) rows.push({ conversation });
  const active = (r: BotChat) => r.conversation?.lastMessageAt ?? 0;
  return rows.sort((a, b) => active(b) - active(a) || (b.bot?.createdAt ?? 0) - (a.bot?.createdAt ?? 0));
}

/**
 * For each bot, how many other people's bots ask to talk with it: an active bot
 * of a different creator lists it, and it does not list that bot back. One pass
 * over every bot's `connectedBots` instead of comparing every pair.
 */
function incomingRequests(bots: readonly Bot[]): Map<string, number> {
  const byId = new Map(bots.map((b) => [b.id, b]));
  const counts = new Map<string, number>();
  for (const other of bots) {
    if (other.archived || !other.connectedBots?.length) continue;
    for (const id of new Set(other.connectedBots)) {
      const bot = byId.get(id);
      if (!bot || bot.createdBy === other.createdBy || bot.connectedBots?.includes(other.id)) continue;
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
  }
  return counts;
}

/** Direct chats you can read but do not own: ownerless ones from before accounts existed. */
export function sharedDirectChats(conversations: readonly Conversation[], viewerId: string): Conversation[] {
  return conversations.filter((c) => c.kind === "direct" && c.ownerId !== viewerId);
}

type InboxQuery = ReturnType<typeof useConversations>;

/**
 * `useConversations(section)` that fetches only while `enabled`; a list it fetched earlier stays
 * readable meanwhile. Same rows as useConversations: each chat once, in page order.
 */
function useInboxSection(section: "bot-dm" | "shared", enabled: boolean): InboxQuery {
  const query = useInfiniteQuery({ ...inboxOptions(section), enabled });
  const data = useMemo(() => {
    if (!query.data) return undefined;
    const seen = new Set<string>();
    const items = query.data.pages.flatMap((page) => page.items).filter((row) => {
      if (seen.has(row.id)) return false;
      seen.add(row.id);
      return true;
    });
    return { items, firstPage: query.data.pages[0]!.items };
  }, [query.data]);
  return { ...query, data };
}
type Lookup = { isError: boolean; isFetching: boolean; refetch: () => Promise<unknown> };
type InboxLists = { personal: InboxQuery; between: InboxQuery; shared: InboxQuery };

function ChatList({ pathname, lists }: { pathname: string; lists: InboxLists }) {
  const { personal: conversations, between: betweenBots, shared } = lists;
  const bots = useBots();
  const computers = useComputersByBot();
  const sections = Object.values(lists);
  const { user } = useViewer();
  const [search, setSearch] = useState("");
  const [groupOpen, setGroupOpen] = useState(false);
  // The dialog mounts on first open and stays, so closing it hands focus back as usual.
  const [groupWanted, setGroupWanted] = useState(false);
  const openGroup = () =>
    void NewGroupDialog.preload().then(() => {
      setGroupWanted(true);
      setGroupOpen(true);
    });
  const newChat = useNewChat();

  // The bot list answered at some point (a failed refresh keeps its last answer). Without it,
  // a chat whose bot is missing is unknown, not deleted, so chats stay listed and reachable.
  const botsKnown = bots.data !== undefined;
  // Everything below is derived once per change of the data it reads, not per
  // keystroke, so the rows get the same objects and skip redrawing.
  const botsById = bots.byId;
  // A deleted bot may leave an empty direct chat or an empty, ownerless demo room behind.
  const listed = useCallback(
    (chat: Conversation) =>
      !botsKnown || chat.lastMessageAt !== undefined || !!chat.lastMessagePreview ||
      (chat.kind === "group" && chat.ownerId !== undefined) || chat.botIds.some((id) => botsById.has(id)),
    [botsKnown, botsById],
  );
  const listedChats = useMemo(() => (conversations.data?.items ?? []).filter(listed), [conversations.data, listed]);
  // The viewer's own rule (useViewer().mayManage), keyed on who they are rather than on a function that may be remade.
  const rows = useMemo(
    () => (botChats(bots.data?.items ?? [], listedChats, user.id, (bot) => mayManageRule({ userId: user.id, role: user.role }, bot.createdBy))),
    [bots.data, listedChats, user.id, user.role],
  );
  const olderChats = useMemo(() => shared.data?.items.filter((item) => !item.ownerId && listed(item)) ?? [], [shared.data, listed]);
  const others = useMemo(() => [...listedChats.filter((c) => c.kind === "group"), ...(betweenBots.data?.items ?? [])], [listedChats, betweenBots.data]);
  const archivedCount = useMemo(() => bots.data?.items.filter((b) => b.archived).length ?? 0, [bots.data]);
  // Everything that failed goes in one notice with one retry; what did load stays usable.
  const lookups: [Lookup, string][] = [
    [bots, "bots"],
    ...sections.filter((list) => !list.isFetchNextPageError).map((list): [Lookup, string] => [list, sectionName(list, lists)]),
  ];
  const failed = lookups.filter(([q]) => q.isError);
  const notice = failed.length > 0 && (
    <LoadFailed
      what={orList(failed.map(([, name]) => name))}
      busy={failed.some(([q]) => q.isFetching)}
      onRetry={() => failed.forEach(([q]) => void q.refetch())}
    />
  );
  const pending = bots.isPending || sections.some((list) => list.isPending);
  // "No chats" only once every list has answered.
  const empty = bots.isSuccess && bots.data.items.length === 0 && sections.every((list) => list.isSuccess && !list.data?.items.some(listed) && !list.hasNextPage);

  return (
    <aside aria-label="Chats" className="flex min-w-0 flex-1 flex-col bg-surface">
      <ColumnHeader
        title="Chats"
        action={
          <div className="flex items-center gap-1.5">
            <IconButton label="New group" variant="secondary" className="max-shell:size-11" onClick={openGroup} onPointerEnter={preloadNewGroup} onFocus={preloadNewGroup}>
              <Icon.Group size={16} />
            </IconButton>
            <IconButton label="New chat" variant="secondary" className="max-shell:size-11" onClick={newChat} onPointerEnter={preloadNewBot} onFocus={preloadNewBot}>
              <Icon.Plus size={16} />
            </IconButton>
          </div>
        }
      />
      <PendingApprovalsBanner />
      <div className="px-4 pb-1 pt-3 max-shell:border-b max-shell:border-line max-shell:pb-3 max-shell:pt-1">
        <label htmlFor="chat-search" className="sr-only">
          Search chats
        </label>
        <Input id="chat-search" type="search" placeholder="Search chats" value={search} onChange={(e) => setSearch(e.target.value)} />
      </div>
      <nav aria-label="Conversations" className="min-h-0 flex-1 overflow-y-auto">
        {notice}
        {bots.isPending ? (
          <ListSkeleton rows={3} label="Loading chats" />
        ) : empty ? (
          <EmptyState
            icon={<Icon.Chats />}
            title="No chats yet"
            action={
              <button type="button" className="cursor-pointer border-0 bg-transparent p-0 text-[13px] font-medium text-accent hover:underline" onClick={newChat}>
                Start a chat
              </button>
            }
          >
            Each chat is a bot. Name one and it asks what you need.
          </EmptyState>
        ) : (
          <Sections
            rows={rows}
            shared={olderChats}
            lists={lists}
            others={others}
            archivedCount={archivedCount}
            bots={botsById}
            botsKnown={botsKnown}
            unsure={failed.length > 0 || pending}
            pending={pending}
            computers={computers.byBot}
            search={search}
            pathname={pathname}
          />
        )}
      </nav>
      {groupWanted && (
        <LazyPart what="The new group form" fallback={null}>
          <NewGroupDialog open={groupOpen} onClose={() => setGroupOpen(false)} />
        </LazyPart>
      )}
    </aside>
  );
}

function PendingApprovalsBanner() {
  const approvals = usePendingApprovals();
  const count = approvals.data?.items.length ?? 0;
  if (count === 0) return null;
  return (
    <div className="px-3 pt-2.5 max-shell:px-4">
      <Link
        to="/approvals"
        aria-label={`Pending approvals, ${count} pending`}
        className="flex items-center gap-2 rounded-control border border-accent/30 bg-accent/10 px-3 py-2 text-[13px] font-medium text-ink transition-colors hover:bg-accent/15 hover:no-underline"
      >
        <Icon.Shield size={16} className="shrink-0 text-accent" />
        <span className="min-w-0 flex-1 truncate">Pending approvals</span>
        <Pill tone="accent" mono aria-hidden="true">
          {count}
        </Pill>
        <Icon.ChevronRight size={14} className="shrink-0 text-subtle" />
      </Link>
    </div>
  );
}

function Sections({
  lists,
  rows,
  shared,
  others,
  archivedCount,
  bots,
  botsKnown,
  unsure,
  pending,
  computers,
  search,
  pathname,
}: {
  lists: InboxLists;
  rows: BotChat[];
  shared: Conversation[];
  others: Conversation[];
  archivedCount: number;
  bots: ReadonlyMap<string, Bot>;
  /** False while the bot list has never loaded: a bot missing from `bots` is unknown, not deleted. */
  botsKnown: boolean;
  /** Some list failed or is still loading, so nothing shown does not mean no chats. */
  unsure: boolean;
  pending: boolean;
  computers: ReadonlyMap<string, Computer>;
  search: string;
  pathname: string;
}) {
  const q = search.trim().toLowerCase();
  // What search looks in, lower-cased once per data change rather than per keystroke and row.
  const rowText = useMemo(
    () => new Map(rows.map((r) => [r, `${r.bot?.name ?? r.conversation?.title ?? ""} ${r.bot?.role ?? ""} ${r.conversation?.lastMessagePreview ?? ""}`.toLowerCase()])),
    [rows],
  );
  const chatInfo = useMemo(() => {
    const info = new Map<string, { names: string; text: string }>();
    for (const c of [...others, ...shared]) {
      const names = c.botIds.map((id) => bots.get(id)?.name ?? "");
      info.set(c.id, { names: names.filter(Boolean).join(", "), text: `${c.title} ${names.join(" ")} ${c.lastMessagePreview ?? ""}`.toLowerCase() });
    }
    return info;
  }, [others, shared, bots]);
  const shownRows = useMemo(() => (q ? rows.filter((r) => rowText.get(r)!.includes(q)) : rows), [rows, rowText, q]);
  const { groups, between, older } = useMemo(() => {
    const matches = (c: Conversation) => !q || chatInfo.get(c.id)!.text.includes(q);
    return {
      groups: others.filter((c) => c.kind === "group" && matches(c)),
      between: others.filter((c) => c.kind === "bot-dm" && matches(c)),
      older: shared.filter(matches),
    };
  }, [others, shared, chatInfo, q]);
  const { mayManage } = useViewer();
  const { archive } = useBotArchive();
  const pendingLifecycles = useBotLifecycles();
  const [deleting, setDeleting] = useState<Bot | null>(null);
  const navigate = useNavigate();
  const openDetails = useCallback((bot: Bot) => void navigate({ to: "/chats/bots/$botId", params: { botId: bot.id } }), [navigate]);
  // Not while searching: the archived list has its own rows.
  const showArchived = archivedCount > 0 && !q;
  const nothing = !shownRows.length && !groups.length && !between.length && !older.length;
  const noMatches = q && nothing;
  const more = (list: InboxQuery, name: string) => {
    // A failed later page is retried where it goes; a failed list as a whole is in the list's notice.
    if (list.isFetchNextPageError) return <button className="py-2 text-sm text-accent" disabled={list.isFetching} onClick={() => void list.fetchNextPage()}>Retry loading more {name}</button>;
    return list.hasNextPage && <button aria-label={`Show more ${name}`} className="py-2 text-sm text-accent" disabled={list.isFetching} onClick={() => void list.fetchNextPage()}>Show more</button>;
  };
  if (!q && nothing && !showArchived && !Object.values(lists).some((list) => list.hasNextPage)) {
    // Nothing to show is "no chats" only once every list has answered.
    if (pending) return <ListSkeleton rows={3} label="Loading chats" />;
    if (unsure) return null;
    return <p className="m-0 px-4 py-6 text-center text-[13px] text-subtle">No chats yet. Start one with +.</p>;
  }
  return (
    <SwipeList>
    <div className="flex flex-col gap-0.5 px-2 pb-4 pt-2 max-shell:px-0">
      {noMatches && <p className="px-4 text-sm text-subtle">No chats match “{search}”.{Object.values(lists).some((list) => list.hasNextPage) && " Search covers loaded chats only."}</p>}
      {(shownRows.length > 0 || showArchived) && groups.length + between.length + older.length > 0 && <SectionTitle first>Bots</SectionTitle>}
      {shownRows.map((r) => (
        <BotListItem
          key={r.bot?.id ?? r.conversation!.id}
          botsKnown={botsKnown}
          bot={r.bot}
          conversation={r.conversation}
          requests={r.requests}
          computer={r.bot ? computers.get(r.bot.id) : undefined}
          active={(!!r.conversation && pathname === `/chats/${r.conversation.id}`) || (!!r.bot && (pathname === `/chats/bots/${r.bot.id}` || pathname === `/chats/bots/${r.bot.id}/advanced`))}
          manage={!!r.bot && mayManage(r.bot.createdBy)}
          lifecycleBusy={!!r.bot && pendingLifecycles.has(r.bot.id)}
          onDetails={openDetails}
          onArchive={archive.mutate}
          onDelete={setDeleting}
        />
      ))}
      {showArchived && <ArchivedLink count={archivedCount} />}
      {groups.length > 0 && <SectionTitle first={shownRows.length === 0}>Groups</SectionTitle>}
      {groups.map((c) => (
        <GroupRow key={c.id} c={c} names={chatInfo.get(c.id)!.names} />
      ))}
      {more(lists.personal, "chats")}
      {(between.length > 0 || lists.between.hasNextPage) && <SectionTitle>Between bots</SectionTitle>}
      {between.map((c) => (
        <GroupRow key={c.id} c={c} names={chatInfo.get(c.id)!.names} />
      ))}
      {more(lists.between, "chats between bots")}
      {(older.length > 0 || lists.shared.hasNextPage) && <SectionTitle first={shownRows.length + groups.length === 0}>Shared, from before accounts</SectionTitle>}
      {older.map((c) => (
        <GroupRow key={c.id} c={c} names={chatInfo.get(c.id)!.names} />
      ))}
      {more(lists.shared, "shared chats")}
    </div>
    <DeleteBotDialog bot={deleting ?? undefined} open={!!deleting} onClose={() => setDeleting(null)} onDeleted={() => void navigate({ to: "/chats" })} />
    </SwipeList>
  );
}

function sectionName(list: InboxQuery, lists: InboxLists) {
  return list === lists.personal ? "your chats" : list === lists.between ? "chats between bots" : "shared chats";
}

/** "a", "a or b", "a, b or c". */
const orList = (names: string[]) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} or ${names.at(-1)}`);

/** A list that couldn't be loaded: what is missing, and a retry. What did load stays usable. */
function LoadFailed({ what, busy, onRetry }: { what: string; busy?: boolean; onRetry: () => void }) {
  return (
    <div role="alert" className="mx-2 mt-2 flex flex-wrap items-center gap-2 rounded-panel border border-line bg-surface px-3 py-2 text-[13px] max-shell:mx-4">
      <Icon.Alert size={16} className="shrink-0 text-danger" />
      <span className="min-w-0 flex-1">Couldn't load {what}.</span>
      <button type="button" className="cursor-pointer border-0 bg-transparent p-0 text-[13px] font-medium text-accent hover:underline disabled:opacity-60" disabled={busy} onClick={onRetry}>
        Try again
      </button>
    </div>
  );
}

interface BotListItemProps {
  botsKnown: boolean;
  bot?: Bot;
  conversation?: RowConversation;
  requests?: number;
  computer?: Computer;
  active: boolean;
  manage: boolean;
  lifecycleBusy: boolean;
  onDetails: (bot: Bot) => void;
  onArchive: (bot: Bot) => void;
  onDelete: (bot: Bot) => void;
}

/**
 * A bot's row with its swipe and menu actions. Memoized: every prop is a stored
 * object, a primitive or a stable callback, so a row redraws only when its own
 * bot, chat, computer, request count, highlight or permission changes.
 * The "Working" indicator comes from its own subscription (useWorkingBots).
 */
const BotListItem = memo(function BotListItem({ botsKnown, bot, conversation, requests, computer, active, manage, lifecycleBusy, onDetails, onArchive, onDelete }: BotListItemProps) {
  const row = <BotRow botsKnown={botsKnown} bot={bot} conversation={conversation} requests={requests} computer={computer} active={active} />;
  // `list-row` (styles.css): rows off screen skip layout and paint.
  if (!bot) return <div className={cn("list-row", botDivider)}>{row}</div>;
  return (
    <div className={cn("list-row flex items-center", botDivider)}>
      <SwipeRow
        id={bot.id}
        className="min-w-0 flex-1"
        actions={
          manage
            ? [
                { key: "delete", label: "Delete", tone: "delete", icon: <Icon.Trash size={20} strokeWidth={1.9} />, onSelect: () => onDelete(bot) },
                { key: "archive", label: "Archive", tone: "archive", icon: <Icon.Archive size={20} strokeWidth={1.9} />, onSelect: () => onArchive(bot) },
              ]
            : []
        }
      >
        {row}
      </SwipeRow>
      {manage && (
        <div className="mr-1 shrink-0">
          <Menu
            trigger={
              <IconButton label={`Actions for ${bot.name}`} size="sm" className="max-shell:size-11">
                <Icon.More size={16} />
              </IconButton>
            }
            items={[
              { label: "Bot details", onSelect: () => onDetails(bot) },
              { label: "Archive", disabled: lifecycleBusy, onSelect: () => onArchive(bot) },
              { label: "Delete permanently…", danger: true, separatorBefore: true, onSelect: () => onDelete(bot) },
            ]}
          />
        </div>
      )}
    </div>
  );
});

/** The last row of the bot section: how many bots are archived, opening their list. */
function ArchivedLink({ count }: { count: number }) {
  return (
    <Link to="/chats/archived" className={rowClass} onPointerEnter={preloadArchived} onFocus={preloadArchived}>
      <span className="flex w-8 shrink-0 justify-center text-subtle max-shell:w-10">
        <Icon.Archive size={20} strokeWidth={1.8} />
      </span>
      <span className="flex-1 font-medium">Archived</span>
      <span className="font-mono text-[13px] text-subtle">{count}</span>
      <Icon.ChevronRight size={16} className="text-subtle" />
    </Link>
  );
}

function SectionTitle({ children, first }: { children: React.ReactNode; first?: boolean }) {
  return <p className={cn("m-0 px-2.5 pb-1 label-caps max-shell:px-4", first ? "pt-2" : "pt-4")}>{children}</p>;
}

/** A row's layout; `rowFrame` adds its hover and phone divider. */
const rowLayout =
  "flex w-full items-center gap-2.5 rounded-control px-2.5 py-2 text-left text-ink hover:no-underline " +
  "max-shell:min-h-[68px] max-shell:gap-3 max-shell:rounded-none max-shell:px-4";
const rowHover = "hover:bg-sunken";
const rowFrame = `${rowHover} max-shell:border-b max-shell:border-line`;
/**
 * A bot's row sits beside its "⋯" menu, so its list item draws the phone divider
 * across both, as a line that takes no space. The row keeps a transparent border
 * in its place, so its height and tap area match every other row's.
 */
const botRowSpacer = "max-shell:border-b max-shell:border-transparent";
const botDivider =
  "max-shell:relative max-shell:after:pointer-events-none max-shell:after:absolute max-shell:after:inset-x-0 max-shell:after:bottom-0 max-shell:after:h-px max-shell:after:bg-line";
const rowClass = `${rowLayout} ${rowFrame}`;

function Badges({ chat }: { chat?: RowConversation }) {
  return <>
    {!!chat?.unread && <span aria-label={`${chat.unread} unread`} className="shrink-0 rounded-full bg-accent px-1.5 font-mono text-[11px] font-semibold text-on-accent">{chat.unread}</span>}
    {chat?.awaitingApproval && <span className="shrink-0 rounded bg-sunken px-1.5 text-[11px] font-semibold text-accent">Needs approval</span>}
  </>;
}

/**
 * A bot's row. With a chat it links there; without one, choosing it starts the
 * chat (the server returns the existing one if another tab just made it).
 * It stays highlighted while that bot's settings are open.
 */
function BotRow({ botsKnown, bot, conversation, requests, computer, active }: BotChat & { botsKnown: boolean; computer?: Computer; active: boolean }) {
  const view = bot?.computer.enabled ? computerStateView[computer?.state ?? "stopped"] : null;
  const working = useWorkingBots(conversation?.id ?? "").size > 0;
  const body = (
    <>
      {bot ? <BotAvatar color={bot.color} glyph={bot.glyph} className="max-shell:size-10 max-shell:rounded-panel" /> : <GroupAvatar />}
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex items-baseline justify-between gap-2">
          <strong className="mr-auto truncate font-semibold">{bot?.name || conversation?.title || (botsKnown ? "Deleted bot" : "Chat")}</strong>
          {working ? (
            <span className="inline-flex shrink-0 items-center gap-1.5 text-[12px] font-medium text-busy">
              <Spinner size={10} />
              Working
            </span>
          ) : null}
          <Badges chat={conversation} />
        </span>
        <span className="flex items-baseline justify-between gap-2">
          <span className="truncate text-[13px] text-subtle max-shell:text-[14px]">{conversation?.lastMessagePreview ?? bot?.role}</span>
          {view && <span role="img" title={`Computer: ${view.label}`} aria-label={`Computer: ${view.label}`} className={toneText[view.tone]}><Icon.Computers size={13} /></span>}
          {conversation?.lastMessageAt && <LocalTime at={conversation.lastMessageAt} show="shortWhen" className="shrink-0 font-mono text-[12px] text-subtle" />}
        </span>
      </span>
    </>
  );
  const framed = !!bot && !!requests;
  const className = framed ? rowLayout : cn(rowLayout, rowHover, botRowSpacer, active && "bg-sunken");
  const row = conversation ? (
    <Link
      to="/chats/$conversationId"
      params={{ conversationId: conversation.id }}
      className={className}
      aria-current={active ? "page" : undefined}
    >
      {body}
    </Link>
  ) : (
    <StartChatRow bot={bot!} active={active} className={className}>{body}</StartChatRow>
  );
  if (!framed) return row;
  // A sibling of the row, not inside it: choosing the row opens (or starts) the chat,
  // while the requests go straight to where they are answered, without starting one.
  // The wrapper carries the row's hover and highlight so both read as one row.
  return (
    <div className={cn("flex min-w-0 items-center rounded-control max-shell:rounded-none", rowHover, botRowSpacer, active && "bg-sunken")}>
      <div className="min-w-0 flex-1">{row}</div>
      <RequestsLink bot={bot} count={requests} />
    </div>
  );
}

function RequestsLink({ bot, count }: { bot: Bot; count: number }) {
  const label = count === 1 ? "1 request" : `${count} requests`;
  return (
    <Link
      to="/chats/bots/$botId/advanced"
      params={{ botId: bot.id }}
      hash="connections"
      aria-label={`${label} to talk with ${bot.name}. Answer in its advanced settings.`}
      title="Other people's bots want to talk with it. Answer in its advanced settings."
      className="flex min-h-11 shrink-0 items-center rounded-control px-2 text-[12px] font-medium text-accent hover:bg-sunken hover:underline"
    >
      {label}
    </Link>
  );
}

function StartChatRow({ bot, active, className, children }: { bot: Bot; active: boolean; className: string; children: React.ReactNode }) {
  const navigate = useNavigate();
  const client = useQueryClient();
  const toast = useToast();
  const open = useMutation({
    mutationFn: () => api.conversations.create({ kind: "direct", botIds: [bot.id] }),
    onSuccess: (c) => {
      client.setQueryData(qk.conversations.detail(c.id), c);
      void client.invalidateQueries({ queryKey: qk.conversations.list });
      void navigate({ to: "/chats/$conversationId", params: { conversationId: c.id } });
    },
    onError: (err) => toast.error(errorMessage(err)),
  });
  return (
    <button
      type="button"
      className={cn(className, "cursor-pointer border-0 bg-transparent font-[inherit]")}
      aria-current={active ? "page" : undefined}
      aria-busy={open.isPending || undefined}
      disabled={open.isPending}
      onClick={() => open.mutate()}
    >
      {children}
    </button>
  );
}

/** A group, a chat between bots or a shared chat. `names`: its bots' names, joined. */
const GroupRow = memo(function GroupRow({ c, names }: { c: Conversation; names: string }) {
  return (
    <Link to="/chats/$conversationId" params={{ conversationId: c.id }} className={rowClass} activeProps={{ className: "bg-sunken", "aria-current": "page" }}>
      <GroupAvatar className="max-shell:size-10 max-shell:rounded-panel" />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex items-baseline justify-between gap-2">
          <strong className="mr-auto truncate font-semibold">{c.title || names || "Group"}</strong>
          <Badges chat={c} />
          {c.lastMessageAt && <LocalTime at={c.lastMessageAt} show="shortWhen" className="shrink-0 font-mono text-[12px] text-subtle" />}
        </span>
        <span className="truncate text-[13px] text-subtle max-shell:text-[14px]">{c.lastMessagePreview ?? names}</span>
      </span>
    </Link>
  );
});
