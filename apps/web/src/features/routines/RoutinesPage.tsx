import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { Bot, PublicWebhookEndpoint, Routine } from "@botyard/core";
import { api, errorMessage, type List } from "../../lib/api.ts";
import { cn } from "../../lib/cn.ts";
import { shortWhen } from "../../lib/format.ts";
import { qk } from "../../lib/queryKeys.ts";
import { BotAvatar, EmptyState, Icon, QueryState, StatusDot, Switch, toneText, useToast } from "../../ui/index.ts";
import { ActionHint } from "../settings/ActionHint.tsx";
import { useBotMap } from "../computers/hooks.ts";
import { AutomationColumn, AutomationLayout, PickOne } from "./AutomationColumn.tsx";
import { updateRoutine, useCronDescription } from "./model.ts";
import { OwnedList, useOwnership } from "./ownership.tsx";
import { RunConversations } from "./RunConversations.tsx";

/** /routines: the routine list column + the selected routine. */
export function RoutinesPage() {
  return <AutomationLayout base="/routines" list={<RoutineList />} />;
}

export function RoutinesIndex() {
  return (
    <PickOne icon={<Icon.Routines />} title="Pick a routine">
      Routines run a bot on a schedule, when a webhook arrives, or when you press Run now.
    </PickOne>
  );
}

function RoutineList() {
  const routines = useQuery({ queryKey: qk.routines.list, queryFn: api.routines.list });
  const webhooks = useQuery({ queryKey: qk.webhooks.list, queryFn: api.webhooks.list });
  const { byId: bots } = useBotMap();
  const endpoints = new Map((webhooks.data?.items ?? []).map((w) => [w.id, w]));
  return (
    <AutomationColumn
      title="Routines"
      label="Routines"
      action={
        <Link to="/routines/new" className="inline-flex h-[30px] items-center gap-1.5 rounded-control border border-line bg-surface px-2.5 text-[13px] font-medium text-ink hover:bg-sunken hover:no-underline touch-target">
          <Icon.Plus size={14} /> New routine
        </Link>
      }
    >
      <QueryState
        query={routines}
        isEmpty={(d) => d.items.length === 0}
        empty={
          <EmptyState icon={<Icon.Routines />} title="No routines yet" action={<Link to="/routines/new">Create a routine</Link>}>
            Give a bot a job to do every morning, every hour, or whenever a webhook arrives.
          </EmptyState>
        }
      >
        {(d) => (
          <OwnedList
            base="/routines"
            label="Routines"
            items={[...d.items].sort((a, b) => a.name.localeCompare(b.name))}
            render={(r) => <RoutineRow key={r.id} r={r} bot={bots.get(r.botId)} endpoint={r.trigger.type === "webhook" ? endpoints.get(r.trigger.endpointId) : undefined} />}
          />
        )}
      </QueryState>
      <RunConversations />
    </AutomationColumn>
  );
}

/** The trigger in plain words, and its raw form (cron or hook path) for showing in mono beside it. */
export function useTriggerText(r: Pick<Routine, "trigger">, endpoint?: PublicWebhookEndpoint): { words: string; raw?: string } {
  const t = r.trigger;
  const cron = useCronDescription(t.type === "schedule" ? t.cron : "", t.type === "schedule" ? t.timezone : undefined, t.type === "schedule");
  if (t.type === "manual") return { words: "Manual only" };
  if (t.type === "webhook") return { words: `Webhook${endpoint ? ` · ${endpoint.name}` : ""}`, raw: `/hooks/${t.endpointId}` };
  return { words: cron.data?.valid ? cron.data.description : cron.data ? "Invalid schedule" : "Schedule", raw: t.cron };
}

function RoutineRow({ r, bot, endpoint }: { r: Routine; bot?: Bot; endpoint?: PublicWebhookEndpoint }) {
  const trigger = useTriggerText(r, endpoint);
  const owner = useOwnership(r.createdBy);
  return (
    <li className="relative flex items-start gap-2.5 rounded-control px-2.5 py-2 hover:bg-sunken has-[a[aria-current=page]]:bg-sunken max-shell:rounded-none max-shell:border-b max-shell:border-line max-shell:px-4 max-shell:py-3">
      {bot ? <BotAvatar color={bot.color} glyph={bot.glyph} size="sm" className="mt-0.5" /> : <span className="mt-0.5 size-7 shrink-0 rounded-[7px] bg-sunken" />}
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <Link
          to="/routines/$routineId"
          params={{ routineId: r.id }}
          className="truncate font-semibold text-ink after:absolute after:inset-0 hover:no-underline"
          activeProps={{ "aria-current": "page" }}
        >
          {r.name}
        </Link>
        <span className="text-[13px] text-subtle">
          {r.id.startsWith("rtn_bot_") && "Bot-created · "}{bot?.name ?? "Deleted bot"} · {trigger.words}
        </span>
        {trigger.raw && <span className="truncate font-mono text-[12px] text-subtle">{trigger.raw}</span>}
        {owner.othersItem && <span className="truncate text-[12px] text-subtle">Created by {owner.creator}</span>}
        <span className="flex flex-wrap gap-x-3 text-[12px] text-subtle">
          {r.enabled && r.nextRunAt ? <span>Next {shortWhen(r.nextRunAt)}</span> : !r.enabled ? <span>Paused</span> : null}
          {r.lastRunAt && (
            <span className={cn("inline-flex items-center gap-1", r.lastRunStatus === "failed" ? toneText.danger : r.lastRunStatus === "succeeded" ? toneText.ready : "")}>
              <StatusDot />
              Last {r.lastRunStatus === "failed" ? "failed" : "ran"} {shortWhen(r.lastRunAt)}
            </span>
          )}
        </span>
      </div>
      {/* Above the row's stretched link so it stays clickable. */}
      <div className="relative z-10">
        <EnabledSwitch r={r} />
      </div>
    </li>
  );
}

/**
 * The switch shows what the server has, never the request: until the server
 * answers, the scheduler still runs (or still does not run) the routine. The
 * request is sent at once, also offline, so a lost connection fails it with a
 * message instead of holding it back to apply later.
 */
export function EnabledSwitch({ r, withLabel }: { r: Routine; withLabel?: boolean }) {
  const client = useQueryClient();
  const toast = useToast();
  const toggle = useMutation({
    networkMode: "always",
    // Through updateRoutine so a slow answer cannot replace a newer copy of the routine in the cache.
    mutationFn: async (enabled: boolean) => (await updateRoutine(client, r.id, { enabled })).saved,
    onSuccess: (updated) => {
      client.setQueryData<List<Routine>>(qk.routines.list, (old) => old && { ...old, items: old.items.map((x) => (x.id === updated.id ? updated : x)) });
    },
    onError: (err, enabled) =>
      toast.error(`${r.name} was not ${enabled ? "turned on" : "paused"}: ${errorMessage(err)} It is still ${r.enabled ? "enabled" : "paused"}.`),
    onSettled: () => void client.invalidateQueries({ queryKey: qk.routines.all }),
  });
  const pending = toggle.isPending && (toggle.variables ? "Turning on…" : "Pausing…");
  return (
    <ActionHint reason={pending}>
      <Switch
        checked={r.enabled}
        disabled={toggle.isPending}
        aria-label={withLabel ? undefined : `${r.name} enabled`}
        label={withLabel ? (r.enabled ? "Enabled" : "Paused") : undefined}
        onChange={(v) => toggle.mutate(v)}
      />
    </ActionHint>
  );
}
