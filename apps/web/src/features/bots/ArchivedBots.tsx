/**
 * /chats/archived: the archived bots in the chat list's column, each with how long
 * until it is deleted for good. Everyone sees the list (they may have chats with
 * these bots); only a bot's creator or an admin may restore or delete it.
 */
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import { useMemo, useState } from "react";
import type { Bot } from "@botyard/core";
import { isArchived } from "@botyard/core/rules";
import { api } from "../../lib/api.ts";
import { cn } from "../../lib/cn.ts";
import { qk } from "../../lib/queryKeys.ts";
import { useViewer } from "../../lib/viewer.tsx";
import { BREAKPOINTS, useMediaQuery } from "../../lib/media.ts";
import { BotAvatar, EmptyState, Icon, IconButton, Menu, QueryState, SwipeList, SwipeRow } from "../../ui/index.ts";
import { useNow } from "../chat/hooks.ts";
import { archivedByLine, daysLeftLabel, deletedInLabel, DeleteBotDialog, purgeSoon, restoreHint, RETENTION_DAYS, useBotArchive, useBotLifecycle } from "./archive.tsx";

export function ArchivedColumn() {
  const bots = useQuery({ queryKey: qk.bots.list, queryFn: api.bots.list });
  const archived = useMemo(
    () => (bots.data?.items ?? []).filter(isArchived).sort((a, b) => (b.archived?.at ?? 0) - (a.archived?.at ?? 0)),
    [bots.data],
  );
  return (
    <aside aria-label="Archived bots" className="flex min-w-0 flex-1 flex-col bg-surface">
      <div className="flex min-h-14 shrink-0 items-center gap-1 border-b border-line px-2 shell:h-14 max-shell:hidden">
        <Link to="/chats" aria-label="Back to chats" className="flex size-9 items-center justify-center rounded-control text-ink hover:bg-sunken">
          <Icon.Back size={18} />
        </Link>
        <h2 className="m-0 truncate font-display text-[18px] font-semibold">Archived</h2>
      </div>
      <div className="flex flex-col gap-1 px-4 pb-3 pt-1.5 shell:hidden">
        <Link to="/chats" className="-ml-2.5 inline-flex h-11 items-center gap-0.5 self-start px-2.5 text-[15px] text-accent hover:no-underline">
          <Icon.Back size={18} />
          Chats
        </Link>
        <h2 className="m-0 font-display text-[26px] font-semibold leading-[1.15]">Archived</h2>
      </div>
      <p className="m-0 px-4 pb-3 text-[13px] text-subtle shell:pt-3">
        Archived bots don't answer, run routines or keep a computer running. Each one is deleted for good {RETENTION_DAYS} days after it was archived.
      </p>
      <nav aria-label="Archived bot list" className="min-h-0 flex-1 overflow-y-auto max-shell:border-t max-shell:border-line">
        <QueryState query={bots}>
          {() => (archived.length === 0 ? <p className="m-0 px-6 py-12 text-center text-[14px] text-subtle">Nothing archived.</p> : <ArchivedList bots={archived} />)}
        </QueryState>
      </nav>
    </aside>
  );
}

function ArchivedList({ bots }: { bots: Bot[] }) {
  const { mayManage } = useViewer();
  const navigate = useNavigate();
  const pathname = useRouterState({ select: (st) => st.location.pathname });
  // Deleting the bot whose details are open beside the list: its address would lead nowhere.
  const leaveIfOpen = (b: Bot) => {
    if (pathname === `/chats/bots/${b.id}/advanced`) void navigate({ to: "/chats/archived" });
  };
  const [deleting, setDeleting] = useState<Bot | null>(null);
  const now = useNow(60_000);
  const wide = useMediaQuery(BREAKPOINTS.shell);
  return (
    <SwipeList>
      <ul className="m-0 flex list-none flex-col gap-0.5 p-2 max-shell:p-0">
        {bots.map((b) => (
          <ArchivedListItem key={b.id} bot={b} now={now} manage={mayManage(b.createdBy)} wide={wide} onDelete={setDeleting} />
        ))}
      </ul>
      <DeleteBotDialog bot={deleting ?? undefined} open={!!deleting} onClose={() => setDeleting(null)} onDeleted={leaveIfOpen} />
    </SwipeList>
  );
}

function ArchivedListItem({
  bot,
  now,
  manage,
  wide,
  onDelete,
}: {
  bot: Bot;
  now: number;
  manage: boolean;
  wide: boolean;
  onDelete: (bot: Bot) => void;
}) {
  const { restore } = useBotArchive();
  const pending = useBotLifecycle(bot.id);
  return (
    <li className="group relative">
      <SwipeRow
        id={bot.id}
        actions={
          manage
            ? [
                { key: "delete", label: "Delete", tone: "delete", icon: <Icon.Trash size={20} strokeWidth={1.9} />, onSelect: () => onDelete(bot) },
                { key: "restore", label: "Restore", tone: "restore", icon: <Icon.Restore size={20} strokeWidth={1.9} />, onSelect: () => restore.mutate({ bot }) },
              ]
            : []
        }
      >
        <ArchivedRow bot={bot} now={now} manage={manage} hasMenu={manage && wide} />
      </SwipeRow>
      {manage && wide && (
        <div className="absolute right-1.5 top-1.5 opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 has-[[aria-expanded=true]]:opacity-100">
          <Menu
            trigger={
              <IconButton label={`Actions for ${bot.name}`} size="sm">
                <Icon.More size={16} />
              </IconButton>
            }
            items={[
              { label: `Restore ${bot.name}`, disabled: !!pending, onSelect: () => restore.mutate({ bot }) },
              { label: "Delete now…", danger: true, separatorBefore: true, onSelect: () => onDelete(bot) },
            ]}
          />
        </div>
      )}
    </li>
  );
}

function ArchivedRow({ bot, now, manage, hasMenu }: { bot: Bot; now: number; manage: boolean; hasMenu: boolean }) {
  const { user } = useViewer();
  const soon = purgeSoon(bot, now);
  return (
    <Link
      to="/chats/bots/$botId/advanced"
      params={{ botId: bot.id }}
      className={cn(
        "flex items-start gap-2.5 rounded-control px-2.5 py-2 text-ink hover:bg-sunken hover:no-underline",
        "max-shell:min-h-[74px] max-shell:gap-3 max-shell:rounded-none max-shell:border-b max-shell:border-line max-shell:px-4 max-shell:py-3",
      )}
      activeProps={{ className: "bg-sunken", "aria-current": "page" }}
    >
      <BotAvatar color={bot.color} glyph={bot.glyph} className="opacity-50 max-shell:size-10 max-shell:rounded-panel" />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex items-baseline justify-between gap-2">
          <strong className="truncate font-semibold">{bot.name}</strong>
          <span className={cn("shrink-0 text-[12px] font-semibold", soon ? "text-danger" : "text-subtle", hasMenu && "group-focus-within:invisible group-hover:invisible")}>
            <span className="max-shell:hidden">{daysLeftLabel(bot, now)}</span>
            <span className="shell:hidden">{deletedInLabel(bot, now)}</span>
          </span>
        </span>
        <span className="truncate text-[13px] text-subtle">{archivedByLine(bot, user.id, now)}</span>
        {!manage && <span className="text-[12px] text-subtle">{restoreHint(bot)}</span>}
      </span>
    </Link>
  );
}

/** Beside the archived list on desktop when none is selected. */
export function ArchivedIndex() {
  return (
    <main className="flex flex-1 items-center justify-center bg-ground">
      <EmptyState icon={<Icon.Archive />} title="Pick an archived bot">
        Choose one on the left to see what is paused, restore it or delete it now.
      </EmptyState>
    </main>
  );
}
