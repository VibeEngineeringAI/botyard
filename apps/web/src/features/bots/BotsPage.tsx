import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, Outlet, useNavigate, useRouterState } from "@tanstack/react-router";
import { useMemo, useState } from "react";
import type { Bot, Computer, ModelPolicy, PublicProvider } from "@botyard/core";
import { api, errorMessage } from "../../lib/api.ts";
import { cn } from "../../lib/cn.ts";
import { BREAKPOINTS, useMediaQuery } from "../../lib/media.ts";
import { qk } from "../../lib/queryKeys.ts";
import { useViewer } from "../../lib/viewer.tsx";
import {
  BotAvatar,
  ColumnHeader,
  EmptyState,
  Icon,
  IconButton,
  Input,
  Menu,
  QueryState,
  SwipeList,
  SwipeRow,
  computerStateView,
  toneText,
  useToast,
} from "../../ui/index.ts";
import { activeBots, DeleteBotDialog, useBotArchive } from "./archive.tsx";
import { ArchivedColumn } from "./ArchivedBots.tsx";

/**
 * /bots: the 280px roster column + the selected bot's editor (or the new-bot
 * form). On phones the roster and the editor are separate screens.
 */
export function BotsPage() {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const onArchived = /^\/bots\/archived(\/|$)/.test(pathname);
  const inDetail = onArchived ? /^\/bots\/archived\/[^/]+/.test(pathname) : /^\/bots\/[^/]+/.test(pathname);
  return (
    <div className="flex min-w-0 flex-1">
      <div className={cn("w-full shrink-0 border-line shell:flex shell:w-[280px] shell:border-r", inDetail ? "hidden" : "flex")}>
        {onArchived ? <ArchivedColumn /> : <BotRoster />}
      </div>
      <div className={cn("min-w-0 flex-1", inDetail ? "flex" : "hidden shell:flex")}>
        <Outlet />
      </div>
    </div>
  );
}

/** Shown beside the roster on desktop when no bot is selected. */
export function BotsIndex() {
  const { isAdmin } = useViewer();
  return (
    <main className="flex flex-1 items-center justify-center bg-ground">
      <EmptyState
        icon={<Icon.Bots />}
        title="Pick a bot"
        action={
          <Link to="/bots/new" className="text-[13px] font-medium">
            Create a new bot
          </Link>
        }
      >
        {isAdmin ? "Choose a bot on the left to change its name, models and computer." : "Choose a bot on the left to change its name and computer."}
      </EmptyState>
    </main>
  );
}

function BotRoster() {
  const { isAdmin } = useViewer();
  const bots = useQuery({ queryKey: qk.bots.list, queryFn: api.bots.list });
  // Admin-only routes: members never request them and never see model details.
  const providers = useQuery({ queryKey: qk.providers.all, queryFn: api.providers.list, enabled: isAdmin });
  const policies = useQuery({ queryKey: qk.models.policies, queryFn: api.models.policies, enabled: isAdmin, retry: false });
  const computers = useQuery({ queryKey: qk.computers.list, queryFn: api.computers.list, retry: false });
  const [search, setSearch] = useState("");
  const active = useMemo(() => activeBots(bots.data?.items ?? []), [bots.data]);
  const archivedCount = (bots.data?.items.length ?? 0) - active.length;
  const providerById = useMemo(() => new Map((providers.data?.items ?? []).map((p) => [p.id, p])), [providers.data]);
  const policyById = useMemo(() => new Map((policies.data?.items ?? []).map((p) => [p.id, p])), [policies.data]);
  const computerByBot = useMemo(() => new Map((computers.data?.items ?? []).map((c) => [c.botId, c])), [computers.data]);

  return (
    <aside aria-label="Bot roster" className="flex min-w-0 flex-1 flex-col bg-surface">
      <ColumnHeader
        title="Bots"
        action={
          <Link
          to="/bots/new"
          className="inline-flex h-8 items-center gap-1.5 rounded-control border border-line bg-surface px-2.5 text-[13px] font-medium text-ink hover:bg-sunken hover:no-underline max-shell:h-11 max-shell:px-3.5"
        >
          <Icon.Plus size={14} />
          New bot
        </Link>
        }
      />
      {/* Stays while it holds a search, so a filter is never applied without its box. */}
      {(active.length > 5 || search !== "") && (
        <div className="px-4 pb-1 pt-3 max-shell:border-b max-shell:border-line max-shell:pb-3 max-shell:pt-1">
          <label htmlFor="bot-search" className="sr-only">
            Search bots
          </label>
          <Input id="bot-search" type="search" placeholder="Search bots" value={search} onChange={(e) => setSearch(e.target.value)} />
        </div>
      )}
      <nav aria-label="Bots" className="min-h-0 flex-1 overflow-y-auto">
        <QueryState
          query={bots}
          isEmpty={(d) => d.items.length === 0}
          empty={
            <EmptyState
              icon={<Icon.Bots />}
              title="No bots yet"
              action={
                <Link to="/bots/new" className="text-[13px] font-medium">
                  Create your first bot
                </Link>
              }
            >
              {isAdmin ? "A bot is a named assistant with its own model, purpose and computer. Name one and it asks what you need." : "A bot is a named assistant with its own purpose and computer. Name one and it asks what you need."}
            </EmptyState>
          }
        >
          {() => (
            <>
              {active.length === 0 ? (
                <EmptyState
                  icon={<Icon.Bots />}
                  title="No active bots"
                  action={
                    <Link to="/bots/new" className="text-[13px] font-medium">
                      Create a bot
                    </Link>
                  }
                >
                  Every bot here is archived. Restore one from the Archived list, or create a new one.
                </EmptyState>
              ) : (
                <RosterList bots={active} models={isAdmin ? { providers: providerById, policies: policyById } : undefined} computers={computerByBot} search={search} />
              )}
              {archivedCount > 0 && <ArchivedLink count={archivedCount} />}
            </>
          )}
        </QueryState>
      </nav>
    </aside>
  );
}

/** What admins see about models. Absent for members. */
interface ModelInfo {
  providers: ReadonlyMap<string, PublicProvider>;
  policies: ReadonlyMap<string, ModelPolicy>;
}

function RosterList({ bots, models, computers, search }: { bots: Bot[]; models?: ModelInfo; computers: ReadonlyMap<string, Computer>; search: string }) {
  const wide = useMediaQuery(BREAKPOINTS.shell);
  const { mayManage } = useViewer();
  const { archive } = useBotArchive();
  const [deleting, setDeleting] = useState<Bot | null>(null);
  const message = useMessageBot();
  const q = search.trim().toLowerCase();
  const haystack = (b: Bot) => `${b.name} ${b.role} ${models ? modelText(b, models) : ""}`.toLowerCase();
  const shown = q ? bots.filter((b) => haystack(b).includes(q)) : bots;
  if (shown.length === 0) return <p className="m-0 px-4 py-6 text-center text-[13px] text-subtle">No bots match “{search}”.</p>;
  return (
    <SwipeList>
      <ul className="m-0 flex list-none flex-col gap-0.5 p-2 max-shell:p-0">
        {shown.map((b) => {
          const manage = mayManage(b.createdBy);
          return (
            <li key={b.id} className="group relative">
              <SwipeRow
                id={b.id}
                actions={
                  manage
                    ? [
                        { key: "delete", label: "Delete", tone: "delete", icon: <Icon.Trash size={20} strokeWidth={1.9} />, onSelect: () => setDeleting(b) },
                        { key: "archive", label: "Archive", tone: "archive", icon: <Icon.Archive size={20} strokeWidth={1.9} />, onSelect: () => archive.mutate(b) },
                      ]
                    : []
                }
              >
                <RosterRow bot={b} models={models} computer={computers.get(b.id)} hasMenu={manage && wide} />
              </SwipeRow>
              {manage && wide && (
                <div className="absolute right-1.5 top-1.5 opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 has-[[aria-expanded=true]]:opacity-100">
                  <Menu
                    trigger={
                      <IconButton label={`Actions for ${b.name}`} size="sm">
                        <Icon.More size={16} />
                      </IconButton>
                    }
                    items={[
                      { label: `Message ${b.name}`, onSelect: () => message.mutate(b) },
                      { label: "Archive", onSelect: () => archive.mutate(b) },
                      { label: "Delete permanently…", danger: true, separatorBefore: true, onSelect: () => setDeleting(b) },
                    ]}
                  />
                </div>
              )}
            </li>
          );
        })}
      </ul>
      <DeleteBotDialog bot={deleting ?? undefined} open={!!deleting} onClose={() => setDeleting(null)} />
    </SwipeList>
  );
}

/** Opens (or starts) the direct chat with a bot. */
function useMessageBot() {
  const client = useQueryClient();
  const navigate = useNavigate();
  const toast = useToast();
  return useMutation({
    // The server returns the existing direct chat with this bot when there is one.
    mutationFn: (bot: Bot) => api.conversations.create({ kind: "direct", botIds: [bot.id] }),
    onSuccess: (c) => {
      void client.invalidateQueries({ queryKey: qk.conversations.list });
      void navigate({ to: "/chats/$conversationId", params: { conversationId: c.id } });
    },
    onError: (err) => toast.error(errorMessage(err)),
  });
}

/** The last row of the roster: how many bots are archived, opening their list. */
function ArchivedLink({ count }: { count: number }) {
  return (
    <div className="px-2 pb-2 max-shell:p-0">
      <Link
        to="/bots/archived"
        className={cn(
          "flex min-h-10 items-center gap-2.5 rounded-control px-2.5 text-ink hover:bg-sunken hover:no-underline",
          "max-shell:min-h-14 max-shell:gap-3 max-shell:rounded-none max-shell:border-b max-shell:border-line max-shell:px-4",
        )}
      >
        <span className="flex w-8 justify-center text-subtle max-shell:w-10">
          <Icon.Archive size={20} strokeWidth={1.8} />
        </span>
        <span className="flex-1 font-medium">Archived</span>
        <span className="font-mono text-[13px] text-subtle">{count}</span>
        <Icon.ChevronRight size={16} className="text-subtle" />
      </Link>
    </div>
  );
}

/** The policy's name, or the pinned model's slug. */
function modelText(bot: Bot, models: ModelInfo): string {
  if (bot.modelPolicyId) return models.policies.get(bot.modelPolicyId)?.name ?? "Missing policy";
  if (bot.routing) return bot.routing.primary.model;
  const fallback = [...models.policies.values()].find((p) => p.isDefault);
  return fallback ? `${fallback.name} (default)` : "Default policy";
}

function RosterRow({ bot, models, computer, hasMenu }: { bot: Bot; models?: ModelInfo; computer?: Computer; hasMenu?: boolean }) {
  const view = bot.computer.enabled ? computerStateView[computer?.state ?? "stopped"] : computerStateView.none;
  return (
    <Link
      to="/bots/$botId"
      params={{ botId: bot.id }}
      className={cn(
        "flex items-start gap-2.5 rounded-control px-2.5 py-2 text-ink hover:bg-sunken hover:no-underline",
        "max-shell:min-h-[72px] max-shell:gap-3 max-shell:rounded-none max-shell:border-b max-shell:border-line max-shell:px-4 max-shell:py-3",
      )}
      activeProps={{ className: "bg-sunken", "aria-current": "page" }}
    >
      <BotAvatar color={bot.color} glyph={bot.glyph} className="max-shell:size-10 max-shell:rounded-panel" />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex items-baseline justify-between gap-2">
          <strong className="truncate font-semibold">{bot.name}</strong>
          <span className={cn("shrink-0 text-[12px] font-medium", toneText[view.tone], hasMenu && "group-focus-within:invisible group-hover:invisible")}>{view.label}</span>
        </span>
        {bot.role && <span className="truncate text-[13px] text-subtle">{bot.role}</span>}
        {models && <ModelLine bot={bot} models={models} />}
      </span>
    </Link>
  );
}

function ModelLine({ bot, models }: { bot: Bot; models: ModelInfo }) {
  const pinned = !bot.modelPolicyId && bot.routing;
  if (!pinned) {
    return (
      <span className="flex items-baseline gap-1.5 text-[12px] text-subtle">
        <span className="shrink-0">Policy</span>
        <span className="min-w-0 truncate">{modelText(bot, models)}</span>
      </span>
    );
  }
  const provider = models.providers.get(pinned.primary.provider);
  const fallbacks = pinned.fallbacks.length;
  return (
    <span className="flex items-baseline gap-1.5 text-[12px] text-subtle">
      <span className="min-w-0 truncate font-mono">{pinned.primary.model}</span>
      {provider && provider.kind !== "openrouter" && <span className="shrink-0">· {provider.name}</span>}
      {fallbacks > 0 && (
        <span className="shrink-0 font-mono" title={`${fallbacks} fallback model${fallbacks === 1 ? "" : "s"}`}>
          +{fallbacks}
          <span className="sr-only"> fallback{fallbacks === 1 ? "" : "s"}</span>
        </span>
      )}
    </span>
  );
}
