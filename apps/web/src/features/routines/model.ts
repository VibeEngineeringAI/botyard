import { focusManager, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { Routine, RoutinePatch, RoutineRun } from "@botyard/core";
import { ApiError, api, request, type CronDescription } from "../../lib/api.ts";
import { qk } from "../../lib/queryKeys.ts";
import { captureSession, isCurrentSession } from "../../lib/session.ts";
import { receiveWebhook } from "./webhookTrigger.ts";
import type { Tone } from "../../ui/index.ts";
import { differsFromLocal, formatDateTime, localTimeZone, type TimeFormat } from "../../lib/time.ts";

/** One-click schedules, most common first. `hint` is the plain-English cadence under the label. */
export const CRON_PRESETS = [
  { label: "Every hour", cron: "0 * * * *", hint: "On the hour" },
  { label: "Every day at 9:00", cron: "0 9 * * *", hint: "Daily, 9 am" },
  { label: "Weekdays at 9:00", cron: "0 9 * * 1-5", hint: "Mon–Fri, 9 am" },
  { label: "Mondays at 9:00", cron: "0 9 * * 1", hint: "Weekly, Mon 9 am" },
  { label: "Every 15 minutes", cron: "*/15 * * * *", hint: "Four times an hour" },
] as const;

export function browserTimeZone(): string {
  return localTimeZone();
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

/**
 * "Thu, Nov 26, 8:00 AM" in the given zone (the viewer's by default), in the viewer's time format. A schedule
 * zone whose clock differs from the viewer's is named, "Thu, Nov 26, 8:00 AM GMT+9", unless `zone: false`
 * (the caller names it once for a list).
 */
export function formatRunTime(ts: number, timeZone?: string, opts: { format?: TimeFormat; zone?: boolean } = {}): string {
  return formatDateTime(ts, { weekday: true, timeZone, format: opts.format, zone: opts.zone ?? differsFromLocal(timeZone, ts) });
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
    // react-query's stale timer adds 1 ms and has no overflow guard: stay below 2^31-1 ms, and use
    // Infinity (no timer at all) when the list never goes out of date.
    staleTime: (q) => {
      const dueAt = nextRunsDueAt(q.state.data, q.state.dataUpdatedAt);
      return dueAt === Infinity ? Infinity : Math.min(dueAt - q.state.dataUpdatedAt, MAX_TIMER_MS - 1);
    },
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
  const dueAt = nextRunsDueAt(data, dataUpdatedAt);
  // A refresh failed after the list went out of date. One that failed earlier (an invalidation during an
  // outage) leaves a list that is still right: it is asked for again when due, not sooner.
  const failing = errorUpdatedAt > dataUpdatedAt && errorUpdatedAt >= dueAt;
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
  awaiting_approval: { label: "Needs approval", tone: "accent", hollow: false },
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
  const session = captureSession();
  // Before the routine reaches the cache, so the trigger card it shows finds the new endpoint's secret.
  const saved = receiveWebhook(client, await api.routines.update(id, patch), session);
  if (!isCurrentSession(session)) return { saved, applied: false };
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
  if (run.status === "awaiting_approval") {
    const count = run.approval?.pendingCount ?? 1;
    return {
      label: "Needs approval",
      tone: "accent",
      hollow: false,
      note: `Waiting for ${count === 1 ? "an approval" : `${count} approvals`}.`,
    };
  }
  if (run.status === "running" && run.error !== undefined) {
    return { label: "Running again", tone: "busy", hollow: false, note: "Running again after a failed attempt." };
  }
  return runStatusView[run.status];
}
