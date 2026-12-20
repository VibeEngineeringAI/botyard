import { Link, Outlet, useNavigate, useParams, useRouterState } from "@tanstack/react-router";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { createContext, useContext, useMemo, useState } from "react";
import type { Bot, Computer, Conversation, ConversationListItem } from "@botyard/core";
import { api, errorMessage } from "../../lib/api.ts";
import { cn } from "../../lib/cn.ts";
import { shortWhen } from "../../lib/format.ts";
import { qk } from "../../lib/queryKeys.ts";
import { useViewer } from "../../lib/viewer.tsx";
import { useWorkingBots } from "../../lib/events.ts";
import {
  BotAvatar,
  ColumnHeader,
  EmptyState,
  GroupAvatar,
  Icon,
  IconButton,
  Input,
  Menu,
  QueryState,
  Spinner,
  SwipeList,
  SwipeRow,
  computerStateView,
  toneText,
  useToast,
} from "../../ui/index.ts";
import { useBots, useBotToBotChats, useComputersByBot, useConversations } from "./hooks.ts";
import { FirstChat } from "./FirstChat.tsx";
import { InboxUnreadContext } from "./useMarkRead.ts";
import { NewGroupDialog } from "./NewGroupDialog.tsx";
import { NewBotDialog } from "../bots/NewBotDialog.tsx";
import { ArchivedColumn } from "../bots/ArchivedBots.tsx";
import { DeleteBotDialog, useBotArchive } from "../bots/archive.tsx";

/** Opens the new-chat dialog from anywhere under /chats. */
const NewChatContext = createContext<() => void>(() => {});
export const useNewChat = () => useContext(NewChatContext);

/**
 * /chats: the 280px chat list column + the selected thread, a bot's settings
 * (/chats/bots/:botId) or the new-chat form (/chats/new). On phones the list
 * and the detail are separate screens.
 *
 * A bot and your chat with it are one thing: the list has a row per bot, and a
 * new chat is a new bot. Group chats and chats between bots are listed below.
 */
export function ChatsLayout() {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const bots = useBots();
  const personal = useConversations();
  const between = useBotToBotChats();
  const shared = useConversations("shared");
  const lists = { personal, between, shared };
  const selected = useParams({ from: "/chats/$conversationId", shouldThrow: false, select: params => params.conversationId });
  const sections = Object.values(lists);
  const unread = selected === undefined ? undefined :
    personal.data?.items.find(row => row.id === selected)?.unread ??
    between.data?.items.find(row => row.id === selected)?.unread ??
    shared.data?.items.find(row => row.id === selected)?.unread;
  const selectedUnread = unread ?? (sections.every(list => list.isSuccess) ? "unlisted" : undefined);
  const { isAdmin } = useViewer();
  const empty = bots.data?.items.length === 0 && sections.every((list) => list.data?.items.length === 0 && !list.hasNextPage);
  const firstRun = empty && isAdmin && /^\/chats\/?$/.test(pathname);
  // The archived list takes the column at /chats/archived, and stays beside an archived bot's details.
  const detailBotId = /^\/chats\/bots\/([^/]+)/.exec(pathname)?.[1];
  const onArchived = pathname === "/chats/archived" || (!!detailBotId && !!bots.byId.get(decodeURIComponent(detailBotId))?.archived);
  const inDetail = /^\/chats\/[^/]+/.test(pathname) && pathname !== "/chats/archived";
  const [newOpen, setNewOpen] = useState(false);
  return (
    <NewChatContext.Provider value={() => setNewOpen(true)}>
    {firstRun ? <main className="flex min-w-0 flex-1 flex-col bg-ground">
      <ColumnHeader title="Chats" />
      <div className="flex flex-1 items-start shell:items-center"><FirstChat onCreate={() => setNewOpen(true)} /></div>
    </main> : <div className="flex min-w-0 flex-1">
      <div className={cn("w-full shrink-0 border-line shell:flex shell:w-[280px] shell:border-r", inDetail ? "hidden" : "flex")}>
        {onArchived ? <ArchivedColumn /> : <ChatList pathname={pathname} lists={lists} />}
      </div>
      <div className={cn("min-w-0 flex-1", inDetail ? "flex" : "hidden shell:flex")}>
        <InboxUnreadContext.Provider value={selectedUnread}>
          <Outlet />
        </InboxUnreadContext.Provider>
      </div>
    </div>}
    {/* Remounted on each open so it suggests a colour and shape no other bot has yet. */}
    {newOpen && <NewBotDialog open onClose={() => setNewOpen(false)} bots={bots.data?.items ?? []} />}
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
  const requestsFor = (bot: Bot) =>
    manages(bot)
      ? bots.filter((other) => !other.archived && other.createdBy !== bot.createdBy && other.connectedBots?.includes(bot.id) && !bot.connectedBots?.includes(other.id)).length
      : 0;
  const rows: BotChat[] = listed.map((bot) => ({ bot, conversation: direct.get(bot.id), requests: requestsFor(bot) || undefined }));
  for (const [botId, conversation] of direct) if (!known.has(botId)) rows.push({ conversation });
  const active = (r: BotChat) => r.conversation?.lastMessageAt ?? 0;
  return rows.sort((a, b) => active(b) - active(a) || (b.bot?.createdAt ?? 0) - (a.bot?.createdAt ?? 0));
}

/** Direct chats you can read but do not own: ownerless ones from before accounts existed. */
export function sharedDirectChats(conversations: readonly Conversation[], viewerId: string): Conversation[] {
  return conversations.filter((c) => c.kind === "direct" && c.ownerId !== viewerId);
}

type InboxQuery = ReturnType<typeof useConversations>;
type InboxLists = { personal: InboxQuery; between: InboxQuery; shared: InboxQuery };

function ChatList({ pathname, lists }: { pathname: string; lists: InboxLists }) {
  const { personal: conversations, between: betweenBots, shared } = lists;
  const bots = useBots();
  const computers = useComputersByBot();
  const sections = Object.values(lists);
  const { user, mayManage } = useViewer();
  const [search, setSearch] = useState("");
  const [groupOpen, setGroupOpen] = useState(false);
  const newChat = useNewChat();

  // A deleted bot may leave an empty direct chat or an empty, ownerless demo room behind.
  const listed = (chat: Conversation) =>
    chat.lastMessageAt !== undefined || !!chat.lastMessagePreview ||
    (chat.kind === "group" && chat.ownerId !== undefined) || chat.botIds.some((id) => bots.byId.has(id));
  const listedChats = (conversations.data?.items ?? []).filter(listed);

  return (
    <aside aria-label="Chats" className="flex min-w-0 flex-1 flex-col bg-surface">
      <ColumnHeader
        title="Chats"
        action={
          <div className="flex items-center gap-1.5">
            <IconButton label="New group" variant="secondary" className="max-shell:size-11" onClick={() => setGroupOpen(true)}>
              <Icon.Group size={16} />
            </IconButton>
            <IconButton label="New chat" variant="secondary" className="max-shell:size-11" onClick={newChat}>
              <Icon.Plus size={16} />
            </IconButton>
          </div>
        }
      />
      <div className="px-4 pb-1 pt-3 max-shell:border-b max-shell:border-line max-shell:pb-3 max-shell:pt-1">
        <label htmlFor="chat-search" className="sr-only">
          Search chats
        </label>
        <Input id="chat-search" type="search" placeholder="Search chats" value={search} onChange={(e) => setSearch(e.target.value)} />
      </div>
      <nav aria-label="Conversations" className="min-h-0 flex-1 overflow-y-auto">
        <QueryState
          query={bots}
          isEmpty={(d) => d.items.length === 0 && sections.every((list) => !list.data?.items.some(listed) && !list.hasNextPage)}
          empty={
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
          }
        >
          {(data) => (
            <Sections
              rows={botChats(data.items, listedChats, user.id, (bot) => mayManage(bot.createdBy))}
              shared={shared.data?.items.filter((item) => !item.ownerId && listed(item)) ?? []}
              lists={lists}
              others={[...listedChats.filter((c) => c.kind === "group"), ...(betweenBots.data?.items ?? [])]}
              archivedCount={data.items.filter((b) => b.archived).length}
              bots={bots.byId}
              computers={computers.byBot}
              search={search}
              pathname={pathname}
            />
          )}
        </QueryState>
      </nav>
      <NewGroupDialog open={groupOpen} onClose={() => setGroupOpen(false)} />
    </aside>
  );
}

function Sections({
  lists,
  rows,
  shared,
  others,
  archivedCount,
  bots,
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
  computers: ReadonlyMap<string, Computer>;
  search: string;
  pathname: string;
}) {
  const q = search.trim().toLowerCase();
  const shownRows = useMemo(
    () => (q ? rows.filter((r) => `${r.bot?.name ?? r.conversation?.title ?? ""} ${r.bot?.role ?? ""} ${r.conversation?.lastMessagePreview ?? ""}`.toLowerCase().includes(q)) : rows),
    [rows, q],
  );
  const matches = (c: Conversation) => {
    if (!q) return true;
    const names = c.botIds.map((id) => bots.get(id)?.name ?? "").join(" ");
    return `${c.title} ${names} ${c.lastMessagePreview ?? ""}`.toLowerCase().includes(q);
  };
  const { mayManage } = useViewer();
  const { archive } = useBotArchive();
  const [deleting, setDeleting] = useState<Bot | null>(null);
  const navigate = useNavigate();
  // Not while searching: the archived list has its own rows.
  const showArchived = archivedCount > 0 && !q;
  const groups = others.filter((c) => c.kind === "group" && matches(c));
  const between = others.filter((c) => c.kind === "bot-dm" && matches(c));
  const older = shared.filter(matches);
  const nothing = !shownRows.length && !groups.length && !between.length && !older.length;
  const noMatches = q && nothing;
  const more = (list: InboxQuery, name: string) => {
    if (list.isError) return <button className="py-2 text-sm text-accent" onClick={() => void list.refetch()}>Retry loading {name}</button>;
    return list.hasNextPage && <button aria-label={`Show more ${name}`} className="py-2 text-sm text-accent" disabled={list.isFetching} onClick={() => void list.fetchNextPage()}>Show more</button>;
  };
  if (!q && nothing && !showArchived && !Object.values(lists).some((list) => list.hasNextPage)) {
    return <p className="m-0 px-4 py-6 text-center text-[13px] text-subtle">No chats yet. Start one with +.</p>;
  }
  return (
    <SwipeList>
    <div className="flex flex-col gap-0.5 px-2 pb-4 pt-2 max-shell:px-0">
      {noMatches && <p className="px-4 text-sm text-subtle">No chats match “{search}”.{Object.values(lists).some((list) => list.hasNextPage) && " Search covers loaded chats only."}</p>}
      {(shownRows.length > 0 || showArchived) && groups.length + between.length + older.length > 0 && <SectionTitle first>Bots</SectionTitle>}
      {shownRows.map((r) => {
        const bot = r.bot;
        const row = <BotRow row={r} computer={bot ? computers.get(bot.id) : undefined} pathname={pathname} />;
        if (!bot) return <div key={r.conversation!.id}>{row}</div>;
        const manage = mayManage(bot.createdBy);
        return (
          <div key={bot.id} className="flex items-center">
            <SwipeRow
              id={bot.id}
              className="min-w-0 flex-1"
              actions={
                manage
                  ? [
                      { key: "delete", label: "Delete", tone: "delete", icon: <Icon.Trash size={20} strokeWidth={1.9} />, onSelect: () => setDeleting(bot) },
                      { key: "archive", label: "Archive", tone: "archive", icon: <Icon.Archive size={20} strokeWidth={1.9} />, onSelect: () => archive.mutate(bot) },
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
                    { label: "Bot details", onSelect: () => void navigate({ to: "/chats/bots/$botId", params: { botId: bot.id } }) },
                    { label: "Archive", onSelect: () => archive.mutate(bot) },
                    { label: "Delete permanently…", danger: true, separatorBefore: true, onSelect: () => setDeleting(bot) },
                  ]}
                />
              </div>
            )}
          </div>
        );
      })}
      {showArchived && <ArchivedLink count={archivedCount} />}
      {groups.length > 0 && <SectionTitle first={shownRows.length === 0}>Groups</SectionTitle>}
      {groups.map((c) => (
        <GroupRow key={c.id} c={c} bots={bots} />
      ))}
      {more(lists.personal, "chats")}
      {(between.length > 0 || lists.between.hasNextPage) && <SectionTitle>Between bots</SectionTitle>}
      {between.map((c) => (
        <GroupRow key={c.id} c={c} bots={bots} />
      ))}
      {more(lists.between, "chats between bots")}
      {(older.length > 0 || lists.shared.hasNextPage) && <SectionTitle first={shownRows.length + groups.length === 0}>Shared, from before accounts</SectionTitle>}
      {older.map((c) => (
        <GroupRow key={c.id} c={c} bots={bots} />
      ))}
      {more(lists.shared, "shared chats")}
    </div>
    <DeleteBotDialog bot={deleting ?? undefined} open={!!deleting} onClose={() => setDeleting(null)} onDeleted={() => void navigate({ to: "/chats" })} />
    </SwipeList>
  );
}

/** The last row of the bot section: how many bots are archived, opening their list. */
function ArchivedLink({ count }: { count: number }) {
  return (
    <Link to="/chats/archived" className={rowClass}>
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

/** A row's layout; `rowFrame` adds its hover and phone divider, which a row with a side link gets from its wrapper. */
const rowLayout =
  "flex w-full items-center gap-2.5 rounded-control px-2.5 py-2 text-left text-ink hover:no-underline " +
  "max-shell:min-h-[68px] max-shell:gap-3 max-shell:rounded-none max-shell:px-4";
const rowFrame = "hover:bg-sunken max-shell:border-b max-shell:border-line";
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
function BotRow({ row: { bot, conversation, requests }, computer, pathname }: { row: BotChat; computer?: Computer; pathname: string }) {
  const view = bot?.computer.enabled ? computerStateView[computer?.state ?? "stopped"] : null;
  const active = (!!conversation && pathname === `/chats/${conversation.id}`) || (!!bot && pathname === `/chats/bots/${bot.id}`);
  const working = useWorkingBots(conversation?.id ?? "").size > 0;
  const body = (
    <>
      {bot ? <BotAvatar color={bot.color} glyph={bot.glyph} className="max-shell:size-10 max-shell:rounded-panel" /> : <GroupAvatar />}
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex items-baseline justify-between gap-2">
          <strong className="mr-auto truncate font-semibold">{bot?.name ?? conversation?.title ?? "Deleted bot"}</strong>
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
          {conversation?.lastMessageAt && <time className="shrink-0 font-mono text-[12px] text-subtle">{shortWhen(conversation.lastMessageAt)}</time>}
        </span>
      </span>
    </>
  );
  const framed = !!bot && !!requests;
  const className = framed ? rowLayout : cn(rowClass, active && "bg-sunken");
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
  // The wrapper carries the row's divider and highlight so both read as one row.
  return (
    <div className={cn("flex min-w-0 items-center rounded-control max-shell:rounded-none", rowFrame, active && "bg-sunken")}>
      <div className="min-w-0 flex-1">{row}</div>
      <RequestsLink bot={bot} count={requests} />
    </div>
  );
}

function RequestsLink({ bot, count }: { bot: Bot; count: number }) {
  const label = count === 1 ? "1 request" : `${count} requests`;
  return (
    <Link
      to="/chats/bots/$botId"
      params={{ botId: bot.id }}
      hash="connections"
      aria-label={`${label} to talk with ${bot.name}. Answer in its details.`}
      title="Other people's bots want to talk with it. Answer in its details."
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

function GroupRow({ c, bots }: { c: Conversation; bots: ReadonlyMap<string, Bot> }) {
  const names = c.botIds.map((id) => bots.get(id)?.name).filter(Boolean).join(", ");
  return (
    <Link to="/chats/$conversationId" params={{ conversationId: c.id }} className={rowClass} activeProps={{ className: "bg-sunken", "aria-current": "page" }}>
      <GroupAvatar className="max-shell:size-10 max-shell:rounded-panel" />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex items-baseline justify-between gap-2">
          <strong className="mr-auto truncate font-semibold">{c.title || names || "Group"}</strong>
          <Badges chat={c} />
          {c.lastMessageAt && <time className="shrink-0 font-mono text-[12px] text-subtle">{shortWhen(c.lastMessageAt)}</time>}
        </span>
        <span className="truncate text-[13px] text-subtle max-shell:text-[14px]">{c.lastMessagePreview ?? names}</span>
      </span>
    </Link>
  );
}
