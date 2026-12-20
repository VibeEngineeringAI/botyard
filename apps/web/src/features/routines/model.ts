import { useQuery } from "@tanstack/react-query";
import type { RoutineRun } from "@botyard/core";
import { api } from "../../lib/api.ts";
import type { Tone } from "../../ui/index.ts";

export const CRON_PRESETS = [
  { label: "Weekdays at 9:00", cron: "0 9 * * 1-5" },
  { label: "Every day at 9:00", cron: "0 9 * * *" },
  { label: "Every hour", cron: "0 * * * *" },
  { label: "Every 15 minutes", cron: "*/15 * * * *" },
  { label: "Mondays at 9:00", cron: "0 9 * * 1" },
] as const;

export function browserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

/** Every IANA zone the browser knows, with UTC and `include` guaranteed present. */
export function timeZones(include?: string): string[] {
  let zones: string[] = [];
  try {
    zones = Intl.supportedValuesOf("timeZone");
  } catch {
    // Older engines: offer the essentials.
  }
  const set = new Set(["UTC", ...zones]);
  if (include) set.add(include);
  return [...set];
}

/** "Thu 26 Nov · 08:00" in the given zone. */
export function formatRunTime(ts: number, timeZone?: string): string {
  try {
    const d = new Date(ts);
    const day = d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone });
    const time = d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone });
    return `${day.replace(",", "")} · ${time}`;
  } catch {
    return new Date(ts).toLocaleString();
  }
}

/** Cron descriptions never change for the same input, so they are cached for the session. */
export function useCronDescription(cron: string, timezone?: string, enabled = true) {
  return useQuery({
    queryKey: ["routines", "describe-cron", cron, timezone ?? ""],
    queryFn: () => api.routines.describeCron(cron, timezone),
    enabled: enabled && cron.trim().length > 0,
    staleTime: Infinity,
    gcTime: 30 * 60_000,
  });
}

export const runStatusView: Record<RoutineRun["status"], { label: string; tone: Tone; hollow: boolean }> = {
  queued: { label: "Queued", tone: "idle", hollow: true },
  running: { label: "Running", tone: "busy", hollow: false },
  succeeded: { label: "Succeeded", tone: "ready", hollow: false },
  failed: { label: "Failed", tone: "danger", hollow: false },
};

export const triggerLabel: Record<RoutineRun["trigger"], string> = {
  schedule: "Schedule",
  webhook: "Webhook",
  manual: "Manual",
};

/**
 * What a run is doing, read from the fields the server stores; the status
 * alone does not say it all. A queued run that has started before (or carries
 * an error) is a failed attempt the queue will retry. The server does not say
 * when, so nothing here claims a time for it.
 */
export function runPhase(run: RoutineRun): { label: string; tone: Tone; hollow: boolean; note?: string } {
  if (run.status === "queued" && (run.startedAt !== undefined || run.error !== undefined)) {
    return {
      label: "Retry pending", tone: "danger", hollow: true,
      note: run.error ? "An attempt failed. It will be run again when a worker is free; nothing is running now." : "An attempt stopped before it finished. It will be run again when a worker is free; nothing is running now.",
    };
  }
  if (run.status === "running" && run.error !== undefined) {
    return { label: "Running again", tone: "busy", hollow: false, note: "Running again after a failed attempt." };
  }
  return runStatusView[run.status];
}
