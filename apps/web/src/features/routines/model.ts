import { focusManager, useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import type { RoutineRun } from "@botyard/core";
import { api, type CronDescription } from "../../lib/api.ts";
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

/** A cron description is fixed for its input; only its `next` run times age (see `useCronPreview`). */
export function useCronDescription(cron: string, timezone?: string, enabled = true) {
  return useQuery({
    queryKey: cronKey(cron, timezone),
    queryFn: () => api.routines.describeCron(cron, timezone),
    enabled: enabled && cron.trim().length > 0,
    staleTime: Infinity,
    gcTime: 30 * 60_000,
  });
}

const cronKey = (cron: string, timezone?: string) => ["routines", "describe-cron", cron, timezone ?? ""] as const;

/** Never ask again sooner than this after an answer, even if its first run time is already due (clock skew). */
export const NEXT_RUNS_MIN_GAP_MS = 15_000;
/** After a failed refresh, wait as long as the list has been out of date, within these bounds. */
export const NEXT_RUNS_RETRY_MS = 30_000;
export const NEXT_RUNS_RETRY_CAP_MS = 5 * 60_000;
/** While visible, look at the wall clock at least this often: timers can stop while a machine sleeps. */
const CLOCK_CHECK_MS = 60_000;
// setTimeout fires at once for delays past 2^31-1 ms; a yearly schedule would otherwise spin.
const MAX_TIMER_MS = 2 ** 31 - 1;

/** When the server's list of next runs stops being the right one: at its first run time. */
function nextRunsDueAt(d: CronDescription | undefined, updatedAt: number): number {
  if (!d?.valid || d.next.length === 0) return Infinity;
  return Math.max(d.next[0]!, updatedAt + NEXT_RUNS_MIN_GAP_MS);
}

/**
 * The cron description plus the run times still ahead of the clock. The server computes `next` from its own
 * now, so the list goes out of date at its first entry: entries drop from view the moment they pass, and the
 * list is asked for again at its first entry — only while the page is visible (react-query's focus manager)
 * and online, and on coming back. Failed refreshes keep what is still upcoming and back off. Nothing runs once
 * unmounted.
 */
export function useCronPreview(cron: string, timezone: string, enabled = true) {
  const query = useQuery({
    queryKey: cronKey(cron, timezone),
    queryFn: () => api.routines.describeCron(cron, timezone),
    enabled: enabled && cron.trim().length > 0,
    // react-query's own stale timer has no overflow guard either.
    staleTime: (q) => Math.min(nextRunsDueAt(q.state.data, q.state.dataUpdatedAt) - q.state.dataUpdatedAt, MAX_TIMER_MS),
    gcTime: 30 * 60_000,
  });
  const { data, dataUpdatedAt, errorUpdatedAt, fetchStatus, refetch } = query;
  // Re-renders when the clock passes something that matters; the time itself is read fresh on every render,
  // so switching to an older cached answer never shows its past entries.
  const [, setTick] = useState(0);
  const [focused, setFocused] = useState(() => focusManager.isFocused());
  const refetchRef = useRef(refetch);
  refetchRef.current = refetch;

  const now = Date.now();
  const upcoming = data?.valid ? data.next.filter((t) => t > now) : [];
  const firstUpcoming = upcoming[0] ?? Infinity;
  const live = enabled && !!data?.valid && data.next.length > 0;
  const failing = errorUpdatedAt > dataUpdatedAt;
  const dueAt = nextRunsDueAt(data, dataUpdatedAt);
  // Stateless backoff, per (cron, zone): 30 s, 30 s, 60 s, 120 s, … 5 min as the outage goes on.
  const refreshAt = failing
    ? errorUpdatedAt + Math.min(Math.max(errorUpdatedAt - dueAt, NEXT_RUNS_RETRY_MS), NEXT_RUNS_RETRY_CAP_MS)
    : dueAt;

  useEffect(
    () =>
      focusManager.subscribe(() => {
        setFocused(focusManager.isFocused());
        setTick((n) => n + 1);
      }),
    [],
  );

  // Hide entries as they pass, whatever the network is doing.
  useEffect(() => {
    if (!live) return;
    const wakeAt = Math.min(firstUpcoming, focused ? Date.now() + CLOCK_CHECK_MS : Infinity, focused && fetchStatus === "idle" ? refreshAt : Infinity);
    if (wakeAt === Infinity) return;
    const id = setTimeout(() => setTick((n) => n + 1), Math.min(Math.max(0, wakeAt - Date.now()), MAX_TIMER_MS));
    return () => clearTimeout(id);
  });

  // Ask again once due — visible only; a request waiting for the network ("paused") resumes by itself.
  useEffect(() => {
    if (live && focused && fetchStatus === "idle" && Date.now() >= refreshAt) {
      // Deduplicates with react-query's own refetch-on-focus instead of cancelling it.
      void refetchRef.current({ cancelRefetch: false });
    }
  });

  return { query, upcoming, refreshFailed: failing && fetchStatus === "idle" };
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
