import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { Bot, PublicWebhookEndpoint, Routine } from "@botyard/core";
import { api, errorMessage } from "../../lib/api.ts";
import { qk } from "../../lib/queryKeys.ts";
import { useViewer } from "../../lib/viewer.tsx";
import { Button, Icon, Pill, Skeleton } from "../../ui/index.ts";
import { useRoutines } from "../chat/hooks.ts";
import { formatDateTime } from "../../lib/time.ts";
import { PublicUrlWarning } from "../settings/PublicUrlWarning.tsx";

/** Both bot views use the permission-filtered endpoint list and the same target matching. */
export function BotWebhooks({ bot }: { bot: Bot }) {
  const routines = useRoutines();
  const { isAdmin } = useViewer();
  const webhooks = useQuery({ queryKey: qk.webhooks.list, queryFn: api.webhooks.list });

  const botRoutinesById = useMemo(() => {
    const map = new Map<string, Routine>();
    for (const r of routines.data?.items ?? []) {
      if (r.botId === bot.id) map.set(r.id, r);
    }
    return map;
  }, [routines.data, bot.id]);

  const hasRoutineTargets = useMemo(
    () => (webhooks.data?.items ?? []).some((w) => w.target.type === "routine"),
    [webhooks.data],
  );

  const items = useMemo(
    () =>
      (webhooks.data?.items ?? []).filter((w) =>
        w.target.type === "bot" ? w.target.botId === bot.id : botRoutinesById.has(w.target.routineId),
      ),
    [webhooks.data, bot.id, botRoutinesById],
  );

  const waitingForRoutines = routines.isPending && hasRoutineTargets;
  const routineMatchUnavailable = routines.isError && !routines.data && hasRoutineTargets;

  return (
    <>
      <AddWebhookLinks botId={bot.id} />
      {webhooks.isPending || waitingForRoutines ? (
        <div className="flex flex-col gap-2.5">
          <Skeleton className="h-4 w-40" />
          <Skeleton className="h-3.5 w-56" />
        </div>
      ) : webhooks.isError && !webhooks.data ? (
        <WebhookError
          message={`Couldn't load webhooks. ${errorMessage(webhooks.error)}`}
          onRetry={() => void webhooks.refetch()}
        />
      ) : items.length === 0 && !routineMatchUnavailable ? (
        <p className="m-0 text-[13px] text-subtle">
          {isAdmin ? `No webhooks send to ${bot.name}.` : `You have no webhooks for ${bot.name}.`}
        </p>
      ) : (
        <div className="flex flex-col gap-3">
          {items[0] && <PublicUrlWarning url={items[0].url} isAdmin={isAdmin} />}
          {items.length > 0 && (
            <ul className="m-0 flex list-none flex-col divide-y divide-line p-0">
              {items.map((endpoint) => (
                <WebhookRow
                  key={endpoint.id}
                  endpoint={endpoint}
                  botName={bot.name}
                  routine={endpoint.target.type === "routine" ? botRoutinesById.get(endpoint.target.routineId) : undefined}
                />
              ))}
            </ul>
          )}
          {routineMatchUnavailable && (
            <WebhookError
              message="Webhooks that run routines couldn't be matched because routines failed to load."
              onRetry={() => void routines.refetch()}
            />
          )}
        </div>
      )}
    </>
  );
}

function WebhookRow({
  endpoint,
  botName,
  routine,
}: {
  endpoint: PublicWebhookEndpoint;
  botName: string;
  routine?: Routine;
}) {
  const targetLine =
    endpoint.target.type === "bot"
      ? `Messages ${botName} directly`
      : `Runs routine: ${routine?.name ?? endpoint.target.routineId}`;

  return (
    <li className="py-1 first:pt-0 last:pb-0">
      <Link to="/webhooks/$endpointId" params={{ endpointId: endpoint.id }} className="flex min-h-11 items-center gap-3 rounded-control px-2 py-2 text-ink no-underline hover:bg-sunken">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="truncate text-[14px] font-medium text-ink">{endpoint.name}</span>
            <Pill tone={endpoint.enabled ? "ready" : "idle"}>{endpoint.enabled ? "Enabled" : "paused"}</Pill>
          </div>
          <span className="truncate text-[12.5px] text-subtle">{targetLine}</span>
          <span className="text-[12.5px] text-subtle">
            {endpoint.target.type === "bot" && endpoint.postToChat !== false ? "Results post to chat" : "Results do not post to chat"}
          </span>
          <span className="text-[12.5px] text-subtle">Created {formatDateTime(endpoint.createdAt, { weekday: true })}</span>
        </div>
        <Icon.ChevronRight size={16} className="shrink-0 text-subtle" />
      </Link>
    </li>
  );
}

/**
 * A webhook is a routine's trigger: this opens a new routine for the bot with
 * the webhook trigger picked, and saving it makes the URL and signing secret.
 * (Endpoints that message the bot directly are under "New webhook".)
 */
function AddWebhookLinks({ botId }: { botId: string }) {
  return (
    <div className="mb-3 text-[13px]">
      <Link to="/routines/new" search={{ botId, trigger: "webhook" }}>
        Add a webhook trigger
      </Link>
    </div>
  );
}

function WebhookError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return <div role="alert" className="text-[13px] text-subtle">{message} <Button size="sm" onClick={onRetry}>Try again</Button></div>;
}
