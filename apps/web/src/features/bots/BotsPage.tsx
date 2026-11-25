import { useQuery } from "@tanstack/react-query";
import { Link, Outlet, useRouterState } from "@tanstack/react-router";
import { useMemo, useState } from "react";
import type { Bot, Computer, PublicProvider } from "@botyard/core";
import { api } from "../../lib/api.ts";
import { cn } from "../../lib/cn.ts";
import { qk } from "../../lib/queryKeys.ts";
import { BotAvatar, EmptyState, Icon, Input, QueryState, computerStateView, toneText } from "../../ui/index.ts";

/**
 * /bots: the 280px roster column + the selected bot's editor (or the new-bot
 * form). On phones the roster and the editor are separate screens.
 */
export function BotsPage() {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const inDetail = /^\/bots\/[^/]+/.test(pathname);
  return (
    <div className="flex min-w-0 flex-1">
      <div className={cn("w-full shrink-0 border-line shell:flex shell:w-[280px] shell:border-r", inDetail ? "hidden" : "flex")}>
        <BotRoster />
      </div>
      <div className={cn("min-w-0 flex-1", inDetail ? "flex" : "hidden shell:flex")}>
        <Outlet />
      </div>
    </div>
  );
}

/** Shown beside the roster on desktop when no bot is selected. */
export function BotsIndex() {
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
        Choose a bot on the left to change its instructions, models and computer.
      </EmptyState>
    </main>
  );
}

function BotRoster() {
  const bots = useQuery({ queryKey: qk.bots.list, queryFn: api.bots.list });
  const providers = useQuery({ queryKey: qk.providers.all, queryFn: api.providers.list });
  const computers = useQuery({ queryKey: qk.computers.list, queryFn: api.computers.list, retry: false });
  const [search, setSearch] = useState("");
  const providerById = useMemo(() => new Map((providers.data?.items ?? []).map((p) => [p.id, p])), [providers.data]);
  const computerByBot = useMemo(() => new Map((computers.data?.items ?? []).map((c) => [c.botId, c])), [computers.data]);

  return (
    <aside aria-label="Bot roster" className="flex min-w-0 flex-1 flex-col bg-surface">
      <div className="flex min-h-14 items-center justify-between gap-2 border-b border-line px-4 max-shell:min-h-0 max-shell:border-b-0 max-shell:pb-2 max-shell:pt-3">
        <h2 className="m-0 font-display text-[18px] font-semibold max-shell:text-[26px] max-shell:leading-[1.15]">Bots</h2>
        <Link
          to="/bots/new"
          className="inline-flex h-8 items-center gap-1.5 rounded-control border border-line bg-surface px-2.5 text-[13px] font-medium text-ink hover:bg-sunken hover:no-underline max-shell:h-11 max-shell:px-3.5"
        >
          <Icon.Plus size={14} />
          New bot
        </Link>
      </div>
      {(bots.data?.items.length ?? 0) > 5 && (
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
              A bot is a named assistant with its own model, instructions and computer.
            </EmptyState>
          }
        >
          {(data) => <RosterList bots={data.items} providers={providerById} computers={computerByBot} search={search} />}
        </QueryState>
      </nav>
    </aside>
  );
}

function RosterList({
  bots,
  providers,
  computers,
  search,
}: {
  bots: Bot[];
  providers: ReadonlyMap<string, PublicProvider>;
  computers: ReadonlyMap<string, Computer>;
  search: string;
}) {
  const q = search.trim().toLowerCase();
  const shown = q ? bots.filter((b) => `${b.name} ${b.role} ${b.routing.primary.model}`.toLowerCase().includes(q)) : bots;
  if (shown.length === 0) return <p className="m-0 px-4 py-6 text-center text-[13px] text-subtle">No bots match “{search}”.</p>;
  return (
    <ul className="m-0 flex list-none flex-col gap-0.5 p-2 max-shell:p-0">
      {shown.map((b) => (
        <li key={b.id}>
          <RosterRow bot={b} provider={providers.get(b.routing.primary.provider)} computer={computers.get(b.id)} />
        </li>
      ))}
    </ul>
  );
}

function RosterRow({ bot, provider, computer }: { bot: Bot; provider?: PublicProvider; computer?: Computer }) {
  const view = bot.computer.enabled ? computerStateView[computer?.state ?? "stopped"] : computerStateView.none;
  const fallbacks = bot.routing.fallbacks.length;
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
          <span className={cn("shrink-0 text-[12px] font-medium", toneText[view.tone])}>{view.label}</span>
        </span>
        {bot.role && <span className="truncate text-[13px] text-subtle">{bot.role}</span>}
        <span className="flex items-baseline gap-1.5 text-[12px] text-subtle">
          <span className="min-w-0 truncate font-mono">{bot.routing.primary.model}</span>
          {provider && provider.kind !== "openrouter" && <span className="shrink-0">· {provider.name}</span>}
          {fallbacks > 0 && (
            <span className="shrink-0 font-mono" title={`${fallbacks} fallback model${fallbacks === 1 ? "" : "s"}`}>
              +{fallbacks}
              <span className="sr-only"> fallback{fallbacks === 1 ? "" : "s"}</span>
            </span>
          )}
        </span>
      </span>
    </Link>
  );
}
