import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import type { Routine, RoutinePatch, RoutineRun } from "@botyard/core";
import { api } from "../../lib/api.ts";
import { qk } from "../../lib/queryKeys.ts";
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

/*
 * Keeping the cached routine from going backwards.
 *
 * A read started before a save can answer after it, and two saves can answer in
 * either order; `updatedAt` cannot order them (two writes can share a
 * millisecond, and servers' clocks differ). So each routine has a generation that
 * goes up whenever this tab puts an answer from the server into the cache. An
 * answer is put in only if nothing else was put in while its request was out:
 * then it is at least as new as the cache. Otherwise it is ambiguous, and the
 * routine is read again; a read started after every answer so far is never older
 * than any of them.
 */
const generations = new Map<string, number>();
const generation = (id: string) => generations.get(id) ?? 0;
const advance = (id: string) => void generations.set(id, generation(id) + 1);

/** Reads that kept overlapping a save before giving up and keeping the cached copy. */
const READ_ATTEMPTS = 3;

/** The routine detail query. Its data only ever moves to a newer version of the routine. */
export function useRoutineDetail(id: string) {
  const client = useQueryClient();
  return useQuery({
    queryKey: qk.routines.detail(id),
    queryFn: async () => {
      let fresh: Routine | undefined;
      for (let attempt = 0; attempt < READ_ATTEMPTS; attempt++) {
        const start = generation(id);
        fresh = await api.routines.get(id);
        if (generation(id) === start) {
          advance(id);
          return fresh;
        }
      }
      return client.getQueryData<Routine>(qk.routines.detail(id)) ?? fresh!;
    },
    // Every answer is a new object, so the editor can tell a re-read from the copy it already had.
    structuralSharing: false,
  });
}

/**
 * Saves a change and puts the answer in the cache if no other answer arrived
 * meanwhile; otherwise reads the routine again. `applied` says which.
 */
export async function updateRoutine(client: QueryClient, id: string, patch: RoutinePatch): Promise<{ saved: Routine; applied: boolean }> {
  const start = generation(id);
  const saved = await api.routines.update(id, patch);
  const applied = generation(id) === start;
  if (applied) {
    advance(id);
    client.setQueryData(qk.routines.detail(id), saved);
  } else {
    void client.invalidateQueries({ queryKey: qk.routines.detail(id) });
  }
  return { saved, applied };
}
