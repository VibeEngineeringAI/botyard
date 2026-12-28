import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useMemo } from "react";
import type { Bot, PublicWebhookEndpoint, Routine } from "@botyard/core";
import { api } from "../../lib/api.ts";
import { cn } from "../../lib/cn.ts";
import { qk } from "../../lib/queryKeys.ts";
import { EmptyState, Icon, QueryState, StatusDot, toneText } from "../../ui/index.ts";
import { useBotMap } from "../computers/hooks.ts";
import { AutomationColumn, AutomationLayout, PickOne } from "../routines/AutomationColumn.tsx";
import { OwnedList, useOwnership } from "../routines/ownership.tsx";
import { schemeLabel } from "./model.ts";
import { useViewer } from "../../lib/viewer.tsx";
import { PublicUrlWarning } from "../settings/PublicUrlWarning.tsx";

/** Admins: who created someone else's endpoint. */
function CreatorLine({ createdBy }: { createdBy?: string }) {
  const owner = useOwnership(createdBy);
  return owner.othersItem ? <span className="truncate text-[12px] text-subtle">Created by {owner.creator}</span> : null;
}

/** /webhooks: the endpoint list column + the selected endpoint. Reached from the Routines column's tabs and from More. */
export function WebhooksPage() {
  return <AutomationLayout base="/webhooks" list={<EndpointList />} />;
}

export function WebhooksIndex() {
  return (
    <PickOne icon={<Icon.Webhooks />} title="Pick an endpoint">
      An endpoint is a URL other services post to. Each delivery runs a routine or messages a bot, once per idempotency key.
    </PickOne>
  );
}

/** What a target id resolves to. A missing id counts as deleted only when the list it is missing from is current. */
type Resolved<T> = { found: T } | "loading" | "failed" | "deleted";

/**
 * Where a lookup list stands. `absent` says what an id missing from a loaded
 * list means: the list may predate the endpoint list (an endpoint made since
 * then can point at a bot or routine made since then), be refetching, or have
 * failed its last refetch.
 */
export type Lookup<T> =
  | { state: "loading" }
  | { state: "failed" }
  | { state: "ready"; byId: ReadonlyMap<string, T>; absent: Exclude<Resolved<T>, { found: T }> };

export interface LookupQuery {
  data?: unknown;
  isError: boolean;
  isFetching: boolean;
  dataUpdatedAt: number;
}

/** `since`: when the endpoint list was fetched. */
export function lookupOf<T>(query: LookupQuery, byId: ReadonlyMap<string, T>, since: number): Lookup<T> {
  if (query.data === undefined) return query.isError ? { state: "failed" } : { state: "loading" };
  const absent = query.isFetching ? "loading" : query.dataUpdatedAt >= since ? "deleted" : query.isError ? "failed" : "loading";
  return { state: "ready", byId, absent };
}

function resolve<T>(lookup: Lookup<T>, id: string): Resolved<T> {
  if (lookup.state !== "ready") return lookup.state;
  const found = lookup.byId.get(id);
  return found ? { found } : lookup.absent;
}

export function targetSummary(e: PublicWebhookEndpoint, bots: Lookup<Bot>, routines: Lookup<Routine>): string {
  if (e.target.type === "routine") {
    const r = resolve(routines, e.target.routineId);
    if (r === "loading") return "Routine · loading name…";
    if (r === "failed") return "Routine · name unavailable";
    if (r === "deleted") return "Missing routine";
    const bot = resolve(bots, r.found.botId);
    return `${typeof bot === "object" ? `${bot.found.name} · ` : ""}${r.found.name}`;
  }
  const bot = resolve(bots, e.target.botId);
  const name =
    bot === "loading" ? "Bot · loading name…"
    : bot === "failed" ? "Bot · name unavailable"
    : bot === "deleted" ? "Deleted bot"
    : bot.found.name;
  return `${name} · direct prompt`;
}

/** Ids the endpoints point at, for checking the lookup lists cover them. */
function targetIds(items: readonly PublicWebhookEndpoint[]) {
  return {
    bots: items.flatMap((e) => (e.target.type === "bot" ? [e.target.botId] : [])),
    routines: items.flatMap((e) => (e.target.type === "routine" ? [e.target.routineId] : [])),
  };
}

function EndpointList() {
  const { isAdmin } = useViewer();
  // Chat can create an endpoint in another tab. The workspace event stream has no endpoint-change event.
  const endpoints = useQuery({ queryKey: qk.webhooks.list, queryFn: api.webhooks.list, refetchOnMount: "always", refetchInterval: 30_000 });
  const routines = useQuery({ queryKey: qk.routines.list, queryFn: api.routines.list });
  const botQuery = useBotMap();
  const routineMap = useMemo(() => new Map((routines.data?.items ?? []).map((r) => [r.id, r])), [routines.data]);
  const since = endpoints.dataUpdatedAt;
  const bots = lookupOf(botQuery, botQuery.byId, since);
  const routineLookup = lookupOf(routines, routineMap, since);

  // An endpoint newer than the cached bot or routine list may point at
  // something that list has never seen: fetch the list again once before
  // calling the target deleted.
  const { refetch: refetchBots } = botQuery;
  const { refetch: refetchRoutines } = routines;
  const ids = useMemo(() => targetIds(endpoints.data?.items ?? []), [endpoints.data]);
  const staleBots = bots.state === "ready" && bots.absent === "loading" && !botQuery.isFetching && ids.bots.some((id) => !bots.byId.has(id));
  const staleRoutines =
    routineLookup.state === "ready" && routineLookup.absent === "loading" && !routines.isFetching && ids.routines.some((id) => !routineLookup.byId.has(id));
  useEffect(() => {
    if (staleBots) void refetchBots();
  }, [staleBots, refetchBots]);
  useEffect(() => {
    if (staleRoutines) void refetchRoutines();
  }, [staleRoutines, refetchRoutines]);

  return (
    <AutomationColumn
      title="Webhooks"
      label="Webhook endpoints"
      action={
        <Link to="/webhooks/new" className="inline-flex h-[30px] items-center gap-1.5 rounded-control border border-line bg-surface px-2.5 text-[13px] font-medium text-ink hover:bg-sunken hover:no-underline touch-target">
          <Icon.Plus size={14} /> New endpoint
        </Link>
      }
    >
      <QueryState
        query={endpoints}
        isEmpty={(d) => d.items.length === 0}
        empty={
          <EmptyState icon={<Icon.Webhooks />} title="No endpoints yet" action={<Link to="/webhooks/new">Create an endpoint</Link>}>
            Give GitHub, Stripe or any service a URL that runs one of your routines.
          </EmptyState>
        }
      >
        {(d) => (
          <>
            {d.items[0] && <PublicUrlWarning url={d.items[0].url} isAdmin={isAdmin} className="mx-2.5 mb-2 max-shell:mx-4 max-shell:mt-2" />}
            <OwnedList
              base="/webhooks"
              label="Endpoints"
              items={[...d.items].sort((a, b) => a.name.localeCompare(b.name))}
              render={(e) => (
                  <li key={e.id}>
                    <Link
                      to="/webhooks/$endpointId"
                      params={{ endpointId: e.id }}
                      className="flex flex-col gap-0.5 rounded-control px-2.5 py-2 text-ink hover:bg-sunken hover:no-underline max-shell:rounded-none max-shell:border-b max-shell:border-line max-shell:px-4 max-shell:py-3"
                      activeProps={{ className: "bg-sunken", "aria-current": "page" }}
                    >
                      <span className="flex items-center gap-2">
                        <strong className="min-w-0 flex-1 truncate font-semibold">{e.name}</strong>
                        <span className={cn("inline-flex items-center gap-1 text-[12px]", e.enabled ? toneText.ready : toneText.idle)}>
                          <StatusDot hollow={!e.enabled} />
                          {e.enabled ? "On" : "Off"}
                        </span>
                      </span>
                      <span className="truncate font-mono text-[12px] text-subtle">/hooks/{e.id}</span>
                      <span className="truncate text-[12px] text-subtle">
                        {e.id.startsWith("hook_bot_") && "Bot-created · "}{schemeLabel(e.signature.scheme)} · {targetSummary(e, bots, routineLookup)}
                      </span>
                      <CreatorLine createdBy={e.createdBy} />
                    </Link>
                  </li>
              )}
            />
          </>
        )}
      </QueryState>
    </AutomationColumn>
  );
}
