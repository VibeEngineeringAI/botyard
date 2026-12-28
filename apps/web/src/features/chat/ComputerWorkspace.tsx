import { useId, useLayoutEffect, useRef, type ReactNode } from "react";
import type { Bot, Computer } from "@botyard/core";
import { useIsMutating, useMutation, useQueryClient } from "@tanstack/react-query";
import { api, errorMessage } from "../../lib/api.ts";
import { cn } from "../../lib/cn.ts";
import { qk } from "../../lib/queryKeys.ts";
import { useViewer } from "../../lib/viewer.tsx";
import { BotBuddy } from "../../ui/BotBuddy.tsx";
import { Button, Spinner } from "../../ui/index.ts";
import { canOperate } from "../computers/model.ts";
import { oneShot } from "../computers/oneShot.ts";
import { WorkspaceTool } from "../computers/WorkspaceTool.tsx";

const labels = { details: "Details", browser: "Browser", terminal: "Terminal", files: "Files" };
export type WorkspaceTab = keyof typeof labels;
export type Activity = "browsing" | "typing" | "waiting" | "controlling" | "working";

function activityLabel(bot: Bot, computer: Computer | undefined, activity?: Activity) {
  if (computer?.state === "booting") return "Getting the computer ready…";
  if (computer?.state === "stopping") return "Shutting down…";
  if (computer?.state === "failed") return "Computer needs attention";
  if (activity === "waiting") return `${bot.name} needs your input`;
  if (activity === "typing") return `${bot.name} is typing`;
  if (activity === "working") return `${bot.name} is working`;
  if (!computer || computer.state === "stopped") return "Computer is off";
  if (activity === "controlling") return "You control the browser";
  if (activity === "browsing") return `${bot.name} is browsing`;
  if (computer.state === "busy") return "Computer in use";
  return "Ready to use";
}

const startKey = (botId: string) => ["computers", "start", botId];

export function useComputerStart(botId: string) {
  const client = useQueryClient();
  const mutationKey = startKey(botId);
  const pending = useIsMutating({ mutationKey }) > 0;
  const start = useMutation({
    ...oneShot,
    mutationKey,
    mutationFn: () => api.computers.start(botId),
    onSuccess: async (next) => {
      client.setQueryData(qk.computers.detail(next.id), next);
      await client.invalidateQueries({ queryKey: qk.computers.all });
    },
  });
  return { start, pending: pending || start.isPending };
}

interface WorkspaceState {
  bot: Bot;
  computer?: Computer;
  loading: boolean;
  activity?: Activity;
}

function workspaceStatus({ bot, computer, loading, activity }: WorkspaceState, pending: boolean) {
  const starting = pending || computer?.state === "booting";
  const busy = starting || computer?.state === "stopping" || loading;
  const resuming = !!(computer?.lastSnapshot || computer?.dirtyLocal);
  const status = loading ? "Checking computer…" : starting ? resuming ? "Resuming your computer…" : "Starting your computer…" : activityLabel(bot, computer, activity);
  const mood = busy ? "working" : activity === "waiting" || activity === "typing" || activity === "browsing" ? activity : activity === "working" ? "working" : "idle";
  return { status, mood, starting, resuming, busy } as const;
}

/** Move the live status into the sheet's existing title on phones. */
export function MobileWorkspaceTitle(props: WorkspaceState) {
  const { bot, computer } = props;
  const pending = useIsMutating({ mutationKey: startKey(bot.id) }) > 0;
  const { status, mood, busy } = workspaceStatus(props, pending);
  return (
    <span className="flex items-center gap-2.5">
      <BotBuddy name={bot.name} color={bot.color} glyph={bot.glyph} size={36} mood={mood} />
      <span className="min-w-0">
        <span className="block truncate leading-5">{bot.name}’s workspace</span>
        <span role="status" className="block truncate font-sans text-xs font-normal text-subtle">
          {computer?.provider === "mock" && "Simulated · "}{status}
        </span>
      </span>
      {busy && <Spinner size={14} />}
    </span>
  );
}

export function ComputerWorkspace({ bot, computer, loading, activity, tab, select, details, browser, allowStart, mobile }: WorkspaceState & {
  mobile?: boolean;
  tab: WorkspaceTab;
  select: (tab: WorkspaceTab) => void;
  details: ReactNode;
  browser: ReactNode;
  allowStart: boolean;
}) {
  const { isAdmin } = useViewer();
  const id = useId();
  const buttons = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const tabs: WorkspaceTab[] = isAdmin && !bot.archived && allowStart
    ? ["details", "browser", "terminal", "files"] : ["details", "browser"];
  const active = tabs.includes(tab) ? tab : "details";
  const { start, pending } = useComputerStart(bot.id);
  const off = !computer || computer.state === "stopped";
  const { status, mood, busy, resuming, starting } = workspaceStatus({ bot, computer, loading, activity }, pending);
  const canStart = allowStart && !bot.archived && !loading && !starting && (off || computer?.state === "failed");

  useLayoutEffect(() => {
    if (panel.current) panel.current.scrollTop = 0;
  }, [active]);

  return (
    <div className="flex min-w-0 flex-col max-shell:h-full shell:gap-3 shell:p-3">
      {!mobile && <div className="flex min-w-0 items-center gap-3 rounded-panel border border-line bg-sunken p-3">
        <BotBuddy name={bot.name} color={bot.color} glyph={bot.glyph} size={44} mood={mood} />
        <div className="min-w-0 flex-1">
          <p className="m-0 truncate text-xs text-subtle">{bot.name}’s computer{computer?.provider === "mock" && " · Simulated"}</p>
          <p role="status" className="m-0 text-sm font-medium text-ink [overflow-wrap:anywhere]">{status}</p>
        </div>
        {busy && <Spinner size={16} />}
      </div>}
      {/* Manual activation: navigating the tab strip must never boot a VM or read files. */}
      <div ref={buttons} role="tablist" aria-label="Bot panel views" className="sticky top-0 z-10 flex shrink-0 gap-1 max-shell:border-b max-shell:border-line max-shell:px-2 shell:rounded-control shell:bg-sunken shell:p-1 shell:shadow-[0_-12px_0_var(--surface),0_4px_0_var(--surface)]">
        {tabs.map((key, i) => (
          <button key={key} id={id + key} type="button" role="tab" aria-controls={id} aria-selected={active === key}
            tabIndex={active === key ? 0 : -1}
            className="min-h-10 min-w-0 flex-1 cursor-pointer text-xs font-medium text-subtle hover:text-ink aria-selected:text-accent max-shell:min-h-11 max-shell:text-[13px] max-shell:aria-selected:shadow-[inset_0_-2px_currentColor] shell:rounded-control shell:aria-selected:bg-surface shell:aria-selected:shadow-sm"
            onKeyDown={(event) => {
              const next = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: tabs.length - 1 }[event.key];
              if (next === undefined) return;
              event.preventDefault();
              buttons.current?.querySelectorAll("button")[(next + tabs.length) % tabs.length]?.focus();
            }}
            onClick={() => {
              select(key);
              if (key !== "details" && off && canStart && bot.computer.autoStart && !start.isError) start.mutate();
            }}
          >{labels[key]}</button>
        ))}
      </div>
      <div ref={panel} id={id} role="tabpanel" aria-labelledby={id + active} tabIndex={0}
        className={cn("min-w-0 max-shell:min-h-0 max-shell:flex-1 max-shell:overflow-y-auto max-shell:overscroll-contain max-shell:focus-visible:-outline-offset-2",
          active === "terminal" ? "max-shell:p-2" : "max-shell:p-3")}>
        {active === "details" ? details : computer && canOperate(computer) ? (
          active === "browser" ? browser : <WorkspaceTool tool={active} computer={computer} />
        ) : (
          <div className="flex flex-col gap-3 rounded-panel border border-line p-4 text-sm">
            <p className="m-0 text-subtle">{computer?.state === "stopping" ? "Waiting for shutdown to finish." : busy ? "This view will open when the computer is ready." : computer?.error || "The computer is off."}</p>
            {start.isError && <p role="alert" className="m-0 text-danger">{errorMessage(start.error)}</p>}
            {canStart && <Button variant="primary" onClick={() => start.mutate()}>{start.isError ? "Try again" : resuming ? "Resume computer" : "Start computer"}</Button>}
          </div>
        )}
      </div>
    </div>
  );
}
