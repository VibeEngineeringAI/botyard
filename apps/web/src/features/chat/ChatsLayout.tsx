import { Link, Outlet, useRouterState } from "@tanstack/react-router";
import { useMemo, useState } from "react";
import type { Bot, Computer, Conversation } from "@botyard/core";
import { cn } from "../../lib/cn.ts";
import { shortWhen } from "../../lib/format.ts";
import { BotAvatar, EmptyState, GroupAvatar, Icon, IconButton, Input, QueryState, computerStateView, toneText } from "../../ui/index.ts";
import { useBots, useComputersByBot, useConversations } from "./hooks.ts";
import { NewChatDialog } from "./NewChatDialog.tsx";

/**
 * /chats: the 280px chat list column + the selected thread. On phones the
 * list and the thread are separate screens.
 */
export function ChatsLayout() {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const inThread = /^\/chats\/[^/]+/.test(pathname);
  return (
    <div className="flex min-w-0 flex-1">
      <div className={cn("w-full shrink-0 border-line shell:flex shell:w-[280px] shell:border-r", inThread ? "hidden" : "flex")}>
        <ChatList />
      </div>
      <div className={cn("min-w-0 flex-1", inThread ? "flex" : "hidden shell:flex")}>
        <Outlet />
      </div>
    </div>
  );
}

/** Shown in the main area on desktop when no chat is selected. */
export function ChatsIndex() {
  return (
    <main className="flex flex-1 items-center justify-center bg-ground">
      <EmptyState icon={<Icon.Chats />} title="Pick a chat">
        Choose a bot or group on the left, or start a new chat.
      </EmptyState>
    </main>
  );
}

function ChatList() {
  const conversations = useConversations();
  const bots = useBots();
  const computers = useComputersByBot();
  const [search, setSearch] = useState("");
  const [newOpen, setNewOpen] = useState(false);

  return (
    <aside aria-label="Chats" className="flex min-w-0 flex-1 flex-col bg-surface">
      <div className="flex min-h-14 items-center justify-between gap-2 border-b border-line px-4 max-shell:min-h-0 max-shell:border-b-0 max-shell:pb-2 max-shell:pt-3">
        <h2 className="m-0 font-display text-[18px] font-semibold max-shell:text-[26px] max-shell:leading-[1.15]">Chats</h2>
        <IconButton label="New chat" variant="secondary" className="max-shell:size-11" onClick={() => setNewOpen(true)}>
          <Icon.Plus size={16} />
        </IconButton>
      </div>
      <div className="px-4 pb-1 pt-3 max-shell:border-b max-shell:border-line max-shell:pb-3 max-shell:pt-1">
        <label htmlFor="chat-search" className="sr-only">
          Search chats
        </label>
        <Input id="chat-search" type="search" placeholder="Search chats" value={search} onChange={(e) => setSearch(e.target.value)} />
      </div>
      <nav aria-label="Conversations" className="min-h-0 flex-1 overflow-y-auto">
        <QueryState
          query={conversations}
          isEmpty={(d) => d.items.length === 0}
          empty={
            <EmptyState
              icon={<Icon.Chats />}
              title="No chats yet"
              action={
                <button type="button" className="text-[13px] font-medium text-accent hover:underline" onClick={() => setNewOpen(true)}>
                  Start a chat
                </button>
              }
            >
              {bots.data?.items.length === 0 ? "Create a bot first, then start a chat with it." : "Start a chat with one bot, or a group with several."}
            </EmptyState>
          }
        >
          {(data) => <Sections items={data.items} bots={bots.byId} computers={computers.byBot} search={search} />}
        </QueryState>
      </nav>
      <NewChatDialog open={newOpen} onClose={() => setNewOpen(false)} />
    </aside>
  );
}

function Sections({ items, bots, computers, search }: { items: Conversation[]; bots: ReadonlyMap<string, Bot>; computers: ReadonlyMap<string, Computer>; search: string }) {
  const q = search.trim().toLowerCase();
  const filtered = useMemo(
    () =>
      items.filter((c) => {
        if (!q) return true;
        const names = c.botIds.map((id) => bots.get(id)?.name ?? "").join(" ");
        return `${c.title} ${names} ${c.lastMessagePreview ?? ""}`.toLowerCase().includes(q);
      }),
    [items, bots, q],
  );
  const direct = filtered.filter((c) => c.kind === "direct");
  const groups = filtered.filter((c) => c.kind === "group");
  const between = filtered.filter((c) => c.kind === "bot-dm");
  if (filtered.length === 0) return <p className="m-0 px-4 py-6 text-center text-[13px] text-subtle">No chats match “{search}”.</p>;
  return (
    <div className="flex flex-col gap-0.5 px-2 pb-4 pt-2 max-shell:px-0">
      {direct.length > 0 && <SectionTitle first>Direct</SectionTitle>}
      {direct.map((c) => (
        <DirectRow key={c.id} c={c} bot={bots.get(c.botIds[0]!)} computer={computers.get(c.botIds[0]!)} />
      ))}
      {groups.length > 0 && <SectionTitle first={direct.length === 0}>Groups</SectionTitle>}
      {groups.map((c) => (
        <GroupRow key={c.id} c={c} bots={bots} />
      ))}
      {between.length > 0 && <SectionTitle>Between bots</SectionTitle>}
      {between.map((c) => (
        <GroupRow key={c.id} c={c} bots={bots} />
      ))}
    </div>
  );
}

function SectionTitle({ children, first }: { children: React.ReactNode; first?: boolean }) {
  return <p className={cn("m-0 px-2.5 pb-1 label-caps max-shell:px-4", first ? "pt-2" : "pt-4")}>{children}</p>;
}

const rowClass =
  "flex items-center gap-2.5 rounded-control px-2.5 py-2 text-ink hover:bg-sunken hover:no-underline " +
  "max-shell:min-h-[68px] max-shell:gap-3 max-shell:rounded-none max-shell:border-b max-shell:border-line max-shell:px-4";

function DirectRow({ c, bot, computer }: { c: Conversation; bot?: Bot; computer?: Computer }) {
  const view = bot?.computer.enabled ? computerStateView[computer?.state ?? "stopped"] : null;
  return (
    <Link to="/chats/$conversationId" params={{ conversationId: c.id }} className={rowClass} activeProps={{ className: "bg-sunken", "aria-current": "page" }}>
      {bot ? <BotAvatar color={bot.color} glyph={bot.glyph} className="max-shell:size-10 max-shell:rounded-panel" /> : <GroupAvatar />}
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex items-baseline justify-between gap-2">
          <strong className="truncate font-semibold">{bot?.name ?? c.title}</strong>
          {view ? (
            <span className={cn("inline-flex shrink-0 items-center gap-1.5 text-[12px] font-medium", toneText[view.tone])}>
              {view.label}
            </span>
          ) : (
            c.lastMessageAt && <time className="shrink-0 font-mono text-[12px] text-subtle">{shortWhen(c.lastMessageAt)}</time>
          )}
        </span>
        <span className="flex items-baseline justify-between gap-2">
          <span className="truncate text-[13px] text-subtle max-shell:text-[14px]">{c.lastMessagePreview ?? bot?.role ?? "No messages yet"}</span>
          {view && c.lastMessageAt && <time className="shrink-0 font-mono text-[12px] text-subtle">{shortWhen(c.lastMessageAt)}</time>}
        </span>
      </span>
    </Link>
  );
}

function GroupRow({ c, bots }: { c: Conversation; bots: ReadonlyMap<string, Bot> }) {
  const names = c.botIds.map((id) => bots.get(id)?.name).filter(Boolean).join(", ");
  return (
    <Link to="/chats/$conversationId" params={{ conversationId: c.id }} className={rowClass} activeProps={{ className: "bg-sunken", "aria-current": "page" }}>
      <GroupAvatar className="max-shell:size-10 max-shell:rounded-panel" />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex items-baseline justify-between gap-2">
          <strong className="truncate font-semibold">{c.title || names || "Group"}</strong>
          {c.lastMessageAt && <time className="shrink-0 font-mono text-[12px] text-subtle">{shortWhen(c.lastMessageAt)}</time>}
        </span>
        <span className="truncate text-[13px] text-subtle max-shell:text-[14px]">{c.lastMessagePreview ?? names}</span>
      </span>
    </Link>
  );
}
