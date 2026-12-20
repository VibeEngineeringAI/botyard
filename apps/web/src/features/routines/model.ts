import { useQuery } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";
import type { RoutineRun } from "@botyard/core";
import { ApiError, api, request } from "../../lib/api.ts";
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
