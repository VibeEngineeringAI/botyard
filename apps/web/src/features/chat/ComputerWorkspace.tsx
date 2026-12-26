import { useId, useRef, type ReactNode } from "react";
import type { Bot, Computer } from "@botyard/core";
import { useIsMutating, useMutation, useQueryClient } from "@tanstack/react-query";
import { api, errorMessage } from "../../lib/api.ts";
import { qk } from "../../lib/queryKeys.ts";
import { useViewer } from "../../lib/viewer.tsx";
import { BotBuddy } from "../../ui/BotBuddy.tsx";
import { Button, Skeleton, Spinner } from "../../ui/index.ts";
import { lazyPage } from "../../app/routeLoading.ts";
import { canOperate } from "../computers/model.ts";
import { oneShot } from "../computers/oneShot.ts";
import { LazyPart } from "./LazyPart.tsx";

const Terminal = lazyPage(() => import("../computers/ExecDrawer.tsx"), "WorkspaceTerminal");
const Files = lazyPage(() => import("../computers/ComputerFiles.tsx"), "ComputerFiles");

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

export function useComputerStart(botId: string) {
  const client = useQueryClient();
  const mutationKey = ["computers", "start", botId];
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

export function ComputerWorkspace({ bot, computer, loading, activity, tab, select, details, browser, allowStart }: {
  bot: Bot;
  computer?: Computer;
  loading: boolean;
  activity?: Activity;
  tab: WorkspaceTab;
  select: (tab: WorkspaceTab) => void;
  details: ReactNode;
  browser: ReactNode;
  allowStart: boolean;
}) {
  const { isAdmin } = useViewer();
  const id = useId();
  const buttons = useRef<HTMLDivElement>(null);
  const tabs: WorkspaceTab[] = isAdmin && !bot.archived && allowStart
    ? ["details", "browser", "terminal", "files"] : ["details", "browser"];
  const active = tabs.includes(tab) ? tab : "details";
  const { start, pending } = useComputerStart(bot.id);
  const off = !computer || computer.state === "stopped";
  const resuming = !!(computer?.lastSnapshot || computer?.dirtyLocal);
  const starting = pending || computer?.state === "booting";
  const canStart = allowStart && !bot.archived && !loading && !starting && (off || computer?.state === "failed");
  const busy = starting || computer?.state === "stopping" || loading;
  const status = loading ? "Checking computer…" : starting ? resuming ? "Resuming your computer…" : "Starting your computer…" : activityLabel(bot, computer, activity);
  const mood = busy ? "working" : activity === "waiting" || activity === "typing" || activity === "browsing" ? activity : activity === "working" ? "working" : "idle";

  return (
    <div className="flex min-w-0 flex-col gap-3 p-3">
      <div className="flex min-w-0 items-center gap-3 rounded-panel border border-line bg-sunken p-3">
        <BotBuddy name={bot.name} color={bot.color} glyph={bot.glyph} size={44} mood={mood} />
        <div className="min-w-0 flex-1">
          <p className="m-0 truncate text-xs text-subtle">{bot.name}’s computer{computer?.provider === "mock" && " · Simulated"}</p>
          <p role="status" className="m-0 text-sm font-medium text-ink [overflow-wrap:anywhere]">{status}</p>
        </div>
        {busy && <Spinner size={16} />}
      </div>
      {/* Manual activation: navigating the tab strip must never boot a VM or read files. */}
      <div ref={buttons} role="tablist" aria-label="Bot panel views" className="sticky top-0 z-10 flex gap-1 rounded-control bg-sunken p-1 shadow-[0_-12px_0_var(--surface),0_4px_0_var(--surface)]">
        {tabs.map((key, i) => (
          <button key={key} id={id + key} type="button" role="tab" aria-controls={id} aria-selected={active === key}
            tabIndex={active === key ? 0 : -1}
            className="min-h-10 min-w-0 flex-1 cursor-pointer rounded-control text-xs font-medium text-subtle hover:text-ink aria-selected:bg-surface aria-selected:text-accent aria-selected:shadow-sm max-shell:min-h-11"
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
      <div id={id} role="tabpanel" aria-labelledby={id + active} tabIndex={0} className="min-w-0">
        {active === "details" ? details : computer && canOperate(computer) ? (
          active === "browser" ? browser : (
            <LazyPart key={active} what={active === "terminal" ? "The terminal" : "The file manager"} fallback={<Skeleton className="h-48 w-full" />}>
              {active === "terminal" ? <Terminal key={computer.id} computer={computer} inline /> : <Files key={computer.id} computer={computer} />}
            </LazyPart>
          )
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
