/** What waits for the viewer, from three places: approvals, their routines and other people's bots asking to connect. */
import { useCallback, useMemo, useSyncExternalStore } from "react";
import type { Bot, PendingApprovalItem, Routine } from "@botyard/core";
import { getApiBaseUrl } from "../../lib/connection.ts";
import { readLocal, writeLocal } from "../../lib/storage.ts";

export type NeedsYouItem =
  | { kind: "approval"; key: string; approval: PendingApprovalItem }
  | { kind: "failure"; key: string; routine: Routine }
  /** `askers`: the bots asking to talk with `bot`; one row, because all are answered in the same place. */
  | { kind: "request"; key: string; bot: Bot; askers: Bot[] };

/** When a failed routine last ran, by routine id: that failure, and any before it, was dismissed. */
export type Dismissed = Readonly<Record<string, number>>;

/**
 * Whether something is this viewer's to deal with: their own, or with no owner and they are an admin.
 * Narrower than `mayManage`: an admin may fix everyone's routines and bots, but those are their owners' to answer.
 */
export function isYours(viewer: { id: string; role: string }, createdBy: string | undefined): boolean {
  return createdBy === undefined ? viewer.role === "admin" : createdBy === viewer.id;
}

/**
 * Bots asking to talk with each bot: an active bot of a different creator lists
 * it, and it does not list that bot back. One pass over every bot's
 * `connectedBots` instead of comparing every pair.
 */
export function incomingRequests(bots: readonly Bot[]): Map<string, Bot[]> {
  const byId = new Map(bots.map((b) => [b.id, b]));
  const askers = new Map<string, Bot[]>();
  for (const other of bots) {
    if (other.archived || !other.connectedBots?.length) continue;
    for (const id of new Set(other.connectedBots)) {
      const bot = byId.get(id);
      if (!bot || bot.createdBy === other.createdBy || bot.connectedBots?.includes(other.id)) continue;
      const list = askers.get(id);
      if (list) list.push(other);
      else askers.set(id, [other]);
    }
  }
  return askers;
}

/** A routine that is still on and whose latest run failed. One that was turned off has been dealt with. */
const isFailing = (r: Routine) => r.enabled && r.lastRunStatus === "failed";

/** Approvals first, the soonest to expire on top; then failures, newest first; then requests by bot name. */
export function needsYou({
  viewer,
  approvals,
  routines,
  bots,
  dismissed,
}: {
  viewer: { id: string; role: string };
  /** The server lists only the viewer's own. */
  approvals: readonly PendingApprovalItem[];
  routines: readonly Routine[];
  bots: readonly Bot[];
  dismissed: Dismissed;
}): NeedsYouItem[] {
  const requests = incomingRequests(bots);
  return [
    ...[...approvals]
      .sort((a, b) => (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity) || a.requestedAt - b.requestedAt)
      .map((approval): NeedsYouItem => ({ kind: "approval", key: `approval:${approval.conversationId}:${approval.generation}`, approval })),
    ...routines
      .filter((r) => isFailing(r) && isYours(viewer, r.createdBy) && (dismissed[r.id] ?? -Infinity) < (r.lastRunAt ?? 0))
      .sort((a, b) => (b.lastRunAt ?? 0) - (a.lastRunAt ?? 0))
      .map((routine): NeedsYouItem => ({ kind: "failure", key: `failure:${routine.id}`, routine })),
    ...bots
      .filter((b) => !b.archived && requests.has(b.id) && isYours(viewer, b.createdBy))
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((bot): NeedsYouItem => ({ kind: "request", key: `request:${bot.id}`, bot, askers: requests.get(bot.id)! })),
  ];
}

const KEY_PREFIX = "botyard.needsYou.dismissed.";
/** This page's own dismissals, for when the browser blocks storage: they then last as long as the page. */
const held = new Map<string, string>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  // Another tab dismissed something.
  const onStorage = (e: StorageEvent) => {
    if (e.key === null || e.key.startsWith(KEY_PREFIX)) listener();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

function parse(raw: string | null): Dismissed {
  if (!raw) return {};
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, number] => typeof entry[1] === "number"));
  } catch {
    // Not ours or cut short: nothing counts as dismissed.
    return {};
  }
}

/** Failures the viewer dismissed on this device. The routine keeps its "Last failed", and its next failure shows again. */
export function useDismissedFailures(viewerId: string) {
  const key = KEY_PREFIX + JSON.stringify([getApiBaseUrl(), viewerId]);
  const raw = useSyncExternalStore(subscribe, () => readLocal(key) ?? held.get(key) ?? null);
  const dismissed = useMemo(() => parse(raw), [raw]);
  const dismiss = useCallback(
    (routine: Routine, all: readonly Routine[]) => {
      // Entries of routines that recovered or are gone are no longer needed.
      const failing = new Set(all.filter(isFailing).map((r) => r.id));
      const current = parse(readLocal(key) ?? held.get(key) ?? null);
      const next = JSON.stringify({ ...Object.fromEntries(Object.entries(current).filter(([id]) => failing.has(id))), [routine.id]: routine.lastRunAt ?? 0 });
      held.set(key, next);
      writeLocal(key, next);
      for (const listener of listeners) listener();
    },
    [key],
  );
  return { dismissed, dismiss };
}
