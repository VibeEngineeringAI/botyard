import { Link, type LinkProps } from "@tanstack/react-router";
import { memo, useId, useMemo, useState, type ReactNode } from "react";
import type { PendingApprovalItem } from "@botyard/core";
import { cn } from "../../lib/cn.ts";
import { LocalTime } from "../../lib/LocalTime.tsx";
import { useViewer } from "../../lib/viewer.tsx";
import { Icon, IconButton, Pill, toneText } from "../../ui/index.ts";
import { usePendingApprovals } from "../approvals/hooks.ts";
import { useBots, useRoutines } from "./hooks.ts";
import { needsYou, useDismissedFailures, type NeedsYouItem } from "./needsYou.ts";

/** Rows shown before "Show more", so the chats below stay in view. */
const SHOWN = 3;

/**
 * Everything waiting for the viewer, above their chats: approvals, their
 * routines whose last run failed, and other people's bots asking to connect.
 * Each row opens the place where it is dealt with. Nothing waiting, nothing shown.
 *
 * `onDismissed`: a dismissed row takes its focused button with it; the list says where focus goes.
 */
export const NeedsYou = memo(function NeedsYou({ onDismissed }: { onDismissed: () => void }) {
  const { user } = useViewer();
  const approvals = usePendingApprovals().data?.items;
  const routines = useRoutines().data?.items;
  const bots = useBots();
  const { dismissed, dismiss } = useDismissedFailures(user.id);
  const [all, setAll] = useState(false);
  const headingId = useId();
  const items = useMemo(
    () => needsYou({ viewer: { id: user.id, role: user.role }, approvals: approvals ?? [], routines: routines ?? [], bots: bots.data?.items ?? [], dismissed }),
    [user.id, user.role, approvals, routines, bots.data, dismissed],
  );
  if (items.length === 0) return null;
  const more = items.length - SHOWN;
  return (
    <section aria-labelledby={headingId} className="mx-2 mt-2 overflow-hidden rounded-panel border border-line bg-surface max-shell:mx-4 max-shell:mt-3">
      <div className="flex min-h-9 items-center gap-2 px-3 max-shell:min-h-11">
        <h3 id={headingId} className="m-0 flex flex-1 items-center gap-2 text-[13px] font-semibold">
          Needs you
          <Pill tone="accent" mono>
            {items.length}
          </Pill>
        </h3>
        {!!approvals?.length && (
          <Link to="/approvals" className="text-[12px] font-medium text-accent hover:underline touch-target">
            All approvals
          </Link>
        )}
      </div>
      <ul className="m-0 list-none p-0">
        {(all ? items : items.slice(0, SHOWN)).map((item) => (
          <Row
            key={item.key}
            item={item}
            botName={(id) => (bots.data ? (bots.byId.get(id)?.name ?? "Deleted bot") : undefined)}
            onDismiss={(routine) => {
              dismiss(routine, routines ?? []);
              onDismissed();
            }}
          />
        ))}
      </ul>
      {more > 0 && (
        <button
          type="button"
          aria-expanded={all}
          className="min-h-9 w-full cursor-pointer border-0 border-t border-line bg-transparent px-3 text-left text-[12px] font-medium text-accent hover:bg-sunken max-shell:min-h-11"
          onClick={() => setAll(!all)}
        >
          {all ? "Show fewer" : `Show ${more} more`}
        </button>
      )}
    </section>
  );
});

type FailedRoutine = Extract<NeedsYouItem, { kind: "failure" }>["routine"];

function Row({ item, botName, onDismiss }: { item: NeedsYouItem; botName: (id: string) => string | undefined; onDismiss: (routine: FailedRoutine) => void }) {
  if (item.kind === "approval") {
    const { approval } = item;
    const takeover = approval.kind === "human_takeover";
    return (
      <RowLink
        link={{ to: "/chats/$conversationId", params: { conversationId: approval.conversationId } }}
        icon={takeover ? <Icon.Computers size={16} /> : <Icon.Shield size={16} />}
        title={takeover ? `${approval.botName} needs you to take over` : `${approval.botName} needs approval`}
        detail={approvalDetail(approval)}
      />
    );
  }
  if (item.kind === "failure") {
    const { routine } = item;
    const bot = botName(routine.botId);
    return (
      <RowLink
        link={{ to: "/routines/$routineId", params: { routineId: routine.id } }}
        icon={<Icon.Alert size={16} />}
        danger
        title={`${routine.name} failed`}
        detail={
          <>
            {bot}
            {bot && !!routine.lastRunAt && " · "}
            {!!routine.lastRunAt && <LocalTime at={routine.lastRunAt} show="shortWhen" />}
          </>
        }
        action={
          <IconButton label={`Dismiss: ${routine.name} failed`} title="Dismiss until it fails again" size="sm" className="max-shell:size-11" onClick={() => onDismiss(routine)}>
            <Icon.Close size={14} />
          </IconButton>
        }
      />
    );
  }
  const { bot, askers } = item;
  return (
    <RowLink
      link={{ to: "/chats/bots/$botId/advanced", params: { botId: bot.id }, hash: "connections" }}
      icon={<Icon.Chats size={16} />}
      title={askers.length === 1 ? `${askers[0]!.name} asks to connect` : `${askers.length} bots ask to connect`}
      detail={`To ${bot.name}`}
    />
  );
}

/** What it wants to do, then where the run came from when nobody is chatting with it. */
function approvalDetail({ calls, takeover, source, conversationTitle }: PendingApprovalItem): string {
  const what = takeover?.reason ?? (calls.length > 1 ? `${calls[0]!.summary}, and ${calls.length - 1} more` : calls[0]?.summary);
  return [what, source?.name].filter(Boolean).join(" · ") || conversationTitle;
}

function RowLink({ link, icon, danger, title, detail, action }: { link: LinkProps; icon: ReactNode; danger?: boolean; title: string; detail: ReactNode; action?: ReactNode }) {
  return (
    <li className="flex items-center border-t border-line hover:bg-sunken has-[a[aria-current=page]]:bg-sunken">
      <Link
        {...link}
        activeProps={{ "aria-current": "page" }}
        className={cn("flex min-w-0 flex-1 items-center gap-2.5 py-2 pl-3 text-ink hover:no-underline max-shell:min-h-14", action ? "pr-1" : "pr-3")}
      >
        <span className={cn("shrink-0", danger ? toneText.danger : toneText.accent)}>{icon}</span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="line-clamp-2 text-[13px] font-semibold [overflow-wrap:anywhere] max-shell:text-[14px]">{title}</span>
          <span className="line-clamp-2 text-[12px] text-subtle [overflow-wrap:anywhere] max-shell:text-[13px]">{detail}</span>
        </span>
        {!action && <Icon.ChevronRight size={14} className="shrink-0 text-subtle" />}
      </Link>
      {action && <span className="mr-1 shrink-0">{action}</span>}
    </li>
  );
}
