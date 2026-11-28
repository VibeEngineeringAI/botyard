/**
 * Commands run from the exec drawer, per computer, for as long as the page is
 * loaded and the same session lasts. They live outside React so closing the
 * drawer (Escape, a stray click on the backdrop) neither drops a finished
 * output nor orphans a running one.
 *
 * Everything here belongs to one session on one server: entries and drafts are
 * keyed by `sessionScope()`, and every session boundary (sign-out, expiry,
 * sign-in, switching accounts or servers) aborts running commands and wipes
 * history and drafts, so the next person on this tab sees none of it.
 */
import { useSyncExternalStore } from "react";
import type { ExecResult } from "@botyard/core";
import { api, errorMessage } from "../../lib/api.ts";
import { onSessionBoundary, sessionScope } from "../../lib/session.ts";

export type ExecStatus = "running" | "done" | "failed" | "cancelled";

export interface ExecEntry {
  id: string;
  command: string;
  timeoutMs: number;
  startedAt: number;
  finishedAt?: number;
  status: ExecStatus;
  result?: ExecResult;
  error?: string;
}

/** Older entries are dropped past this many per computer. */
export const HISTORY_LIMIT = 25;

/** Keyed by `scopedKey(computerId)`. */
const sessions = new Map<string, readonly ExecEntry[]>();
const drafts = new Map<string, string>();
const controllers = new Map<string, AbortController>();
const listeners = new Set<() => void>();
const EMPTY: readonly ExecEntry[] = [];
let seq = 0;

function scopedKey(computerId: string): string {
  return `${sessionScope()}\n${computerId}`;
}

function emit() {
  for (const l of listeners) l();
}

function wipe(): void {
  for (const c of controllers.values()) c.abort();
  controllers.clear();
  sessions.clear();
  drafts.clear();
  emit();
}

onSessionBoundary(wipe);

function update(key: string, entryId: string, patch: Partial<ExecEntry>) {
  const list = sessions.get(key);
  if (!list) return;
  sessions.set(
    key,
    list.map((e) => (e.id === entryId ? { ...e, ...patch } : e)),
  );
  emit();
}

function subscribe(l: () => void) {
  listeners.add(l);
  return () => void listeners.delete(l);
}

/** Newest first. */
export function useExecHistory(computerId: string): readonly ExecEntry[] {
  return useSyncExternalStore(
    subscribe,
    () => sessions.get(scopedKey(computerId)) ?? EMPTY,
    () => EMPTY,
  );
}

/** Changes at every session boundary, so a form can start over with nothing from the previous session. */
export function useSessionScope(): string {
  return useSyncExternalStore(subscribe, sessionScope, sessionScope);
}

/** The unsent command for a computer, so closing the drawer does not lose what was typed. */
export function getDraft(computerId: string): string {
  return drafts.get(scopedKey(computerId)) ?? "";
}

export function setDraft(computerId: string, value: string): void {
  drafts.set(scopedKey(computerId), value);
}

export type ExecOutcome = { kind: "done"; result: ExecResult } | { kind: "failed"; error: string };

/** Starts a command and returns its entry id at once; the entry fills in when it finishes. */
export function runCommand(
  computerId: string,
  command: string,
  timeoutMs: number,
  options?: { now?: number; onSettled?: (outcome: ExecOutcome) => void },
): string {
  const key = scopedKey(computerId);
  const id = `x${++seq}`;
  const controller = new AbortController();
  controllers.set(id, controller);
  const entry: ExecEntry = { id, command, timeoutMs, startedAt: options?.now ?? Date.now(), status: "running" };
  sessions.set(key, [entry, ...(sessions.get(key) ?? EMPTY)].slice(0, HISTORY_LIMIT));
  emit();
  // A result that lands after a session boundary finds its list gone and is dropped by `update`.
  api.computers.exec(computerId, { command, timeoutMs }, controller.signal).then(
    (result) => {
      if (!sessions.has(key)) return;
      update(key, id, { status: "done", result, finishedAt: Date.now() });
      options?.onSettled?.({ kind: "done", result });
    },
    (err: unknown) => {
      if (!sessions.has(key)) return;
      if (controller.signal.aborted) {
        update(key, id, { status: "cancelled", finishedAt: Date.now() });
      } else {
        const error = errorMessage(err);
        update(key, id, { status: "failed", error, finishedAt: Date.now() });
        options?.onSettled?.({ kind: "failed", error });
      }
    },
  ).finally(() => controllers.delete(id));
  return id;
}

/**
 * Aborts the request for a running command. The server passes that abort on
 * to the computer, which asks the command to stop; a command that ignores it
 * can still run until it exits or reaches its time limit.
 */
export function cancelCommand(entryId: string): void {
  controllers.get(entryId)?.abort();
}

export function clearHistory(computerId: string): void {
  const key = scopedKey(computerId);
  const list = sessions.get(key);
  if (!list) return;
  // Running entries stay so their result still has somewhere to land.
  const running = list.filter((e) => e.status === "running");
  if (running.length) sessions.set(key, running);
  else sessions.delete(key);
  emit();
}

/** Test-only. */
export function resetExecSessions(): void {
  wipe();
}
