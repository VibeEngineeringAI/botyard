import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";
import type { Routine, RoutinePatch, RoutineRun } from "@botyard/core";
import { ApiError, api, request } from "../../lib/api.ts";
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

/** One press of Run now: the routine version on screen and the key that identifies the press. */
export interface RunPress {
  routineId: string;
  routineUpdatedAt: number;
  key: string;
  at: number;
}

/**
 * Sends a press. The server answers a repeated key with the run it already
 * queued for it, so retrying one press never queues two runs, and refuses
 * (409 `routine_changed`) a new run of a routine that changed since
 * `routineUpdatedAt`. Both go in the body, not headers, because the server's
 * CORS preflight does not allow extra headers for the desktop and mobile apps.
 */
export function runRoutineNow(press: RunPress): Promise<RoutineRun> {
  return request<RoutineRun>("POST", `/api/routines/${encodeURIComponent(press.routineId)}/run`, {
    body: { idempotencyKey: press.key, routineUpdatedAt: press.routineUpdatedAt },
  });
}

/** 128 random bits as hex. (`crypto.randomUUID` is missing on plain-HTTP origins, which self-hosted servers often are.) */
export function newIdempotencyKey(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Presses of Run now whose outcome is unknown: the server may or may not have
 * queued them. They outlive the editor (an error screen, navigating away, a
 * reload of this tab) so that pressing again can still be recognized as a retry
 * of the same press. Kept in sessionStorage when it is available, for a day.
 */
const PRESSES_KEY = "botyard.routines.unconfirmedRuns";
const PRESS_TTL_MS = 86_400_000;
const listeners = new Set<() => void>();
let presses: RunPress[] = loadPresses();

function isPress(value: unknown): value is RunPress {
  const p = value as RunPress;
  return !!p && typeof p.routineId === "string" && typeof p.routineUpdatedAt === "number" && typeof p.key === "string" && typeof p.at === "number";
}

function loadPresses(): RunPress[] {
  let raw: string | null = null;
  try {
    raw = globalThis.sessionStorage?.getItem(PRESSES_KEY) ?? null;
  } catch {
    // Storage blocked: presses last as long as this page.
  }
  if (!raw) return [];
  try {
    const list: unknown = JSON.parse(raw);
    return Array.isArray(list) ? list.filter(isPress).filter((p) => Date.now() - p.at < PRESS_TTL_MS) : [];
  } catch {
    return [];
  }
}

function storePresses(next: RunPress[]) {
  presses = next;
  try {
    if (next.length) globalThis.sessionStorage?.setItem(PRESSES_KEY, JSON.stringify(next));
    else globalThis.sessionStorage?.removeItem(PRESSES_KEY);
  } catch {
    // Storage blocked: presses last as long as this page.
  }
  for (const listener of listeners) listener();
}

export const unconfirmedRuns = {
  remember(press: RunPress) {
    storePresses([...presses.filter((p) => p.key !== press.key), press]);
  },
  forget(press: RunPress) {
    if (presses.some((p) => p.key === press.key)) storePresses(presses.filter((p) => p.key !== press.key));
  },
  /** Tests only. */
  clear() {
    storePresses([]);
  },
};

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** All unconfirmed presses (filter by routine at the call site). */
export function useUnconfirmedRuns(): RunPress[] {
  return useSyncExternalStore(subscribe, () => presses);
}

/**
 * Whether the server may have acted on the request: anything but a clear 4xx
 * refusal other than a 408 (no answer, a timeout, a server error, a 2xx whose body was cut off or unreadable).
 * Retrying such a request must reuse the same idempotency key.
 */
export function outcomeUnknown(error: unknown): boolean {
  // 408 is a timeout (often from a proxy), not a refusal.
  return !(error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 408);
}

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
