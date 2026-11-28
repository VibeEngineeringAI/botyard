import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { Bot, PublicWebhookEndpoint, Routine } from "@botyard/core";
import { api } from "../../lib/api.ts";
import { cn } from "../../lib/cn.ts";
import { qk } from "../../lib/queryKeys.ts";
import { EmptyState, Icon, QueryState, StatusDot, toneText } from "../../ui/index.ts";
import { useBotMap } from "../computers/hooks.ts";
import { AutomationColumn, AutomationLayout, PickOne } from "../routines/AutomationColumn.tsx";
import { OwnedList, useOwnership } from "../routines/ownership.tsx";
import { schemeLabel } from "./model.ts";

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

export function targetSummary(e: PublicWebhookEndpoint, bots: ReadonlyMap<string, Bot>, routines: ReadonlyMap<string, Routine>): string {
  if (e.target.type === "routine") {
    const r = routines.get(e.target.routineId);
    const bot = r && bots.get(r.botId);
    return r ? `${bot ? `${bot.name} · ` : ""}${r.name}` : "Missing routine";
  }
  return `${bots.get(e.target.botId)?.name ?? "Deleted bot"} · direct prompt`;
}

function EndpointList() {
  // Chat can create an endpoint in another tab. The workspace event stream has no endpoint-change event.
  const endpoints = useQuery({ queryKey: qk.webhooks.list, queryFn: api.webhooks.list, refetchOnMount: "always", refetchInterval: 30_000 });
  const routines = useQuery({ queryKey: qk.routines.list, queryFn: api.routines.list });
  const { byId: bots } = useBotMap();
  const routineMap = new Map((routines.data?.items ?? []).map((r) => [r.id, r]));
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
                      {e.id.startsWith("hook_bot_") && "Bot-created · "}{schemeLabel(e.signature.scheme)} · {targetSummary(e, bots, routineMap)}
                    </span>
                    <CreatorLine createdBy={e.createdBy} />
                  </Link>
                </li>
            )}
          />
        )}
      </QueryState>
    </AutomationColumn>
  );
}
